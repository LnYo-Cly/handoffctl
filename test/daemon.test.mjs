import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Daemon } from '../src/daemon.mjs'
import { DEFAULT_CONFIG, saveConfig } from '../src/config.mjs'
import { requestDaemon } from '../src/ipc.mjs'
import { sleep } from '../src/util.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const mockScript = path.join(here, 'fixtures', 'mock-app-server.mjs')

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

async function withDaemon(t, mutateConfig = () => {}, fn) {
  const home = tempDir('handoffctl-home-')
  const work = tempDir('handoffctl-work-')
  const cfg = structuredClone(DEFAULT_CONFIG)
  cfg.worker.appServerCommand = process.execPath
  cfg.worker.appServerArgs = [mockScript]
  cfg.worker.maxTurnMinutes = 2
  // Legacy tests assert one-turn session closure; the shipped default is 15 assistant messages.
  cfg.session.minAssistantMessages = 1
  cfg.session.minUserTurns = 1
  cfg.quotaPause.graceSeconds = 0
  mutateConfig(cfg)
  saveConfig(cfg, home)
  const daemon = new Daemon({ home, logger: () => {} })
  await daemon.start()
  t.after(async () => {
    await daemon.close()
    await sleep(100)
    try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
    try { fs.rmSync(work, { recursive: true, force: true }) } catch {}
  })
  await fn({ home, work, daemon })
}

async function waitFor(check, timeoutMs = 8000, interval = 50) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const v = await check()
    if (v) return v
    if (Date.now() > deadline) throw new Error('waitFor timeout')
    await sleep(interval)
  }
}

async function getWorker(home, id) {
  return requestDaemon(home, 'get', { id })
}

async function waitState(home, id, states, timeoutMs = 10000) {
  const set = new Set(states)
  let last
  const w = await waitFor(async () => {
    last = await getWorker(home, id)
    return set.has(last.state) ? last : null
  }, timeoutMs)
  return w || last
}

test('normal turn completes, returns result and artifacts', async (t) => {
  await withDaemon(t, () => {}, async ({ home, work }) => {
    const started = await requestDaemon(home, 'start', { prompt: '[MOCK:NORMAL] please finish this task', cwd: work, title: 'normal task' })
    assert.match(started.id, /^w-/)
    const done = await waitState(home, started.id, ['awaiting_supervisor', 'failed'])
    assert.equal(done.state, 'awaiting_supervisor')
    assert.equal(done.trigger, 'turn_completed')
    assert.equal(done.outcomeStatus, 'completed')
    assert.equal(done.result.status, 'completed')
    assert.match(done.result.summary, /MOCK_DONE/)
    assert.equal(done.metrics.historyItems, 3)
    assert.equal(done.metrics.apiCalls, 1)
    assert.equal(done.result.handoff.exists, false)
    const result = await requestDaemon(home, 'result', { id: started.id })
    assert.equal(result.result.status, 'completed')
    assert.ok(fs.existsSync(path.join(work, '.mock-calls.jsonl')))
  })
})

test('soft item threshold steers, worker writes HANDOFF.md and stops for supervisor', async (t) => {
  await withDaemon(t, () => {}, async ({ home, work }) => {
    const started = await requestDaemon(home, 'start', {
      prompt: '[MOCK:SOFT] finish feature and write handoff', cwd: work,
      overrides: { softItems: 3, hardItems: 6, softInputTokens: 100000, hardInputTokens: 200000 },
    })
    const done = await waitState(home, started.id, ['awaiting_supervisor', 'failed'])
    assert.equal(done.state, 'awaiting_supervisor')
    assert.equal(done.trigger, 'item_threshold')
    assert.equal(done.outcomeStatus, 'handoff_ready')
    assert.equal(done.result.handoff.exists, true)
    assert.match(fs.readFileSync(path.join(work, 'HANDOFF.md'), 'utf8'), /Mock task/)
    assert.ok(fs.existsSync(done.result.handoff.snapshot))
  })
})

test('soft token threshold is detected from token usage and reroutes to handoff', async (t) => {
  await withDaemon(t, () => {}, async ({ home, work }) => {
    const started = await requestDaemon(home, 'start', {
      prompt: '[MOCK:TOKEN] do work', cwd: work,
      overrides: { softItems: 99, hardItems: 100, softInputTokens: 5000, hardInputTokens: 9000 },
    })
    const done = await waitState(home, started.id, ['awaiting_supervisor', 'failed'])
    assert.equal(done.state, 'awaiting_supervisor')
    assert.equal(done.trigger, 'token_threshold')
    assert.equal(done.metrics.inputTokens, 6000)
    assert.equal(done.result.handoff.exists, true)
  })
})

