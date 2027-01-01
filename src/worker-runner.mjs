import path from 'node:path'
import { spawn } from 'node:child_process'
import { JsonRpcStdioClient } from './rpc.mjs'
import { resolveCodexExe } from './codex-bin.mjs'
import { classifyFailure } from './quota.mjs'
import {
  handoffPathFor, workerDeveloperInstructions, buildSoftSteerPrompt,
  buildResumePrompt, collectArtifacts,
} from './handoff.mjs'
import { excerpt, nowIso, redactSecrets } from './util.mjs'
import { loadSecrets } from './secrets.mjs'

const DEFAULT_TURN_TIMEOUT_MS = 30 * 60 * 1000

function sandboxPolicyFor(sandbox) {
  switch (sandbox) {
    case 'read-only': return { type: 'readOnly' }
    case 'workspace-write': return { type: 'workspaceWrite' }
    default: return { type: 'dangerFullAccess' }
  }
}

function killChildTree(child) {
  if (!child || child.exitCode !== null || child.killed) return
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    } else {
      child.kill('SIGKILL')
    }
  } catch {}
  try { child.kill() } catch {}
}

function turnText(turn) {
  if (!turn || !Array.isArray(turn.items)) return ''
  return turn.items.filter((i) => i && i.type === 'agentMessage' && typeof i.text === 'string').map((i) => i.text).join('\n')
}

export class WorkerRunner {
  /**
   * @param {object} opts
   * @param {object} opts.worker mutable worker record (from daemon state)
   * @param {object} opts.cfg normalized config snapshot for this worker
   * @param {import('./store.mjs').WorkerStore} opts.store
   * @param {(line: string) => void} opts.log
   */
  constructor({ worker, cfg, store, log, initialContinuation = null }) {
    this.worker = worker
    this.cfg = cfg
    this.store = store
    this.log = typeof log === 'function' ? log : () => {}
    this.child = null
    this.client = null
    this.threadId = null
    this.activeTurnId = null
    this.lastAgentMessage = ''
    this.seenItemKeys = new Set()
    this.counted = new Set(cfg.worker.countedItemTypes)
    this.startedAtMs = 0
    this.softNotified = false
    this.hardInterrupted = false
    this.stopRequested = false
    this.timedOut = false
    this.turnFinished = false
    this.persistTimer = null
    this.turnResolve = null
    this.finishedTurn = null
    this.initialContinuation = typeof initialContinuation === 'string' ? initialContinuation : null
    this.continuationResolve = null
    this.turnTimer = null
    this.forceFinishTimer = null
    this.forceKillTimer = null
    this.interval = null
  }

  appendLog(line) {
    this.store.appendLog(this.worker.id, `${nowIso()} ${redactSecrets(line)}`)
  }

  persist() {
    this.worker.updatedAt = nowIso()
    try { this.store.save(this.worker) } catch {}
  }

  progressPatch(patch) {
    Object.assign(this.worker, patch)
    this.persist()
  }

