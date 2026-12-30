import net from 'node:net'
import path from 'node:path'
import crypto from 'node:crypto'

export function ipcPath(home) {
  if (process.platform === 'win32') {
    const hash = crypto.createHash('sha1').update(path.resolve(home).toLowerCase()).digest('hex').slice(0, 12)
    return `\\\\.\\pipe\\handoffctl-${hash}`
  }
  return path.join(home, 'daemon.sock')
}

/** Send one request to the daemon and resolve with its `result`. */
export function requestDaemon(home, action, params = {}, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(ipcPath(home))
    let buffer = ''
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      try { socket.destroy() } catch {}
      fn(value)
    }
    const timer = setTimeout(() => finish(reject, new Error(`daemon request timeout: ${action}`)), timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    socket.on('connect', () => {
      socket.write(JSON.stringify({ id: 1, action, params }) + '\n')
    })
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      const nl = buffer.indexOf('\n')
      if (nl === -1) return
      const line = buffer.slice(0, nl).trim()
      clearTimeout(timer)
      try {
        const res = JSON.parse(line)
        if (res.ok) finish(resolve, res.result)
        else {
          const err = new Error(res.error?.message || 'daemon error')
          err.code = res.error?.code
          finish(reject, err)
        }
      } catch (err) { finish(reject, err) }
    })
    socket.on('error', (err) => { clearTimeout(timer); finish(reject, err) })
    socket.on('close', () => {
      if (!settled) { clearTimeout(timer); finish(reject, new Error('daemon connection closed')) }
    })
  })
}
