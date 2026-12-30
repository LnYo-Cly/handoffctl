import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

export const nowIso = () => new Date().toISOString()

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
}

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

export function atomicWrite(file, text) {
  ensureDir(path.dirname(file))
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  fs.writeFileSync(tmp, text, 'utf8')
  try {
    fs.renameSync(tmp, file)
  } catch {
    try { fs.rmSync(file, { force: true }) } catch {}
    fs.renameSync(tmp, file)
  }
}

export function atomicWriteJson(file, value) {
  atomicWrite(file, JSON.stringify(value, null, 2) + '\n')
}

export function appendLine(file, line) {
  ensureDir(path.dirname(file))
  fs.appendFileSync(file, line + '\n', 'utf8')
}

export function newWorkerId() {
  const d = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const stamp = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
  return `w-${stamp}-${crypto.randomBytes(3).toString('hex')}`
}

export function excerpt(text, limit = 300) {
  const s = String(text ?? '')
  if (s.length <= limit) return s
  return `${s.slice(0, Math.max(0, limit - 1))}…`
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

const SECRET_PATTERNS = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]'],
  [/\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_KEY]'],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{10,}\b/g, '[REDACTED_KEY]'],
  [/\bgithub_pat_[A-Za-z0-9_]{10,}\b/g, '[REDACTED_KEY]'],
  [/\bAKIA[0-9A-Z]{12,}\b/g, '[REDACTED_KEY]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/g, '[REDACTED_JWT]'],
  [/(authorization\s*[:=]\s*["']?)bearer\s+[^\s"',;]{4,}/gi, '$1Bearer [REDACTED]'],
  [/((?:access[_-]?token|refresh[_-]?token|api[_-]?key|client[_-]?secret|password|passwd|secret)\s*[:=]\s*["']?)([^\s"',;}{]{8,})/gi, '$1[REDACTED]'],
]

/** Remove credential-like values from log/result text. Never logs any input by itself. */
export function redactSecrets(input) {
  let text = String(input ?? '')
  for (const [re, replacement] of SECRET_PATTERNS) {
    text = text.replace(re, replacement)
  }
  return text
}

export function safePathUnder(base, child) {
  const b = path.resolve(base)
  const c = path.resolve(base, child)
  if (c !== b && !c.startsWith(b + path.sep)) throw new Error('path escapes its base directory')
  return c
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
