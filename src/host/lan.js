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
 *   server -> client (refused hello): {"type":"lan.reject","reason":"code-mismatch"}
 *   client -> server (no-code probe): {"type":"lan.hello","protocol":1,"probe":true,"deviceId":"...","name":"..."}
 *   server -> client (probe reply): {"type":"lan.probe","protocol":1,"deviceId":"...","name":"...","lanPort":8788,"lanAddrs":["192.168.1.5"]}
 *     — unauthenticated, reveals only what a LAN beacon already reveals; the
 *       connection is closed right after the reply and is never adopted.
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
/** Pairing dials (a hello carrying a pairCode) wait longer than background reconnects. */
export const PAIR_CONNECT_TIMEOUT_MS = 8_000

function positiveNumber(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

/**
 * Validate a `lan.probe` reply. Returns `{ ok:true, deviceId, name, lanPort, lanAddrs }`
 * or `{ ok:false, reason }` where reason is 'self' (the reply came from our own
 * deviceId) or 'bad-probe' (anything else that is not a valid probe reply).
 */
function parseProbeReply(msg, ownDeviceId) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.type !== 'lan.probe') {
    return { ok: false, reason: 'bad-probe' }
  }
  const deviceId = typeof msg.deviceId === 'string' ? msg.deviceId.trim() : ''
  if (!deviceId) return { ok: false, reason: 'bad-probe' }
  if (deviceId === ownDeviceId) return { ok: false, reason: 'self' }
  if (typeof msg.name !== 'string') return { ok: false, reason: 'bad-probe' }
  const portNum = Number(msg.lanPort)
  const lanPort = Number.isInteger(portNum) && portNum >= 0 && portNum <= 65535 ? portNum : 0
  const lanAddrs = Array.isArray(msg.lanAddrs)
    ? msg.lanAddrs.filter(a => typeof a === 'string' && a.trim()).map(a => a.trim()).slice(0, 16)
    : []
  return { ok: true, deviceId, name: msg.name, lanPort, lanAddrs }
}

/**
 * Best-effort "connection refused" detection for a WebSocket 'error' event.
 * Node/undici often reports a bare TypeError with no code/message, so callers
 * fall back to 'unreachable' when nothing here matches.
 */
function isConnectionRefusedError(error) {
  const seen = new Set()
  const stack = [error]
  while (stack.length) {
    const err = stack.pop()
    if (!err || typeof err !== 'object' || seen.has(err)) continue
    seen.add(err)
    if (err.code === 'ECONNREFUSED' || err.errno === 'ECONNREFUSED') return true
    for (const field of ['message', 'code', 'syscall']) {
      const value = err[field]
      if (typeof value === 'string' && /ECONNREFUSED|connection refused/i.test(value)) return true
    }
    if (err.cause) stack.push(err.cause)
    if (Array.isArray(err.errors)) for (const e of err.errors) stack.push(e)
  }
  return false
}

/** Escape text for HTML text nodes / attribute values. */
function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * Render the self-contained `/pair` page (no external resources, no scripts).
 *
 * IMPORTANT: this page only echoes the query parameters carried by the link
 * itself (`host`, `port`, `code`, `deviceId`). It never reads the local pairing
 * code, the device key, or any credential from `core` — the code travels only
 * inside the QR link / pasted URL. Without a `code` it just says to generate
 * one on the device, so an old/guessed URL can never leak the current code.
 */
