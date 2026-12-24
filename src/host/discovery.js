/**
 * LAN auto-discovery for pluribus, using only `node:dgram` (zero dependencies).
 *
 * Every device that runs the LAN listener broadcasts a small UDP beacon every
 * `intervalMs` (default 5s) on `discoveryPort` (default 8789):
 *
 *   { v:1, type:'pluribus.beacon', deviceId, name, platform, lanPort, lanAddrs:[...], ts, pairFlow?:'inviter-codes' }
 *
 * Beacons are **untrusted**: they are only a hint for the UI ("this device is
 * around, here is its LAN endpoint"). They must never be treated as pairing or
 * authentication. Real trust still goes through the 6-digit pairing code and
 * the signed `lan.hello` / `lan.welcome` handshake in lan.js.
 *
 * A device may send a unicast `pair.invite` datagram to the beacon's source
 * endpoint (same UDP socket, same port):
 *
 *   { type:'pair.invite', inviteId, from:{deviceId,name,platform,lanPort,lanAddrs}, expiresAt, flow?:'inviter-codes' }
 *
 * Receiving an invite only triggers a UI prompt (`core.onPairInvite`). Pairing
 * has exactly ONE code side: the INVITED device generates and shows the 6-digit
 * code and only clicks Accept; the INVITER types that code and dials. So on
 * accept (or reject) the invited device answers the source endpoint of the
 * invite — the `meta` passed to `core.onPairInvite` — with a unicast datagram:
 *
 *   { type:'pair.accept', inviteId, from:{deviceId,name,platform,lanPort,lanAddrs}, expiresAt }
 *   { type:'pair.reject', inviteId, from:{deviceId,name}, expiresAt }
 *
 * These cannot travel as LAN/relay frames yet: at that moment the two devices
 * do not share a LAN or relay connection. `pair.accept` describes the ACCEPTOR
 * (the invited side showing the code) and carries its own dialable LAN endpoint:
 * `from.lanPort` must be a valid TCP port (1..65535) and `from.lanAddrs` a valid
 * address list, otherwise the datagram is ignored. The inviter then dials that
 * endpoint with the code shown on the invited side, sent in `lan.hello.pairCode`.
 * `pair.reject` needs no endpoint; it keeps only `from.deviceId` + `from.name`.
 *
 * Both replies are sent with `discovery.respond({ host, port }, payload)` to the
 * invite's source endpoint (`meta.host` / `meta.port`).
 *
 * Public API (used by core.js):
 *
 *   const discovery = new DiscoveryService(core, { port, host, intervalMs, ttlMs,
 *       enabled, broadcastAddresses, sendAddresses, log, onBeacon, onChange })
 *   // also accepted: new DiscoveryService({ core, port, ... })
 *   await discovery.start()            // -> bound UDP port, or null when disabled/failed
 *   discovery.stop()                   // closes the socket, clears timers + discovered map
 *   discovery.list()                   // -> [{deviceId,name,platform,lanPort,lanAddrs,lastSeen,host,port}]
 *   discovery.invite(deviceId, payload?) // -> invite object | null
 *   discovery.invitePair({ deviceId })   // same as invite(deviceId)
 *   discovery.respond(target, payload)   // -> boolean; unicast payload to target {host,port}
 *
 * Core hooks consulted (all optional):
 *   core.deviceId, core.deviceName, core.lanPort, core.lanAddrs   -> beacon contents
 *   core.onDiscoveryBeacon(record)                                 -> a valid beacon arrived
 *   core.onPairInvite(invite, meta)                                -> valid pair.invite (meta {host,port})
 *   core.onPairAccept(invite, meta)                                -> valid pair.accept (meta {host,port})
 *   core.onPairReject(invite, meta)                                -> valid pair.reject (meta {host,port})
 *   core.onDiscoveryChange(list)                                   -> discovered list changed
 *
 * The invite payload may carry `{ inviteId, expiresAt, from }` from core; any
 * field not supplied is generated here (`inviteId` = randomUUID, `expiresAt` =
 * now + 5 min, `from` = this device's beacon identity). The returned invite is
 * exactly what was sent.
 */