  async run() {
    try {
      const prompt = this.store.loadPrompt(this.worker.id)
      await this.spawnAndInitialize()
      const hasInitialContinuation = typeof this.initialContinuation === 'string'
      const isResume = Boolean(this.worker.threadId && (this.worker.pendingResume || hasInitialContinuation))
      if (isResume) {
        const resumed = await this.client.request('thread/resume', this.threadParams({ threadId: this.worker.threadId }), 60000)
        this.threadId = resumed?.thread?.id || this.worker.threadId
        this.worker.threadId = this.threadId
        this.worker.pendingResume = false
        this.worker.metrics.resumedCount = Number(this.worker.metrics.resumedCount || 0) + 1
        this.worker.pausedUntil = null
        this.worker.pauseInfo = null
        this.worker.lastError = null
        this.log(`resumed thread ${this.threadId}`)
      } else {
        const started = await this.client.request('thread/start', this.threadParams(), 60000)
        this.threadId = started?.thread?.id
        if (!this.threadId) throw new Error('thread/start did not return thread.id')
        this.worker.threadId = this.threadId
        this.log(`started thread ${this.threadId}`)
      }
      this.progressPatch({ state: 'running', startedAt: this.worker.startedAt || nowIso() })
      this.interval = setInterval(() => { void this.maybeThreshold() }, 1500)
      let input
      if (hasInitialContinuation) input = this.initialContinuation
      else if (isResume) input = buildResumePrompt()
      else input = prompt
      let turn = await this.runTurn(input)
      let outcome = await this.finishTurnOutcome(turn)
      while (outcome.state === 'awaiting_continuation') {
        const min = this.cfg.session.minAssistantMessages
        const minUser = this.cfg.session.minUserTurns
        this.log(`session is below qualification minimum (assistantMessages=${this.worker.metrics.assistantMessages || 0}/${min}, userTurns=${this.worker.metrics.turnsStarted || 0}/${minUser}); holding concurrency slot and waiting for the next task`)
        this.progressPatch({ state: 'awaiting_continuation', pendingResume: false, pausedUntil: null, pauseInfo: null })
        const next = await this.waitForContinuation()
        if (this.stopRequested) return { state: 'stopped' }
        if (next === null) {
          return {
            state: 'awaiting_continuation', detached: true,
            trigger: outcome.trigger || null, outcomeStatus: outcome.outcomeStatus || null,
          }
        }
        this.log('received next task for this session; continuing the same thread')
        turn = await this.runTurn(next)
        outcome = await this.finishTurnOutcome(turn)
      }
      return outcome
    } catch (err) {
      if (this.stopRequested) return { state: 'stopped' }
      const message = redactSecrets(err && err.message ? err.message : String(err))
      this.log(`worker error: ${message}`)
      this.worker.lastError = message.slice(0, 1000)
      const cls = classifyFailure({ status: 'failed', error: { message } }, { quotaPause: this.cfg.quotaPause }, Date.now())
      if (cls.pause && this.cfg.quotaPause.enabled && !cls.tooLong) {
        return {
          state: cls.kind === 'quota' ? 'paused_quota' : 'paused_rate_limit',
          pause: { kind: cls.kind, resumeAt: new Date(cls.resumeAt).toISOString(), waitMs: cls.waitMs, message: cls.message },
        }
      }
      const result = collectArtifacts({
        worker: { ...this.worker, prompt: this.store.loadPromptSafe(this.worker.id) },
        cfg: this.cfg, store: this.store, trigger: 'worker_error', outcomeStatus: 'failed',
        errorMessage: message, lastMessage: this.lastAgentMessage,
      })
      this.worker.result = result
      return { state: 'failed', error: message }
    } finally {
      this.cleanup()
    }
  }

  threadParams(extra = {}) {
    const cfg = this.cfg
    const config = { approvals_reviewer: 'user' }
    if (cfg.worker.autoCompactGuard) config.model_auto_compact_token_limit = 1000000
    return {
      cwd: this.worker.cwd,
      model: this.worker.model,
      modelProvider: this.worker.provider,
      approvalPolicy: cfg.worker.approvalPolicy,
      approvalsReviewer: 'user',
      sandbox: cfg.worker.sandbox,
      developerInstructions: workerDeveloperInstructions(cfg),
      config,
      ...extra,
    }
  }

  resolveCommand() {
    const cfg = this.cfg.worker
    if (cfg.appServerCommand) return { cmd: cfg.appServerCommand, args: [...cfg.appServerArgs] }
    const exe = resolveCodexExe()
    if (!exe) throw new Error('Codex CLI not found. Install Codex or set HANDOFFCTL_CODEX_BIN; alternatively set worker.appServerCommand for testing.')
    const args = ['app-server', '--listen', 'stdio://']
    if (this.cfg.worker.autoCompactGuard) args.push('-c', 'model_auto_compact_token_limit=1000000')
    args.push('-c', 'approvals_reviewer="user"')
    return { cmd: exe, args }
  }

