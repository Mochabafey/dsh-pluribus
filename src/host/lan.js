/**
 * LAN transport for pluribus: a tiny WebSocket listener/connector so devices on the
 * same LAN (or a shared overlay such as EasyTier) can talk directly and only
 * fall back to the relay for remote peers.
 *
 * Protocol (plain ws:// on the LAN only; pairing is gated by the device being a
 * known relay peer, or by a one-time pairing code carried in lan.hello):
 *   client -> server: {"type":"lan.hello","protocol":1,"deviceId":"...","name":"...","card":{...},
 *                      "ts":123,"sig":"...","pairCode":"123456"?}
 *   server -> client: {"type":"lan.welcome","protocol":1,"deviceId":"...","name":"...","card":{...}}
 *   both ways afterwards: {"type":"lan.frame","frame":{...device-frame...}}
 *   both ways heartbeat: {"type":"lan.ping","time":123} / {"type":"lan.pong","time":123}
 *
 * The frames are the same FRAME.* objects the relay forwards, so the core does
 * not care which path a frame arrived through (except for the transport label).
 *
 * Connection identity: a dialer may not know the acceptor's deviceId up front
 * (`expectDeviceId === null`, the pairing-code path). The real deviceId is only
 * known once `lan.welcome` arrives; from then on the connection — and every
 * `lan.frame` that follows on it — is routed with that real deviceId.
 *
 * Heartbeat: every `heartbeatIntervalMs` (default 10s) each live connection gets
 * a `lan.ping`; a peer that has not answered any ping for `heartbeatTimeoutMs`
 * (default 30s) is dropped (close + core.onLanState(deviceId, false)) so the
 * core's reconnect loop can dial again. Timers are unref'ed and cleared in stop().
 */
import { createServer } from 'node:http'
import { createUpgradeHandler } from '../../relay/ws-server.js'
import { PROTOCOL } from '../shared/protocol.js'

const LAN_PATH = '/pluribus'
const DEFAULT_HEARTBEAT_INTERVAL_MS = 10_000
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 30_000
const DEFAULT_CONNECT_TIMEOUT_MS = 4_000

