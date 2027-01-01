import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { configPath, loadConfig, saveConfig } from './config.mjs'
import { loadSecrets, saveSecrets, secretsPath } from './secrets.mjs'
import { appendModelProviders } from './codex-config.mjs'
import { fetchModelIds, modelsUrlFor } from './models.mjs'

export function codexConfigPath(env = process.env) {
  const home = env.CODEX_HOME && env.CODEX_HOME.trim() ? env.CODEX_HOME : path.join(os.homedir(), '.codex')
  return path.join(home, 'config.toml')
}

function unquote(value) {
  let v = String(value ?? '').replace(/\s+#.*$/, '').trim()
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1)
  return v
}

/**
 * Minimal safe parser for [model_providers.<id>] blocks. Returns only routing fields (never tokens/headers).
 */
export function parseCodexProviders(tomlText) {
  const out = new Map()
  let cur = null
  for (const rawLine of String(tomlText ?? '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const section = line.match(/^\[model_providers\.([^\]]+)\]$/)
    if (section) {
      const id = unquote(section[1])
      cur = { id }
      out.set(id, cur)
      continue
    }
    if (line.startsWith('[')) { cur = null; continue }
    if (!cur) continue
    const kv = line.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.*)$/)
    if (!kv) continue
    const [, key, rawValue] = kv
    if (['name', 'base_url', 'wire_api', 'env_key', 'requires_openai_auth'].includes(key)) {
      cur[key] = unquote(rawValue)
    }
  }
  return [...out.values()]
}

export function safeBaseUrlText(value) {
  try {
    const u = new URL(value)
    return `${u.protocol}//${u.host}${u.pathname}`
  } catch {
    return value ? '<base_url>' : ''
  }
}

function parsePositiveInteger(text, fallback) {
  const raw = String(text ?? '').trim()
  if (raw === '') return fallback
  const n = Number(raw)
  if (!Number.isInteger(n) || n <= 0) throw new Error(`需要正整数，收到 ${raw}`)
  return n
}

function suggestEnvKey(id) {
  return `${String(id).replace(/[^A-Za-z0-9]+/g, '_').toUpperCase()}_API_KEY`
}

function pickDefaultModel(models) {
  if (!Array.isArray(models) || models.length === 0) return ''
  return models.find((m) => /(^|\/)gpt-6\.3-astra$/i.test(m)) || models[0]
}

/**
 * Interactive first-run setup. For a completely new user with no Codex providers it can guide:
 * provider id -> base_url -> env_key / API key -> GET /v1/models -> choose model -> write Codex provider block.
 * API keys are never written to repo/handoffctl config; they live in process env or local ~/.handoffctl/secrets.json.
 */
