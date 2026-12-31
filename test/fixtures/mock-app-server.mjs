#!/usr/bin/env node
// Offline mock of the subset of Codex `app-server` used by handoffctl tests.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

let nextId = 1
const threads = new Map()
const turns = new Map()
const pendingTimers = new Set()
let initialized = false

const callsFile = path.join(process.cwd(), '.mock-calls.jsonl')
function record(obj) {
  try { fs.appendFileSync(callsFile, JSON.stringify(obj) + '\n') } catch {}
}
function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n')
}
function reply(id, result) { send({ jsonrpc: '2.0', id, result }) }
function notify(method, params) { send({ jsonrpc: '2.0', method, params }) }
function later(fn, ms) {
  const t = setTimeout(() => { pendingTimers.delete(t); fn() }, ms)
  pendingTimers.add(t)
  return t
}

function makeTurn(threadId, scenario) {
  const turnId = `mock-turn-${crypto.randomUUID().slice(0, 8)}`
  const state = { threadId, turnId, scenario, completed: false, steerHandled: false }
  turns.set(turnId, state)
  return state
}

function complete(state, status = 'completed', error = null) {
  if (state.completed) return
  state.completed = true
  notify('turn/completed', {
    threadId: state.threadId,
    turn: {
      id: state.turnId,
      status,
      ...(error ? { error } : {}),
    },
  })
}

function emitItem(state, item) {
  notify('item/completed', { threadId: state.threadId, turnId: state.turnId, item: { ...item, id: item.id || crypto.randomUUID() } })
}

function usage(state, inputTokens) {
  notify('thread/tokenUsage/updated', {
    threadId: state.threadId,
    turnId: state.turnId,
    tokenUsage: {
      last: { inputTokens, outputTokens: 20, cachedInputTokens: 0, reasoningOutputTokens: 0, totalTokens: inputTokens + 20 },
      total: { inputTokens, outputTokens: 20, cachedInputTokens: 0, reasoningOutputTokens: 0, totalTokens: inputTokens + 20 },
      modelContextWindow: 250000,
    },
  })
}

function writeMockHandoff(cwd) {
  try {
    fs.writeFileSync(path.join(cwd, 'HANDOFF.md'), [
      '# HANDOFF（mock）',
      '',
      '## 1. 当前总目标与验收标准',
      'Mock task.',
      '',
      '## 2. 已完成改动',
      '- mock edit',
      '',
      '## 3. 已运行的验证与结果',
      '- mock tests passed',
      '',
      '## 4. 未完成事项与下一步建议',
      '- none',
      '',
      '## 5. 关键约束、决定与注意事项',
      '- no real credentials, placeholders only.',
      '',
    ].join('\n'), 'utf8')
  } catch {}
}

function scenarioFrom(text) {
  const m = String(text || '').match(/\[MOCK:([A-Z_]+)\]/)
  return m ? m[1] : 'NORMAL'
}

function startScenario(state, cwd, scenario) {
  const baseDelay = scenario === 'SLOW' ? 800 : 60
  later(() => {
    notify('turn/started', { threadId: state.threadId, turn: { id: state.turnId, status: 'inProgress' } })
    emitItem(state, { type: 'userMessage', content: [{ type: 'text', text: 'mock prompt' }] })
    if (scenario === 'QUOTA') {
      usage(state, 800)
      emitItem(state, { type: 'agentMessage', text: 'mock quota failure' })
      later(() => complete(state, 'failed', {
        message: '429 usage limit reached: {"type":"usage_limit_reached","resets_in_seconds":2}',
        codexErrorInfo: 'usageLimitExceeded',
      }), 40)
      return
    }
    if (scenario === 'RESUME') {
      usage(state, 900)
      emitItem(state, { type: 'agentMessage', text: 'MOCK_RESUMED_OK' })
      later(() => complete(state, 'completed'), 30)
      return
    }
    if (scenario === 'SOFT') {
      usage(state, 200)
      emitItem(state, { type: 'commandExecution', command: 'mock-step-1', status: 'completed' })
      emitItem(state, { type: 'agentMessage', text: 'MOCK_SOFT_WAITING_FOR_STEER' })
      return
    }
    if (scenario === 'TOKEN') {
      usage(state, 6000)
      emitItem(state, { type: 'agentMessage', text: 'MOCK_TOKEN_WAITING_FOR_STEER' })
      return
    }
    if (scenario === 'HARD') {
      usage(state, 300)
      emitItem(state, { type: 'commandExecution', command: 'mock-step-1', status: 'completed' })
      emitItem(state, { type: 'agentMessage', text: 'MOCK_HARD_WAITING_FOR_INTERRUPT' })
      return
    }
    if (scenario === 'MULTI') {
      // One user turn with two assistant completions: first one only calls a tool, second answers.
      usage(state, 100)
      emitItem(state, { type: 'commandExecution', command: 'mock-step-1', status: 'completed' })
      later(() => {
        usage(state, 200)
        emitItem(state, { type: 'agentMessage', text: 'MOCK_MULTI_DONE' })
        later(() => complete(state, 'completed'), 30)
      }, 40)
      return
    }
    // NORMAL / SLOW
    usage(state, 1234)
    emitItem(state, { type: 'commandExecution', command: 'mock-step-1', status: 'completed' })
    emitItem(state, { type: 'agentMessage', text: 'MOCK_DONE: all good.' })
    later(() => complete(state, 'completed'), baseDelay)
  }, 20)
}

