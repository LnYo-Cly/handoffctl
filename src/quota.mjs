import { redactSecrets } from './util.mjs'

function partsInZone(date, timeZone) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  })
  const p = {}
  for (const part of fmt.formatToParts(date)) if (part.type !== 'literal') p[part.type] = Number(part.value)
  return p
}

function zonedWallTimeToUtc(y, m, d, h, min, s, timeZone) {
  let guess = Date.UTC(y, m - 1, d, h, min, s, 0)
  for (let i = 0; i < 3; i++) {
    const actual = partsInZone(new Date(guess), timeZone)
    const asUtc = Date.UTC(actual.year, actual.month - 1, actual.day, actual.hour, actual.minute, actual.second, 0)
    const offset = asUtc - guess
    const desired = Date.UTC(y, m - 1, d, h, min, s, 0)
    guess = desired - offset
  }
  return guess
}

/** Next local daily reset instant (epoch ms) in the configured time zone. */
export function nextDailyReset(resetTime, timeZone, nowMs) {
  const [hh, mm] = resetTime.split(':').map(Number)
  const now = new Date(nowMs)
  const local = partsInZone(now, timeZone)
  let candidate = zonedWallTimeToUtc(local.year, local.month, local.day, hh, mm, 0, timeZone)
  if (candidate <= nowMs) {
    const nextDay = new Date(Date.UTC(local.year, local.month - 1, local.day + 1, 12))
    const p = partsInZone(nextDay, timeZone)
    candidate = zonedWallTimeToUtc(p.year, p.month, p.day, hh, mm, 0, timeZone)
  }
  return candidate
}

export function parseResetAtMs(text, nowMs) {
  const s = String(text ?? '')
  let m = s.match(/["']?resets_at["']?\s*[:=]\s*["']?(\d{10,16})/i)
  if (m) {
    const n = Number(m[1])
    return n < 1e12 ? n * 1000 : n
  }
  m = s.match(/["']?resets_in_seconds["']?\s*[:=]\s*["']?(\d+)/i)
  if (m) return nowMs + Number(m[1]) * 1000
  m = s.match(/["']?retry[-_ ]?after["']?\s*[:=]\s*["']?(\d+)/i)
  if (m) return nowMs + Number(m[1]) * 1000
  return null
}

/** Classify a failed Codex turn into quota pause / transient rate limit / context / auth / other. */
export function classifyFailure(turn, cfg, nowMs = Date.now()) {
  const error = turn && typeof turn === 'object' ? turn.error : null
  const message = typeof error === 'string' ? error : String(error?.message ?? turn?.message ?? turn ?? '')
  const info = error && typeof error === 'object' ? error.codexErrorInfo : undefined
  const infoText = typeof info === 'string' ? info : JSON.stringify(info ?? {})
  const text = `${message} ${infoText}`
  const safeMessage = redactSecrets(message || infoText || 'turn failed').slice(0, 800)

  const quota = /(usageLimitExceeded|usage[_ -]?limit|quota|insufficient[ _-]?(?:balance|quota|credit)|allowance|额度|余额不足|无额度|次数已用完|已用完|用尽|exhausted)/i.test(text)
  const rate = /(rateLimitExceeded|rate[_ -]?limit|too many requests|\b429\b|限流|请求过于频繁|操作频繁)/i.test(text)
  const context = /(contextWindowExceeded|context[_ -]?(?:window|length)|上下文.{0,12}(?:上限|超限|不足|exceed)|maximum context)/i.test(text)
  const auth = /(unauthori[sz]ed|\b401\b|account is not active|账号未激活|账户未激活|invalid[_ -]?api[_ -]?key|invalid token|登录已过期)/i.test(text)

  if (context && !quota && !rate) return { kind: 'context_limit', pause: false, message: safeMessage }
  if (auth && !quota && !rate) return { kind: 'auth', pause: false, message: safeMessage }
  if (!quota && !rate) return { kind: 'other', pause: false, message: safeMessage }

  const kind = quota ? 'quota' : 'rate_limit'
  const q = cfg.quotaPause
  const now = nowMs
  let resumeAt = parseResetAtMs(text, now)
  if (resumeAt === null) {
    resumeAt = quota
      ? nextDailyReset(q.defaultDailyResetTime, q.timezone, now)
      : now + q.transientRateLimitSeconds * 1000
  }
  resumeAt += Math.round(q.graceSeconds * 1000)
  if (resumeAt <= now) resumeAt = now + 1000
  const waitMs = resumeAt - now
  const tooLong = waitMs > q.maxWaitHours * 3600 * 1000
  return {
    kind, pause: true, resumeAt, waitMs, tooLong,
    message: safeMessage || `${kind} reported by Codex`,
    source: 'turn_completed',
  }
}
