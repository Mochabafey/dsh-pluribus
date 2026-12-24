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
  pairInvite: 'pair.invite',
  pairAccept: 'pair.accept',
  pairReject: 'pair.reject',
  pairRevoke: 'pair.revoke',
  groupSync: 'group.sync',
  dispatch: 'dispatch',
  roomDeleted: 'room.deleted',
  roomMemberRemoved: 'room.memberRemoved',
  peerBlocked: 'peer.blocked',
  peerRemoved: 'peer.removed',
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

export const PAIR_URI_PREFIX = 'pluribus://pair'

/**
 * Pairing code and pair-invite lifetime: both 10 minutes. `core.newLanPairCode`
 * stamps `lanPairCodeExpiresAt` with `PAIR_CODE_TTL_MS`; `core.invitePair` and
 * `DiscoveryService.invite` use `PAIR_INVITE_TTL_MS`. The two are deliberately
 * equal so a freshly generated code never outlives (or dies before) the invite
 * exchange that hands it over. Tests assert all three constants agree.
 */
export const PAIR_CODE_TTL_MS = 10 * 60 * 1000
export const PAIR_INVITE_TTL_MS = PAIR_CODE_TTL_MS

/**
 * Build the `pluribus://pair?host=…&port=…&code=…&deviceId=…` URI ("" without a host).
 * Compatibility form (v0.3.0); QR codes and the pairing cards use `pairHttpUri`.
 */
export function pairUri({ host, port, code, deviceId } = {}) {
  const h = String(host || '').trim()
  if (!h) return ''
  const params = new URLSearchParams()
  params.set('host', h)
  params.set('port', String(Number(port) || 0))
  if (code) params.set('code', String(code))
  if (deviceId) params.set('deviceId', String(deviceId))
  return `${PAIR_URI_PREFIX}?${params.toString()}`
}

/**
 * Build the http(s) pairing link placed in QR codes:
 * `http://<host>:<port>/pair?host=…&port=…&code=…&deviceId=…`.
 * Opening it in a browser shows the host's self-contained `/pair` page; pasting
 * it into the Pluribus pairing form parses back via `parsePairUri`. Returns ""
 * without a host or a valid TCP port.
 */
export function pairHttpUri({ host, port, code, deviceId } = {}) {
  const h = String(host || '').trim()
  const p = Number(port)
  if (!h || !Number.isInteger(p) || p < 1 || p > 65535) return ''
  const params = new URLSearchParams()
  params.set('host', h)
  params.set('port', String(p))
  if (code) params.set('code', String(code))
  if (deviceId) params.set('deviceId', String(deviceId))
  return `http://${h}:${p}/pair?${params.toString()}`
}

/**
 * Parse a pairing URI → { host, port, code, deviceId } | null.
 * Accepts `pluribus://pair?host=…&port=…&code=…&deviceId=…`, the bare query
 * (`?host=…&port=…`), a loose `…?host=…&port=…` string, and absolute
 * `http(s)://host:port/pair?host=…&port=…&code=…&deviceId=…` web pairing URLs.
 * For http(s) URLs the pathname must be `/pair` (trailing slash ok); a non-empty
 * `host` / valid `port` query param wins over `url.hostname` / `url.port`.
 */
