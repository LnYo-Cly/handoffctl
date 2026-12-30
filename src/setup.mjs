import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { configPath, loadConfig, normalizeConfig, saveConfig } from './config.mjs'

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

function providerSnippet(id) {
  const envName = `${String(id).replace(/[^A-Za-z0-9]+/g, '_').toUpperCase()}_API_KEY`
  return [
    `[model_providers.${id}]`,
    `name = "${id}"`,
    'base_url = "<你的端点>/v1"',
    'wire_api = "responses"',
    `env_key = "${envName}"`,
    'requires_openai_auth = false',
  ].join('\n')
}

function parsePositiveInteger(text, fallback) {
  const raw = String(text ?? '').trim()
  if (raw === '') return fallback
  const n = Number(raw)
  if (!Number.isInteger(n) || n <= 0) throw new Error(`需要正整数，收到 ${raw}`)
  return n
}

/**
 * Interactive-friendly setup flow. `ask(question, defaultValue)` and `print(text)` are injected by CLI/tests.
 * Returns the saved config, or null if the user cancels.
 */
export async function runSetup({ home, ask, print }) {
  const say = print || ((s) => process.stdout.write(String(s) + '\n'))
  const codexToml = codexConfigPath(process.env)
  let tomlText = ''
  try { tomlText = fs.readFileSync(codexToml, 'utf8') } catch {}
  const providers = parseCodexProviders(tomlText)
  const providerIds = providers.map((p) => p.id)
  const cfg = loadConfig(home)

  say('== handoffctl 运行配置向导（首次使用）==')
  say('本向导不会读取或打印任何 API Key / Token 值；只列出 Codex 的 model_providers 路由信息。')
  say('')
  say(`检测到 Codex 配置：${codexToml}`)
  if (providers.length === 0) {
    say('  （未发现 [model_providers.*]；请先确认 Codex 客户端能正常调用你的模型）')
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

  const next = structuredClone(cfg)
  const missingProviders = new Set()

  if (mode === '1') {
    const defaultProvider = cfg.worker.provider || providerIds[0] || 'pirten'
    const provider = (await ask('Codex model_provider id', defaultProvider)).trim()
    const defaultModel = provider === cfg.worker.provider ? cfg.worker.model : (provider === 'pirten' ? 'pirten/gpt-6.3-astra' : '')
    const model = (await ask('模型 id（例：pirten/gpt-6.3-astra 或 gpt-6.3-astra）', defaultModel)).trim()
    if (!model) throw new Error('模型 id 不能为空')
    if (!providerIds.includes(provider)) missingProviders.add(provider)
    next.worker.provider = provider
    next.worker.model = model
    next.lanes = {}
  } else {
    if (providerIds.length < 2) {
      say('')
      say('提示：多通道需要至少两个独立的 Codex model_provider（每个对应一把 key / 一个账号池）。')
      say('如果下面输入了 Codex 配置里不存在的 provider id，向导结束后会给出配置片段，请先补到 ~/.codex/config.toml。')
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
      let name = (await ask('通道名称（用于 start --lane，如 A / B）', fallbackName)).trim()
      if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/.test(name)) throw new Error('通道名称格式不合法')
      if (Object.hasOwn(lanes, name)) throw new Error(`通道名称重复: ${name}`)
      const providerDefault = providerIds[i] || (i === 0 ? cfg.worker.provider : '')
      const provider = (await ask('Codex model_provider id', providerDefault)).trim()
      if (!provider) throw new Error('provider id 不能为空')
      const modelDefault = provider === cfg.worker.provider ? cfg.worker.model : ''
      const model = (await ask('模型 id（例：gpt-6.3-astra 或 pirten_a/gpt-6.3-astra）', modelDefault)).trim()
      if (!model) throw new Error('模型 id 不能为空')
      let concurrency
      for (;;) {
        try { concurrency = parsePositiveInteger(await ask('该通道并发上限', '1'), 1); break } catch (e) { say(String(e.message || e)) }
      }
      if (!providerIds.includes(provider)) missingProviders.add(provider)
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
  const confirm = (await ask(`保存到 ${configPath(home)} ? (Y/n)`, 'Y')).trim().toLowerCase()
  if (confirm === 'n' || confirm === 'no') {
    say('已取消，未修改配置。')
    return null
  }
  const saved = saveConfig(next, home)
  say(`已保存：${configPath(home)}`)
  if (missingProviders.size > 0) {
    say('')
    say('以下 provider 未在 Codex 配置中发现，请先补齐（不要把真实 key 写进 TOML，用 env_key）：')
    for (const id of missingProviders) { say(''); say(providerSnippet(id)) }
  }
  say('')
  say('下一步：')
  if (mode === '2') {
    const first = Object.keys(saved.lanes)[0]
    say(`  1) 写任务书 next-task.md（目标、验收标准、边界，禁止写入真实密钥）`)
    say(`  2) handoffctl start --lane ${first} --prompt-file ./next-task.md --cwd "<项目目录>" --json`)
  } else {
    say('  1) 写任务书 next-task.md（目标、验收标准、边界，禁止写入真实密钥）')
    say('  2) handoffctl start --prompt-file ./next-task.md --cwd "<项目目录>" --json')
  }
  say('  3) handoffctl wait <worker-id> --timeout 30 --json')
  say('  4) handoffctl result <worker-id> --json  （awaiting_supervisor 后验收再派下一段）')
  return saved
}
