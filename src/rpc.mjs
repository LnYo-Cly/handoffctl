import { EventEmitter } from 'node:events'

/**
 * Minimal JSON-RPC client for Codex `app-server` over stdio.
 * Understands newline-delimited JSON and Content-Length framing.
 */
export class JsonRpcStdioClient extends EventEmitter {
  constructor(child) {
    super()
    this.child = child
    this.nextId = 1
    this.pending = new Map()
    this.buffer = Buffer.alloc(0)
    this.closed = false
    child.stdout?.on('data', (chunk) => this.#onData(Buffer.from(chunk)))
    child.stdout?.on('error', () => {})
    child.stderr?.on('data', (chunk) => this.emit('stderr', String(chunk)))
    child.on('error', (err) => this.#failAll(err))
    child.on('exit', (code, signal) => {
      this.closed = true
      this.#failAll(new Error(`app-server exited (code=${code}, signal=${signal})`))
      this.emit('exit', code, signal)
    })
    child.stdin?.on('error', () => {})
  }

  #onData(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk
    for (;;) {
      const head = this.buffer.toString('latin1', 0, Math.min(64, this.buffer.length))
      if (/^content-length\s*:/i.test(head)) {
        const sep = this.buffer.indexOf('\r\n\r\n')
        if (sep === -1) return
        const m = head.match(/content-length\s*:\s*(\d+)/i)
        if (!m) { this.buffer = this.buffer.subarray(sep + 4); continue }
        const len = Number(m[1])
        const total = sep + 4 + len
        if (this.buffer.length < total) return
        const body = this.buffer.toString('utf8', sep + 4, total)
        this.buffer = this.buffer.subarray(total)
        this.#handle(body)
      } else {
        const nl = this.buffer.indexOf(10)
        if (nl === -1) {
          if (this.buffer.length > 64 * 1024 * 1024) this.buffer = Buffer.alloc(0)
          return
        }
        const line = this.buffer.toString('utf8', 0, nl).trim()
        this.buffer = this.buffer.subarray(nl + 1)
        if (line) this.#handle(line)
      }
    }
  }

  #handle(text) {
    let msg
    try { msg = JSON.parse(text) } catch { return }
    if (!msg || typeof msg !== 'object') return
    if (msg.method && msg.id !== undefined && msg.id !== null) {
      this.emit('request', msg.method, msg.params ?? {}, msg.id)
      return
    }
    if (msg.method) {
      this.emit('notification', msg.method, msg.params ?? {})
      return
    }
    if (msg.id !== undefined && msg.id !== null) {
      const key = String(msg.id)
      const entry = this.pending.get(key)
      if (!entry) return
      this.pending.delete(key)
      clearTimeout(entry.timer)
      if (msg.error) {
        const err = new Error(msg.error.message || `RPC error ${msg.error.code}`)
        err.code = msg.error.code
        err.data = msg.error.data
        entry.reject(err)
      } else {
        entry.resolve(msg.result)
      }
    }
  }

  #failAll(err) {
    for (const [key, entry] of this.pending) {
      clearTimeout(entry.timer)
      this.pending.delete(key)
      entry.reject(err)
    }
  }

  #write(obj) {
    if (this.closed || !this.child.stdin?.writable) throw new Error('app-server stdin is closed')
    this.child.stdin.write(JSON.stringify(obj) + '\n', 'utf8')
  }

  request(method, params = {}, timeoutMs = 60000) {
    const id = this.nextId++
    const key = String(id)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(key)
        reject(new Error(`RPC timeout after ${timeoutMs}ms: ${method}`))
      }, timeoutMs)
      if (typeof timer.unref === 'function') timer.unref()
      this.pending.set(key, { resolve, reject, timer })
      try { this.#write({ jsonrpc: '2.0', id, method, params }) } catch (err) {
        clearTimeout(timer)
        this.pending.delete(key)
        reject(err)
      }
    })
  }

  notify(method, params) {
    const msg = { jsonrpc: '2.0', method }
    if (params !== undefined) msg.params = params
    this.#write(msg)
  }

  respond(id, result) {
    this.#write({ jsonrpc: '2.0', id, result })
  }

  respondError(id, code, message) {
    this.#write({ jsonrpc: '2.0', id, error: { code, message } })
  }

  close() {
    this.closed = true
    this.#failAll(new Error('client closed'))
    try { this.child.stdin?.end() } catch {}
  }
}