export async function runSetup({
  home, ask, print, askSecret = ask, fetchModels = fetchModelIds, codexConfig = codexConfigPath(process.env),
}) {
  const say = print || ((s) => process.stdout.write(String(s) + '\n'))
  const codexToml = codexConfig
  let tomlText = ''
  try { tomlText = fs.readFileSync(codexToml, 'utf8') } catch {}
  const providers = parseCodexProviders(tomlText)
  const providerMap = new Map(providers.map((p) => [p.id, p]))
  const providerIds = providers.map((p) => p.id)
  const cfg = loadConfig(home)
  const next = structuredClone(cfg)
  const secrets = { ...loadSecrets(home) }
  let secretsChanged = false
  const newProviders = []

  say('== handoffctl 运行配置向导（首次使用）==')
  say('本向导不会在终端回显 API Key，也不会把 Key 写进仓库或 handoffctl 的 config.json。')
  say('')
  say(`检测到 Codex 配置：${codexToml}`)
  if (providers.length === 0) {
    say('  （未发现 [model_providers.*]；接下来可以直接在向导里新建一个 provider）')
  } else {
    for (const p of providers) {
      const bits = [p.id]
      if (p.name && p.name !== p.id) bits.push(`(${p.name})`)
      if (p.base_url) bits.push(safeBaseUrlText(p.base_url))
      if (p.wire_api) bits.push(`wire_api=${p.wire_api}`)
      if (p.env_key) bits.push(`env_key=${p.env_key}`)
      say('  - ' + bits.join('  '))
    }
  }
  say('')

  let mode
  for (;;) {
    const answer = (await ask('运行方式: [1] 单通道（一个 provider/model） [2] 多通道 lane（每把 key 独立，互不接管、各自排队）', '1')).trim()
    if (answer === '1' || answer === '2') { mode = answer; break }
    say('请输入 1 或 2。')
  }

  async function chooseNewProvider(requestedId) {
    say('')
    say(`Codex 配置中没有 provider「${requestedId}」，开始引导新增。`)
    const proceed = (await ask('是否新建这个 Codex provider? (Y/n)', 'Y')).trim().toLowerCase()
    if (proceed === 'n' || proceed === 'no') return null
    let baseUrl
    for (;;) {
      baseUrl = (await ask('base_url（Pirten 直连例：https://free.pirten.com/v1；本机 Magpie 例：http://127.0.0.1:3425/v1）', 'https://free.pirten.com/v1')).trim()
      if (/^https?:\/\/[^\s]+$/i.test(baseUrl)) break
      say('base_url 需以 http:// 或 https:// 开头。')
    }
    let envKey
    for (;;) {
      envKey = (await ask('API Key 的环境变量名 env_key（只保存变量名）', suggestEnvKey(requestedId))).trim()
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(envKey)) break
      say('环境变量名格式不合法。')
    }
    const existingKey = process.env[envKey] || secrets[envKey] || ''
    let key = existingKey
    let source
    for (;;) {
      source = (await ask(
        `API Key 来源：[1] 使用已设置的环境变量/已保存密钥${existingKey ? '（已检测到）' : ''} [2] 现在输入 API Key（不回显，保存到 ~/.handoffctl/secrets.json） [3] 稍后设置（跳过模型探测，手动填模型）`,
        existingKey ? '1' : '2',
      )).trim()
      if (source === '1' || source === '2' || source === '3') break
      say('请输入 1、2 或 3。')
    }
    if (source === '1' && !key) {
      say(`未检测到环境变量 ${envKey} 的值；跳过在线模型探测。`)
    } else if (source === '2') {
      for (;;) {
        const k = String(await askSecret('API Key（输入不回显）')).trim()
        if (k) {
          key = k
          if (secrets[envKey] !== k) {
            secrets[envKey] = k
            secretsChanged = true
          }
          break
        }
        say('API Key 不能为空；如不想现在输入请重新运行并选择 3。')
      }
    } else if (source === '3') {
      key = ''
    }

    let models = []
    if (key) {
      try {
        models = await fetchModels({ baseUrl, apiKey: key })
        if (models.length > 0) {
          say(`GET ${modelsUrlFor(baseUrl)} 成功，可用模型（${models.length}）：`)
          models.slice(0, 80).forEach((m, i) => say(`  ${i + 1}. ${m}`))
        } else {
          say('模型列表为空；请手动输入模型 id。')
        }
      } catch (err) {
        say(`读取 ${modelsUrlFor(baseUrl)} 失败：${err && err.message ? err.message : String(err)}；可手动输入模型 id。`)
      }
    }
    newProviders.push({ id: requestedId, name: requestedId, baseUrl, envKey, wireApi: 'responses' })
    const rec = { id: requestedId, name: requestedId, base_url: baseUrl, wire_api: 'responses', env_key: envKey }
    providerMap.set(requestedId, rec)
    providerIds.push(requestedId)
    if (!providers.some((p) => p.id === requestedId)) providers.push(rec)
    say(`将写入 Codex：${requestedId}（wire_api=responses, env_key=${envKey}）`)
    return { id: requestedId, models }
  }

  async function chooseProvider(defaultProvider) {
    for (;;) {
      const id = (await ask('Codex model_provider id', defaultProvider)).trim()
      if (!id) { say('provider id 不能为空。'); continue }
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/.test(id)) { say('provider id 只能包含字母、数字、下划线和连字符。'); continue }
      if (providerMap.has(id)) return { id, models: null }
      const created = await chooseNewProvider(id)
      if (created) return created
    }
  }

  async function chooseModel({ provider, models, defaultModel }) {
    if (Array.isArray(models) && models.length > 0) {
      const fallback = defaultModel || pickDefaultModel(models)
      const ans = (await ask('选择模型（输入编号或直接输入模型 id）', fallback)).trim()
      if (/^\d+$/.test(ans)) {
        const idx = Number(ans) - 1
        if (idx >= 0 && idx < models.length) return models[idx]
      }
      return ans
    }
    return (await ask('模型 id（例：pirten/gpt-6.3-astra 或 gpt-6.3-astra）', defaultModel)).trim()
  }

  if (mode === '1') {
    const { id: provider, models } = await chooseProvider(cfg.worker.provider || providerIds[0] || 'pirten')
    const defaultModel = models ? pickDefaultModel(models) : (provider === cfg.worker.provider ? cfg.worker.model : (provider === 'pirten' ? 'pirten/gpt-6.3-astra' : ''))
    const model = await chooseModel({ provider, models, defaultModel })
    if (!model) throw new Error('模型 id 不能为空')
    next.worker.provider = provider
    next.worker.model = model
    next.lanes = {}
  } else {
    if (providerIds.length < 2) {
      say('')
      say('提示：多通道通常需要两个独立的 Codex model_provider（每个对应一把 key / 一个账号池）。')
      say('下面如果输入不存在的 provider id，向导会继续引导你新建（base_url、env_key、API Key、/v1/models 选模型）。')
    }
    let count
    for (;;) {
      try { count = parsePositiveInteger(await ask('通道数量（例如 2）', '2'), 2); break } catch (e) { say(String(e.message || e)) }
    }
    if (count > 8) throw new Error('通道数量暂支持 1~8')
    const lanes = {}
    for (let i = 0; i < count; i++) {
      say('')
      say(`--- 通道 ${i + 1}/${count} ---`)
      const fallbackName = i < 26 ? String.fromCharCode(65 + i) : `L${i + 1}`
      const name = (await ask('通道名称（用于 start --lane，如 A / B）', fallbackName)).trim()
      if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/.test(name)) throw new Error('通道名称格式不合法')
      if (Object.hasOwn(lanes, name)) throw new Error(`通道名称重复: ${name}`)
      const providerDefault = providerIds[i] || (i === 0 ? cfg.worker.provider : '')
      const { id: provider, models } = await chooseProvider(providerDefault)
      if (!provider) throw new Error('provider id 不能为空')
      const defaultModel = models ? pickDefaultModel(models) : (provider === cfg.worker.provider ? cfg.worker.model : '')
      const model = await chooseModel({ provider, models, defaultModel })
      if (!model) throw new Error('模型 id 不能为空')
      let concurrency
      for (;;) {
        try { concurrency = parsePositiveInteger(await ask('该通道并发上限', '1'), 1); break } catch (e) { say(String(e.message || e)) }
      }
      lanes[name] = { provider, model, concurrency }
    }
    next.lanes = lanes
    say('')
    say('提示：派发时请使用 --lane <名称>；不要用一条通道的 key 去接另一条通道暂停中的任务。')
  }

  say('')
  const useDefaultThresholds = (await ask('阈值使用当前值（历史项软 ' + cfg.worker.softItems + ' / 硬 ' + cfg.worker.hardItems + '；上下文 soft ' + cfg.worker.softInputTokens + ' / hard ' + cfg.worker.hardInputTokens + '）? (Y/n)', 'Y')).trim().toLowerCase()
  if (useDefaultThresholds === 'n' || useDefaultThresholds === 'no') {
    for (;;) {
      try {
        const softItems = parsePositiveInteger(await ask('软阈值：历史项数', String(cfg.worker.softItems)), cfg.worker.softItems)
        const hardItems = parsePositiveInteger(await ask('硬阈值：历史项数', String(cfg.worker.hardItems)), cfg.worker.hardItems)
        const softTokens = parsePositiveInteger(await ask('软阈值：输入 tokens', String(cfg.worker.softInputTokens)), cfg.worker.softInputTokens)
        const hardTokens = parsePositiveInteger(await ask('硬阈值：输入 tokens', String(cfg.worker.hardInputTokens)), cfg.worker.hardInputTokens)
        if (softItems >= hardItems) throw new Error('历史项软阈值必须小于硬阈值')
        if (softTokens >= hardTokens) throw new Error('token 软阈值必须小于硬阈值')
        next.worker.softItems = softItems
        next.worker.hardItems = hardItems
        next.worker.softInputTokens = softTokens
        next.worker.hardInputTokens = hardTokens
        break
      } catch (e) { say(String(e.message || e)) }
    }
  }

  say('')
  say('将保存的配置摘要：')
  if (mode === '1') {
    say(`  单通道: provider=${next.worker.provider}  model=${next.worker.model}`)
  } else {
    for (const [name, lane] of Object.entries(next.lanes)) say(`  lane ${name}: provider=${lane.provider}  model=${lane.model}  concurrency=${lane.concurrency}`)
  }
  say(`  阈值: items ${next.worker.softItems}/${next.worker.hardItems}, tokens ${next.worker.softInputTokens}/${next.worker.hardInputTokens}`)
  say(`  会话口径: assistant ${next.session.minAssistantMessages}/${next.session.maxAssistantMessages}, userTurns min ${next.session.minUserTurns}, calls max ${next.session.maxAssistantCalls}`)
  if (newProviders.length > 0) say(`  将新增 Codex provider（写入 ${codexToml}，UTF-8，备份原文件）：${newProviders.map((p) => p.id).join(', ')}`)
  if (secretsChanged) say(`  API Key 将保存到本机 ${secretsPath(home)}（仅当前用户，不写入仓库/config.json）`)
  const confirm = (await ask(`保存到 ${configPath(home)} ? (Y/n)`, 'Y')).trim().toLowerCase()
  if (confirm === 'n' || confirm === 'no') {
    say('已取消，未修改配置。')
    return null
  }
  const saved = saveConfig(next, home)
  say(`已保存：${configPath(home)}`)
  if (newProviders.length > 0) {
    try {
      const result = appendModelProviders(codexToml, newProviders)
      say(`已写入 Codex provider：${result.appended.join(', ') || '(已存在，未改动)'} → ${codexToml}`)
      if (result.backup) say(`原配置已备份：${result.backup}`)
    } catch (err) {
      say(`写入 Codex 配置失败：${err && err.message ? err.message : String(err)}（请手动添加 provider）`)
    }
  }
  if (secretsChanged) {
    try { say(`API Key 已保存到：${saveSecrets(home, secrets)}（请勿提交到仓库）`) } catch (err) { say(`保存 API Key 失败：${err && err.message ? err.message : String(err)}`) }
  }
  say('')
  say('下一步：')
  if (mode === '2') {
    const first = Object.keys(saved.lanes)[0]
    say('  1) 写任务书 next-task.md（目标、验收标准、边界，禁止写入真实密钥）')
    say(`  2) handoffctl start --lane ${first} --prompt-file ./next-task.md --cwd "<项目目录>" --json`)
  } else {
    say('  1) 写任务书 next-task.md（目标、验收标准、边界，禁止写入真实密钥）')
    say('  2) handoffctl start --prompt-file ./next-task.md --cwd "<项目目录>" --json')
  }
  say('  3) handoffctl wait <worker-id> --timeout 30 --json')
  say('  4) handoffctl result <worker-id> --json  （awaiting_supervisor 后验收再派下一段）')
  return saved
}