function handleRequest(msg) {
  const { id, method, params = {} } = msg
  record({ pid: process.pid, method, params: { threadId: params.threadId, expectedTurnId: params.expectedTurnId, turnId: params.turnId, model: params.model, modelProvider: params.modelProvider, cwd: params.cwd } })
  if (method === 'initialize') {
    reply(id, { userAgent: 'mock-app-server' })
    return
  }
  if (!initialized) initialized = true
  if (method === 'thread/start') {
    const threadId = `mock-thread-${crypto.randomUUID().slice(0, 8)}`
    threads.set(threadId, { cwd: params.cwd })
    reply(id, { thread: { id: threadId }, model: params.model, modelProvider: params.modelProvider })
    return
  }
  if (method === 'thread/resume') {
    const threadId = params.threadId
    if (!threadId) { send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'threadId required' } }); return }
    threads.set(threadId, { cwd: params.cwd })
    reply(id, { thread: { id: threadId }, model: params.model, modelProvider: params.modelProvider })
    return
  }
  if (method === 'turn/start') {
    const thread = threads.get(params.threadId)
    if (!thread) { send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'unknown thread' } }); return }
    const text = (params.input || []).map((x) => x.text || '').join('\n')
    const state = makeTurn(params.threadId, scenarioFrom(text))
    reply(id, { turn: { id: state.turnId, status: 'inProgress' } })
    const scenario = text.includes('恢复继续') ? 'RESUME' : state.scenario
    state.scenario = scenario
    startScenario(state, thread.cwd || process.cwd(), scenario)
    return
  }
  if (method === 'turn/steer') {
    const turnId = params.expectedTurnId
    const state = [...turns.values()].find((t) => t.turnId === turnId)
    if (!state || state.completed) { send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'no active turn to steer' } }); return }
    reply(id, {})
    if ((state.scenario === 'SOFT' || state.scenario === 'TOKEN') && !state.steerHandled) {
      state.steerHandled = true
      const cwd = threads.get(state.threadId)?.cwd || process.cwd()
      writeMockHandoff(cwd)
      emitItem(state, { type: 'agentMessage', text: 'MOCK_HANDOFF_WRITTEN' })
      later(() => complete(state, 'completed'), 80)
    } else if (state.scenario === 'HARD' && !state.steerHandled) {
      // Ignore the wrap-up request and keep adding work so the hard guard must interrupt.
      state.steerHandled = true
      later(() => emitItem(state, { type: 'fileChange', status: 'completed' }), 40)
    }
    return
  }
  if (method === 'turn/interrupt') {
    const state = [...turns.values()].find((t) => t.turnId === params.turnId)
    reply(id, {})
    if (state && !state.completed) {
      later(() => complete(state, 'interrupted', { message: 'interrupted by mock' }), 50)
    }
    return
  }
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: `mock does not implement ${method}` } })
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  for (;;) {
    const nl = buffer.indexOf('\n')
    if (nl === -1) break
    const line = buffer.slice(0, nl).trim()
    buffer = buffer.slice(nl + 1)
    if (!line) continue
    let msg
    try { msg = JSON.parse(line) } catch { continue }
    if (msg.method === 'initialized') continue
    if (msg.method && msg.id !== undefined) handleRequest(msg)
  }
})
process.stdin.on('end', () => { for (const t of pendingTimers) clearTimeout(t); process.exit(0) })
