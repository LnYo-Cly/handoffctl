import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  getHome, configPath, loadConfig, saveConfig, setConfigPath,
  parseConfigValue,
} from './config.mjs'
import { requestDaemon } from './ipc.mjs'
import { Daemon, isWaitState } from './daemon.mjs'
import { sleep, excerpt } from './util.mjs'

const HELP = `handoffctl — supervisor-controlled bounded worker sessions for Codex/Pirten

USAGE
  handoffctl <command> [options]

WORKERS
  start --prompt-file <file> [--cwd <dir>] [--lane <id>] [--title <text>] [--model <id>] [--provider <id>]
        [--soft-items N] [--hard-items N] [--soft-tokens N] [--hard-tokens N]
        [--min-assistant-messages N] [--max-assistant-messages N] [--min-user-turns N] [--max-assistant-calls N] [--json]
  continue <worker-id> --prompt-file <file> [--json]
        give the next task to an open session below qualification minimum (same thread, same slot)
  steer <worker-id> --prompt-file <file> [--json]
        alias of continue for an idle open session
  status [<worker-id>] [--json]
  list [--limit N] [--json]
  wait <worker-id> [--timeout <seconds>] [--interval-ms <ms>] [--json]
  wait --any [--timeout <seconds>] [--json]
  result <worker-id> [--json]
  show <worker-id> [handoff|diff|last-message|prompt|result|meta]
  resume <worker-id>
  stop <worker-id> [--force]

CONFIG
  setup [--non-interactive --mode single|multi --provider <id> --model <id> --lanes '<json>']
        [--min-assistant-messages N] [--max-assistant-messages N] [--min-user-turns N] [--max-assistant-calls N]
  config [show] [--json]
  config get [dotted.key]
  config set <dotted.key> <value>

DAEMON
  daemon status [--json]
  daemon stop [--json]
  daemon run [--detached]
  daemon logs

ENV
  HANDOFFCTL_HOME      state + config directory (default ~/.handoffctl)
  HANDOFFCTL_CODEX_BIN native Codex executable override
`

const BOOL_FLAGS = new Set(['json', 'any', 'help', 'version', 'detached', 'full', 'non-interactive', 'force'])

export function parseArgv(argv) {
  const flags = {}
  const positional = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--') { positional.push(...argv.slice(i + 1)); break }
    if (a.startsWith('--')) {
      const key = a.slice(2)
      if (BOOL_FLAGS.has(key)) flags[key] = true
      else {
        if (i + 1 >= argv.length) throw new Error(`missing value for --${key}`)
        flags[key] = argv[++i]
      }
    } else positional.push(a)
  }
  return { flags, positional }
}

function printJson(value) {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n')
}

function numberFlag(flags, name, { integer = true } = {}) {
  if (flags[name] === undefined) return undefined
  const n = Number(flags[name])
  if (!Number.isFinite(n) || (integer && !Number.isInteger(n))) throw new Error(`--${name} must be ${integer ? 'an integer' : 'a number'}`)
  return n
}

async function daemonPing(home) {
  return requestDaemon(home, 'ping', {}, 1200)
}

export async function ensureDaemon(home) {
  try { return await daemonPing(home) } catch {}
  const bin = fileURLToPath(new URL('../bin/handoffctl.mjs', import.meta.url))
  const child = spawn(process.execPath, [bin, 'daemon', 'run', '--detached'], {
    detached: true, stdio: 'ignore', windowsHide: true,
    env: { ...process.env, HANDOFFCTL_HOME: home },
  })
  child.unref()
  for (let i = 0; i < 60; i++) {
    await sleep(100)
    try { return await daemonPing(home) } catch {}
  }
  throw new Error(`handoffctl daemon did not start; inspect ${path.join(home, 'daemon.log')}`)
}