export function renderPairPage(searchParams) {
  const get = (key) => String(searchParams?.get?.(key) ?? '').trim()
  const host = get('host')
  const port = get('port')
  const code = get('code')
  const deviceId = get('deviceId')
  const hasTarget = Boolean(host && port)
  const rows = []
  if (hasTarget) {
    rows.push(['主机 Host', `${host}:${port}`])
    if (deviceId) rows.push(['设备 ID / Device ID', deviceId])
    if (code) rows.push(['配对码 / Pairing code', code])
  }
  const rowsHtml = rows.length
    ? `<table class="kv">${rows.map(([k, v]) => `<tr><th>${escapeHtml(k)}</th><td><code>${escapeHtml(v)}</code></td></tr>`).join('')}</table>`
    : '<p class="muted">链接里没有可用的配对参数。/ This link carries no usable pairing parameters.</p>'
  const codeBlock = !hasTarget
    ? '<p><strong>请在设备上生成配对码</strong>：用设备上「同乐者 → 配对」生成的二维码重新扫描。</p><p class="muted">Please generate a pairing code on the device and scan its QR code again.</p>'
    : (code
      ? '<p>请回到「同乐者」配对页，在「输入配对信息」里粘贴本页链接，或输入上面的地址和 6 位配对码。</p><p class="muted">Go back to Pluribus → Pairing and paste this link into “Enter pairing info”, or type the address and the 6-digit code above.</p>'
      : '<p><strong>请在设备上生成配对码</strong>：此链接没有携带配对码。回到设备上的「同乐者 → 配对」点「刷新」生成新码后，用新的二维码重新扫描。</p><p class="muted">Please generate a pairing code on the device: this link carries no code. Back on the device, open Pluribus → Pairing, tap Refresh, then scan the new QR code.</p>')
  return `<!doctype html>
<html lang="zh">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Pluribus · 配对 / Pairing</title>
<style>
:root { color-scheme: light dark; }
body { margin:0; font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; background:#f5f6f8; color:#111; }
main { max-width:520px; margin:0 auto; padding:24px 16px 40px; }
h1 { font-size:20px; margin:0 0 4px; }
h2 { font-size:14px; margin:18px 0 6px; }
p { margin:8px 0; }
.muted { color:#666; }
.card { background:#fff; border:1px solid #e3e5e8; border-radius:12px; padding:16px 18px; }
.kv { width:100%; border-collapse:collapse; margin-top:8px; }
.kv th { text-align:left; font-weight:500; color:#555; padding:6px 10px 6px 0; white-space:nowrap; vertical-align:top; }
.kv td { padding:6px 0; word-break:break-all; }
code { font:13px ui-monospace,SFMono-Regular,Menlo,monospace; background:#f0f1f3; padding:1px 5px; border-radius:4px; }
@media (prefers-color-scheme: dark) { body { background:#15171a; color:#eceef1; } .card { background:#1e2126; border-color:#30343a; } .muted { color:#a0a6ae; } .kv th { color:#a0a6ae; } code { background:#2a2e34; } }
</style>
</head>
<body>
<main>
<h1>Pluribus · 同乐者配对</h1>
<p class="muted">Pluribus pairing — scan the QR code or paste this link into the app.</p>
<div class="card">
${rowsHtml}
${codeBlock}
</div>
<p class="muted">此页面只显示链接里携带的信息，不会读取或显示设备上的当前配对码或任何凭据。<br>This page only shows what the link carries; it never reads or displays the device's current pairing code or any credential.</p>
</main>
</body>
</html>
`
}

function handlePairPage(req, res) {
  let url
  try { url = new URL(req.url || '/', 'http://placeholder.invalid') } catch {
    res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('bad request')
    return
  }
  if (url.pathname !== '/pair' && url.pathname !== '/pair/') return false
  const html = renderPairPage(url.searchParams)
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(html)
  return true
}

