import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { atomicWrite, atomicWriteJson, ensureDir, readJson } from './util.mjs'

export const DEFAULT_CONFIG = Object.freeze({
  // One worker id is one persistent conversation/session and one concurrency unit.
  // A session qualifies only with both enough assistant completions and user turns.
  // 80 assistant messages is the normal rotation point; 95 cumulative calls is the hard cap.
  session: {
    minAssistantMessages: 15,
    maxAssistantMessages: 80,
    minUserTurns: 2,
    maxAssistantCalls: 95,
  },
  worker: {
    provider: 'pirten',
    model: 'pirten/gpt-6.3-astra',
    sandbox: 'danger-full-access',
    approvalPolicy: 'never',
    softItems: 82,
    hardItems: 93,
    softInputTokens: 200000,
    hardInputTokens: 232000,
    maxTurnMinutes: 30,
    handoffFile: 'HANDOFF.md',
    autoCompactGuard: true,
    disableInstalledHandoffHooks: true,
    fallbackHandoff: true,
    countedItemTypes: [
      'userMessage', 'agentMessage', 'functionCallOutput', 'plan', 'commandExecution',
      'fileChange', 'mcpToolCall', 'dynamicToolCall', 'collabAgentToolCall',
      'subAgentActivity', 'webSearch', 'imageView', 'sleep', 'imageGeneration',
      'enteredReviewMode', 'exitedReviewMode',
    ],
    // Optional complete command override for the app-server transport (tests / advanced setups).
    appServerCommand: '',
    appServerArgs: [],
  },
  concurrency: {
    default: 1,
    providers: {},
    models: {},
    sameWorkspaceParallel: false,
  },
  // Per-key/provider lanes. Each lane is an independent queue and account boundary.
  // Example: { "A": { "provider": "pirten_a", "model": "gpt-6.3-astra", "concurrency": 1 } }
  lanes: {},
  quotaPause: {
    enabled: true,
    autoResume: true,
    timezone: 'Asia/Shanghai',
    defaultDailyResetTime: '00:00',
    graceSeconds: 120,
    maxWaitHours: 30,
    transientRateLimitSeconds: 300,
  },
})

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

export function deepMerge(base, override) {
  if (!isPlainObject(base) || !isPlainObject(override)) return override === undefined ? structuredClone(base) : structuredClone(override)
  const out = structuredClone(base)
  for (const [k, v] of Object.entries(override)) {
    out[k] = isPlainObject(v) && isPlainObject(out[k]) ? deepMerge(out[k], v) : structuredClone(v)
  }
  return out
}

export function getHome(env = process.env) {
  return env.HANDOFFCTL_HOME ? path.resolve(env.HANDOFFCTL_HOME) : path.join(os.homedir(), '.handoffctl')
}

export function configPath(home = getHome()) {
  return path.join(home, 'config.json')
}

function requireBoolean(value, label) {
  if (typeof value !== 'boolean') throw new Error(`${label} must be a boolean`)
}
function requirePositiveInt(value, label) {
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${label} must be a positive integer`)
}
function requireNonNegativeNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error(`${label} must be a non-negative number`)
}
function requireNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${label} must be a non-empty string`)
}