import { createSocket } from 'node:dgram'
import { randomUUID } from 'node:crypto'
import { networkInterfaces } from 'node:os'

export const BEACON_TYPE = 'pluribus.beacon'
export const PAIR_INVITE_TYPE = 'pair.invite'
export const PAIR_ACCEPT_TYPE = 'pair.accept'
export const PAIR_REJECT_TYPE = 'pair.reject'
export const DISCOVERY_PORT = 8789
export const DEFAULT_INTERVAL_MS = 5_000
export const DEFAULT_TTL_MS = 15_000
export const DEFAULT_INVITE_TTL_MS = 10 * 60 * 1000 // = PAIR_INVITE_TTL_MS (10 min, see protocol.js)
export const MAX_UDP_MESSAGE = 16 * 1024
const MAX_ADDRS = 16

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function cleanString(value, maxLength) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text || text.length > maxLength) return null
  // Control characters make logs/UI messy; reject them instead of sanitizing.
  if (/[\u0000-\u001f\u007f]/.test(text)) return null
  return text
}

function cleanAddressList(value) {
  if (!Array.isArray(value) || value.length > MAX_ADDRS) return null
  const out = []
  for (const item of value) {
    const text = cleanString(item, 64)
    if (!text) return null
    out.push(text)
  }
  return out
}

function cleanPort(value, allowZero = false) {
  if (typeof value !== 'number' || !Number.isInteger(value)) return null
  const min = allowZero ? 0 : 1
  if (value < min || value > 65535) return null
  return value
}

/** Validate an untrusted beacon object. Returns a normalized beacon or null. */
export function validateBeacon(input, { selfId = '', now = Date.now(), ttlMs = DEFAULT_TTL_MS } = {}) {
  if (!isPlainObject(input)) return null
  if (input.v !== 1 || input.type !== BEACON_TYPE) return null
  const deviceId = cleanString(input.deviceId, 128)
  if (!deviceId || (selfId && deviceId === selfId)) return null
  const name = cleanString(input.name, 64)
  if (!name) return null
  const platform = cleanString(input.platform, 32)
  if (!platform) return null
  const lanPort = cleanPort(input.lanPort)
  if (!lanPort) return null
  const lanAddrs = cleanAddressList(input.lanAddrs)
  if (!lanAddrs) return null
  if (typeof input.ts !== 'number' || !Number.isFinite(input.ts)) return null
  // Allow small clock skew in both directions, but reject stale or far-future beacons.
  if (Math.abs(now - input.ts) > ttlMs) return null
  // Capability hint for the pairing flow: builds that understand "the INVITER
  // types the invited device's code" advertise it; older builds omit it. The
  // inviter UI uses its absence to say "old peer, use QR/manual" instead of
  // silently waiting for an accept that will never come. Unknown values are
  // dropped (treated as legacy), never trusted.
  const pairFlow = input.pairFlow === 'inviter-codes' ? 'inviter-codes' : undefined
  return { v: 1, type: BEACON_TYPE, deviceId, name, platform, lanPort, lanAddrs, ts: input.ts, ...(pairFlow ? { pairFlow } : {}) }
}