export class LanTransport {
  constructor(core, {
    port = 8788,
    host = '0.0.0.0',
    maxPortTries = 8,
    heartbeatIntervalMs,
    heartbeatTimeoutMs,
    connectTimeoutMs,
    pairConnectTimeoutMs,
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
    // "host:port:pairCode" (pairCode empty when absent) -> Promise<boolean>. A pairing dial
    // and a background reconnect to the same host:port are different dials and must not
    // reuse each other's in-flight promise.
    this.dialing = new Map()
    this.failures = new Map()  // same key -> last failure reason (deleted when a new dial starts or succeeds)
    this.lastFailure = null    // { key, reason } of the most recent failed dial (diagnostics)
    this.pending = new Set()   // connections accepted but not authenticated yet
    this.dialSockets = new Set() // WebSockets with a dial in flight (closed on stop)
    // key "host:port" -> Promise<probe result>. Kept apart from `dialing` so a probe
    // can never share/conflict with a pairing dial or a background reconnect.
    this.probing = new Map()
    this.probeCancels = new Set()
    this.started = false
    this.stopping = false
    this.heartbeatIntervalMs = positiveNumber(heartbeatIntervalMs, DEFAULT_HEARTBEAT_INTERVAL_MS)
    this.heartbeatTimeoutMs = positiveNumber(heartbeatTimeoutMs, DEFAULT_HEARTBEAT_TIMEOUT_MS)
    this.connectTimeoutMs = positiveNumber(connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS)
    // Pairing default is 8s. An explicit connectTimeoutMs (used by embedders/tests that
    // shorten every dial) also shortens the pair timeout unless pairConnectTimeoutMs is set.
    const explicitConnect = Number.isFinite(Number(connectTimeoutMs)) && Number(connectTimeoutMs) > 0
    this.pairConnectTimeoutMs = positiveNumber(
      pairConnectTimeoutMs,
      explicitConnect ? this.connectTimeoutMs : PAIR_CONNECT_TIMEOUT_MS,
    )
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
        this.lanPort = bound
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
        // GET /pair — self-contained pairing page. Only echoes the link's own
        // query parameters; never reads the local code or credentials.
        if (req.method === 'GET' && handlePairPage(req, res)) return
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
    for (const cancel of [...this.probeCancels]) { try { cancel() } catch { /* ignore */ } }
    this.probeCancels.clear()
    this.probing.clear()
    for (const ws of this.dialSockets) { try { ws.close() } catch { /* ignore */ } }
    this.dialSockets.clear()
    this.dialing.clear()
    this.failures.clear()
    this.lastFailure = null
    try { this.server?.close() } catch { /* ignore */ }
    this.server = null
    this.port = null
    this.lanPort = null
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
        if (conn.rejected) return
        if (msg?.type !== 'lan.hello') { this._rejectConn(conn, 'bad-hello'); return }
        if (msg.protocol !== PROTOCOL) { this._rejectConn(conn, 'bad-protocol'); return }
        const id = String(msg.deviceId || '')
        if (!id || id === this.core.deviceId) { this._rejectConn(conn, 'bad-device'); return }
        // No-code probe: answer with our public LAN identity only, then close.
        // This must happen BEFORE acceptLanHello so it never touches pairing
        // codes/counters, peers, rooms or `conns` — the connection is never
        // authenticated, never adopted, and never notified to the core.
        if (msg.probe === true) {
          this._answerProbe(conn)
          return
        }
        // Only devices already known through the relay (or that present a fresh
        // pairing code) may join the LAN mesh — the core decides.
        let accepted = false
        let reason = ''
        try {
          const verdict = this.core.acceptLanHello?.(id, msg)
          if (typeof verdict === 'object' && verdict !== null) {
            accepted = Boolean(verdict.ok)
            reason = verdict.reason ? String(verdict.reason) : ''
          } else {
            accepted = Boolean(verdict)
          }
        } catch (error) {
          reason = 'accept-error'
          this.log?.warn?.(`[pluribus] LAN hello failed: ${error?.message || error}`)
        }
        if (!accepted) { this._rejectConn(conn, reason || 'pair-rejected', id); return }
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

  /**
   * Refuse an inbound hello: tell the dialer why (so pairing can surface
   * code-mismatch / code-expired / ... instead of a generic failure), log it, close.
   */
  _rejectConn(conn, reason = 'pair-rejected', peerId = '') {
    const why = reason ? String(reason) : 'pair-rejected'
    const id = peerId ? String(peerId) : (conn?.deviceId || '')
    conn.rejected = true
    this.log?.warn?.(`[pluribus] LAN hello rejected (${why}): deviceId=${id}`)
    try { conn.send?.(JSON.stringify({ type: 'lan.reject', reason: why })) } catch { /* ignore */ }
    this._handleClose(conn, false)
    // Let the reject frame flush before tearing the socket down (a bare destroy()
    // right after write can lose it, leaving the dialer with only 'unreachable').
    const sock = conn?.socket
    if (sock && typeof sock.end === 'function') {
      try { sock.end() } catch { try { conn.close?.() } catch { /* ignore */ } }
      const timer = setTimeout(() => { try { sock.destroy?.() } catch { /* ignore */ } }, 250)
      timer.unref?.()
    } else {
      try { conn.close?.() } catch { /* ignore */ }
    }
  }

  /**
   * Reply to an unauthenticated `lan.hello` probe: send ONLY the public LAN
   * identity (the same fields a UDP beacon already carries), then half-close
   * like `_rejectConn` so the frame flushes. No auth, no state change.
   */
  _answerProbe(conn) {
    conn.rejected = true
    this.pending.delete(conn)
    const lanPort = Number(this.port ?? this.lanPort ?? this.core?.lanPort ?? 0) || 0
    const lanAddrs = Array.isArray(this.core?.lanAddrs)
      ? this.core.lanAddrs.map(a => (typeof a === 'string' ? a : a?.address)).filter(a => typeof a === 'string' && a)
      : []
    const reply = {
      type: 'lan.probe', protocol: PROTOCOL,
      deviceId: this.core.deviceId, name: this.core.deviceName,
      lanPort, lanAddrs,
    }
    try { conn.send?.(JSON.stringify(reply)) } catch { /* ignore */ }
    this._handleClose(conn, false)
    const sock = conn?.socket
    if (sock && typeof sock.end === 'function') {
      try { sock.end() } catch { try { conn.close?.() } catch { /* ignore */ } }
      const timer = setTimeout(() => { try { sock.destroy?.() } catch { /* ignore */ } }, 250)
      timer.unref?.()
    } else {
      try { conn.close?.() } catch { /* ignore */ }
    }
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
    const code = pairCode === undefined || pairCode === null ? '' : String(pairCode)
    const pairing = code !== ''
    const key = `${h}:${p}:${pairing ? code : ''}`
    // Logs use host:port only; never print the pairing code.
    const label = `${h}:${p}`
    if (this.dialing.has(key)) return this.dialing.get(key)
    const expected = expectDeviceId ? String(expectDeviceId) : ''
    if (expected && this.isConnected(expected)) {
      this.failures.delete(key)
      return Promise.resolve(true)
    }
    // A new dial for this key supersedes whatever failed before.
    this.failures.delete(key)

    const urlHost = h.includes(':') && !h.startsWith('[') ? `[${h}]` : h
    const url = `ws://${urlHost}:${p}${LAN_PATH}`
    const entry = { promise: null, settled: false }
    const promise = new Promise((resolve) => {
      let ws
      let done = false
      let conn = null
      let timer = null
      const finish = (ok, reason = '') => {
        if (done) return
        done = true
        entry.settled = true
        if (timer) { clearTimeout(timer); timer = null }
        if (this.dialing.get(key) === entry.promise) this.dialing.delete(key)
        if (ok) {
          this.failures.delete(key)
        } else {
          const why = reason || 'unreachable'
          this.failures.set(key, why)
          this.lastFailure = { key, reason: why }
        }
        resolve(Boolean(ok))
      }
      try { ws = new WebSocket(url) } catch (error) {
        this.log?.warn?.(`[pluribus] LAN connect ${label} failed: ${error?.message || error}`)
        finish(false, 'unreachable')
        return
      }
      this.dialSockets.add(ws)
      timer = setTimeout(() => {
        finish(false, 'timeout')
        try { ws.close() } catch { /* ignore */ }
      }, pairing ? this.pairConnectTimeoutMs : this.connectTimeoutMs)
      timer.unref?.()

      ws.addEventListener('open', () => {
        try {
          ws.send(JSON.stringify({
            type: 'lan.hello', protocol: PROTOCOL, deviceId: this.core.deviceId,
            name: this.core.deviceName, card: typeof this.core.card === 'function' ? this.core.card() : undefined,
            ...(pairing ? { pairCode: code } : {}),
            ...(typeof this.core.lanHelloProof === 'function' ? this.core.lanHelloProof() : {}),
          }))
        } catch (error) {
          this.log?.warn?.(`[pluribus] LAN hello send failed: ${error?.message || error}`)
          try { ws.close() } catch { /* ignore */ }
          finish(false, 'unreachable')
        }
      })

      ws.addEventListener('message', (ev) => {
        let msg
        try { msg = JSON.parse(String(ev.data)) } catch { return }
        // A dial that already timed out / failed must not adopt a late welcome.
        if (!conn && done) return
        if (!conn) {
          if (msg?.type === 'lan.reject') {
            const reason = typeof msg.reason === 'string' && msg.reason ? msg.reason : 'pair-rejected'
            finish(false, reason)
            try { ws.close() } catch { /* ignore */ }
            return
          }
          if (msg?.type !== 'lan.welcome') return
          if (msg.protocol !== undefined && msg.protocol !== PROTOCOL) {
            finish(false, 'bad-welcome')
            try { ws.close() } catch { /* ignore */ }
            return
          }
          const id = String(msg.deviceId || expected || '')
          if (!id || id === this.core.deviceId) {
            finish(false, 'bad-welcome')
            try { ws.close() } catch { /* ignore */ }
            return
          }
          // When we dialed a known device, the welcome must confirm that identity.
          if (expected && id !== expected) {
            this.log?.warn?.(`[pluribus] LAN welcome deviceId mismatch: expected ${expected}, got ${id}`)
            finish(false, 'device-mismatch')
            try { ws.close() } catch { /* ignore */ }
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
        finish(false, 'unreachable')
      })
      ws.addEventListener('error', () => {
        // 'close' follows; resolve the promise now so callers don't wait for it.
        finish(false, 'unreachable')
      })
    })
    entry.promise = promise
    if (entry.settled) return promise
    this.dialing.set(key, promise)
    return promise
  }

  /**
   * Why did the last dial for this endpoint/code fail? Returns '' when the most
   * recent dial for this exact key succeeded (or no dial happened / is still open).
   * Possible values: any reason sent by the acceptor in `lan.reject` (e.g.
   * pair-rejected, blocked, no-code-open, code-mismatch, code-expired, code-burned,
   * missing-signature, bad-signature, unknown-peer, accept-error) or a dialer-side
   * reason: unreachable, timeout, bad-welcome, device-mismatch.
   */
  connectFailure(host, port, pairCode) {
    const h = String(host || '').trim()
    const p = Number(port)
    if (!h || !Number.isInteger(p)) return ''
    const code = pairCode === undefined || pairCode === null ? '' : String(pairCode)
    return this.failures.get(`${h}:${p}:${code}`) || ''
  }

  /**
   * No-code probe: dial a possible pairing endpoint and learn its public LAN
   * identity + LAN port/addresses, without pairing, authenticating, or touching
   * any core state. Never throws; resolves one of:
   *   { ok:true, deviceId, name, lanPort, lanAddrs }
   *   { ok:false, reason }  reason ∈ 'lan-off' | 'invalid-host-port' | 'timeout'
   *                         | 'refused' | 'unreachable' | 'bad-probe' | 'self'
   *
   * "refused" is best-effort: Node's WebSocket 'error' event is a bare
   * TypeError with no `code` on some runtimes. We look for ECONNREFUSED /
   * "connection refused" in `error.code`, `error.errors[].code`, `error.cause`
   * and `error.message`; if none of those carry it the failure is reported as
   * 'unreachable' (which also covers DNS / other network errors).
   */
  probe(host, port, options = {}) {
    if (!this.started) return Promise.resolve({ ok: false, reason: 'lan-off' })
    const h = String(host || '').trim()
    const p = Number(port)
    if (!h || !Number.isInteger(p) || p < 1 || p > 65535) {
      return Promise.resolve({ ok: false, reason: 'invalid-host-port' })
    }
    const key = `${h}:${p}`
    const existing = this.probing.get(key)
    if (existing) return existing
    const timeout = positiveNumber(options?.timeoutMs, this.connectTimeoutMs)
    const urlHost = h.includes(':') && !h.startsWith('[') ? `[${h}]` : h
    const url = `ws://${urlHost}:${p}${LAN_PATH}`

    const entry = { settled: false, cancel: null }
    const promise = new Promise((resolve) => {
      let ws
      let done = false
      let timer = null
      let cancel = null
      const finish = (result) => {
        if (done) return
        done = true
        entry.settled = true
        if (timer) { clearTimeout(timer); timer = null }
        if (this.probing.get(key) === entry.promise) this.probing.delete(key)
        if (cancel) this.probeCancels.delete(cancel)
        resolve(result)
      }
      cancel = () => {
        finish({ ok: false, reason: 'lan-off' })
        try { ws?.close?.() } catch { /* ignore */ }
      }
      entry.cancel = cancel
      this.probeCancels.add(cancel)
      try {
        ws = new WebSocket(url)
      } catch {
        finish({ ok: false, reason: 'unreachable' })
        return
      }
      this.dialSockets.add(ws)
      timer = setTimeout(() => {
        finish({ ok: false, reason: 'timeout' })
        try { ws.close() } catch { /* ignore */ }
      }, timeout)
      timer.unref?.()

      ws.addEventListener('open', () => {
        if (done) return
        try {
          // Probe hello: no pairCode, no card, no signature. The server answers
          // with `lan.probe` and closes; it must not treat us as paired.
          ws.send(JSON.stringify({
            type: 'lan.hello', protocol: PROTOCOL, probe: true,
            deviceId: this.core.deviceId, name: this.core.deviceName,
          }))
        } catch {
          finish({ ok: false, reason: 'unreachable' })
          try { ws.close() } catch { /* ignore */ }
        }
      })

      ws.addEventListener('message', (ev) => {
        if (done) return
        let msg
        try { msg = JSON.parse(String(ev.data)) } catch {
          finish({ ok: false, reason: 'bad-probe' })
          try { ws.close() } catch { /* ignore */ }
          return
        }
        // A probe-capable server answers `lan.probe`; anything else (lan.reject
        // from an old build, a welcome, a frame...) means we cannot probe it.
        if (msg?.type !== 'lan.probe') {
          finish({ ok: false, reason: 'bad-probe' })
          try { ws.close() } catch { /* ignore */ }
          return
        }
        const parsed = parseProbeReply(msg, this.core.deviceId)
        finish(parsed)
        try { ws.close() } catch { /* ignore */ }
      })

      ws.addEventListener('close', () => {
        this.dialSockets.delete(ws)
        if (!done) finish({ ok: false, reason: 'unreachable' })
      })
      ws.addEventListener('error', (ev) => {
        const err = ev?.error ?? ev
        const refused = isConnectionRefusedError(err)
        finish({ ok: false, reason: refused ? 'refused' : 'unreachable' })
        try { ws.close() } catch { /* ignore */ }
      })
    })
    entry.promise = promise
    if (entry.settled) return promise
    this.probing.set(key, promise)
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
