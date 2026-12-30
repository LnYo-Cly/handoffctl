import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyFailure, nextDailyReset, parseResetAtMs } from '../src/quota.mjs'
import { DEFAULT_CONFIG, normalizeConfig } from '../src/config.mjs'

const cfg = normalizeConfig({ quotaPause: { graceSeconds: 0, timezone: 'Asia/Shanghai', defaultDailyResetTime: '00:00' } })

test('classify quota failure with resets_in_seconds', () => {
  const now = Date.UTC(2026, 11, 30, 12, 0, 0)
  const c = classifyFailure({ status: 'failed', error: { message: '429 usage limit reached {"resets_in_seconds":3600}', codexErrorInfo: 'usageLimitExceeded' } }, cfg, now)
  assert.equal(c.pause, true)
  assert.equal(c.kind, 'quota')
  assert.equal(c.resumeAt, now + 3600 * 1000)
  assert.equal(c.tooLong, false)
})

test('classify rate limit uses transient wait when no reset hint', () => {
  const now = Date.UTC(2026, 11, 30, 12, 0, 0)
  const c = classifyFailure({ status: 'failed', error: { message: 'HTTP 429 Too Many Requests (rate limit)', codexErrorInfo: 'rateLimitExceeded' } }, cfg, now)
  assert.equal(c.kind, 'rate_limit')
  assert.equal(c.pause, true)
  assert.equal(c.resumeAt, now + cfg.quotaPause.transientRateLimitSeconds * 1000)
})

test('context limit and auth are not treated as quota pauses', () => {
  assert.equal(classifyFailure({ status: 'failed', error: { message: 'context_length_exceeded' } }, cfg).pause, false)
  assert.equal(classifyFailure({ status: 'failed', error: { message: '401 unauthorized account is not active' } }, cfg).kind, 'auth')
})

test('numeric reset timestamps are parsed as seconds or ms', () => {
  const sec = Math.floor(Date.UTC(2026, 11, 31, 0, 0, 0) / 1000)
  assert.equal(parseResetAtMs(`{"resets_at":${sec}}`, 0), sec * 1000)
  assert.equal(parseResetAtMs(`{"resets_at":${sec}000}`, 0), sec * 1000)
})

test('daily reset lands on next local midnight in configured timezone', () => {
  // 2026-12-30 23:30 Asia/Shanghai = 15:30 UTC; next local midnight = 16:00 UTC.
  const now = Date.UTC(2026, 11, 30, 15, 30, 0)
  const next = nextDailyReset('00:00', 'Asia/Shanghai', now)
  assert.equal(next, Date.UTC(2026, 11, 30, 16, 0, 0))
})