/** Validate an untrusted pair.invite datagram. Returns a normalized invite or null. */
export function validatePairInvite(input, { selfId = '', now = Date.now() } = {}) {
  if (!isPlainObject(input)) return null
  if (input.type !== PAIR_INVITE_TYPE) return null
  const inviteId = cleanString(input.inviteId, 128)
  if (!inviteId) return null
  if (!isPlainObject(input.from)) return null
  const fromId = cleanString(input.from.deviceId, 128)
  if (!fromId || (selfId && fromId === selfId)) return null
  const fromName = input.from.name === undefined ? '' : (typeof input.from.name === 'string' ? input.from.name.trim().slice(0, 64) : null)
  if (fromName === null) return null
  const fromPlatform = input.from.platform === undefined ? '' : (typeof input.from.platform === 'string' ? input.from.platform.trim().slice(0, 32) : null)
  if (fromPlatform === null) return null
  const fromPort = input.from.lanPort === undefined ? 0 : cleanPort(input.from.lanPort)
  if (fromPort === null) return null
  let fromAddrs = []
  if (input.from.lanAddrs !== undefined) {
    fromAddrs = cleanAddressList(input.from.lanAddrs)
    if (!fromAddrs) return null
  }
  if (typeof input.expiresAt !== 'number' || !Number.isFinite(input.expiresAt)) return null
  if (input.expiresAt <= now) return null
  // Flow hint: `inviter-codes` means the INVITER types the invited device's code
  // after the invited device accepts and shows one. Older builds omit it (or send
  // nothing) — the inviter UI must then offer the legacy/QR/manual route instead
  // of silently waiting. Any other value is simply dropped (treated as legacy).
  const flow = input.flow === 'inviter-codes' ? 'inviter-codes' : undefined
  return {
    type: PAIR_INVITE_TYPE,
    inviteId,
    from: { deviceId: fromId, name: fromName, platform: fromPlatform, lanPort: fromPort, lanAddrs: fromAddrs },
    expiresAt: input.expiresAt,
    ...(flow ? { flow } : {}),
  }
}

/**
 * Optional display string (name/platform), normalized exactly like
 * validatePairInvite: absent -> '', otherwise trimmed and truncated to maxLength;
 * any other type is rejected.
 */
function cleanOptionalString(value, maxLength) {
  if (value === undefined) return ''
  if (typeof value !== 'string') return null
  return value.trim().slice(0, maxLength)
}

/**
 * Validate an untrusted pair.accept datagram. Returns a normalized accept or null.
 * `from` is the ACCEPTOR (the invited side that shows the code and will receive
 * the dial): its lanPort and lanAddrs must be present and valid so the inviter
 * can dial it.
 */
export function validatePairAccept(input, { selfId = '', now = Date.now() } = {}) {
  if (!isPlainObject(input)) return null
  if (input.type !== PAIR_ACCEPT_TYPE) return null
  const inviteId = cleanString(input.inviteId, 128)
  if (!inviteId) return null
  if (!isPlainObject(input.from)) return null
  const fromId = cleanString(input.from.deviceId, 128)
  if (!fromId || (selfId && fromId === selfId)) return null
  const fromName = cleanOptionalString(input.from.name, 64)
  if (fromName === null) return null
  const fromPlatform = cleanOptionalString(input.from.platform, 32)
  if (fromPlatform === null) return null
  const fromPort = cleanPort(input.from.lanPort)
  if (!fromPort) return null
  const fromAddrs = cleanAddressList(input.from.lanAddrs)
  if (!fromAddrs) return null
  if (typeof input.expiresAt !== 'number' || !Number.isFinite(input.expiresAt)) return null
  if (input.expiresAt <= now) return null
  return {
    type: PAIR_ACCEPT_TYPE,
    inviteId,
    from: { deviceId: fromId, name: fromName, platform: fromPlatform, lanPort: fromPort, lanAddrs: fromAddrs },
    expiresAt: input.expiresAt,
  }
}

/**
 * Validate an untrusted pair.reject datagram. Returns a normalized reject or null.
 * A reject dials nothing, so only deviceId + name are kept; any other `from`
 * fields (e.g. lanPort/lanAddrs) are ignored.
 */
