/** Shared wire vocabulary for devices and the relay. Plain ESM, no dependencies. */

export const PROTOCOL = 1
export const RELAY_PATH = '/pluribus'
export const RPC_PATH = '/api/pluribus'
export const RPC_ENDPOINT = 'pluribus'

/** Relay-level frame types (device <-> relay). */
export const RELAY = {
  hello: 'hello',
  welcome: 'welcome',
  send: 'send',
  frame: 'frame',
  devices: 'devices',
  ping: 'ping',
  pong: 'pong',
  error: 'error',
}

/** Device-to-device frame types carried inside a relay `frame`. */
export const FRAME = {
  card: 'card',
  roomInvite: 'room.invite',
  roomMessage: 'room.message',
  roomBind: 'room.bind',
  taskCreate: 'task.create',
  taskUpdate: 'task.update',
  taskCancel: 'task.cancel',
  roomHistoryRequest: 'room.history.request',
  roomHistoryResponse: 'room.history.response',
  sealed: 'sealed',
}

/** Message kinds inside a room. */
export const MSG = {
  text: 'text',
  mention: 'mention',
  agentReply: 'agent-reply',
  task: 'task',
  system: 'system',
  snapshot: 'snapshot',
}

export const TASK = {
  queued: 'queued',
  awaitingConfirm: 'awaiting-confirm',
  running: 'running',
  done: 'done',
  failed: 'failed',
  cancelled: 'cancelled',
  rejected: 'rejected',
}

export function newId(prefix = '') {
  const rand = Math.random().toString(36).slice(2, 10)
  return `${prefix}${Date.now().toString(36)}-${rand}`
}

export function now() {
  return Date.now()
}

/** Parse `@name` mentions against known device names. Names may not contain spaces in a mention. */
export function parseMentions(text, devices) {
  const names = devices.map(d => ({ id: d.deviceId, name: d.name, lower: String(d.name || '').toLowerCase() }))
    .filter(d => d.name)
  const seen = new Set()
  const out = []
  const re = /@([^\s@，。,.!?;:：；]+)/g
  let m
  while ((m = re.exec(text)) !== null) {
    const token = m[1].toLowerCase()
    if (token === 'all' || token === '全部') {
      for (const d of names) {
        if (!seen.has(d.id)) { seen.add(d.id); out.push({ deviceId: d.id, name: d.name }) }
      }
      continue
    }
    for (const d of names) {
      if (d.lower === token && !seen.has(d.id)) { seen.add(d.id); out.push({ deviceId: d.id, name: d.name }) }
    }
  }
  return out
}

/** Remove @mention tokens from an instruction so the recipient sees a clean request. */
export function stripMentions(text) {
  return String(text || '').replace(/@([^\s@，。,.!?;:：；]+)/g, '').replace(/\s+/g, ' ').trim()
}

/** Format a room message for injection into a local session. */
export function formatForSession(room, message, selfDeviceId) {
  const who = message.sender?.kind === 'agent'
    ? `${message.sender.name || message.sender.deviceId}（Agent）`
    : (message.sender?.name || message.sender?.deviceId || '未知')
  const roomName = room?.title || room?.id || message.roomId
  const body = message.text || ''
  return `[同乐者群聊 · ${roomName}] ${who}：${body}`
}

export function truncate(text, max) {
  if (typeof text !== 'string') return ''
  return text.length <= max ? text : `${text.slice(0, max)}…（已截断，共 ${text.length} 字符）`
}

/** Strip obvious secrets from text shared with other devices. */
export function redactSecrets(text) {
  if (typeof text !== 'string') return ''
  return text
    .replace(/\b(sk-[A-Za-z0-9_-]{12,})\b/g, '[REDACTED_KEY]')
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{20,})\b/g, '[REDACTED_TOKEN]')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._-]{12,}/g, '$1[REDACTED]')
    .replace(/\b(xox[baprs]-[A-Za-z0-9-]{10,})\b/g, '[REDACTED_TOKEN]')
}
