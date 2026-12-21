/**
 * LAN transport for pluribus: a tiny WebSocket listener/connector so devices on the
 * same LAN (or a shared overlay such as EasyTier) can talk directly and only
 * fall back to the relay for remote peers.
 *
 * Protocol (plain ws:// on the LAN only; pairing is gated by the device being a
 * known relay peer):
 *   client -> server: {"type":"lan.hello","protocol":1,"deviceId":"...","name":"...","card":{...}}
 *   server -> client: {"type":"lan.welcome","protocol":1,"deviceId":"...","name":"..."}
 *   both ways afterwards: {"type":"lan.frame","frame":{...device-frame...}}
 *
 * The frames are the same FRAME.* objects the relay forwards, so the core does
 * not care which path a frame arrived through (except for the transport label).
 */
import { createServer } from 'node:http'
import { createUpgradeHandler } from '../../relay/ws-server.js'
import { PROTOCOL, FRAME } from '../shared/protocol.js'

const LAN_PATH = '/pluribus'

export class LanTransport {
  constructor(core, { port = 8788, host = '0.0.0.0', maxPortTries = 8 } = {}) {
    this.core = core
    this.host = host
    this.preferredPort = Number(port) || 8788
    this.port = null
    this.maxPortTries = maxPortTries
    this.server = null
    this.conns = new Map()     // deviceId -> conn
    this.dialing = new Map()   // deviceId -> Promise
    this.started = false
    this.log = core.log
  }

  /** Bind the LAN listener; if the preferred port is busy, try the next few. */
  async start() {
    if (this.started) return this.port
    let lastError
    for (let i = 0; i < this.maxPortTries; i += 1) {
      const port = this.preferredPort + i
      try {
        await this.listen(port)
        this.port = port
        this.started = true
        return port
      } catch (error) {
        lastError = error
        if (error?.code !== 'EADDRINUSE') break
      }
    }
    this.lastError = { code: lastError?.code || 'unknown', message: lastError?.message || String(lastError) }
    this.log?.warn?.(`[pluribus] LAN listener unavailable: ${lastError?.message || lastError}`)
    return null
  }