export function validatePairReject(input, { selfId = '', now = Date.now() } = {}) {
  if (!isPlainObject(input)) return null
  if (input.type !== PAIR_REJECT_TYPE) return null
  const inviteId = cleanString(input.inviteId, 128)
  if (!inviteId) return null
  if (!isPlainObject(input.from)) return null
  const fromId = cleanString(input.from.deviceId, 128)
  if (!fromId || (selfId && fromId === selfId)) return null
  const fromName = cleanOptionalString(input.from.name, 64)
  if (fromName === null) return null
  if (typeof input.expiresAt !== 'number' || !Number.isFinite(input.expiresAt)) return null
  if (input.expiresAt <= now) return null
  return {
    type: PAIR_REJECT_TYPE,
    inviteId,
    from: { deviceId: fromId, name: fromName },
    expiresAt: input.expiresAt,
  }
}

function ipv4ToInt(ip) {
  const parts = String(ip).split('.').map(Number)
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0
}

function intToIpv4(n) {
  return [24, 16, 8, 0].map(shift => (n >>> shift) & 255).join('.')
}

/** Broadcast addresses for the current interfaces plus the limited broadcast. */
export function defaultBroadcastAddresses() {
  const out = new Set(['255.255.255.255'])
  try {
    for (const addrs of Object.values(networkInterfaces())) {
      for (const addr of addrs || []) {
        const family = addr.family === 4 ? 'IPv4' : addr.family
        if (family !== 'IPv4' || addr.internal) continue
        const ip = ipv4ToInt(addr.address)
        const mask = ipv4ToInt(addr.netmask)
        if (ip === null || mask === null) continue
        const broadcast = (ip | (~mask >>> 0)) >>> 0
        if (broadcast !== ip) out.add(intToIpv4(broadcast))
      }
    }
  } catch { /* ignore */ }
  return [...out]
}

export class DiscoveryService {
  /**
   * @param {object} core  PluribusCore (or a stub with deviceId/deviceName/lanPort/lanAddrs)
   * @param {object} [options]
   */
  constructor(core, options = {}) {
    // Tolerate a single options object: new DiscoveryService({ core, ... })
    if (isPlainObject(core) && isPlainObject(core.core) && Object.keys(options).length === 0) {
      options = { ...core }
      core = options.core
    }
    this.core = core || {}
    this.port = options.port ?? options.discoveryPort ?? DISCOVERY_PORT
    this.preferredPort = Number(this.port) === 0 ? 0 : (cleanPort(Number(this.port)) ?? DISCOVERY_PORT)
    this.host = options.host || '0.0.0.0'
    this.intervalMs = Number(options.intervalMs) > 0 ? Number(options.intervalMs) : DEFAULT_INTERVAL_MS
    this.ttlMs = Number(options.ttlMs) > 0 ? Number(options.ttlMs) : DEFAULT_TTL_MS
    this.enabled = options.enabled !== false && options.discovery !== false
    this.log = options.log || this.core.log
    this.onBeacon = typeof options.onBeacon === 'function' ? options.onBeacon : null
    this.onChange = typeof options.onChange === 'function' ? options.onChange : null
    this.getBeacon = typeof options.getBeacon === 'function' ? options.getBeacon : null
    // Addresses to send beacons to. Strings use the service port; objects may
    // carry their own port (tests/unicast targets). `broadcastAddresses` is an alias.
    const send = options.sendAddresses ?? options.broadcastAddresses ?? null
    this.sendTargets = Array.isArray(send) ? send : (typeof send === 'string' ? [send] : null)
    this.socket = null
    this.timer = null
    this.pruneTimer = null
    this.started = false
    this.boundPort = null
    this.discovered = new Map() // deviceId -> record
    this.lastBeacon = null
    this.lastError = null
  }