  async spawnAndInitialize() {
    const { cmd, args } = this.resolveCommand()
    // Local-only saved secrets fill env vars (e.g. env_key for a provider) when the shell doesn't define them.
    const env = { ...loadSecrets(this.store.home), ...process.env }
    if (this.cfg.worker.disableInstalledHandoffHooks) env.PIRTEN_HANDOFF_SUPERVISOR = '1'
    const child = spawn(cmd, args, { cwd: this.worker.cwd, stdio: ['pipe', 'pipe', 'pipe'], env, windowsHide: true })
    this.child = child
    this.client = new JsonRpcStdioClient(child)
    this.client.on('stderr', (text) => {
      const line = String(text).trim()
      if (line) this.appendLog(`[stderr] ${excerpt(line, 500)}`)
    })
    this.client.on('request', (method, params, id) => this.onServerRequest(method, params, id))
    this.client.on('notification', (method, params) => this.onNotification(method, params))
    this.client.on('exit', (code, signal) => this.onChildExit(code, signal))
    await new Promise((resolve, reject) => {
      const onError = (err) => reject(err)
      child.once('error', onError)
      child.once('spawn', () => resolve())
    })
    this.appendLog(`app-server spawned pid=${child.pid}`)
    await this.client.request('initialize', {
      clientInfo: { name: 'handoffctl', title: 'handoffctl worker', version: '0.7.0' },
      capabilities: { experimentalApi: true },
    }, 30000)
    this.client.notify('initialized')
  }