  listen(port) {
    return new Promise((resolve, reject) => {
      const upgrade = createUpgradeHandler((conn) => {
        this.handleConnection(conn)
        conn.socket.on('message', (text) => conn.onMessage?.(conn.socket, text))
        conn.socket.on('close', () => conn.onClose?.())
      }, { maxPayload: 1024 * 1024 })
      const server = createServer((req, res) => {
        if (req.url === '/healthz' || req.url === '/pluribus/healthz') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true, protocol: PROTOCOL, deviceId: this.core.deviceId, name: this.core.deviceName }))
          return
        }
        res.writeHead(404, { 'content-type': 'text/plain' })
        res.end('pluribus lan')
      })
      server.on('upgrade', (req, socket, head) => {
        if (!req.url || !req.url.startsWith(LAN_PATH)) { socket.destroy(); return }
        upgrade(req, socket, head)
      })
      const onError = (error) => {
        server.removeListener('listening', onListening)
        reject(error)
      }
      const onListening = () => {
        server.removeListener('error', onError)
        server.on('error', (error) => this.log?.warn?.(`[pluribus] LAN server error: ${error?.message || error}`))
        this.server = server
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(port, this.host)
    })
  }

  stop() {
    this.started = false
    for (const conn of this.conns.values()) { try { conn.close() } catch { /* ignore */ } }
    this.conns.clear()
    this.dialing.clear()
    try { this.server?.close() } catch { /* ignore */ }
    this.server = null
    this.port = null
  }

  isConnected(deviceId) {
    const conn = this.conns.get(deviceId)
    return Boolean(conn && conn.open)
  }

  /** Handle an inbound LAN socket: wait for hello, then accept frames. */
  handleConnection(conn) {
    let deviceId = null
    let authed = false
    conn.open = true
    conn.onClose = () => {
      if (deviceId && this.conns.get(deviceId) === conn) {
        this.conns.delete(deviceId)
        this.core.onLanState(deviceId, false)
      }
    }
    conn.onMessage = (socket, text) => {
      let msg
      try { msg = JSON.parse(String(text)) } catch { return }
      if (!authed) {
        if (msg?.type !== 'lan.hello') { try { conn.close() } catch { /* ignore */ } return }
        if (msg.protocol !== PROTOCOL) { try { conn.close() } catch { /* ignore */ } return }
        const id = String(msg.deviceId || '')
        if (!id || id === this.core.deviceId) { try { conn.close() } catch { /* ignore */ } return }
        // Only devices already known through the relay may join the LAN mesh.
        if (!this.core.acceptLanHello(id, msg)) { try { conn.close() } catch { /* ignore */ } return }
        deviceId = id
        authed = true
        conn.deviceId = id
        const old = this.conns.get(id)
        if (old && old !== conn) { try { old.close() } catch { /* ignore */ } }
        this.conns.set(id, conn)
        conn.send(JSON.stringify({ type: 'lan.welcome', protocol: PROTOCOL, deviceId: this.core.deviceId, name: this.core.deviceName, card: this.core.card() }))
        this.core.onLanState(id, true, msg.card)
        return
      }
      if (msg?.type === 'lan.ping') { conn.send(JSON.stringify({ type: 'lan.pong', time: Date.now() })); return }
      if (msg?.type === 'lan.frame' && msg.frame) {
        this.core.onPeerFrame(deviceId, msg.frame, 'lan').catch(err => this.log?.warn?.(`[pluribus] LAN frame failed: ${err?.message || err}`))
      }
    }
  }

  /** Dial a known peer at a LAN endpoint. Safe to call repeatedly. */
  connect(host, port, expectDeviceId, pairCode) {
    if (!this.started) return
    const key = `${host}:${port}`
    if (this.dialing.has(key)) return this.dialing.get(key)
    if (expectDeviceId && this.isConnected(expectDeviceId)) return
    const url = `ws://${host}:${port}${LAN_PATH}`
    const promise = new Promise((resolve) => {
      let ws
      try { ws = new WebSocket(url) } catch { resolve(false); return }
      let closed = false
      const done = (ok) => {
        if (closed) return
        closed = true
        this.dialing.delete(key)
        resolve(ok)
      }
      const timer = setTimeout(() => { try { ws.close() } catch { /* ignore */ } done(false) }, 4000)
      ws.addEventListener('open', () => {
        try {
          ws.send(JSON.stringify({
            type: 'lan.hello', protocol: PROTOCOL, deviceId: this.core.deviceId,
            name: this.core.deviceName, card: this.core.card(),
            ...(pairCode ? { pairCode: String(pairCode) } : {}),
            ...this.core.lanHelloProof(),
          }))
        } catch { /* ignore */ }
      })
      ws.addEventListener('message', (ev) => {
        let msg
        try { msg = JSON.parse(String(ev.data)) } catch { return }
        if (msg?.type === 'lan.welcome') {
          clearTimeout(timer)
          const id = String(msg.deviceId || expectDeviceId || '')
          if (!id) return done(false)
          // The acceptor's card comes back in welcome: register it so the dialer knows this peer too.
          this.core.acceptLanWelcome(id, msg.card || { name: msg.name || id })
          const conn = {
            open: true, deviceId: id, remote: `${host}:${port}`, ws,
            send: (text) => { try { ws.send(text) } catch { /* ignore */ } },
            close: () => { try { ws.close() } catch { /* ignore */ } },
          }
          this.conns.set(id, conn)
          ws.addEventListener('close', () => {
            conn.open = false
            if (this.conns.get(id) === conn) this.conns.delete(id)
            this.core.onLanState(id, false)
          })
          this.core.onLanState(id, true)
          done(true)
          return
        }
        if (msg?.type === 'lan.frame' && msg.frame) {
          const id = this.conns.get(expectDeviceId)?.deviceId || expectDeviceId
          this.core.onPeerFrame(id, msg.frame, 'lan').catch(err => this.log?.warn?.(`[pluribus] LAN frame failed: ${err?.message || err}`))
        }
      })
      ws.addEventListener('close', () => { clearTimeout(timer); done(false) })
      ws.addEventListener('error', () => { clearTimeout(timer); done(false) })
    })
    this.dialing.set(key, promise)
    return promise
  }

  send(deviceId, frame) {
    const conn = this.conns.get(deviceId)
    if (!conn || !conn.open) return false
    try {
      const text = JSON.stringify({ type: 'lan.frame', frame })
      if (conn.ws) conn.ws.send(text)
      else conn.send(text)
      return true
    } catch {
      return false
    }
  }
}