  /** Bind the UDP socket and start beaconing. Returns the bound port (or null). */
  async start() {
    if (this.started) return this.boundPort
    if (!this.enabled) return null
    let socket
    try {
      socket = createSocket({ type: 'udp4', reuseAddr: true })
      await new Promise((resolve, reject) => {
        const onError = (error) => { socket.removeListener('listening', onListening); reject(error) }
        const onListening = () => { socket.removeListener('error', onError); resolve() }
        socket.once('error', onError)
        socket.once('listening', onListening)
        try { socket.bind(this.preferredPort, this.host) } catch (error) { reject(error) }
      })
      socket.on('error', (error) => {
        this.lastError = { code: error?.code || 'error', message: error?.message || String(error) }
        this.log?.warn?.(`[pluribus] discovery socket error: ${error?.message || error}`)
      })
      try { socket.setBroadcast(true) } catch { /* some hosts refuse; unicast still works */ }
      socket.on('message', (buffer, rinfo) => this._onDatagram(buffer, rinfo))
    } catch (error) {
      try { socket?.close() } catch { /* ignore */ }
      this.lastError = { code: error?.code || 'error', message: error?.message || String(error) }
      this.log?.warn?.(`[pluribus] discovery unavailable: ${error?.message || error}`)
      return null
    }
    this.socket = socket
    this.boundPort = socket.address().port
    this.port = this.boundPort
    this.started = true
    this.lastError = null
    this.timer = setInterval(() => this.sendBeacon(), this.intervalMs)
    this.timer.unref?.()
    this.pruneTimer = setInterval(() => this.prune(), Math.max(1000, Math.min(this.ttlMs, this.intervalMs)))
    this.pruneTimer.unref?.()
    // Announce immediately so peers do not wait a full interval.
    this.sendBeacon()
    return this.boundPort
  }

  stop() {
    this.started = false
    if (this.timer) { clearInterval(this.timer); this.timer = null }
    if (this.pruneTimer) { clearInterval(this.pruneTimer); this.pruneTimer = null }
    const socket = this.socket
    this.socket = null
    if (socket) { try { socket.close() } catch { /* already closed */ } }
    this.boundPort = null
    this.discovered.clear()
    this._changed()
  }

  /** Current (non-expired) discovered devices, most recently seen first. */
  list() {
    this.prune()
    return [...this.discovered.values()]
      .map(record => ({ ...record, lanAddrs: [...record.lanAddrs] }))
      .sort((a, b) => b.lastSeen - a.lastSeen)
  }

  /** Alias for core.listDiscovered() (`{deviceId,name,platform,lanPort,lanAddrs,lastSeen}` + host/port/ts). */
  listDiscovered() { return this.list() }

  /** Drop entries whose last beacon is older than ttlMs. */
  prune(now = Date.now()) {
    let removed = false
    for (const [id, record] of this.discovered) {
      if (now - record.lastSeen > this.ttlMs) { this.discovered.delete(id); removed = true }
    }
    if (removed) this._changed()
    return removed
  }

  /** The beacon payload this device advertises (or null when LAN is not listening). */
  beaconPayload(now = Date.now()) {
    if (this.getBeacon) {
      const custom = this.getBeacon()
      return custom && typeof custom === 'object' ? custom : null
    }
    const lanPort = Number(this.core.lanPort)
    if (!Number.isInteger(lanPort) || lanPort < 1 || lanPort > 65535) return null
    const rawAddrs = Array.isArray(this.core.lanAddrs) ? this.core.lanAddrs : []
    const lanAddrs = rawAddrs
      .map(item => (typeof item === 'string' ? item : item?.address))
      .filter(item => typeof item === 'string' && item.length > 0 && item.length <= 64)
      .slice(0, MAX_ADDRS)
    return {
      v: 1,
      type: BEACON_TYPE,
      deviceId: String(this.core.deviceId || ''),
      name: String(this.core.deviceName || '').slice(0, 64),
      platform: process.platform,
      lanPort,
      lanAddrs,
      ts: now,
      pairFlow: 'inviter-codes',
    }
  }

