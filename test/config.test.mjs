import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { normalizeConfig, setConfigPath, DEFAULT_CONFIG } from '../src/config.mjs'
import { redactSecrets } from '../src/util.mjs'

test('defaults reflect two-stage history-item and token thresholds', () => {
  const c = normalizeConfig({})
  assert.equal(c.worker.softItems, 82)
  assert.equal(c.worker.hardItems, 93)
  assert.equal(c.worker.softInputTokens, 200000)
  assert.equal(c.worker.hardInputTokens, 232000)
  assert.equal(c.session.minAssistantMessages, 15)
  assert.equal(c.session.maxAssistantMessages, 80)
  assert.equal(c.session.minUserTurns, 2)
  assert.equal(c.session.maxAssistantCalls, 95)
  assert.equal(c.concurrency.default, 1)
  assert.equal(c.quotaPause.autoResume, true)
})

test('threshold ordering and handoff path validation', () => {
  assert.throws(() => normalizeConfig({ worker: { softItems: 93, hardItems: 93 } }), /softItems/)
  assert.throws(() => normalizeConfig({ worker: { softInputTokens: 300000, hardInputTokens: 250000 } }), /softInputTokens/)
  assert.throws(() => normalizeConfig({ worker: { handoffFile: '../HANDOFF.md' } }), /handoffFile/)
  assert.throws(() => normalizeConfig({ worker: { handoffFile: path.resolve('HANDOFF.md') } }), /handoffFile/)
  assert.throws(() => normalizeConfig({ quotaPause: { timezone: 'Not/AZone' } }))
  assert.throws(() => normalizeConfig({ lanes: { A: { provider: '', model: 'x' } } }), /lanes.A.provider/)
  assert.throws(() => normalizeConfig({ lanes: { A: { provider: 'p', model: 'm', concurrency: 0 } } }), /lanes.A.concurrency/)
  assert.throws(() => normalizeConfig({ session: { minAssistantMessages: 0 } }), /session.minAssistantMessages/)
  assert.throws(() => normalizeConfig({ session: { minAssistantMessages: 20, maxAssistantMessages: 15 } }), /session.maxAssistantMessages/)
  assert.throws(() => normalizeConfig({ session: { minUserTurns: 0 } }), /session.minUserTurns/)
  assert.throws(() => normalizeConfig({ session: { maxAssistantMessages: 80, maxAssistantCalls: 70 } }), /session.maxAssistantCalls/)
})

test('config set preserves other keys', () => {
  const c = normalizeConfig({ concurrency: { default: 2, providers: { pirten: 3 } } })
  const next = setConfigPath(c, 'quotaPause.graceSeconds', 30)
  assert.equal(next.quotaPause.graceSeconds, 30)
  assert.equal(next.concurrency.providers.pirten, 3)
  assert.equal(next.worker.hardItems, DEFAULT_CONFIG.worker.hardItems)
})

test('redaction never keeps credential-like values', () => {
  const fake = 'Authorization: Bearer ' + 'a'.repeat(28) + ' api_key=' + 'b'.repeat(20) + ' sk-' + 'c'.repeat(24)
  const out = redactSecrets(fake)
  assert.ok(out.includes('[REDACTED]'))
  assert.ok(!out.includes('a'.repeat(28)))
  assert.ok(!out.includes('b'.repeat(20)))
  assert.ok(!out.includes('c'.repeat(24)))
})
