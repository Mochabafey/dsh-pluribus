#!/usr/bin/env node
/**
 * pluribus relay: rendezvous + frame forwarding only.
 * It keeps no rooms, no messages, no tasks. Offline peers get a short, bounded
 * in-memory queue (TTL) that is dropped on restart; devices can always ask an
 * online peer for history.
 */
import { createServer } from 'node:http'
import { createUpgradeHandler } from './ws-server.js'
import { RELAY, PROTOCOL } from '../src/shared/protocol.js'

const PORT = Number(process.env.PLURIBUS_RELAY_PORT || process.env.PORT || 8787)
const HOST = process.env.PLURIBUS_RELAY_HOST || '0.0.0.0'
const TOKEN = process.env.PLURIBUS_RELAY_TOKEN || ''
const OFFLINE_TTL_MS = Number(process.env.PLURIBUS_OFFLINE_TTL_MS || 7 * 24 * 3600 * 1000)
const OFFLINE_MAX = Number(process.env.PLURIBUS_OFFLINE_MAX || 500)
const MAX_FRAME = Number(process.env.PLURIBUS_MAX_FRAME || 1024 * 1024)

/** deviceId -> { conn, card, endpoints, lastSeen } */
const online = new Map()
/** deviceId -> [{ frame, expiresAt }] */
const offline = new Map()

function log(...args) { console.log(new Date().toISOString(), ...args) }

function cardSummary(card) {
  if (!card) return null
  return {
    deviceId: card.deviceId, name: card.name, kind: card.kind, platform: card.platform,
    dshVersion: card.dshVersion, acceptsDispatch: card.acceptsDispatch,
    dispatchPolicy: card.dispatchPolicy, capabilities: card.capabilities || [],
    publicKey: card.publicKey || '', boxPublicKey: card.boxPublicKey || '', online: true, lastSeen: Date.now(),
    lanEndpoints: card.lanEndpoints || [],
  }
}

function peersMap() {
  const out = {}
  for (const [id, entry] of online) out[id] = cardSummary({ ...entry.card, deviceId: id })
  return out
}

function broadcastDevices() {
  const peers = peersMap()
  for (const entry of online.values()) {
    entry.conn.send(JSON.stringify({ type: RELAY.devices, peers }))
  }
}

function enqueueOffline(deviceId, frame) {
  if (!offline.has(deviceId)) offline.set(deviceId, [])
  const list = offline.get(deviceId)
  list.push({ frame, expiresAt: Date.now() + OFFLINE_TTL_MS })
  while (list.length > OFFLINE_MAX) list.shift()
}

function drainOffline(deviceId) {
  const list = offline.get(deviceId)
  if (!list) return []
  offline.delete(deviceId)
  const now = Date.now()
  return list.filter(item => item.expiresAt > now).map(item => item.frame)
}

setInterval(() => {
  const now = Date.now()
  for (const [id, list] of offline) {
    const kept = list.filter(item => item.expiresAt > now)
    if (kept.length) offline.set(id, kept)
    else offline.delete(id)
  }
}, 60_000).unref?.()

function handleConnection(conn) {
  let deviceId = null
  let authed = false

  const send = (obj) => conn.send(JSON.stringify(obj))

  function requireAuth() {
    if (!authed) send({ type: RELAY.error, code: 'auth/required', message: 'hello first' })
    return authed
  }

  function onMessage(socket, text) {
    let msg
    try { msg = JSON.parse(text) } catch { return }
    if (msg.type === RELAY.hello) {
      if (msg.protocol !== PROTOCOL) {
        send({ type: RELAY.error, code: 'protocol/unsupported', message: `protocol ${PROTOCOL} required` })
        socket.destroy()
        return
      }
      if (TOKEN && msg.token !== TOKEN) {
        send({ type: RELAY.error, code: 'auth/forbidden', message: 'bad relay token' })
        socket.destroy()
        return
      }
      const nextId = String(msg.deviceId || '')
      if (!nextId) { send({ type: RELAY.error, code: 'bad-request', message: 'deviceId required' }); socket.destroy(); return }
      // A repeated hello on the same socket must not leave the old id behind as a ghost.
      if (deviceId && deviceId !== nextId && online.get(deviceId)?.conn === conn) online.delete(deviceId)
      // Another live socket claiming the same id takes over: close the older one.
      const previous = online.get(nextId)
      if (previous && previous.conn !== conn) { try { previous.conn.close() } catch { /* ignore */ } }
      deviceId = nextId
      authed = true
      const card = { ...(msg.card || {}), deviceId, name: msg.name || msg.card?.name || deviceId }
      online.set(deviceId, { conn, card, endpoints: msg.endpoints || [], lastSeen: Date.now() })
      send({ type: RELAY.welcome, protocol: PROTOCOL, peers: peersMap() })
      for (const frame of drainOffline(deviceId)) send({ type: RELAY.frame, from: frame.from || '', frame: frame.frame })
      broadcastDevices()
      log('online', deviceId, card.name || '')
      return
    }
    if (msg.type === 'card' && deviceId) {
      const entry = online.get(deviceId)
      if (entry) { entry.card = { ...(msg.card || {}), deviceId, name: msg.card?.name || entry.card.name }; broadcastDevices() }
      return
    }
    if (msg.type === RELAY.send) {
      if (!requireAuth()) return
      const to = String(msg.to || '')
      const from = deviceId
      if (!to) return
      const frame = { type: RELAY.frame, from, frame: msg.frame }
      const target = online.get(to)
      if (target) target.conn.send(JSON.stringify(frame))
      else enqueueOffline(to, { from, frame: msg.frame })
      return
    }
    if (msg.type === RELAY.ping) { send({ type: RELAY.pong, time: Date.now() }); return }
    if (msg.type === 'history.request') {
      // A device asks the relay to ask an online peer for its room history.
      if (!requireAuth()) return
      const target = online.get(String(msg.to || ''))
      if (!target) { send({ type: RELAY.error, code: 'device/offline', message: 'peer offline' }); return }
      target.conn.send(JSON.stringify({ type: RELAY.frame, from: deviceId, frame: msg.frame }))
      return
    }
  }

  conn.onMessage = onMessage
  conn.onClose = () => {
    if (deviceId && online.get(deviceId)?.conn === conn) {
      online.delete(deviceId)
      broadcastDevices()
      log('offline', deviceId)
    }
  }
}

const upgrade = createUpgradeHandler((conn) => {
  handleConnection(conn)
  conn.socket.on('message', (text) => conn.onMessage?.(conn.socket, text))
  conn.socket.on('close', () => conn.onClose?.())
}, { maxPayload: MAX_FRAME })

const server = createServer((req, res) => {
  if (req.url === '/healthz') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, protocol: PROTOCOL, online: online.size }))
    return
  }
  res.writeHead(404, { 'content-type': 'text/plain' })
  res.end('pluribus relay')
})

server.on('upgrade', (req, socket, head) => {
  if (!req.url || !req.url.startsWith('/pluribus')) { socket.destroy(); return }
  upgrade(req, socket, head)
})

server.listen(PORT, HOST, () => log(`pluribus relay listening on ${HOST}:${PORT}`))