  _targets() {
    const list = this.sendTargets ?? defaultBroadcastAddresses()
    const out = []
    for (const item of list) {
      if (typeof item === 'string') out.push({ host: item, port: this.boundPort })
      else if (item && typeof item === 'object') {
        const host = typeof item.host === 'string' ? item.host : (typeof item.address === 'string' ? item.address : '')
        const port = Number.isInteger(item.port) ? item.port : this.boundPort
        if (host && port > 0 && port <= 65535) out.push({ host, port })
      }
    }
    return out
  }

  /** Log a send failure at most once per minute per target (broadcast often fails on hosts without a route). */
  _sendError(host, port, error) {
    const nowMs = Date.now()
    const key = `${host}:${port}`
    this._warnedAt = this._warnedAt || new Map()
    const last = this._warnedAt.get(key) || 0
    if (nowMs - last < 60_000) return
    this._warnedAt.set(key, nowMs)
    this.log?.warn?.(`[pluribus] discovery send to ${host}:${port} failed: ${error?.message || error}`)
  }

  _send(obj, host, port) {
    const socket = this.socket
    if (!socket || !this.started) return false
    let buffer
    try { buffer = Buffer.from(JSON.stringify(obj), 'utf8') } catch { return false }
    try {
      socket.send(buffer, port, host, (error) => {
        if (error) this._sendError(host, port, error)
      })
      return true
    } catch (error) {
      this._sendError(host, port, error)
      return false
    }
  }

  /**
   * Send one unicast UDP datagram to `target` ({ host, port }).
   * Used to answer a received pair.invite: the invited side sends its
   * pair.accept / pair.reject to the invite's source endpoint (`meta.host` and
   * `meta.port` from core.onPairInvite). The payload is serialized as-is and
   * never mutated. Returns true when the datagram was handed to the socket;
   * false for an invalid target or when the service is not running.
   */
  respond(target, payload) {
    if (!this.started || !this.socket) return false
    if (!isPlainObject(target)) return false
    if (typeof target.host !== 'string') return false
    const host = target.host.trim()
    if (!host || host.length > 255 || /[\u0000-\u001f\u007f\s]/.test(host)) return false
    const port = cleanPort(target.port)
    if (!port) return false
    return this._send(payload, host, port)
  }

  /** Broadcast the current beacon (no-op when the LAN listener has no port yet). */
  sendBeacon() {
    if (!this.started) return 0
    const payload = this.beaconPayload()
    if (!payload) return 0
    if (payload.v !== 1 || payload.type !== BEACON_TYPE) return 0
    this.lastBeacon = payload
    let sent = 0
    for (const target of this._targets()) if (this._send(payload, target.host, target.port)) sent += 1
    return sent
  }

  _changed() {
    let list = []
    try { list = this._snapshot() } catch { list = [] }
    try { this.onChange?.(list) } catch { /* ignore */ }
    try { this.core?.onDiscoveryChange?.(list) } catch { /* ignore */ }
  }

  _snapshot() {
    const now = Date.now()
    return [...this.discovered.values()]
      .filter(record => now - record.lastSeen <= this.ttlMs)
      .map(record => ({ ...record, lanAddrs: [...record.lanAddrs] }))
      .sort((a, b) => b.lastSeen - a.lastSeen)
  }

