import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import {
  loadConfig, normalizeConfig, getHome, deepMerge, DEFAULT_CONFIG,
} from './config.mjs'
import { WorkerStore, publicWorker } from './store.mjs'
import { WorkerRunner } from './worker-runner.mjs'
import { ipcPath } from './ipc.mjs'
import { atomicWriteJson, excerpt, newWorkerId, nowIso, redactSecrets } from './util.mjs'

const ACTIVE_STATES = new Set(['starting', 'running', 'handoff_requested'])
const PAUSED_STATES = new Set(['paused_quota', 'paused_rate_limit'])
const HOLD_STATES = new Set(['awaiting_continuation'])
// A session that has not reached its minimum assistant-message count still occupies a concurrency slot.
const OCCUPYING_STATES = new Set([...ACTIVE_STATES, ...HOLD_STATES])
const SESSION_OPEN_STATES = new Set(['queued', 'starting', 'running', 'handoff_requested', 'awaiting_continuation', 'paused_quota', 'paused_rate_limit'])
const WAIT_STATES = new Set(['awaiting_continuation', 'awaiting_supervisor', 'failed', 'stopped', 'paused_quota', 'paused_rate_limit'])

export function isWaitState(state) {
  return WAIT_STATES.has(state)
}

function normCwd(cwd) {
  const p = path.resolve(cwd)
  return process.platform === 'win32' ? p.toLowerCase() : p
}

function laneOf(worker) {
  return worker.lane || 'default'
}