function overridesFromFlags(flags) {
  const out = {}
  if (flags.provider) out.provider = flags.provider
  if (flags.model) out.model = flags.model
  if (flags['soft-items'] !== undefined) out.softItems = numberFlag(flags, 'soft-items')
  if (flags['hard-items'] !== undefined) out.hardItems = numberFlag(flags, 'hard-items')
  if (flags['soft-tokens'] !== undefined) out.softInputTokens = numberFlag(flags, 'soft-tokens')
  if (flags['hard-tokens'] !== undefined) out.hardInputTokens = numberFlag(flags, 'hard-tokens')
  if (flags['max-turn-minutes'] !== undefined) out.maxTurnMinutes = numberFlag(flags, 'max-turn-minutes')
  if (flags['min-assistant-messages'] !== undefined) out.minAssistantMessages = numberFlag(flags, 'min-assistant-messages')
  if (flags['max-assistant-messages'] !== undefined) out.maxAssistantMessages = numberFlag(flags, 'max-assistant-messages')
  if (flags['min-user-turns'] !== undefined) out.minUserTurns = numberFlag(flags, 'min-user-turns')
  if (flags['max-assistant-calls'] !== undefined) out.maxAssistantCalls = numberFlag(flags, 'max-assistant-calls')
  if (flags.sandbox) out.sandbox = flags.sandbox
  if (flags['no-fallback-handoff']) out.fallbackHandoff = false
  return out
}

function printWorkerBrief(w) {
  const m = w.metrics || {}
  const s = w.session || {}
  const lines = [
    `${w.id}  state=${w.state}  lane=${w.lane || 'default'}  ${w.title || ''}`,
    `  cwd=${w.cwd}`,
    `  model=${w.provider}/${w.model}  metrics: items=${m.historyItems ?? 0} (soft ${m.softItems}/${m.hardItems})  tokens=${m.inputTokens ?? 0} (soft ${m.softInputTokens}/${m.hardInputTokens})  apiCalls≈${m.apiCalls ?? 0}  resumed=${m.resumedCount ?? 0}`,
    `  session: assistantMessages=${s.assistantMessages ?? m.assistantMessages ?? 0} (min ${s.minAssistantMessages ?? '?'} / max ${s.maxAssistantMessages ?? '?'})  agentMessages=${s.agentMessages ?? m.agentMessages ?? 0}  userTurns=${s.userTurns ?? 0} (min ${s.minUserTurns ?? '?'})  calls=${s.calls ?? m.apiCalls ?? 0} (max ${s.maxAssistantCalls ?? '?'})  qualified=${Boolean(s.qualified)}  atMaximum=${Boolean(s.atMaximum)}  open=${Boolean(s.open)}`,
  ]
  if (w.state === 'awaiting_continuation') lines.push(`  next: handoffctl continue ${w.id} --prompt-file <next-task.md> --json`)
  if (w.state === 'awaiting_supervisor' && s.atMaximum) lines.push('  next: session rotation limit reached; start a new session on the same lane and continue from HANDOFF')
  if (w.trigger) lines.push(`  trigger=${w.trigger}`)
  if (w.pausedUntil) lines.push(`  pausedUntil=${w.pausedUntil}`)
  if (w.lastError) lines.push(`  lastError=${excerpt(w.lastError, 300)}`)
  if (w.result) {
    lines.push(`  result: ${w.result.status}${w.result.summary ? ' — ' + excerpt(w.result.summary.replace(/\s+/g, ' '), 240) : ''}`)
    if (w.result.handoff?.path) lines.push(`  handoff=${w.result.handoff.path}${w.result.handoff.exists ? '' : ' (missing)'}`)
  }
  return lines.join('\n') + '\n'
}

async function waitFor(home, flags, positional) {
  const id = positional[0]
  if (!id && !flags.any) throw new Error('wait needs <worker-id> or --any')
  const timeoutMs = Math.max(0, Number(flags.timeout ?? 30) * 1000)
  const interval = Math.max(50, Number(flags['interval-ms'] ?? 250))
  const deadline = Date.now() + timeoutMs
  let last = null
  for (;;) {
    if (id) {
      const worker = await requestDaemon(home, 'get', { id })
      last = worker
      if (isWaitState(worker.state)) return { waitTimedOut: false, worker }
    } else {
      const list = await requestDaemon(home, 'list', { limit: 200 })
      const ready = list.filter((w) => isWaitState(w.state))
      if (ready.length > 0) return { waitTimedOut: false, worker: ready[0], ready }
      last = list[0] || null
    }
    if (Date.now() >= deadline) {
      return id ? { waitTimedOut: true, worker: last } : { waitTimedOut: true, worker: null, ready: [] }
    }
    await sleep(Math.min(interval, Math.max(10, deadline - Date.now())))
  }
}

function showFilePath(home, id, what, result) {
  const dir = path.join(home, 'workers', id)
  const art = path.join(dir, 'artifacts')
  if (what === 'handoff') return result?.handoff?.snapshot || result?.handoff?.path || path.join(art, 'handoff.snapshot.md')
  if (what === 'diff') return path.join(art, 'diff.patch')
  if (what === 'last-message') return path.join(art, 'last-message.txt')
  if (what === 'prompt') return path.join(dir, 'prompt.txt')
  if (what === 'result') return path.join(dir, 'result.json')
  if (what === 'meta') return path.join(dir, 'meta.json')
  throw new Error('what must be one of: handoff, diff, last-message, prompt, result, meta')
}