  _onDatagram(buffer, rinfo) {
    if (!buffer || buffer.length > MAX_UDP_MESSAGE) return
    let msg
    try { msg = JSON.parse(buffer.toString('utf8')) } catch { return }
    if (!isPlainObject(msg)) return
    const now = Date.now()
    if (msg.type === BEACON_TYPE) {
      const beacon = validateBeacon(msg, { selfId: String(this.core?.deviceId || ''), now, ttlMs: this.ttlMs })
      if (!beacon) return
      const record = {
        deviceId: beacon.deviceId,
        name: beacon.name,
        platform: beacon.platform,
        lanPort: beacon.lanPort,
        lanAddrs: beacon.lanAddrs,
        lastSeen: now,
        ts: beacon.ts,
        host: rinfo?.address || '',
        port: rinfo?.port || beacon.lanPort,
        // '' means an older build (no `pairFlow` in its beacon) → inviter UI degrades.
        pairFlow: beacon.pairFlow || '',
      }
      this.discovered.set(beacon.deviceId, record)
      try { this.onBeacon?.(record) } catch { /* ignore */ }
      try { this.core?.onDiscoveryBeacon?.(record) } catch { /* ignore */ }
      this._changed()
      return
    }
    if (msg.type === PAIR_INVITE_TYPE) {
      const invite = validatePairInvite(msg, { selfId: String(this.core?.deviceId || ''), now })
      if (!invite) return
      try { this.core?.onPairInvite?.(invite, { host: rinfo?.address || '', port: rinfo?.port || 0 }) } catch (error) {
        this.log?.warn?.(`[pluribus] pair invite handler failed: ${error?.message || error}`)
      }
      return
    }
    if (msg.type === PAIR_ACCEPT_TYPE) {
      const invite = validatePairAccept(msg, { selfId: String(this.core?.deviceId || ''), now })
      if (!invite) return
      try { this.core?.onPairAccept?.(invite, { host: rinfo?.address || '', port: rinfo?.port || 0 }) } catch (error) {
        this.log?.warn?.(`[pluribus] pair accept handler failed: ${error?.message || error}`)
      }
      return
    }
    if (msg.type === PAIR_REJECT_TYPE) {
      const invite = validatePairReject(msg, { selfId: String(this.core?.deviceId || ''), now })
      if (!invite) return
      try { this.core?.onPairReject?.(invite, { host: rinfo?.address || '', port: rinfo?.port || 0 }) } catch (error) {
        this.log?.warn?.(`[pluribus] pair reject handler failed: ${error?.message || error}`)
      }
    }
  }

  /**
   * Send a unicast pair.invite to a discovered device.
   * Returns the invite object on success, or null when the device is unknown/expired.
   */
  invite(deviceId, payload = {}) {
    const id = String(deviceId || '')
    const record = this.discovered.get(id)
    if (!record || Date.now() - record.lastSeen > this.ttlMs) return null
    const now = Date.now()
    const rawAddrs = Array.isArray(this.core.lanAddrs) ? this.core.lanAddrs : []
    const lanAddrs = rawAddrs
      .map(item => (typeof item === 'string' ? item : item?.address))
      .filter(item => typeof item === 'string' && item.length > 0)
      .slice(0, MAX_ADDRS)
    const from = (payload && isPlainObject(payload.from))
      ? { ...payload.from }
      : { deviceId: String(this.core.deviceId || ''), name: String(this.core.deviceName || ''), platform: process.platform, lanPort: Number(this.core.lanPort) || 0, lanAddrs }
    const invite = {
      type: PAIR_INVITE_TYPE,
      inviteId: typeof payload?.inviteId === 'string' && payload.inviteId ? payload.inviteId.slice(0, 128) : randomUUID(),
      from,
      expiresAt: Number.isFinite(payload?.expiresAt) ? Number(payload.expiresAt) : now + DEFAULT_INVITE_TTL_MS,
    }
    // Optional flow hint (pairing rework): `inviter-codes` tells the invited side
    // that the INVITER will type the code the invited side shows after accepting.
    if (payload?.flow === 'inviter-codes') invite.flow = 'inviter-codes'
    if (invite.expiresAt <= now) invite.expiresAt = now + DEFAULT_INVITE_TTL_MS
    const host = record.host || record.lanAddrs?.[0]
    const port = record.port || record.lanPort
    if (!host || !port) return null
    if (!this._send(invite, host, port)) return null
    return invite
  }

  /** Alias matching the core's `invitePair({ deviceId })` signature. */
  invitePair(options = {}) {
    return this.invite(options.deviceId, options)
  }
}

/** Convenience factory: `const discovery = createDiscoveryService(core, options)`. */
export function createDiscoveryService(core, options = {}) {
  return new DiscoveryService(core, options)
}