function defaultTitle(prompt) {
  const line = String(prompt).split(/\r?\n/).map((x) => x.trim()).find(Boolean) || 'worker task'
  return excerpt(line.replace(/^#+\s*/, ''), 80)
}

function normalizeOutcomeError(err) {
  return redactSecrets(err && err.message ? err.message : String(err)).slice(0, 1000)
}

export class Daemon {
  constructor({ home = getHome(), logger } = {}) {
    this.home = home
    this.externalLogger = logger
    this.startedAt = nowIso()
    this.store = new WorkerStore(home)
    this.workers = new Map()
    this.runners = new Map()
    this.timers = new Map()
    this.server = null
  }

  log(line) {
    const text = `${nowIso()} ${redactSecrets(String(line))}`
    try { fs.appendFileSync(path.join(this.home, 'daemon.log'), text + '\n', 'utf8') } catch {}
    if (this.externalLogger) { try { this.externalLogger(text) } catch {} }
  }

  reloadConfig() {
    return loadConfig(this.home)
  }

  logsDir() {
    return path.join(this.home, 'logs')
  }

  /** Load persisted workers and reconcile interrupted/queued/paused states. */
  recover() {
    for (const meta of this.store.loadAll()) {
      const worker = { ...meta }
      const metaMetrics = meta.metrics || {}
      worker.metrics = { historyItems: 0, inputTokens: 0, outputTokens: 0, apiCalls: 0, assistantMessages: 0, agentMessages: 0, turnsStarted: 0, resumedCount: 0, ...metaMetrics }
      // Backward compatibility with v0.6.0 records, where assistantMessages counted visible agentMessage only.
      if (metaMetrics.agentMessages === undefined) worker.metrics.agentMessages = Number(metaMetrics.assistantMessages || 0)
      worker.metrics.assistantMessages = Math.max(Number(worker.metrics.assistantMessages || 0), Number(worker.metrics.apiCalls || 0))
      worker.pendingResume = Boolean(meta.pendingResume)
      this.workers.set(worker.id, worker)
      if (ACTIVE_STATES.has(worker.state)) {
        worker.state = 'failed'
        worker.lastError = 'daemon restarted while this worker was active; threadId is preserved for reference. Dispatch a new worker if needed.'
        worker.updatedAt = nowIso()
        this.store.save(worker)
      } else if (PAUSED_STATES.has(worker.state)) {
        this.armPauseTimer(worker)
      }
    }
  }

  armPauseTimer(worker) {
    const old = this.timers.get(worker.id)
    if (old) clearTimeout(old)
    this.timers.delete(worker.id)
    const at = Date.parse(worker.pausedUntil || '')
    if (!Number.isFinite(at)) return
    const delay = Math.max(1000, at - Date.now() + 500)
    const timer = setTimeout(() => { void this.onPauseTimer(worker.id) }, delay)
    if (typeof timer.unref === 'function') timer.unref()
    this.timers.set(worker.id, timer)
  }

  async onPauseTimer(id) {
    this.timers.delete(id)
    const worker = this.workers.get(id)
    if (!worker || !PAUSED_STATES.has(worker.state)) return
    const cfg = this.reloadConfig()
    if (!cfg.quotaPause.enabled || !cfg.quotaPause.autoResume) return
    worker.state = 'queued'
    worker.pendingResume = true
    worker.updatedAt = nowIso()
    this.store.save(worker)
    this.log(`quota pause ended; queued worker ${id} to resume same thread ${worker.threadId || '-'}`)
    this.schedule()
  }

  limitFor(cfg, worker) {
    const c = cfg.concurrency
    const laneId = laneOf(worker)
    const laneCfg = cfg.lanes?.[laneId]
    if (laneCfg && laneCfg.concurrency !== undefined) return { scope: 'lane', key: laneId, limit: laneCfg.concurrency }
    if (Object.hasOwn(c.providers || {}, worker.provider)) return { scope: 'provider', key: worker.provider, limit: c.providers[worker.provider] }
    if (Object.hasOwn(c.models || {}, worker.model)) return { scope: 'model', key: worker.model, limit: c.models[worker.model] }
    return { scope: 'lane', key: laneId, limit: c.default }
  }

  canStart(worker, cfg) {
    const active = [...this.workers.values()].filter((w) => OCCUPYING_STATES.has(w.state))
    const laneId = laneOf(worker)
    const now = Date.now()
    // A lane whose account/key is quota-exhausted must stay closed for NEW work until reset
    // (or until the paused worker is manually resumed / stopped). Other lanes are unaffected.
    const laneBlocked = [...this.workers.values()].some((w) => {
      if (laneOf(w) !== laneId || !PAUSED_STATES.has(w.state)) return false
      const at = Date.parse(w.pausedUntil || '')
      return Number.isFinite(at) ? at > now : true
    })
    if (laneBlocked) return false
    const activeInLane = active.filter((w) => laneOf(w) === laneId)
    const l = this.limitFor(cfg, worker)
    let inScope
    if (l.scope === 'provider') inScope = activeInLane.filter((w) => w.provider === worker.provider)
    else if (l.scope === 'model') inScope = activeInLane.filter((w) => w.model === worker.model)
    else inScope = activeInLane
    if (inScope.length >= l.limit) return false
    if (!cfg.concurrency.sameWorkspaceParallel) {
      const dir = normCwd(worker.cwd)
      if (active.some((w) => normCwd(w.cwd) === dir && w.id !== worker.id)) return false
    }
    return true
  }

  schedule() {
    const cfg = this.reloadConfig()
    const queued = [...this.workers.values()].filter((w) => w.state === 'queued').sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
    for (const worker of queued) {
      if (!this.canStart(worker, cfg)) continue
      worker.state = 'starting'
      worker.updatedAt = nowIso()
      this.store.save(worker)
      this.log(`starting worker ${worker.id} (provider=${worker.provider} model=${worker.model})`)
      void this.launch(worker)
    }
  }

  async launch(worker, options = {}) {
    if (this.runners.has(worker.id)) return
    try {
      const cfg = normalizeConfig(worker.settings || this.reloadConfig())
      const runner = new WorkerRunner({ worker, cfg, store: this.store, log: (line) => this.log(`[${worker.id}] ${line}`), initialContinuation: options.initialContinuation ?? null })
      this.runners.set(worker.id, runner)
      const outcome = await runner.run()
      this.applyOutcome(worker, outcome, cfg)
    } catch (err) {
      worker.state = 'failed'
      worker.lastError = normalizeOutcomeError(err)
      worker.updatedAt = nowIso()
      this.store.save(worker)
      this.log(`worker ${worker.id} crashed: ${worker.lastError}`)
    } finally {
      this.runners.delete(worker.id)
      this.schedule()
    }
  }

  applyOutcome(worker, outcome, cfg) {
    worker.state = outcome.state
    worker.updatedAt = nowIso()
    worker.stopRequested = false
    if (PAUSED_STATES.has(outcome.state)) {
      worker.pausedUntil = outcome.pause.resumeAt
      worker.pauseInfo = { ...outcome.pause }
      worker.pendingResume = false
      worker.lastError = outcome.pause.message
      this.store.save(worker)
      this.log(`worker ${worker.id} paused (${outcome.state}) until ${worker.pausedUntil}`)
      if (cfg.quotaPause.enabled && cfg.quotaPause.autoResume) this.armPauseTimer(worker)
    } else if (outcome.state === 'awaiting_continuation') {
      worker.trigger = outcome.trigger || worker.trigger || null
      worker.outcomeStatus = outcome.outcomeStatus || worker.outcomeStatus || null
      worker.pendingResume = false
      worker.pausedUntil = null
      worker.pauseInfo = null
      this.store.save(worker)
      this.log(`worker ${worker.id} awaiting next task (assistantMessages=${worker.metrics?.assistantMessages || 0}/${cfg.session.minAssistantMessages} min); session holds its concurrency slot`)
    } else if (outcome.state === 'awaiting_supervisor') {
      worker.trigger = outcome.trigger || null
      worker.outcomeStatus = outcome.outcomeStatus || null
      worker.pendingResume = false
      worker.pausedUntil = null
      worker.pauseInfo = null
      this.store.save(worker)
      this.log(`worker ${worker.id} awaiting supervisor (trigger=${worker.trigger})`)
    } else if (outcome.state === 'failed') {
      worker.lastError = outcome.error || worker.lastError || 'worker failed'
      worker.pendingResume = false
      this.store.save(worker)
      this.log(`worker ${worker.id} failed: ${worker.lastError}`)
    } else if (outcome.state === 'stopped') {
      worker.pendingResume = false
      worker.pausedUntil = null
      this.store.save(worker)
      this.log(`worker ${worker.id} stopped`)
    } else {
      this.store.save(worker)
    }
  }

  summary(worker) {
    const out = publicWorker(worker)
    const sessionCfg = worker.settings?.session || DEFAULT_CONFIG.session
    const assistantMessages = Number(worker.metrics?.assistantMessages || 0)
    const userTurns = Number(worker.metrics?.turnsStarted || 0)
    const calls = Number(worker.metrics?.apiCalls || 0)
    const minAssistantMessages = Number(sessionCfg.minAssistantMessages ?? 15)
    const maxAssistantMessages = Number(sessionCfg.maxAssistantMessages ?? 80)
    const minUserTurns = Number(sessionCfg.minUserTurns ?? 2)
    const maxAssistantCalls = Number(sessionCfg.maxAssistantCalls ?? 95)
    const qualified = assistantMessages >= minAssistantMessages && userTurns >= minUserTurns
    const atMaximum = assistantMessages >= maxAssistantMessages || calls >= maxAssistantCalls
    out.session = {
      assistantMessages,
      agentMessages: Number(worker.metrics?.agentMessages || 0),
      userTurns,
      calls,
      minAssistantMessages,
      maxAssistantMessages,
      minUserTurns,
      maxAssistantCalls,
      qualified,
      belowMinimum: !qualified,
      atMaximum,
      open: SESSION_OPEN_STATES.has(worker.state),
    }
    return out
  }

  getWorker(id) {
    const w = this.workers.get(id)
    if (!w) { const e = new Error(`worker not found: ${id}`); e.code = 'not_found'; throw e }
    return w
  }

  async startWorker(params = {}) {
    const cwd = path.resolve(String(params.cwd || ''))
    let st
    try { st = fs.statSync(cwd) } catch { throw new Error(`cwd does not exist: ${cwd}`) }
    if (!st.isDirectory()) throw new Error(`cwd is not a directory: ${cwd}`)
    const prompt = String(params.prompt ?? '')
    if (!prompt.trim()) throw new Error('prompt must not be empty')

    const base = this.reloadConfig()
    const cfgObj = structuredClone(base)
    const overrides = params.overrides && typeof params.overrides === 'object' ? params.overrides : {}
    const laneId = params.lane ? String(params.lane) : 'default'
    const laneDef = cfgObj.lanes?.[laneId]
    if (params.lane && !laneDef) throw new Error(`unknown lane: ${laneId}`)
    if (params.lane && (overrides.provider !== undefined || overrides.model !== undefined)) {
      throw new Error('lane already fixes provider/model; do not also pass --provider/--model')
    }
    const allowed = ['provider', 'model', 'softItems', 'hardItems', 'softInputTokens', 'hardInputTokens', 'maxTurnMinutes', 'sandbox', 'fallbackHandoff']
    for (const k of allowed) if (overrides[k] !== undefined) cfgObj.worker[k] = overrides[k]
    for (const k of ['minAssistantMessages', 'maxAssistantMessages', 'minUserTurns', 'maxAssistantCalls']) if (overrides[k] !== undefined) cfgObj.session[k] = overrides[k]
    if (laneDef) {
      cfgObj.worker.provider = laneDef.provider
      cfgObj.worker.model = laneDef.model
    }
    const cfg = normalizeConfig(cfgObj)

    const id = newWorkerId()
    const createdAt = nowIso()
    const worker = {
      id, createdAt, updatedAt: createdAt, state: 'queued',
      title: excerpt(String(params.title || defaultTitle(prompt)), 120),
      lane: laneId,
      cwd, provider: cfg.worker.provider, model: cfg.worker.model,
      threadId: null, pendingResume: false, pausedUntil: null, pauseInfo: null,
      trigger: null, outcomeStatus: null, lastError: null,
      stopRequested: false,
      segmentCount: 1,
      metrics: {
        historyItems: 0, inputTokens: 0, outputTokens: 0, apiCalls: 0, assistantMessages: 0, agentMessages: 0,
        turnsStarted: 0, resumedCount: 0, modelContextWindow: null,
        softItems: cfg.worker.softItems, hardItems: cfg.worker.hardItems,
        softInputTokens: cfg.worker.softInputTokens, hardInputTokens: cfg.worker.hardInputTokens,
      },
      settings: cfg,
      result: null,
    }
    this.store.savePrompt(id, prompt)
    this.store.saveSegmentPrompt(id, 1, prompt)
    this.store.artifactsDir(id)
    this.workers.set(id, worker)
    this.store.save(worker)
    this.log(`created worker ${id} (cwd=${cwd})`)
    this.schedule()
    return this.summary(worker)
  }

  listWorkers(params = {}) {
    const limit = Math.max(1, Math.min(500, Number(params.limit || 100)))
    return [...this.workers.values()]
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .slice(0, limit)
      .map((w) => this.summary(w))
  }

  counts() {
    const states = {}
    for (const w of this.workers.values()) states[w.state] = (states[w.state] || 0) + 1
    return states
  }

  async stopWorker(id, params = {}) {
    const worker = this.getWorker(id)
    const cfg = normalizeConfig(worker.settings || this.reloadConfig())
    const count = Number(worker.metrics?.assistantMessages || 0)
    const userTurns = Number(worker.metrics?.turnsStarted || 0)
    const min = cfg.session.minAssistantMessages
    const minUserTurns = cfg.session.minUserTurns
    const protectedStates = new Set([...OCCUPYING_STATES, ...PAUSED_STATES])
    if (!params.force && protectedStates.has(worker.state) && (count < min || userTurns < minUserTurns)) {
      const err = new Error(`session ${id} is below qualification minimum (assistantMessages=${count}/${min}, userTurns=${userTurns}/${minUserTurns}); cannot be closed. Send the next task with: handoffctl continue ${id} --prompt-file <file>`)
      err.code = 'session_minimum_not_met'
      throw err
    }
    const timer = this.timers.get(id)
    if (timer) { clearTimeout(timer); this.timers.delete(id) }
    if (['queued', 'paused_quota', 'paused_rate_limit', 'starting', 'awaiting_continuation'].includes(worker.state) && !this.runners.has(id)) {
      worker.state = 'stopped'
      worker.pendingResume = false
      worker.updatedAt = nowIso()
      this.store.save(worker)
      this.schedule()
      return this.summary(worker)
    }
    const runner = this.runners.get(id)
    if (runner) {
      runner.requestStop()
      const deadline = Date.now() + 5000
      while (this.runners.has(id) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100))
    }
    return this.summary(this.getWorker(id))
  }

  async continueWorker(id, params = {}) {
    const worker = this.getWorker(id)
    const prompt = String(params.prompt ?? '')
    if (!prompt.trim()) throw new Error('prompt must not be empty')
    if (worker.state !== 'awaiting_continuation') {
      throw new Error(`worker ${id} is not waiting for a continuation (state=${worker.state})`)
    }
    const cfg = normalizeConfig(worker.settings || this.reloadConfig())
    const count = Number(worker.metrics.assistantMessages || 0)
    const calls = Number(worker.metrics.apiCalls || 0)
    if (count >= cfg.session.maxAssistantMessages || calls >= cfg.session.maxAssistantCalls) {
      throw new Error(`session ${id} reached its rotation limit (assistantMessages=${count}/${cfg.session.maxAssistantMessages}, calls=${calls}/${cfg.session.maxAssistantCalls}); start a new session instead`)
    }
    const nextSegment = Number(worker.segmentCount || 1) + 1
    worker.segmentCount = nextSegment
    worker.updatedAt = nowIso()
    worker.pendingResume = false
    worker.lastError = null
    this.store.saveSegmentPrompt(id, nextSegment, prompt)
    this.store.savePrompt(id, prompt)
    const runner = this.runners.get(id)
    if (runner && runner.hasContinuationWaiter()) {
      worker.state = 'starting'
      this.store.save(worker)
      runner.submitContinuation(prompt)
      this.log(`continuing session ${id} on thread ${worker.threadId || '-'} (segment ${nextSegment}, assistantMessages=${count}/${cfg.session.minAssistantMessages} min)`)
      return this.summary(worker)
    }
    if (runner) {
      const deadline = Date.now() + 2000
      while (this.runners.get(id) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20))
      if (this.runners.get(id)) throw new Error(`session ${id} runner is busy and not accepting a continuation`)
    }
    worker.state = 'starting'
    this.store.save(worker)
    this.log(`rehydrating session ${id} on thread ${worker.threadId || '-'} for segment ${nextSegment}`)
    void this.launch(worker, { initialContinuation: prompt })
    return this.summary(worker)
  }

  async resumeWorker(id) {
    const worker = this.getWorker(id)
    if (!PAUSED_STATES.has(worker.state)) throw new Error(`worker ${id} is not paused (state=${worker.state})`)
    const timer = this.timers.get(id)
    if (timer) { clearTimeout(timer); this.timers.delete(id) }
    worker.state = 'queued'
    worker.pendingResume = true
    worker.updatedAt = nowIso()
    this.store.save(worker)
    this.log(`manual resume requested for worker ${id}`)
    this.schedule()
    return this.summary(worker)
  }

  async handleRequest(action, params = {}) {
    switch (action) {
      case 'ping':
      case 'daemon.status':
        return { pid: process.pid, startedAt: this.startedAt, home: this.home, counts: this.counts(), workers: this.workers.size }
      case 'start':
        return this.startWorker(params)
      case 'list':
        return this.listWorkers(params)
      case 'get': {
        const w = this.getWorker(String(params.id || ''))
        return this.summary(w)
      }
      case 'result': {
        const w = this.getWorker(String(params.id || ''))
        return { ...this.summary(w), result: w.result || this.store.loadResult(w.id) }
      }
      case 'stop':
        return this.stopWorker(String(params.id || ''), params)
      case 'continue':
        return this.continueWorker(String(params.id || ''), params)
      case 'resume':
        return this.resumeWorker(String(params.id || ''))
      case 'shutdown':
        setTimeout(() => { void this.close().finally(() => process.exit(0)) }, 50)
        return { stopping: true, pid: process.pid }
      default:
        throw new Error(`unknown daemon action: ${action}`)
    }
  }

  async listen() {
    const file = ipcPath(this.home)
    if (process.platform !== 'win32') {
      try { fs.rmSync(file, { force: true }) } catch {}
    }
    this.server = net.createServer((socket) => {
      let buf = ''
      socket.setEncoding('utf8')
      socket.on('data', (chunk) => {
        buf += chunk
        for (;;) {
          const nl = buf.indexOf('\n')
          if (nl === -1) break
          const line = buf.slice(0, nl).trim()
          buf = buf.slice(nl + 1)
          if (!line) continue
          void (async () => {
            let request
            try {
              request = JSON.parse(line)
              const result = await this.handleRequest(request.action, request.params || {})
              socket.write(JSON.stringify({ id: request.id, ok: true, result }) + '\n')
            } catch (err) {
              const message = normalizeOutcomeError(err)
              socket.write(JSON.stringify({ id: request?.id, ok: false, error: { message, code: err?.code || 'error' } }) + '\n')
            }
          })()
        }
      })
      socket.on('error', () => {})
    })
    await new Promise((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(file, () => resolve())
    })
    fs.mkdirSync(this.logsDir(), { recursive: true })
    atomicWriteJson(path.join(this.home, 'daemon.json'), { pid: process.pid, startedAt: this.startedAt, ipc: file })
    this.log(`daemon listening pid=${process.pid}`)
  }

  async start() {
    fs.mkdirSync(this.home, { recursive: true })
    await this.listen()
    this.recover()
    this.schedule()
  }

  async close() {
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    for (const runner of this.runners.values()) {
      try {
        if (runner.hasContinuationWaiter()) runner.detach()
        else { runner.requestStop(); runner.forceKill() }
      } catch {}
    }
    const deadline = Date.now() + 2000
    while (this.runners.size > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    await new Promise((resolve) => {
      if (!this.server) return resolve()
      this.server.close(() => resolve())
      setTimeout(resolve, 1000)
    })
  }
}
