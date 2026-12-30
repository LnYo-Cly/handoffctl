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
  await fn({ home, work })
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
