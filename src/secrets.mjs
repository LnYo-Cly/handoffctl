import fs from 'node:fs'
import path from 'node:path'
import { atomicWriteJson, ensureDir, readJson } from './util.mjs'

/** Local-only env overrides injected into Codex app-server worker processes. Never logged. */
export function secretsPath(home) {
  return path.join(home, 'secrets.json')
}

export function loadSecrets(home) {
  const raw = readJson(secretsPath(home), {})
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out = {}
  for (const [k, v] of Object.entries(raw)) {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && typeof v === 'string' && v.length > 0) out[k] = v
  }
  return out
}

export function saveSecrets(home, secrets) {
  const clean = {}
  for (const [k, v] of Object.entries(secrets || {})) {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && typeof v === 'string' && v.length > 0) clean[k] = v
  }
  ensureDir(home)
  const file = secretsPath(home)
  atomicWriteJson(file, clean)
  if (process.platform !== 'win32') {
    try { fs.chmodSync(file, 0o600) } catch {}
  }
  return file
}