test('hard item threshold interrupts and generates fallback HANDOFF.md', async (t) => {
  await withDaemon(t, () => {}, async ({ home, work }) => {
    const started = await requestDaemon(home, 'start', {
      prompt: '[MOCK:HARD] keep working', cwd: work,
      overrides: { softItems: 3, hardItems: 4, softInputTokens: 100000, hardInputTokens: 200000 },
    })
    const done = await waitState(home, started.id, ['awaiting_supervisor', 'failed'])
    assert.equal(done.state, 'awaiting_supervisor')
    assert.equal(done.trigger, 'hard_interrupt')
    assert.equal(done.outcomeStatus, 'handoff_ready')
    assert.equal(done.result.handoff.exists, true)
    assert.match(fs.readFileSync(path.join(work, 'HANDOFF.md'), 'utf8'), /自动生成的兜底交接单/)
  })
})

test('quota failure pauses without failing and auto-resumes the SAME thread', async (t) => {
  await withDaemon(t, () => {}, async ({ home, work }) => {
    const started = await requestDaemon(home, 'start', { prompt: '[MOCK:QUOTA] long task', cwd: work })
    const paused = await waitState(home, started.id, ['paused_quota', 'failed'])
    assert.equal(paused.state, 'paused_quota')
    assert.ok(paused.pausedUntil)
    assert.equal(paused.result, null)
    assert.equal(paused.trigger, null)
    const resumed = await waitState(home, started.id, ['awaiting_supervisor', 'failed'], 15000)
    assert.equal(resumed.state, 'awaiting_supervisor')
    assert.equal(resumed.trigger, 'turn_completed')
    assert.equal(resumed.metrics.resumedCount, 1)
    assert.match(resumed.result.summary, /MOCK_RESUMED_OK/)
    const calls = fs.readFileSync(path.join(work, '.mock-calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.equal(calls.filter((c) => c.method === 'thread/start').length, 1)
    assert.equal(calls.filter((c) => c.method === 'thread/resume').length, 1)
    assert.equal(calls.filter((c) => c.method === 'turn/start').length, 2)
  })
})

test('concurrency limit queues a second worker until the first frees its slot', async (t) => {
  await withDaemon(t, (cfg) => { cfg.concurrency.default = 1 }, async ({ home, work }) => {
    const workB = tempDir('handoffctl-work-b-')
    t.after(() => { try { fs.rmSync(workB, { recursive: true, force: true }) } catch {} })
    const a = await requestDaemon(home, 'start', { prompt: '[MOCK:SLOW] first task', cwd: work })
    const runningA = await waitState(home, a.id, ['running'], 5000)
    assert.equal(runningA.state, 'running')
    const b = await requestDaemon(home, 'start', { prompt: '[MOCK:NORMAL] second task', cwd: workB })
    assert.equal(b.state, 'queued')
    const bQuick = await getWorker(home, b.id)
    assert.equal(bQuick.state, 'queued')
    const [doneA, doneB] = await Promise.all([
      waitState(home, a.id, ['awaiting_supervisor', 'failed'], 15000),
      waitState(home, b.id, ['awaiting_supervisor', 'failed'], 15000),
    ])
    assert.equal(doneA.state, 'awaiting_supervisor')
    assert.equal(doneB.state, 'awaiting_supervisor')
  })
})

test('lanes isolate providers/models and each lane keeps its own concurrency', async (t) => {
  await withDaemon(t, (cfg) => {
    cfg.concurrency.default = 1
    cfg.lanes = {
      A: { provider: 'provider-a', model: 'model-a', concurrency: 1 },
      B: { provider: 'provider-b', model: 'model-b', concurrency: 1 },
    }
  }, async ({ home, work }) => {
    const workB = tempDir('handoffctl-work-lane-b-')
    t.after(() => { try { fs.rmSync(workB, { recursive: true, force: true }) } catch {} })
    const a = await requestDaemon(home, 'start', { prompt: '[MOCK:SLOW] A task', cwd: work, lane: 'A' })
    assert.equal(a.lane, 'A')
    assert.equal(a.provider, 'provider-a')
    assert.equal(a.model, 'model-a')
    await waitState(home, a.id, ['running'], 5000)
    const b = await requestDaemon(home, 'start', { prompt: '[MOCK:NORMAL] B task', cwd: workB, lane: 'B' })
    assert.equal(b.lane, 'B')
    assert.equal(b.provider, 'provider-b')
    assert.equal(b.model, 'model-b')
    assert.notEqual(b.state, 'queued', 'B lane must not wait behind A lane')
    const [da, db] = await Promise.all([
      waitState(home, a.id, ['awaiting_supervisor', 'failed'], 15000),
      waitState(home, b.id, ['awaiting_supervisor', 'failed'], 15000),
    ])
    assert.equal(da.state, 'awaiting_supervisor')
    assert.equal(db.state, 'awaiting_supervisor')
    assert.equal(da.provider, 'provider-a')
    assert.equal(db.provider, 'provider-b')
  })
})

test('quota-exhausted lane A stays closed for new A work while B works; A resumes only its own same thread', async (t) => {
  await withDaemon(t, (cfg) => {
    cfg.concurrency.default = 1
    cfg.lanes = {
      A: { provider: 'provider-a', model: 'model-a', concurrency: 1 },
      B: { provider: 'provider-b', model: 'model-b', concurrency: 1 },
    }
  }, async ({ home, work }) => {
    const workA2 = tempDir('handoffctl-work-a2-')
    const workB = tempDir('handoffctl-work-b-')
    t.after(() => {
      for (const d of [workA2, workB]) { try { fs.rmSync(d, { recursive: true, force: true }) } catch {} }
    })
    const a1 = await requestDaemon(home, 'start', { prompt: '[MOCK:QUOTA] A long task', cwd: work, lane: 'A' })
    const paused = await waitState(home, a1.id, ['paused_quota', 'failed'], 6000)
    assert.equal(paused.state, 'paused_quota')
    const originalThread = paused.threadId
    assert.ok(originalThread)

    // New A work must queue behind the paused A lane, not fail or run on another key.
    const a2 = await requestDaemon(home, 'start', { prompt: '[MOCK:NORMAL] A second task', cwd: workA2, lane: 'A' })
    assert.equal(a2.state, 'queued')
    // B lane is independent and can execute tasks explicitly assigned to it.
    const b1 = await requestDaemon(home, 'start', { prompt: '[MOCK:NORMAL] B task', cwd: workB, lane: 'B' })
    const doneB = await waitState(home, b1.id, ['awaiting_supervisor', 'failed'], 6000)
    assert.equal(doneB.state, 'awaiting_supervisor')
    assert.equal(doneB.provider, 'provider-b')
    assert.equal((await getWorker(home, a2.id)).state, 'queued', 'A2 must still wait while A lane is blocked')

    const resumedA1 = await waitState(home, a1.id, ['awaiting_supervisor', 'failed'], 12000)
    assert.equal(resumedA1.state, 'awaiting_supervisor')
    assert.equal(resumedA1.metrics.resumedCount, 1)
    assert.equal(resumedA1.threadId, originalThread)
    assert.equal(resumedA1.provider, 'provider-a')
    assert.equal(resumedA1.lane, 'A')

    const doneA2 = await waitState(home, a2.id, ['awaiting_supervisor', 'failed'], 12000)
    assert.equal(doneA2.state, 'awaiting_supervisor')
    assert.equal(doneA2.provider, 'provider-a')
  })
})

test('session below minimum assistant messages keeps its slot and continues in the same thread/process', async (t) => {
  await withDaemon(t, (cfg) => { cfg.concurrency.default = 1 }, async ({ home, work }) => {
    const workB = tempDir('handoffctl-work-hold-b-')
    t.after(() => { try { fs.rmSync(workB, { recursive: true, force: true }) } catch {} })
    const a = await requestDaemon(home, 'start', {
      prompt: '[MOCK:NORMAL] first segment', cwd: work,
      overrides: { minAssistantMessages: 2 },
    })
    const first = await waitState(home, a.id, ['awaiting_continuation', 'awaiting_supervisor', 'failed'], 8000)
    assert.equal(first.state, 'awaiting_continuation')
    assert.equal(first.session.assistantMessages, 1)
    assert.equal(first.session.minAssistantMessages, 2)
    assert.equal(first.session.belowMinimum, true)
    assert.equal(first.session.open, true)
    assert.equal(first.result.status, 'completed')
    assert.equal(first.result.session.belowMinimum, true)
    assert.match(first.result.summary, /MOCK_DONE/)
    const originalThread = first.threadId
    assert.ok(originalThread)

    // A's session is idle between task segments but still counts as one concurrency slot.
    const b = await requestDaemon(home, 'start', { prompt: '[MOCK:NORMAL] second session', cwd: workB })
    assert.equal(b.state, 'queued')
    await sleep(200)
    assert.equal((await getWorker(home, b.id)).state, 'queued', 'B must not bypass a held session slot')

    const continued = await requestDaemon(home, 'continue', { id: a.id, prompt: '[MOCK:NORMAL] second segment' })
    assert.equal(continued.id, a.id)
    assert.equal(continued.threadId, originalThread)
    const doneA = await waitState(home, a.id, ['awaiting_supervisor', 'awaiting_continuation', 'failed'], 8000)
    assert.equal(doneA.state, 'awaiting_supervisor')
    assert.equal(doneA.threadId, originalThread)
    assert.equal(doneA.session.assistantMessages, 2)
    assert.equal(doneA.session.belowMinimum, false)
    assert.equal(doneA.session.open, false)
    assert.equal(doneA.metrics.turnsStarted, 2)
    assert.match(doneA.result.summary, /MOCK_DONE/)

    const doneB = await waitState(home, b.id, ['awaiting_supervisor', 'failed'], 8000)
    assert.equal(doneB.state, 'awaiting_supervisor')
    const calls = fs.readFileSync(path.join(work, '.mock-calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    const aTurns = calls.filter((c) => c.method === 'turn/start' && c.params.threadId === originalThread)
    assert.equal(aTurns.length, 2)
    assert.equal(new Set(aTurns.map((c) => c.pid)).size, 1, 'both segments must use the same live app-server/session')
    assert.equal(calls.filter((c) => c.method === 'thread/resume' && c.params.threadId === originalThread).length, 0)
    assert.equal(calls.filter((c) => c.method === 'thread/start' && c.params.cwd === work).length, 1)
  })
})

test('assistant message gate counts tool-call assistant completions, not tool outputs or visible text only', async (t) => {
  await withDaemon(t, () => {}, async ({ home, work }) => {
    const a = await requestDaemon(home, 'start', {
      prompt: '[MOCK:MULTI] one user turn with a tool-call assistant step and a final answer', cwd: work,
      overrides: { minAssistantMessages: 2 },
    })
    const done = await waitState(home, a.id, ['awaiting_supervisor', 'awaiting_continuation', 'failed'], 8000)
    assert.equal(done.state, 'awaiting_supervisor')
    assert.equal(done.metrics.apiCalls, 2)
    assert.equal(done.metrics.assistantMessages, 2)
    assert.equal(done.metrics.agentMessages, 1)
    assert.equal(done.session.assistantMessages, 2)
    assert.equal(done.session.agentMessages, 1)
    assert.equal(done.session.belowMinimum, false)
    assert.equal(done.metrics.turnsStarted, 1)
  })
})

test('session also requires at least two user turns before it may close', async (t) => {
  await withDaemon(t, () => {}, async ({ home, work }) => {
    const a = await requestDaemon(home, 'start', {
      prompt: '[MOCK:MULTI] one user turn with two assistant completions', cwd: work,
      overrides: { minAssistantMessages: 2, minUserTurns: 2 },
    })
    const first = await waitState(home, a.id, ['awaiting_continuation', 'awaiting_supervisor', 'failed'], 8000)
    assert.equal(first.state, 'awaiting_continuation', '15+ assistant completions alone are not enough without 2 user turns')
    assert.equal(first.session.assistantMessages, 2)
    assert.equal(first.session.userTurns, 1)
    assert.equal(first.session.minUserTurns, 2)
    assert.equal(first.session.qualified, false)
    assert.equal(first.session.belowMinimum, true)
    await requestDaemon(home, 'continue', { id: a.id, prompt: '[MOCK:MULTI] second user turn with two assistant completions' })
    const done = await waitState(home, a.id, ['awaiting_supervisor', 'awaiting_continuation', 'failed'], 8000)
    assert.equal(done.state, 'awaiting_supervisor')
    assert.equal(done.session.assistantMessages, 4)
    assert.equal(done.session.userTurns, 2)
    assert.equal(done.session.qualified, true)
    assert.equal(done.session.belowMinimum, false)
  })
})

test('session at max assistant messages closes as session_limit and refuses another continuation', async (t) => {
  await withDaemon(t, () => {}, async ({ home, work }) => {
    const a = await requestDaemon(home, 'start', {
      prompt: '[MOCK:NORMAL] first segment', cwd: work,
      overrides: { minAssistantMessages: 2, maxAssistantMessages: 2 },
    })
    const first = await waitState(home, a.id, ['awaiting_continuation', 'awaiting_supervisor', 'failed'], 8000)
    assert.equal(first.state, 'awaiting_continuation')
    await requestDaemon(home, 'continue', { id: a.id, prompt: '[MOCK:NORMAL] second segment' })
    const done = await waitState(home, a.id, ['awaiting_supervisor', 'failed', 'awaiting_continuation'], 8000)
    assert.equal(done.state, 'awaiting_supervisor')
    assert.equal(done.trigger, 'max_assistant_messages')
    assert.equal(done.outcomeStatus, 'session_limit')
    assert.equal(done.session.assistantMessages, 2)
    assert.equal(done.session.atMaximum, true)
    assert.equal(done.session.qualified, true)
    const calls = fs.readFileSync(path.join(work, '.mock-calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.equal(calls.filter((c) => c.method === 'turn/interrupt').length, 0, 'rotation limit must not truncate an in-flight turn')
    await assert.rejects(
      () => requestDaemon(home, 'continue', { id: a.id, prompt: '[MOCK:NORMAL] third segment' }),
      /not waiting for a continuation/,
    )
  })
})

test('below-minimum session survives daemon restart and rehydrates on the same thread', async (t) => {
  await withDaemon(t, () => {}, async ({ home, work, daemon }) => {
    const workB = tempDir('handoffctl-work-restart-b-')
    t.after(() => { try { fs.rmSync(workB, { recursive: true, force: true }) } catch {} })
    const a = await requestDaemon(home, 'start', {
      prompt: '[MOCK:NORMAL] segment before restart', cwd: work,
      overrides: { minAssistantMessages: 2 },
    })
    const first = await waitState(home, a.id, ['awaiting_continuation', 'awaiting_supervisor', 'failed'], 8000)
    assert.equal(first.state, 'awaiting_continuation')
    const originalThread = first.threadId

    await daemon.close()
    const daemon2 = new Daemon({ home, logger: () => {} })
    await daemon2.start()
    try {
      const recovered = await getWorker(home, a.id)
      assert.equal(recovered.state, 'awaiting_continuation')
      assert.equal(recovered.session.open, true)
      const b = await requestDaemon(home, 'start', { prompt: '[MOCK:NORMAL] queued behind recovered session', cwd: workB })
      assert.equal(b.state, 'queued')

      await requestDaemon(home, 'continue', { id: a.id, prompt: '[MOCK:NORMAL] segment after restart' })
      const doneA = await waitState(home, a.id, ['awaiting_supervisor', 'awaiting_continuation', 'failed'], 10000)
      assert.equal(doneA.state, 'awaiting_supervisor')
      assert.equal(doneA.threadId, originalThread)
      assert.equal(doneA.session.assistantMessages, 2)
      assert.equal(doneA.metrics.resumedCount, 1)
      const doneB = await waitState(home, b.id, ['awaiting_supervisor', 'failed'], 8000)
      assert.equal(doneB.state, 'awaiting_supervisor')
      const calls = fs.readFileSync(path.join(work, '.mock-calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
      assert.equal(calls.filter((c) => c.method === 'thread/resume' && c.params.threadId === originalThread).length, 1)
      assert.equal(calls.filter((c) => c.method === 'thread/start' && c.params.cwd === work).length, 1)
    } finally {
      await daemon2.close()
    }
  })
})

test('below-minimum session refuses stop without force, then stops with explicit force', async (t) => {
  await withDaemon(t, () => {}, async ({ home, work }) => {
    const a = await requestDaemon(home, 'start', {
      prompt: '[MOCK:NORMAL] short segment', cwd: work,
      overrides: { minAssistantMessages: 2 },
    })
    const first = await waitState(home, a.id, ['awaiting_continuation', 'awaiting_supervisor', 'failed'], 8000)
    assert.equal(first.state, 'awaiting_continuation')
    await assert.rejects(
      () => requestDaemon(home, 'stop', { id: a.id }),
      /below qualification minimum.*cannot be closed/,
    )
    assert.equal((await getWorker(home, a.id)).state, 'awaiting_continuation')
    const stopped = await requestDaemon(home, 'stop', { id: a.id, force: true }, 10000)
    assert.equal(stopped.state, 'stopped')
    assert.equal(stopped.session.open, false)
  })
})
