import fs from 'node:fs'
import path from 'node:path'
import { atomicWrite, ensureDir } from './util.mjs'

function tomlString(value) {
  return JSON.stringify(String(value)).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
}

function hasProviderSection(text, id) {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`^\\s*\\[model_providers\\.${escaped}\\]\\s*$`, 'm').test(text)
}

/**
 * Append [model_providers.<id>] blocks after explicit user consent in setup.
 * Preserves existing file bytes, creates a timestamped backup, and never contains key values (env_key only).
 */
export function appendModelProviders(file, entries) {
  if (!Array.isArray(entries) || entries.length === 0) return { file, backup: null, appended: [], skipped: [] }
  const exists = fs.existsSync(file)
  const before = exists ? fs.readFileSync(file, 'utf8') : ''
  let out = before
  if (out.length > 0 && !out.endsWith('\n')) out += '\n'
  const appended = []
  const skipped = []
  for (const e of entries) {
    const id = String(e.id || '').trim()
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/.test(id)) throw new Error(`invalid provider id: ${id}`)
    if (hasProviderSection(out, id)) { skipped.push(id); continue }
    const baseUrl = String(e.baseUrl || '').trim()
    if (!/^https?:\/\/\S+$/i.test(baseUrl)) throw new Error(`invalid base_url for ${id}`)
    const envKey = String(e.envKey || '').trim()
    if (envKey && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(envKey)) throw new Error(`invalid env_key for ${id}`)
    const wireApi = String(e.wireApi || 'responses').trim() || 'responses'
    const lines = [
      '',
      `[model_providers.${id}]`,
      `name = ${tomlString(e.name || id)}`,
      `base_url = ${tomlString(baseUrl)}`,
      `wire_api = ${tomlString(wireApi)}`,
      ...(envKey ? [`env_key = ${tomlString(envKey)}`] : []),
      'requires_openai_auth = false',
      '',
    ]
    out += lines.join('\n') + '\n'
    appended.push(id)
  }
  if (appended.length > 0) {
    ensureDir(path.dirname(file))
    let backup = null
    if (exists) {
      backup = `${file}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`
      fs.copyFileSync(file, backup)
    }
    atomicWrite(file, out)
    return { file, backup, appended, skipped }
  }
  return { file, backup: null, appended, skipped }
}