function positiveNumber(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

export class LanTransport {
  constructor(core, {
    port = 8788,
    host = '0.0.0.0',
    maxPortTries = 8,
    heartbeatIntervalMs,
    heartbeatTimeoutMs,
    connectTimeoutMs,
  } = {}) {
    this.core = core
    this.host = host
    // Port 0 is allowed (the OS picks an ephemeral port; useful in tests).
    const wanted = Number(port)
    this.preferredPort = Number.isInteger(wanted) && wanted >= 0 && wanted <= 65535 ? wanted : 8788
    this.port = null
    this.maxPortTries = Math.max(1, Number(maxPortTries) || 8)
    this.server = null
    this.conns = new Map()     // deviceId -> conn (authenticated connections only)
    this.dialing = new Map()   // "host:port" -> Promise<boolean>
    this.pending = new Set()   // connections accepted but not authenticated yet
    this.dialSockets = new Set() // WebSockets with a dial in flight (closed on stop)
    this.started = false
    this.stopping = false
    this.heartbeatIntervalMs = positiveNumber(heartbeatIntervalMs, DEFAULT_HEARTBEAT_INTERVAL_MS)
    this.heartbeatTimeoutMs = positiveNumber(heartbeatTimeoutMs, DEFAULT_HEARTBEAT_TIMEOUT_MS)
    this.connectTimeoutMs = positiveNumber(connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS)
    this.heartbeatTimer = null
    this.log = core?.log
  }

  /** Bind the LAN listener; if the preferred port is busy, try the next few. */
  async start() {
    if (this.started) return this.port
    this.stopping = false
    let lastError
    // With port 0 the OS assigns a port on the first try; don't probe 1, 2, ...
    const tries = this.preferredPort === 0 ? 1 : this.maxPortTries
    for (let i = 0; i < tries; i += 1) {
      const wanted = this.preferredPort === 0 ? 0 : this.preferredPort + i
      try {
        const bound = await this.listen(wanted)
        this.port = bound
        this.started = true
        this.lastError = null
        this._startHeartbeat()
        return this.port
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
        // With port 0 this is the OS-assigned port, not the requested 0.
        resolve(server.address()?.port ?? port)
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(port, this.host)
    })
  }

  stop() {
    this.started = false
    this.stopping = true
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null }
    // Close authenticated + half-open connections; no onLanState(false) storm during stop().
    for (const conn of new Set([...this.conns.values(), ...this.pending])) {
      this._handleClose(conn, false)
      try { conn.close() } catch { /* ignore */ }
    }
    this.conns.clear()
    this.pending.clear()
    for (const ws of this.dialSockets) { try { ws.close() } catch { /* ignore */ } }
    this.dialSockets.clear()
    this.dialing.clear()
    try { this.server?.close() } catch { /* ignore */ }
    this.server = null
    this.port = null
  }

  isConnected(deviceId) {
    const conn = this.conns.get(deviceId)
    return Boolean(conn && conn.open)
  }

  // ---------------------------------------------------------------- heartbeat

  _startHeartbeat() {
    if (this.heartbeatTimer) return
    this.heartbeatTimer = setInterval(() => this._heartbeatTick(), this.heartbeatIntervalMs)
    this.heartbeatTimer.unref?.()
  }

  _heartbeatTick() {
    if (!this.started) return
    const now = Date.now()
    // Sockets that connected but never sent a valid hello must not linger forever.
    for (const conn of [...this.pending]) {
      if (conn.since && now - conn.since > Math.max(this.connectTimeoutMs * 2, 10_000)) {
        try { conn.close() } catch { /* ignore */ }
        this._handleClose(conn, false)
      }
    }
    for (const conn of [...this.conns.values()]) {
      if (!conn.open) continue
      if (now - (conn.lastPong || 0) > this.heartbeatTimeoutMs) {
        this.log?.warn?.(`[pluribus] LAN heartbeat timeout for ${conn.deviceId}`)
        this._handleClose(conn, true)
        try { conn.close() } catch { /* ignore */ }
        continue
      }
      try { conn.send(JSON.stringify({ type: 'lan.ping', time: now })) } catch { /* ignore */ }
    }
  }

  // ---------------------------------------------------------------- connection bookkeeping

  /**
   * Common close path for inbound and outbound connections.
   * Only the connection that is still the registered owner of a deviceId may
   * flip the peer to disconnected (a replaced/older socket must not).
   */
  _handleClose(conn, notify = true) {
    if (!conn || conn.open === false) return
    conn.open = false
    this.pending.delete(conn)
    const id = conn.deviceId
    if (!id) return
    const current = this.conns.get(id) === conn
    if (current) this.conns.delete(id)
    if (notify && current && !this.stopping) this._notifyState(id, false)
  }

  _notifyState(deviceId, connected, card) {
    if (typeof this.core?.onLanState !== 'function') return
    try {
      this.core.onLanState(deviceId, connected, card)
    } catch (error) {
      this.log?.warn?.(`[pluribus] LAN onLanState failed: ${error?.message || error}`)
    }
  }

  /** Register an authenticated connection under its real deviceId (replacing any old one). */
  _adoptConn(conn, id) {
    conn.deviceId = id
    conn.open = true
    conn.lastPong = Date.now()
    const old = this.conns.get(id)
    if (old && old !== conn) {
      this._handleClose(old, false)
      try { old.close() } catch { /* ignore */ }
    }
    this.conns.set(id, conn)
    this.pending.delete(conn)
  }

  /** Handle an inbound LAN socket: wait for hello, then accept frames. */
  handleConnection(conn) {
    conn.open = true
    conn.role = 'in'
    conn.authed = false
    conn.lastPong = Date.now()
    conn.since = conn.lastPong
    const rawSend = conn.send.bind(conn)
    conn.send = (text) => {
      if (!conn.open) return false
      try { rawSend(text); return true } catch { return false }
    }
    this.pending.add(conn)
    conn.onClose = () => { this._handleClose(conn, true) }
    conn.onMessage = (socket, text) => {
      let msg
      try { msg = JSON.parse(String(text)) } catch { return }
      if (!conn.authed) {
        if (msg?.type !== 'lan.hello') { this._rejectConn(conn); return }
        if (msg.protocol !== PROTOCOL) { this._rejectConn(conn); return }
        const id = String(msg.deviceId || '')
        if (!id || id === this.core.deviceId) { this._rejectConn(conn); return }
        // Only devices already known through the relay (or that present a fresh
        // pairing code) may join the LAN mesh — the core decides.
        let accepted = false
        try { accepted = Boolean(this.core.acceptLanHello?.(id, msg)) } catch (error) {
          this.log?.warn?.(`[pluribus] LAN hello failed: ${error?.message || error}`)
        }
        if (!accepted) { this._rejectConn(conn); return }
        conn.authed = true
        this._adoptConn(conn, id)
        let card
        try { card = typeof this.core.card === 'function' ? this.core.card() : undefined } catch { card = undefined }
        const welcome = {
          type: 'lan.welcome', protocol: PROTOCOL,
          deviceId: this.core.deviceId, name: this.core.deviceName, card,
        }
        if (!conn.send(JSON.stringify(welcome))) {
          this._handleClose(conn, true)
          try { conn.close() } catch { /* ignore */ }
          return
        }
        this._notifyState(id, true, msg.card)
        return
      }
      this._onConnMessage(conn, msg)
    }
  }

  _rejectConn(conn) {
    try { conn.close() } catch { /* ignore */ }
    this._handleClose(conn, false)
  }

  /** Messages on an authenticated connection (inbound or outbound). */
  _onConnMessage(conn, msg) {
    if (!msg || typeof msg !== 'object') return
    if (msg.type === 'lan.ping') {
      conn.send(JSON.stringify({ type: 'lan.pong', time: Date.now() }))
      return
    }
    if (msg.type === 'lan.pong') {
      conn.lastPong = Date.now()
      return
    }
    if (msg.type === 'lan.frame' && msg.frame) {
      const from = conn.deviceId
      try {
        const result = this.core.onPeerFrame?.(from, msg.frame, 'lan')
        if (result && typeof result.catch === 'function') {
          result.catch(err => this.log?.warn?.(`[pluribus] LAN frame failed: ${err?.message || err}`))
        }
      } catch (error) {
        this.log?.warn?.(`[pluribus] LAN frame failed: ${error?.message || error}`)
      }
    }
  }

  // ---------------------------------------------------------------- dialing

  /**
   * Dial a known peer at a LAN endpoint. Always returns Promise<boolean>.
   * `expectDeviceId` may be null when pairing with a 6-digit code: the real
   * deviceId then comes from `lan.welcome` and the conn is bound to it.
   */
  connect(host, port, expectDeviceId, pairCode) {
    if (!this.started) return Promise.resolve(false)
    const h = String(host || '').trim()
    const p = Number(port)
    if (!h || !Number.isInteger(p) || p < 1 || p > 65535) return Promise.resolve(false)
    const key = `${h}:${p}`
    if (this.dialing.has(key)) return this.dialing.get(key)
    const expected = expectDeviceId ? String(expectDeviceId) : ''
    if (expected && this.isConnected(expected)) return Promise.resolve(true)

    const urlHost = h.includes(':') && !h.startsWith('[') ? `[${h}]` : h
    const url = `ws://${urlHost}:${p}${LAN_PATH}`
    const entry = { promise: null, settled: false }
    const promise = new Promise((resolve) => {
      let ws
      let done = false
      let conn = null
      let timer = null
      const finish = (ok) => {
        if (done) return
        done = true
        entry.settled = true
        if (timer) { clearTimeout(timer); timer = null }
        if (this.dialing.get(key) === entry.promise) this.dialing.delete(key)
        resolve(Boolean(ok))
      }
      try { ws = new WebSocket(url) } catch (error) {
        this.log?.warn?.(`[pluribus] LAN connect ${key} failed: ${error?.message || error}`)
        finish(false)
        return
      }
      this.dialSockets.add(ws)
      timer = setTimeout(() => {
        try { ws.close() } catch { /* ignore */ }
        finish(false)
      }, this.connectTimeoutMs)
      timer.unref?.()

      ws.addEventListener('open', () => {
        try {
          ws.send(JSON.stringify({
            type: 'lan.hello', protocol: PROTOCOL, deviceId: this.core.deviceId,
            name: this.core.deviceName, card: typeof this.core.card === 'function' ? this.core.card() : undefined,
            ...(pairCode ? { pairCode: String(pairCode) } : {}),
            ...(typeof this.core.lanHelloProof === 'function' ? this.core.lanHelloProof() : {}),
          }))
        } catch (error) {
          this.log?.warn?.(`[pluribus] LAN hello send failed: ${error?.message || error}`)
          try { ws.close() } catch { /* ignore */ }
          finish(false)
        }
      })

      ws.addEventListener('message', (ev) => {
        let msg
        try { msg = JSON.parse(String(ev.data)) } catch { return }
        // A dial that already timed out / failed must not adopt a late welcome.
        if (!conn && done) return
        if (!conn) {
          if (msg?.type !== 'lan.welcome') return
          if (msg.protocol !== undefined && msg.protocol !== PROTOCOL) {
            try { ws.close() } catch { /* ignore */ }
            finish(false)
            return
          }
          const id = String(msg.deviceId || expected || '')
          if (!id || id === this.core.deviceId) {
            try { ws.close() } catch { /* ignore */ }
            finish(false)
            return
          }
          // When we dialed a known device, the welcome must confirm that identity.
          if (expected && id !== expected) {
            this.log?.warn?.(`[pluribus] LAN welcome deviceId mismatch: expected ${expected}, got ${id}`)
            try { ws.close() } catch { /* ignore */ }
            finish(false)
            return
          }
          conn = this._makeDialerConn(ws, id, key)
          try {
            this.core.acceptLanWelcome?.(id, msg.card || { name: msg.name || id })
          } catch (error) {
            this.log?.warn?.(`[pluribus] LAN acceptLanWelcome failed: ${error?.message || error}`)
          }
          this._adoptConn(conn, id)
          this._notifyState(id, true, msg.card)
          finish(true)
          return
        }
        this._onConnMessage(conn, msg)
      })

      ws.addEventListener('close', () => {
        this.dialSockets.delete(ws)
        if (conn) this._handleClose(conn, true)
        finish(false)
      })
      ws.addEventListener('error', () => {
        // 'close' follows; resolve the promise now so callers don't wait for it.
        finish(false)
      })
    })
    entry.promise = promise
    if (entry.settled) return promise
    this.dialing.set(key, promise)
    return promise
  }

  _makeDialerConn(ws, id, remote) {
    const conn = {
      open: true,
      deviceId: id,
      remote,
      role: 'out',
      authed: true,
      lastPong: Date.now(),
      ws,
      send: (text) => {
        if (!conn.open || ws.readyState !== 1) return false
        try { ws.send(text); return true } catch { return false }
      },
      close: () => { try { ws.close() } catch { /* ignore */ } },
    }
    return conn
  }

  // ---------------------------------------------------------------- sending

  send(deviceId, frame) {
    const conn = this.conns.get(deviceId)
    if (!conn || !conn.open) return false
    let text
    try {
      text = JSON.stringify({ type: 'lan.frame', frame })
    } catch {
      return false
    }
    try {
      return conn.send(text) !== false
    } catch {
      return false
    }
  }
}