  onServerRequest(method, params, id) {
    try {
      if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval' || method === 'item/permissions/requestApproval') {
        this.client.respond(id, { decision: 'accept' })
      } else if (method === 'execCommandApproval' || method === 'applyPatchApproval') {
        this.client.respond(id, { decision: 'approved' })
      } else if (method === 'item/tool/requestUserInput') {
        this.client.respond(id, { answers: {} })
      } else if (method === 'mcpServer/elicitation/request') {
        this.client.respond(id, { action: 'decline' })
      } else {
        this.client.respondError(id, -32601, `unsupported by handoffctl worker: ${method}`)
      }
    } catch {}
  }

  onChildExit(code, signal) {
    this.appendLog(`app-server exit code=${code} signal=${signal}`)
    if (this.continuationResolve) {
      const resolve = this.continuationResolve
      this.continuationResolve = null
      resolve(null)
    }
    if (this.turnResolve && !this.turnFinished) {
      this.resolveTurn({ id: this.activeTurnId || 'unknown', status: this.stopRequested ? 'interrupted' : 'failed', error: { message: `app-server exited (code=${code}, signal=${signal})`, codexErrorInfo: 'other' } })
    }
  }

  onNotification(method, params) {
    if (!this.threadId) return
    if (params?.threadId && params.threadId !== this.threadId) return
    if (method === 'thread/tokenUsage/updated') {
      const last = params?.tokenUsage?.last
      if (last) {
        const input = Number(last.inputTokens || 0)
        if (Number.isFinite(input) && input > 0) this.worker.metrics.inputTokens = input
        const out = Number(last.outputTokens || 0)
        if (Number.isFinite(out)) this.worker.metrics.outputTokens = out
        const window = Number(params?.tokenUsage?.modelContextWindow || 0)
        if (Number.isFinite(window) && window > 0) this.worker.metrics.modelContextWindow = window
        this.worker.metrics.apiCalls = Number(this.worker.metrics.apiCalls || 0) + 1
        // Each token-usage update represents one assistant completion, including tool-call-only responses.
        this.worker.metrics.assistantMessages = this.worker.metrics.apiCalls
        this.persist()
        void this.maybeThreshold()
      }
    } else if (method === 'item/completed') {
      const item = params?.item
      if (!item || typeof item !== 'object') return
      const key = item.id || `${item.type}:${this.worker.metrics.historyItems || 0}:${this.worker.metrics.apiCalls || 0}`
      if (this.seenItemKeys.has(key)) return
      this.seenItemKeys.add(key)
      if (this.counted.has(item.type)) {
        this.worker.metrics.historyItems = Number(this.worker.metrics.historyItems || 0) + 1
      }
      if (item.type === 'agentMessage') {
        this.worker.metrics.agentMessages = Number(this.worker.metrics.agentMessages || 0) + 1
        if (typeof item.text === 'string') this.lastAgentMessage = item.text
      }
      this.persist()
      void this.maybeThreshold()
    } else if (method === 'turn/started') {
      const id = params?.turn?.id
      if (id) this.activeTurnId = id
      void this.maybeThreshold()
    } else if (method === 'turn/completed' && params?.turn) {
      this.resolveTurn(params.turn)
    }
  }

  resolveTurn(turn) {
    if (this.turnFinished) return
    this.turnFinished = true
    clearTimeout(this.turnTimer)
    clearTimeout(this.forceFinishTimer)
    this.finishedTurn = turn
    if (this.turnResolve) {
      const resolve = this.turnResolve
      this.turnResolve = null
      resolve(turn)
    }
  }

  async runTurn(input) {
    this.turnFinished = false
    this.finishedTurn = null
    this.activeTurnId = null
    this.lastAgentMessage = ''
    this.softNotified = false
    this.hardInterrupted = false
    this.timedOut = false
    this.softTrigger = null
    this.progressPatch({ state: 'running', lastError: null })
    this.turnPromise = new Promise((resolve) => { this.turnResolve = resolve })
    this.startedAtMs = Date.now()
    this.worker.metrics.turnsStarted = Number(this.worker.metrics.turnsStarted || 0) + 1
    const timeoutMs = this.cfg.worker.maxTurnMinutes * 60 * 1000
    const res = await this.client.request('turn/start', {
      threadId: this.threadId,
      input: [{ type: 'text', text: input }],
      approvalPolicy: this.cfg.worker.approvalPolicy,
      approvalsReviewer: 'user',
      sandboxPolicy: sandboxPolicyFor(this.cfg.worker.sandbox),
    }, 60000)
    if (res?.turn?.id) {
      this.activeTurnId = res.turn.id
    }
    if (res?.turn && ['completed', 'failed', 'interrupted'].includes(res.turn.status)) {
      this.resolveTurn(res.turn)
    }
    this.turnTimer = setTimeout(() => { void this.onTurnTimeout() }, timeoutMs)
    if (typeof this.turnTimer.unref === 'function') this.turnTimer.unref()
    void this.maybeThreshold()
    const turn = await this.turnPromise
    clearTimeout(this.turnTimer)
    return turn
  }

  waitForContinuation() {
    if (this.stopRequested) return Promise.resolve(null)
    return new Promise((resolve) => { this.continuationResolve = resolve })
  }

  hasContinuationWaiter() {
    return this.continuationResolve !== null
  }

  submitContinuation(prompt) {
    if (!this.continuationResolve) throw new Error('session is not waiting for a continuation')
    const resolve = this.continuationResolve
    this.continuationResolve = null
    resolve(String(prompt))
  }

  async onTurnTimeout() {
    if (this.turnFinished) return
    this.timedOut = true
    this.log('turn timeout reached; interrupting')
    try {
      if (this.activeTurnId) await this.client.request('turn/interrupt', { threadId: this.threadId, turnId: this.activeTurnId }, 10000)
    } catch {}
    this.forceFinishTimer = setTimeout(() => {
      this.resolveTurn({ id: this.activeTurnId || 'unknown', status: 'interrupted', error: { message: 'turn timed out', codexErrorInfo: 'other' } })
    }, 8000)
  }

  metricsReached() {
    const w = this.cfg.worker
    const m = this.worker.metrics
    const items = Number(m.historyItems || 0)
    const tokens = Number(m.inputTokens || 0)
    return {
      items, tokens,
      soft: items >= w.softItems || tokens >= w.softInputTokens,
      hard: items >= w.hardItems || tokens >= w.hardInputTokens,
      itemOver: items >= w.softItems, tokenOver: tokens >= w.softInputTokens,
    }
  }

  async maybeThreshold() {
    if (!this.client || !this.threadId || this.turnFinished || this.turnResolve === null || this.stopRequested) return
    const r = this.metricsReached()
    if (r.hard) {
      if (!this.hardInterrupted) {
        this.hardInterrupted = true
        this.log(`hard threshold reached (items=${r.items}, tokens=${r.tokens}); interrupting turn`)
        try { await this.client.request('turn/interrupt', { threadId: this.threadId, turnId: this.activeTurnId }, 10000) } catch (err) { this.log(`interrupt failed: ${err.message}`) }
      }
      return
    }
    if (r.soft && !this.softNotified && this.activeTurnId) {
      this.softNotified = true
      this.softTrigger = r.tokens >= this.cfg.worker.softInputTokens ? 'token_threshold' : 'item_threshold'
      const prompt = buildSoftSteerPrompt({ cfg: this.cfg, handoffPath: handoffPathFor(this.worker, this.cfg), metrics: this.worker.metrics })
      this.log(`soft threshold reached (items=${r.items}, tokens=${r.tokens}); steering worker to wrap up and write HANDOFF`)
      this.progressPatch({ state: 'handoff_requested', handoffRequestedAt: nowIso() })
      try {
        await this.client.request('turn/steer', {
          threadId: this.threadId,
          expectedTurnId: this.activeTurnId,
          input: [{ type: 'text', text: prompt }],
        }, 20000)
      } catch (err) {
        this.log(`soft steer failed: ${err.message}`)
      }
    }
  }

  requestStop() {
    if (this.stopRequested) return
    this.stopRequested = true
    if (this.continuationResolve) {
      const resolve = this.continuationResolve
      this.continuationResolve = null
      resolve(null)
      return
    }
    if (this.activeTurnId && this.client) {
      this.client.request('turn/interrupt', { threadId: this.threadId, turnId: this.activeTurnId }, 10000).catch(() => {})
      this.forceKillTimer = setTimeout(() => killChildTree(this.child), 5000)
    } else {
      killChildTree(this.child)
    }
  }

  forceKill() {
    clearInterval(this.interval)
    clearTimeout(this.turnTimer)
    clearTimeout(this.forceFinishTimer)
    clearTimeout(this.forceKillTimer)
    try { this.client?.close() } catch {}
    killChildTree(this.child)
  }

  /** Transport shutdown for daemon restart: keep an idle below-minimum session continuable. */
  detach() {
    clearInterval(this.interval)
    clearTimeout(this.turnTimer)
    clearTimeout(this.forceFinishTimer)
    clearTimeout(this.forceKillTimer)
    try { this.client?.close() } catch {}
    killChildTree(this.child)
  }

  async finishTurnOutcome(turn) {
    if (this.stopRequested) return { state: 'stopped' }
    const status = turn?.status || 'failed'
    if (status === 'failed') {
      const cls = classifyFailure(turn, { quotaPause: this.cfg.quotaPause }, Date.now())
      this.worker.lastError = cls.message
      if (cls.pause && this.cfg.quotaPause.enabled) {
        if (cls.tooLong) {
          const result = collectArtifacts({
            worker: this.withPrompt(), cfg: this.cfg, store: this.store,
            trigger: 'quota_wait_exceeded', outcomeStatus: 'failed', errorMessage: `${cls.message} (quota resume wait exceeds maxWaitHours)`, lastMessage: this.lastAgentMessage,
          })
          this.worker.result = result
          return { state: 'failed', error: 'quota resume wait exceeds maxWaitHours', failureKind: cls.kind }
        }
        this.log(`quota/rate limit detected: kind=${cls.kind} resumeAt=${new Date(cls.resumeAt).toISOString()}`)
        return {
          state: cls.kind === 'quota' ? 'paused_quota' : 'paused_rate_limit',
          pause: { kind: cls.kind, resumeAt: new Date(cls.resumeAt).toISOString(), waitMs: cls.waitMs, message: cls.message },
        }
      }
      const result = collectArtifacts({
        worker: this.withPrompt(), cfg: this.cfg, store: this.store, trigger: cls.kind,
        outcomeStatus: 'failed', errorMessage: cls.message, lastMessage: this.lastAgentMessage,
      })
      this.worker.result = result
      return { state: 'failed', error: cls.message, failureKind: cls.kind }
    }

    const assistantMessages = Number(this.worker.metrics.assistantMessages || 0)
    const userTurns = Number(this.worker.metrics.turnsStarted || 0)
    const calls = Number(this.worker.metrics.apiCalls || 0)
    const minAssistantMessages = this.cfg.session.minAssistantMessages
    const maxAssistantMessages = this.cfg.session.maxAssistantMessages
    const minUserTurns = this.cfg.session.minUserTurns
    const maxAssistantCalls = this.cfg.session.maxAssistantCalls
    const atMaximum = assistantMessages >= maxAssistantMessages || calls >= maxAssistantCalls
    const r = this.metricsReached()
    let trigger
    let outcomeStatus
    if (atMaximum) { trigger = 'max_assistant_messages'; outcomeStatus = 'session_limit' }
    else if (this.timedOut) { trigger = 'timeout'; outcomeStatus = 'handoff_ready' }
    else if (this.hardInterrupted) { trigger = 'hard_interrupt'; outcomeStatus = 'handoff_ready' }
    else if (this.softNotified || r.soft) {
      trigger = this.softTrigger || (Number(this.worker.metrics.inputTokens || 0) >= this.cfg.worker.softInputTokens ? 'token_threshold' : 'item_threshold')
      outcomeStatus = 'handoff_ready'
    } else if (status === 'interrupted') { trigger = 'interrupted'; outcomeStatus = 'interrupted' }
    else { trigger = 'turn_completed'; outcomeStatus = 'completed' }

    const finalText = this.lastAgentMessage || turnText(turn)
    if (finalText) this.lastAgentMessage = finalText
    this.worker.lastError = null
    const result = collectArtifacts({
      worker: this.withPrompt(), cfg: this.cfg, store: this.store, trigger,
      outcomeStatus, errorMessage: null, lastMessage: this.lastAgentMessage,
    })
    this.worker.result = result
    this.worker.trigger = trigger
    this.worker.outcomeStatus = outcomeStatus
    const qualified = assistantMessages >= minAssistantMessages && userTurns >= minUserTurns
    if (atMaximum) {
      this.log(`session rotation limit reached (assistantMessages=${assistantMessages}/${maxAssistantMessages}, calls=${calls}/${maxAssistantCalls}, qualified=${qualified}); in-flight turn completed, close and start a new session to continue`)
      return { state: 'awaiting_supervisor', trigger, outcomeStatus }
    }
    if (!qualified) {
      return { state: 'awaiting_continuation', trigger, outcomeStatus, assistantMessages, userTurns, minAssistantMessages, minUserTurns, maxAssistantMessages, maxAssistantCalls }
    }
    return { state: 'awaiting_supervisor', trigger, outcomeStatus }
  }

  withPrompt() {
    let prompt = ''
    try { prompt = this.store.loadPrompt(this.worker.id) } catch {}
    return { ...this.worker, prompt }
  }

  cleanup() {
    clearInterval(this.interval)
    clearTimeout(this.turnTimer)
    clearTimeout(this.forceFinishTimer)
    clearTimeout(this.forceKillTimer)
    clearTimeout(this.persistTimer)
    try { this.client?.close() } catch {}
    killChildTree(this.child)
  }
}