export function normalizeConfig(input = {}) {
  const cfg = deepMerge(DEFAULT_CONFIG, input)

  const w = cfg.worker
  requireNonEmptyString(w.provider, 'worker.provider')
  requireNonEmptyString(w.model, 'worker.model')
  requireNonEmptyString(w.sandbox, 'worker.sandbox')
  requireNonEmptyString(w.approvalPolicy, 'worker.approvalPolicy')
  for (const k of ['softItems', 'hardItems', 'softInputTokens', 'hardInputTokens', 'maxTurnMinutes']) {
    requirePositiveInt(w[k], `worker.${k}`)
  }
  if (w.softItems >= w.hardItems) throw new Error('worker.softItems must be smaller than worker.hardItems')
  if (w.softInputTokens >= w.hardInputTokens) throw new Error('worker.softInputTokens must be smaller than worker.hardInputTokens')
  if (typeof w.handoffFile !== 'string' || w.handoffFile.trim() === '' || path.isAbsolute(w.handoffFile) || w.handoffFile.includes('..')) {
    throw new Error('worker.handoffFile must be a relative filename inside the workspace without ".."')
  }
  for (const k of ['autoCompactGuard', 'disableInstalledHandoffHooks', 'fallbackHandoff']) requireBoolean(w[k], `worker.${k}`)
  if (!Array.isArray(w.countedItemTypes) || w.countedItemTypes.some((x) => typeof x !== 'string' || !x)) {
    throw new Error('worker.countedItemTypes must be an array of non-empty strings')
  }
  if (typeof w.appServerCommand !== 'string') throw new Error('worker.appServerCommand must be a string')
  if (!Array.isArray(w.appServerArgs) || w.appServerArgs.some((x) => typeof x !== 'string')) {
    throw new Error('worker.appServerArgs must be an array of strings')
  }

  const s = cfg.session
  if (!isPlainObject(s)) throw new Error('session must be an object')
  for (const k of ['minAssistantMessages', 'maxAssistantMessages', 'minUserTurns', 'maxAssistantCalls']) {
    requirePositiveInt(s[k], `session.${k}`)
  }
  if (s.maxAssistantMessages < s.minAssistantMessages) {
    throw new Error('session.maxAssistantMessages must be greater than or equal to session.minAssistantMessages')
  }
  if (s.maxAssistantCalls < s.maxAssistantMessages) {
    throw new Error('session.maxAssistantCalls must be greater than or equal to session.maxAssistantMessages')
  }

  const c = cfg.concurrency
  requirePositiveInt(c.default, 'concurrency.default')
  requireBoolean(c.sameWorkspaceParallel, 'concurrency.sameWorkspaceParallel')
  for (const mapName of ['providers', 'models']) {
    if (!isPlainObject(c[mapName])) throw new Error(`concurrency.${mapName} must be an object`)
    for (const [k, v] of Object.entries(c[mapName])) requirePositiveInt(v, `concurrency.${mapName}.${k}`)
  }
  if (!isPlainObject(cfg.lanes)) throw new Error('lanes must be an object')
  for (const [laneId, lane] of Object.entries(cfg.lanes)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/.test(laneId)) throw new Error(`invalid lane id: ${laneId}`)
    if (!isPlainObject(lane)) throw new Error(`lane ${laneId} must be an object`)
    requireNonEmptyString(lane.provider, `lanes.${laneId}.provider`)
    requireNonEmptyString(lane.model, `lanes.${laneId}.model`)
    if (lane.concurrency !== undefined) requirePositiveInt(lane.concurrency, `lanes.${laneId}.concurrency`)
  }

  const q = cfg.quotaPause
  requireBoolean(q.enabled, 'quotaPause.enabled')
  requireBoolean(q.autoResume, 'quotaPause.autoResume')
  requireNonEmptyString(q.timezone, 'quotaPause.timezone')
  try { new Intl.DateTimeFormat('en-CA', { timeZone: q.timezone }).format(new Date()) } catch { throw new Error('quotaPause.timezone must be a valid IANA timezone') }
  if (!/^\d{2}:\d{2}$/.test(q.defaultDailyResetTime) || Number(q.defaultDailyResetTime.slice(0, 2)) > 23 || Number(q.defaultDailyResetTime.slice(3)) > 59) {
    throw new Error('quotaPause.defaultDailyResetTime must use HH:MM (24h)')
  }
  requireNonNegativeNumber(q.graceSeconds, 'quotaPause.graceSeconds')
  requirePositiveInt(q.maxWaitHours, 'quotaPause.maxWaitHours')
  requirePositiveInt(q.transientRateLimitSeconds, 'quotaPause.transientRateLimitSeconds')
  return cfg
}

export function loadConfig(home = getHome()) {
  const file = readJson(configPath(home), {})
  return normalizeConfig(isPlainObject(file) ? file : {})
}

export function saveConfig(cfg, home = getHome()) {
  const normalized = normalizeConfig(cfg)
  ensureDir(home)
  atomicWriteJson(configPath(home), normalized)
  return normalized
}

export function setConfigPath(cfg, dottedKey, value) {
  if (typeof dottedKey !== 'string' || !/^[A-Za-z0-9_.]+$/.test(dottedKey)) throw new Error('invalid config key')
  const keys = dottedKey.split('.')
  if (keys.some((k) => !k)) throw new Error('invalid config key')
  const out = structuredClone(cfg)
  let cur = out
  for (let i = 0; i < keys.length - 1; i++) {
    if (!isPlainObject(cur[keys[i]])) throw new Error(`config key is not an object: ${keys.slice(0, i + 1).join('.')}`)
    cur = cur[keys[i]]
  }
  cur[keys[keys.length - 1]] = value
  return normalizeConfig(out)
}

export function parseConfigValue(raw) {
  if (typeof raw !== 'string') return raw
  try { return JSON.parse(raw) } catch { return raw }
}
