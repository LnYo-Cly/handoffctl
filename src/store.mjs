import fs from 'node:fs'
import path from 'node:path'
import { atomicWrite, atomicWriteJson, ensureDir, readJson, safePathUnder } from './util.mjs'

/** Remove in-memory-only fields before persisting or returning a worker summary. */
export function publicWorker(worker) {
  const out = structuredClone(worker)
  delete out.prompt
  return out
}

export class WorkerStore {
  constructor(home) {
    this.home = home
    this.root = path.join(home, 'workers')
    this.logs = path.join(home, 'logs')
    ensureDir(this.root)
    ensureDir(this.logs)
  }

  workerDir(id) {
    return safePathUnder(this.root, id)
  }

  metaPath(id) {
    return path.join(this.workerDir(id), 'meta.json')
  }

  artifactsDir(id) {
    const dir = path.join(this.workerDir(id), 'artifacts')
    ensureDir(dir)
    return dir
  }

  loadAll() {
    const out = []
    let names = []
    try { names = fs.readdirSync(this.root, { withFileTypes: true }) } catch { return out }
    for (const ent of names) {
      if (!ent.isDirectory()) continue
      const meta = readJson(this.metaPath(ent.name), null)
      if (meta && typeof meta === 'object' && meta.id === ent.name) out.push(meta)
    }
    out.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
    return out
  }

  save(worker) {
    ensureDir(this.workerDir(worker.id))
    atomicWriteJson(this.metaPath(worker.id), publicWorker(worker))
  }

  savePrompt(id, prompt) {
    ensureDir(this.workerDir(id))
    atomicWrite(path.join(this.workerDir(id), 'prompt.txt'), prompt)
  }

  loadPrompt(id) {
    return fs.readFileSync(path.join(this.workerDir(id), 'prompt.txt'), 'utf8')
  }

  loadPromptSafe(id) {
    try { return this.loadPrompt(id) } catch { return '' }
  }

  segmentPromptPath(id, index) {
    return path.join(this.workerDir(id), 'segments', `${String(index).padStart(4, '0')}.txt`)
  }

  saveSegmentPrompt(id, index, prompt) {
    const file = this.segmentPromptPath(id, index)
    ensureDir(path.dirname(file))
    atomicWrite(file, prompt)
    return file
  }

  loadSegmentPrompt(id, index) {
    return fs.readFileSync(this.segmentPromptPath(id, index), 'utf8')
  }

  saveResult(id, result) {
    ensureDir(this.workerDir(id))
    atomicWriteJson(path.join(this.workerDir(id), 'result.json'), result)
  }

  loadResult(id) {
    return readJson(path.join(this.workerDir(id), 'result.json'), null)
  }

  appendLog(id, line) {
    ensureDir(this.logs)
    const file = path.join(this.logs, id + '.log')
    ensureDir(this.artifactsDir(id))
    try { fs.appendFileSync(file, line + '\n', 'utf8') } catch {}
    try { fs.appendFileSync(path.join(this.artifactsDir(id), 'worker.log'), line + '\n', 'utf8') } catch {}
  }
}