export async function main(argv) {
  const { flags, positional } = parseArgv(argv)
  const home = getHome()
  const cmd = positional[0]
  const rest = positional.slice(1)
  if (!cmd || cmd === 'help' || flags.help) { process.stdout.write(HELP); return }
  if (cmd === 'version' || flags.version) { process.stdout.write('handoffctl 0.7.0\n'); return }

  if (cmd === 'setup') {
    const wantsNonInteractive = flags['non-interactive'] === true || flags.mode || flags.lanes || flags.provider || flags.model
    if (wantsNonInteractive) {
      const next = structuredClone(loadConfig(home))
      if (flags.mode !== undefined && flags.mode !== 'single' && flags.mode !== 'multi') throw new Error('--mode must be single or multi')
      if (flags.lanes !== undefined) {
        let lanes
        try { lanes = JSON.parse(flags.lanes) } catch { throw new Error('--lanes must be valid JSON, e.g. \'{"A":{"provider":"pirten_a","model":"gpt-6.3-astra","concurrency":1}}\'') }
        next.lanes = lanes
      } else if (flags.mode === 'multi') {
        throw new Error('--mode multi requires --lanes JSON')
      } else if (flags.provider !== undefined || flags.model !== undefined || flags.mode === 'single') {
        if (flags.provider !== undefined) next.worker.provider = flags.provider
        if (flags.model !== undefined) next.worker.model = flags.model
        next.lanes = {}
      }
      for (const [flag, key] of [['soft-items', 'softItems'], ['hard-items', 'hardItems'], ['soft-tokens', 'softInputTokens'], ['hard-tokens', 'hardInputTokens']]) {
        if (flags[flag] !== undefined) next.worker[key] = numberFlag(flags, flag)
      }
      if (flags['min-assistant-messages'] !== undefined) next.session.minAssistantMessages = numberFlag(flags, 'min-assistant-messages')
      if (flags['max-assistant-messages'] !== undefined) next.session.maxAssistantMessages = numberFlag(flags, 'max-assistant-messages')
      if (flags['min-user-turns'] !== undefined) next.session.minUserTurns = numberFlag(flags, 'min-user-turns')
      if (flags['max-assistant-calls'] !== undefined) next.session.maxAssistantCalls = numberFlag(flags, 'max-assistant-calls')
      const saved = saveConfig(next, home)
      const { parseCodexProviders, codexConfigPath } = await import('./setup.mjs')
      let knownProviders = []
      try { knownProviders = parseCodexProviders(fs.readFileSync(codexConfigPath(), 'utf8')).map((p) => p.id) } catch {}
      const used = new Set()
      if (saved.lanes && Object.keys(saved.lanes).length > 0) for (const lane of Object.values(saved.lanes)) used.add(lane.provider)
      else used.add(saved.worker.provider)
      const warnings = [...used].filter((id) => !knownProviders.includes(id)).map((id) => `provider not found in Codex config: ${id}`)
      const summary = {
        saved: true, configPath: path.join(home, 'config.json'),
        worker: { provider: saved.worker.provider, model: saved.worker.model },
        lanes: saved.lanes,
        thresholds: { softItems: saved.worker.softItems, hardItems: saved.worker.hardItems, softInputTokens: saved.worker.softInputTokens, hardInputTokens: saved.worker.hardInputTokens },
        session: {
          minAssistantMessages: saved.session.minAssistantMessages,
          maxAssistantMessages: saved.session.maxAssistantMessages,
          minUserTurns: saved.session.minUserTurns,
          maxAssistantCalls: saved.session.maxAssistantCalls,
        },
        warnings,
      }
      if (flags.json) printJson(summary)
      else {
        process.stdout.write(`已保存配置：${summary.configPath}\n`)
        if (saved.lanes && Object.keys(saved.lanes).length > 0) for (const [name, lane] of Object.entries(saved.lanes)) process.stdout.write(`  lane ${name}: ${lane.provider} / ${lane.model} concurrency=${lane.concurrency ?? 1}\n`)
        else process.stdout.write(`  single: ${saved.worker.provider} / ${saved.worker.model}\n`)
        for (const w of warnings) process.stdout.write(`警告：${w}\n`)
      }
      return
    }
    if (!process.stdin.isTTY) {
      throw new Error('setup 交互向导需要 TTY；Agent 请使用 handoffctl setup --non-interactive --mode single|multi --json（或 handoffctl config set ...）')
    }
    const readline = await import('node:readline/promises')
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
    let secretInput = false
    // Avoid echoing typed API keys to the terminal (question text is printed explicitly by askSecret).
    rl._writeToOutput = function writeToOutput(chunk) {
      if (!secretInput) { process.stdout.write(chunk); return }
      if (String(chunk).includes('\n')) process.stdout.write('\n')
      else process.stdout.write('*')
    }
    const ask = async (question, fallback = '') => {
      const hint = fallback !== '' && fallback !== undefined ? ` [${fallback}]` : ''
      const answer = (await rl.question(`${question}${hint}: `)).trim()
      return answer || fallback
    }
    const askSecret = async (question) => {
      process.stdout.write(`${question}: `)
      secretInput = true
      try {
        const answer = await rl.question('')
        process.stdout.write('\n')
        return answer.trim()
      } finally {
        secretInput = false
      }
    }
    try {
      await import('./setup.mjs').then(({ runSetup }) => runSetup({ home, ask, askSecret, print: (s) => process.stdout.write(String(s) + '\n') }))
    } finally {
      rl.close()
    }
    return
  }

  if (cmd === 'start') {
    let prompt
    if (flags['prompt-file']) prompt = fs.readFileSync(path.resolve(flags['prompt-file']), 'utf8')
    else if (flags.prompt) prompt = String(flags.prompt)
    else throw new Error('start needs --prompt-file <file> (or --prompt <text>)')
    if (!prompt.trim()) throw new Error('prompt must not be empty')
    const cwd = path.resolve(flags.cwd || process.cwd())
    await ensureDaemon(home)
    const worker = await requestDaemon(home, 'start', {
      prompt, cwd, lane: flags.lane || undefined, title: flags.title || undefined, overrides: overridesFromFlags(flags),
    }, 30000)
    if (flags.json) printJson(worker)
    else {
      process.stdout.write(`worker created: ${worker.id} (state=${worker.state})\n`)
      process.stdout.write(printWorkerBrief(worker))
    }
    return
  }

  if (cmd === 'continue' || cmd === 'steer') {
    if (!rest[0]) throw new Error(`${cmd} needs <worker-id>`)
    let prompt
    if (flags['prompt-file']) prompt = fs.readFileSync(path.resolve(flags['prompt-file']), 'utf8')
    else if (flags.prompt) prompt = String(flags.prompt)
    else throw new Error(`${cmd} needs --prompt-file <file> (or --prompt <text>)`)
    if (!prompt.trim()) throw new Error('prompt must not be empty')
    await ensureDaemon(home)
    const worker = await requestDaemon(home, 'continue', { id: rest[0], prompt }, 30000)
    if (flags.json) printJson(worker)
    else {
      process.stdout.write(`${cmd === 'steer' ? 'steered' : 'continued'} session ${worker.id} (state=${worker.state})\n`)
      process.stdout.write(printWorkerBrief(worker))
    }
    return
  }

  if (cmd === 'status') {
    await ensureDaemon(home)
    if (rest[0]) {
      const w = await requestDaemon(home, 'get', { id: rest[0] })
      if (flags.json) printJson(w)
      else process.stdout.write(printWorkerBrief(w))
    } else {
      const st = await requestDaemon(home, 'daemon.status')
      if (flags.json) printJson(st)
      else {
        process.stdout.write(`daemon pid=${st.pid} home=${st.home} workers=${st.workers}\n`)
        for (const [k, v] of Object.entries(st.counts).sort()) process.stdout.write(`  ${k}: ${v}\n`)
      }
    }
    return
  }

  if (cmd === 'list') {
    await ensureDaemon(home)
    const limit = numberFlag(flags, 'limit') ?? 100
    const list = await requestDaemon(home, 'list', { limit })
    if (flags.json) printJson(list)
    else for (const w of list) process.stdout.write(printWorkerBrief(w))
    return
  }

  if (cmd === 'wait') {
    await ensureDaemon(home)
    const out = await waitFor(home, flags, rest)
    if (flags.json) printJson(out)
    else if (out.worker) process.stdout.write((out.waitTimedOut ? 'TIMEOUT\n' : '') + printWorkerBrief(out.worker))
    else process.stdout.write('TIMEOUT: no workers\n')
    return
  }

  if (cmd === 'result') {
    if (!rest[0]) throw new Error('result needs <worker-id>')
    await ensureDaemon(home)
    const w = await requestDaemon(home, 'result', { id: rest[0] })
    if (flags.json) printJson(w)
    else {
      process.stdout.write(printWorkerBrief(w))
      if (w.result?.summary) process.stdout.write(`\n${w.result.summary}\n`)
      if (w.result?.handoff?.excerpt) process.stdout.write(`\n--- HANDOFF excerpt ---\n${w.result.handoff.excerpt}\n`)
    }
    return
  }

  if (cmd === 'show') {
    if (!rest[0]) throw new Error('show needs <worker-id> [what]')
    const what = rest[1] || 'handoff'
    await ensureDaemon(home)
    const w = await requestDaemon(home, 'result', { id: rest[0] })
    const file = showFilePath(home, rest[0], what, w.result)
    process.stdout.write(fs.readFileSync(file, 'utf8'))
    return
  }

  if (cmd === 'stop') {
    if (!rest[0]) throw new Error('stop needs <worker-id>')
    await ensureDaemon(home)
    const w = await requestDaemon(home, 'stop', { id: rest[0], force: Boolean(flags.force) }, 20000)
    if (flags.json) printJson(w)
    else process.stdout.write(printWorkerBrief(w))
    return
  }

  if (cmd === 'resume') {
    if (!rest[0]) throw new Error('resume needs <worker-id>')
    await ensureDaemon(home)
    const w = await requestDaemon(home, 'resume', { id: rest[0] })
    if (flags.json) printJson(w)
    else process.stdout.write(printWorkerBrief(w))
    return
  }

  if (cmd === 'config') {
    const sub = rest[0] || 'show'
    if (sub === 'show') {
      const cfg = loadConfig(home)
      if (flags.json) printJson(cfg)
      else process.stdout.write(JSON.stringify(cfg, null, 2) + '\n')
      return
    }
    if (sub === 'get') {
      let cur = loadConfig(home)
      const key = rest[1]
      if (!key) { printJson(cur); return }
      for (const k of key.split('.')) cur = cur?.[k]
      if (cur === undefined) throw new Error(`unknown config key: ${key}`)
      if (flags.json) printJson(cur)
      else process.stdout.write(typeof cur === 'string' ? cur + '\n' : JSON.stringify(cur) + '\n')
      return
    }
    if (sub === 'set') {
      const key = rest[1]
      if (!key || rest.length < 3) throw new Error('config set needs <dotted.key> <value>')
      const cfg = loadConfig(home)
      const value = parseConfigValue(rest[2])
      const saved = saveConfig(setConfigPath(cfg, key, value), home)
      let part = saved
      for (const k of key.split('.')) part = part?.[k]
      process.stdout.write(`set ${key} = ${JSON.stringify(part)}\n`)
      return
    }
    if (sub === 'path') { process.stdout.write(configPath(home) + '\n'); return }
    throw new Error('config subcommands: show | get | set | path')
  }

  if (cmd === 'daemon') {
    const sub = rest[0] || 'status'
    if (sub === 'run') {
      const daemon = new Daemon({ home })
      await daemon.start()
      const stop = () => { void daemon.close().finally(() => process.exit(0)) }
      process.on('SIGINT', stop)
      process.on('SIGTERM', stop)
      return
    }
    if (sub === 'status') {
      try {
        const st = await daemonPing(home)
        if (flags.json) printJson(st)
        else process.stdout.write(JSON.stringify(st, null, 2) + '\n')
      } catch {
        if (flags.json) printJson({ running: false })
        else process.stdout.write('daemon not running\n')
      }
      return
    }
    if (sub === 'stop') {
      try {
        const res = await requestDaemon(home, 'shutdown', {}, 3000)
        if (flags.json) printJson(res)
        else process.stdout.write('daemon stopping\n')
      } catch (err) {
        if (flags.json) printJson({ running: false, message: err.message })
        else process.stdout.write('daemon not running\n')
      }
      return
    }
    if (sub === 'logs') {
      const file = path.join(home, 'daemon.log')
      if (fs.existsSync(file)) process.stdout.write(fs.readFileSync(file, 'utf8'))
      else process.stdout.write('(no daemon log yet)\n')
      return
    }
    throw new Error('daemon subcommands: run | status | stop | logs')
  }

  throw new Error(`unknown command: ${cmd}\n\n${HELP}`)
}
