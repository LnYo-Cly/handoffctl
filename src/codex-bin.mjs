import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

function isFile(file) {
  try { return fs.statSync(file).isFile() } catch { return false }
}

/**
 * Locate the native Codex executable. Avoids .cmd shims on Windows so argv is never re-quoted by cmd.exe.
 * Returns null when nothing is found; callers may then fall back to the command override.
 */
export function resolveCodexExe() {
  for (const envName of ['HANDOFFCTL_CODEX_BIN', 'CODEX_BIN']) {
    const v = process.env[envName]
    if (typeof v === 'string' && v && isFile(v)) return v
  }
  if (process.platform === 'win32') {
    const candidates = []
    try {
      const w = spawnSync('where', ['codex'], { encoding: 'utf8', timeout: 8000, windowsHide: true })
      for (const line of String(w.stdout || '').split(/\r?\n/)) {
        const t = line.trim()
        if (!t) continue
        if (t.toLowerCase().endsWith('.exe') && isFile(t)) candidates.push(t)
        if (/\.(cmd|ps1)$/i.test(t)) {
          const dir = path.dirname(t)
          candidates.push(path.join(dir, 'node_modules', '@openai', 'codex', 'node_modules', '@openai', 'codex-win32-x64', 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe'))
        }
      }
    } catch {}
    for (const c of candidates) if (isFile(c)) return c
    return null
  }
  try {
    const w = spawnSync('sh', ['-lc', 'command -v codex'], { encoding: 'utf8', timeout: 8000 })
    const t = String(w.stdout || '').trim().split(/\r?\n/)[0]
    if (t && isFile(t)) return t
  } catch {}
  return null
}