export function parsePairUri(uri) {
  const raw = String(uri || '').trim()
  if (!raw) return null
  if (/^https?:\/\//i.test(raw)) return parsePairHttpUri(raw)
  let query = ''
  if (raw.startsWith(PAIR_URI_PREFIX)) query = raw.slice(PAIR_URI_PREFIX.length).replace(/^\?/, '')
  else if (raw.startsWith('?')) query = raw.slice(1)
  else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return null
  else if (raw.includes('host=') && raw.includes('port=')) query = raw.replace(/^.*?\?/, '')
  else return null
  let params
  try { params = new URLSearchParams(query) } catch { return null }
  const host = String(params.get('host') || '').trim()
  const port = Number(params.get('port'))
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null
  return {
    host,
    port,
    code: String(params.get('code') || '').trim(),
    deviceId: String(params.get('deviceId') || '').trim(),
  }
}

/** Parse an absolute `http(s)://…/pair?…` pairing URL; the query host/port override the authority. */
function parsePairHttpUri(raw) {
  let url
  try { url = new URL(raw) } catch { return null }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  if (url.pathname !== '/pair' && url.pathname !== '/pair/') return null
  const params = url.searchParams
  const host = String(params.get('host') || '').trim() || url.hostname
  // A query `port` that is present must be valid; only an absent one falls back to the URL port.
  const portText = params.has('port') ? String(params.get('port')).trim() : url.port
  if (!host || !/^\d+$/.test(portText)) return null
  const port = Number(portText)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  return {
    host,
    port,
    code: String(params.get('code') || '').trim(),
    deviceId: String(params.get('deviceId') || '').trim(),
  }
}

export function now() {
  return Date.now()
}

/** Words that address every known device (`@all`, `@全体`, `@全体成员`; `@全部` kept for compatibility). */
const ALL_MENTION_WORDS = ['全体成员', '全体', '全部', 'all']

/** A mention token ends at whitespace, punctuation, any other non-word symbol, or the end of the text. */
function isMentionBoundary(ch) {
  return ch === undefined || !/[\p{L}\p{N}_]/u.test(ch)
}

/** Longest token wins; on equal length all > device > group. */
function sortMentionCandidates(candidates) {
  const rank = { all: 0, device: 1, group: 2 }
  return candidates.sort((a, b) => (b.token.length - a.token.length)
    || ((rank[a.kind] ?? 9) - (rank[b.kind] ?? 9)))
}

/** `start` is the index right after the `@`. */
function matchMentionAt(text, start, candidates) {
  for (const candidate of candidates) {
    const end = start + candidate.token.length
    if (end > text.length) continue
    if (text.slice(start, end).toLowerCase() !== candidate.lower) continue
    if (!isMentionBoundary(text[end])) continue
    return candidate
  }
  return null
}

function allMentionCandidates() {
  return ALL_MENTION_WORDS.map(word => ({ kind: 'all', token: word, lower: word.toLowerCase() }))
}

/** One candidate per case-insensitive token, merging a device's name and deviceId matches. */
function deviceMentionCandidates(devices) {
  const byToken = new Map()
  for (const device of devices) {
    if (!device || device.deviceId === undefined || device.deviceId === null || device.deviceId === '') continue
    for (const token of [device.name, device.deviceId]) {
      if (typeof token !== 'string' || !token) continue
      const lower = token.toLowerCase()
      let candidate = byToken.get(lower)
      if (!candidate) {
        candidate = { kind: 'device', token, lower, devices: [] }
        byToken.set(lower, candidate)
      }
      if (!candidate.devices.includes(device)) candidate.devices.push(device)
    }
  }
  return [...byToken.values()]
}

/** Groups match by name. The built-in 「本地」 group (self only) exists even when not persisted. */
function groupMentionCandidates(groups, selfId) {
  const byToken = new Map()
  const add = (group) => {
    if (!group || group.deletedAt || group.deleted === true) return
    if (typeof group.name !== 'string' || !group.name) return
    const lower = group.name.toLowerCase()
    let candidate = byToken.get(lower)
    if (!candidate) {
      candidate = { kind: 'group', token: group.name, lower, groups: [] }
      byToken.set(lower, candidate)
    }
    if (!candidate.groups.includes(group)) candidate.groups.push(group)
  }
  for (const group of groups) add(group)
  if (!byToken.has('本地')) {
    const members = selfId === undefined || selfId === null || selfId === '' ? [] : [selfId]
    add({ id: 'local', name: '本地', memberDeviceIds: members })
  }
  return [...byToken.values()]
}

function uniqueDeviceIds(ids) {
  const out = []
  const seen = new Set()
  for (const raw of Array.isArray(ids) ? ids : []) {
    if (raw === undefined || raw === null || raw === '') continue
    const id = String(raw)
    if (seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

/**
 * Parse `@name` mentions against known devices. Matches device names (which may contain spaces)
 * and deviceIds, longest token first, case-insensitively, with a boundary after the token.
 */
export function parseMentions(text, devices) {
  const source = String(text ?? '')
  const list = (Array.isArray(devices) ? devices : [])
    .filter(d => d && d.deviceId !== undefined && d.deviceId !== null && d.deviceId !== '')
  const candidates = sortMentionCandidates([...deviceMentionCandidates(list), ...allMentionCandidates()])
  const seen = new Set()
  const out = []
  const push = (device) => {
    const key = String(device.deviceId)
    if (seen.has(key)) return
    seen.add(key)
    out.push({ deviceId: device.deviceId, name: device.name })
  }
  let i = 0
  while (i < source.length) {
    const at = source.indexOf('@', i)
    if (at === -1) break
    const candidate = matchMentionAt(source, at + 1, candidates)
    if (!candidate) { i = at + 1; continue }
    if (candidate.kind === 'all') for (const device of list) push(device)
    else for (const device of candidate.devices) push(device)
    i = at + 1 + candidate.token.length
  }
  return out
}

/**
 * Remove @mention tokens from an instruction so the recipient sees a clean request.
 * With `matched` ([{name, deviceId}]) only those tokens (plus @all-style words) are removed,
 * so multi-word names never eat the instruction. Without it, the legacy `@token` strip applies.
 */
export function stripMentions(text, matched) {
  const source = String(text ?? '')
  if (!Array.isArray(matched)) {
    return source.replace(/@([^\s@，。,.!?;:：；]+)/g, '').replace(/\s+/g, ' ').trim()
  }
  const byToken = new Map()
  const addToken = (token) => {
    if (typeof token !== 'string' || !token) return
    const lower = token.toLowerCase()
    if (!byToken.has(lower)) byToken.set(lower, { token, lower })
  }
  for (const match of matched) {
    if (!match) continue
    addToken(match.name)
    addToken(match.deviceId)
  }
  if (matched.length > 0) for (const word of ALL_MENTION_WORDS) addToken(word)
  const candidates = [...byToken.values()].sort((a, b) => b.token.length - a.token.length)
  let out = ''
  let i = 0
  while (i < source.length) {
    if (source[i] === '@') {
      const candidate = matchMentionAt(source, i + 1, candidates)
      if (candidate) { i = i + 1 + candidate.token.length; continue }
    }
    out += source[i]
    i += 1
  }
  return out.replace(/\s+/g, ' ').trim()
}

/**
 * Resolve the leading run of @targets and return the remaining text.
 * `@all`/`@全体`/`@全体成员` → kind 'all' (all devices + self); group names, device names and
 * deviceIds → 'group' / 'device'. Longest token first, case-insensitive, boundary required.
 * Only leading targets are consumed; an unknown @token stops matching and stays in `rest`.
 */
export function resolveTargets(text, options = {}) {
  const opts = options || {}
  const source = String(text ?? '')
  const devices = Array.isArray(opts.devices) ? opts.devices : []
  const groups = Array.isArray(opts.groups)
    ? opts.groups
    : (opts.groups && typeof opts.groups === 'object' ? Object.values(opts.groups) : [])
  const selfId = opts.selfId
  const candidates = sortMentionCandidates([
    ...allMentionCandidates(),
    ...deviceMentionCandidates(devices),
    ...groupMentionCandidates(groups, selfId),
  ])

  const allIds = uniqueDeviceIds([
    ...devices.map(d => (d ? d.deviceId : undefined)),
    selfId,
  ])

  const targets = []
  const seenTargets = new Set()
  const addTarget = (target) => {
    const key = `${target.kind}:${target.id}`
    if (seenTargets.has(key)) return
    seenTargets.add(key)
    targets.push(target)
  }

  let pos = 0
  while (pos < source.length && /\s/.test(source[pos])) pos += 1
  while (source[pos] === '@') {
    const candidate = matchMentionAt(source, pos + 1, candidates)
    if (!candidate) break
    if (candidate.kind === 'all') {
      addTarget({ kind: 'all', id: 'all', name: '全体成员', deviceIds: [...allIds] })
    } else if (candidate.kind === 'group') {
      for (const group of candidate.groups) {
        addTarget({
          kind: 'group',
          id: String(group.id ?? ''),
          name: group.name,
          deviceIds: uniqueDeviceIds(group.memberDeviceIds),
        })
      }
    } else {
      for (const device of candidate.devices) {
        const id = String(device.deviceId)
        addTarget({ kind: 'device', id, name: device.name ?? '', deviceIds: [id] })
      }
    }
    pos += 1 + candidate.token.length
    while (pos < source.length && /\s/.test(source[pos])) pos += 1
  }
  return { targets, rest: source.slice(pos).trim() }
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
