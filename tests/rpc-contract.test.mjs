/**
 * W4 surface-b — contract tests for the §10.3 RPC additions and the 4 new
 * admin tools (pluribus_delete_room / pluribus_kick_device /
 * pluribus_list_groups / pluribus_manage_group).
 *
 * Fake ctx only (same shape as tests/host-extra.test.mjs): no relay process,
 * no LAN listener, no real DSH runtime. `lan: false` keeps sockets closed;
 * discovery is absent so pair.invite is driven through a stub discovery.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import net from 'node:net'
import { apply } from '../index.js'
import { parsePairUri } from '../src/shared/protocol.js'

async function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
  })
}

async function waitFor(fn, { timeoutMs = 3000, intervalMs = 5, label = 'condition' } = {}) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await fn()) return true
    await delay(intervalMs)
  }
  throw new Error(`timed out waiting for ${label}`)
}

/** JSON round-trip equality + no undefined/functions/NaN/-0 leaking (same rules as tools-lossless). */
function assertLossless(value, label = 'value') {
  assert.deepEqual(value, JSON.parse(JSON.stringify(value)), `${label} must survive a JSON round trip deeply equal`)
  const text = JSON.stringify(value)
  assert.equal(text === undefined, false, `${label} must be JSON-serializable`)
}

function losslessProblems(value, at = 'value') {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return []
  if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0) ? [] : [`${at} is not a lossless number`]
  if (Array.isArray(value)) {
    const out = [];
    for (let i = 0; i < value.length; i++) out.push(...losslessProblems(value[i], `${at}[${i}]`))
    return out
  }
  if (typeof value === 'object') {
    const out = [];
    for (const key of Object.keys(value)) out.push(...losslessProblems(value[key], `${at}.${key}`))
    return out
  }
  return [`${at} has non-JSON type ${typeof value}`]
}

async function startHost(t, { deviceName = 'RpcSurface-Test', config = {} } = {}) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'pluribus-rpc-contract-'))
  process.env.DSH_HOME = home
  const disposers = []
  const tools = []
  const registeredCommands = []
  const commands = { register(definition) { registeredCommands.push(definition); return () => {} } }
  let route = null
  let core = null
  const ctx = {
    get(name) {
      if (name === 'connection') return { fetch: { register(r) { route = r; return () => {} } } }
      return undefined
    },
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); return () => {} },
    on() { return () => {} },
    tools: { register(tool) { tools.push(tool); return () => {} } },
    provide(name, value) { if (name === 'pluribus') core = value },
    inject(deps, cb) { cb({ get: (n) => (n === 'commands' ? commands : undefined), commands }) },
    logger: { warn() {} },
    agents: { get: () => undefined },
    sessions: { get: () => undefined },
  }
  apply(ctx, { deviceName, lan: false, discovery: false, ...config })
  await waitFor(() => route && core && core.statePath && core.timeoutTimer && core.deviceName === deviceName,
    { label: 'pluribus RPC route + core started' })
  t.after(() => {
    for (const d of [...disposers].reverse()) { try { d() } catch { /* ignore */ } }
    try { core?.stop() } catch { /* ignore */ }
    try { rmSync(home, { recursive: true, force: true }) } catch { /* ignore */ }
  })

  let rpcSeq = 0
  async function rpc(method, payload = {}) {
    const res = await route.fetch(new Request('http://pluribus.local/api/pluribus', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', method: 'pluribus', rpcId: `rpc-${++rpcSeq}`, payload: { method, payload } }),
    }))
    return { rpcId: `rpc-${rpcSeq}`, ...(await res.json()) }
  }

  const byName = (name) => {
    const tool = tools.find(x => x.name === name)
    assert.ok(tool, `tool ${name} registered`)
    return tool
  }

  return { core, tools, byName, rpc, commands, registeredCommands }
}

test('§10.3 RPC：方法全部可达，events.poll 返回 groups/discovered/pendingInvites/blocked', async (t) => {
  const { core, rpc } = await startHost(t)

  // events.poll keeps its old fields and gains the four new ones.
  const poll = await rpc('events.poll', {})
  assert.equal(poll.result.ok, true)
  const value = poll.result.value
  for (const field of ['status', 'rooms', 'peers', 'bindings', 'tasks', 'reads']) {
    assert.ok(Object.hasOwn(value, field), `events.poll keeps ${field}`)
  }
  assert.deepEqual(value.groups, [])
  assert.deepEqual(value.discovered, [])
  assert.deepEqual(value.pendingInvites, [])
  assert.deepEqual(value.blocked, core.state.blocked)
  assertLossless(value, 'events.poll')

  // Discovery + invites list methods answer with arrays even when discovery is off.
  assert.deepEqual((await rpc('discovery.list', {})).result, { ok: true, value: [] })
  assert.deepEqual((await rpc('pair.invites', {})).result, { ok: true, value: [] })
  assert.deepEqual((await rpc('groups.list', {})).result, { ok: true, value: [] })

  // groups CRUD through RPC.
  const created = await rpc('group.create', { name: 'Ops Team', memberDeviceIds: ['peer-1', 'peer-1', ''] })
  assert.equal(created.result.ok, true)
  const group = created.result.value
  assert.equal(group.name, 'Ops Team')
  assert.deepEqual(group.memberDeviceIds, ['peer-1'])
  assert.ok(group.id)

  const listed = await rpc('groups.list', {})
  assert.equal(listed.result.value.length, 1)
  assert.equal(listed.result.value[0].id, group.id)

  const updated = await rpc('group.update', { groupId: group.id, name: 'Ops Team 2', memberDeviceIds: ['peer-2'] })
  assert.equal(updated.result.ok, true)
  assert.equal(updated.result.value.name, 'Ops Team 2')
  assert.deepEqual(updated.result.value.memberDeviceIds, ['peer-2'])

  const poll2 = await rpc('events.poll', {})
  assert.equal(poll2.result.value.groups[0].name, 'Ops Team 2')

  const deleted = await rpc('group.delete', { groupId: group.id })
  assert.deepEqual(deleted.result, { ok: true, value: { ok: true } })
  assert.deepEqual((await rpc('groups.list', {})).result.value, [])

  // Unknown method → a structured error (route turns throws into result.ok=false).
  const bad = await rpc('definitely.not.a.method', {})
  assert.equal(bad.type, 'server-response')
  assert.equal(bad.result.ok, false)
  assert.match(bad.result.error.message, /unknown pluribus method/)
  assert.equal(bad.rpcId, bad.rpcId)

  // Core errors surface as errors too (unknown group / room).
  const missing = await rpc('group.update', { groupId: 'group-nope', name: 'x' })
  assert.equal(missing.result.ok, false)
  assert.match(missing.result.error.message, /unknown group/)
  const missingRoom = await rpc('room.delete', { roomId: 'room-nope' })
  assert.equal(missingRoom.result.ok, false)
  assert.match(missingRoom.result.error.message, /unknown room/)
})

test('RPC：room.delete / room.kick / peer.remove 生效并广播', async (t) => {
  const { core, rpc } = await startHost(t)
  core.ensurePeerCard('peer-1', { name: 'Alpha' })
  core.ensurePeerCard('peer-2', { name: 'Beta' })

  // room.delete (owner) → room gone, room.deleted queued for each other member.
  const created = await rpc('rooms.create', { title: 'To delete', members: ['peer-1'] })
  const room = created.result.value
  assert.equal(room.members.some(m => m.deviceId === 'peer-1'), true)
  const del = await rpc('room.delete', { roomId: room.id })
  assert.deepEqual(del.result, { ok: true, value: { ok: true } })
  assert.equal(core.room(room.id), undefined)
  assert.equal(core.state.messages[room.id], undefined)
  assert.ok(core.state.outbox.some(item => item.to === 'peer-1' && item.frame.type === 'room.deleted' && item.frame.roomId === room.id))

  // A non-owner cannot delete someone else's room.
  const foreign = { id: 'room-foreign', title: 'Foreign', createdBy: 'peer-1', createdAt: 1, members: [{ deviceId: 'peer-1', name: 'Alpha', role: 'owner' }, { deviceId: core.deviceId, name: core.deviceName, role: 'member' }], bindings: [], lastSeq: 0 }
  core.state.rooms[foreign.id] = foreign
  core.state.messages[foreign.id] = []
  const denied = await rpc('room.delete', { roomId: foreign.id })
  assert.equal(denied.result.ok, false)
  assert.match(denied.result.error.message, /owner/)
  assert.ok(core.room(foreign.id), 'foreign room kept')

  // room.kick (owner) → returns the room without the member + queues room.memberRemoved.
  const room2 = (await rpc('rooms.create', { title: 'Kick room', members: ['peer-1', 'peer-2'] })).result.value
  const kicked = await rpc('room.kick', { roomId: room2.id, deviceId: 'peer-1' })
  assert.equal(kicked.result.ok, true)
  assert.equal(kicked.result.value.id, room2.id)
  assert.equal(kicked.result.value.members.some(m => m.deviceId === 'peer-1'), false)
  assert.equal(kicked.result.value.members.some(m => m.deviceId === 'peer-2'), true)
  assert.ok(core.state.outbox.some(item => item.to === 'peer-1' && item.frame.type === 'room.memberRemoved' && item.frame.roomId === room2.id))
  assert.ok(Array.isArray(kicked.result.value.removedMembers) && kicked.result.value.removedMembers.includes('peer-1'))

  // kicking a non-member / self is an error from core.
  const notMember = await rpc('room.kick', { roomId: room2.id, deviceId: 'peer-1' })
  assert.equal(notMember.result.ok, false)
  const self = await rpc('room.kick', { roomId: room2.id, deviceId: core.deviceId })
  assert.equal(self.result.ok, false)

  // peer.remove → 解除配对: peer/rooms/groups cleaned, NOT blocked.
  core.state.groups['g-1'] = { id: 'g-1', name: 'G', memberDeviceIds: ['peer-1', 'peer-2'], createdBy: core.deviceId, updatedAt: 1, rev: 1 }
  const removed = await rpc('peer.remove', { deviceId: 'peer-1' })
  assert.deepEqual(removed.result, { ok: true, value: { ok: true, blocked: false } })
  assert.equal(core.state.peers['peer-1'], undefined)
  assert.equal(core.isBlocked('peer-1'), false, '解除配对不拉黑')
  assert.equal(core.state.groups['g-1'].memberDeviceIds.includes('peer-1'), false)
  assert.equal(core.room(room2.id).members.some(m => m.deviceId === 'peer-1'), false)
  const poll = await rpc('events.poll', {})
  assert.equal(poll.result.value.blocked.includes('peer-1'), false)
  assert.equal(poll.result.value.peers.some(p => p.deviceId === 'peer-1'), false)

  // removing an unknown/own device is rejected.
  assert.equal((await rpc('peer.remove', { deviceId: core.deviceId })).result.ok, false)
})

test('RPC：peer.block 拉黑（移除 + 拉黑 + 广播 peer.blocked）；peer.remove 只解除配对', async (t) => {
  const { core, rpc } = await startHost(t)
  core.ensurePeerCard('peer-1', { name: 'Alpha' })
  core.ensurePeerCard('peer-2', { name: 'Beta' })
  const room = (await rpc('rooms.create', { title: 'R', members: ['peer-1', 'peer-2'] })).result.value

  const blocked = await rpc('peer.block', { deviceId: 'peer-1' })
  assert.deepEqual(blocked.result, { ok: true, value: { ok: true, blocked: true } })
  assert.equal(core.isBlocked('peer-1'), true)
  assert.equal(core.state.peers['peer-1'], undefined)
  assert.equal(core.room(room.id).members.some(m => m.deviceId === 'peer-1'), false)
  assert.deepEqual(core.acceptLanHello('peer-1', { name: 'Alpha' }), { ok: false, reason: 'blocked' }, 'blocked device cannot pair')
  // The remaining peer is told, so its directory drops the blocked device too.
  assert.equal(core.state.outbox.some(i => i.to === 'peer-2' && i.frame?.type === 'peer.blocked'), true)
  // The blocked device itself is not told (it is no longer a peer).
  assert.equal(core.state.outbox.some(i => i.to === 'peer-1'), false)

  assert.equal((await rpc('peer.block', { deviceId: core.deviceId })).result.ok, false)
  assert.equal((await rpc('peer.block', { deviceId: '' })).result.ok, false)
})

test('RPC：peer.unblock 解除拉黑（本地生效、可重新配对、房间成员不恢复）', async (t) => {
  const { core, rpc } = await startHost(t)
  core.ensurePeerCard('peer-1', { name: 'Alpha' })
  const room = (await rpc('rooms.create', { title: 'R', members: ['peer-1'] })).result.value

  // 拉黑 = 移除 + 拉黑
  assert.equal((await rpc('peer.block', { deviceId: 'peer-1' })).result.ok, true)
  assert.equal(core.isBlocked('peer-1'), true)
  assert.deepEqual(core.acceptLanHello('peer-1', { name: 'Alpha' }), { ok: false, reason: 'blocked' }, 'blocked device cannot pair')
  assert.ok((await rpc('events.poll', {})).result.value.blocked.includes('peer-1'))

  // 解除拉黑 → 可重新握手；peer 卡与房间成员不会自动恢复（要重新配对）
  const unblocked = await rpc('peer.unblock', { deviceId: 'peer-1' })
  assert.deepEqual(unblocked.result, { ok: true, value: { ok: true, unblocked: true } })
  assert.equal(core.isBlocked('peer-1'), false)
  assert.equal((await rpc('events.poll', {})).result.value.blocked.includes('peer-1'), false)
  assert.equal(core.state.peers['peer-1'], undefined, 'peer card is not resurrected')
  assert.equal(core.room(room.id).members.some(m => m.deviceId === 'peer-1'), false, 'room membership is not restored')

  // 解除后 relay 快照不再过滤它
  await core.onRelayFrame({ type: 'welcome', protocol: 1, peers: { 'peer-1': { deviceId: 'peer-1', name: 'Alpha' } } })
  assert.equal(core.state.peers['peer-1']?.name, 'Alpha')

  // 幂等：再解除一次（已不在名单里）→ unblocked:false，不报错
  const again = await rpc('peer.unblock', { deviceId: 'peer-1' })
  assert.deepEqual(again.result, { ok: true, value: { ok: true, unblocked: false } })
  // 未知/本机 id 被拒绝
  assert.equal((await rpc('peer.unblock', { deviceId: '' })).result.ok, false)
  assert.equal((await rpc('peer.unblock', { deviceId: core.deviceId })).result.ok, false)
})

test('RPC：pair.invite / pair.outgoing / pair.respond(UDP) / pair.dial 走新邀请流程（被邀请方出码，邀请方输码拨号）', async (t) => {
  const { core, rpc } = await startHost(t)
  // A real listener gives pairInfo a host/port/endpoints so the returned URI is complete.
  const lanPort = await freePort()
  core.lan = { started: true, isConnected: () => false, conns: new Map(), disconnect() {}, connect: async () => false }
  core.lanPort = lanPort
  core.lanAddrs = [{ address: '192.168.1.5' }]
  const discovered = [{ deviceId: 'peer-9', name: 'Peer 9', host: '192.168.1.9', port: 8788, lanPort: 8788, lanAddrs: ['192.168.1.9'], pairFlow: 'inviter-codes' }]
  const invitesSent = []
  const replies = []
  core.discovery = {
    started: true,
    list: () => discovered,
    invite(deviceId, payload) {
      if (!discovered.some(d => d.deviceId === deviceId)) return null
      invitesSent.push({ deviceId, payload })
      return { ...payload, inviteId: payload.inviteId, expiresAt: payload.expiresAt }
    },
    respond(target, payload) { replies.push({ target, payload }); return true },
  }
  const dials = []
  const lan = core.lan
  let dialResult = false
  let failure = ''
  lan.connectFailure = () => failure
  lan.connect = async (host, port, expectedDeviceId, code) => {
    dials.push({ host, port, expectedDeviceId, code })
    return dialResult
  }

  // discovery.list maps to core.listDiscovered()
  assert.deepEqual((await rpc('discovery.list', {})).result.value, discovered)

  // pair.invite → { inviteId, delivered:true, legacy:false }; stored as an outgoing invite.
  const invited = await rpc('pair.invite', { deviceId: 'peer-9' })
  assert.equal(invited.result.ok, true)
  const out = invited.result.value
  assert.equal(out.delivered, true)
  assert.equal(out.legacy, false)
  assert.equal(typeof out.inviteId, 'string')
  assert.ok(out.inviteId.length > 0)
  const sent = invitesSent.find(x => x.deviceId === 'peer-9')
  assert.ok(sent, 'discovery.invite called')
  assert.equal(sent.payload.from.deviceId, core.deviceId)
  assert.equal(sent.payload.flow, 'inviter-codes')
  assert.equal(sent.payload.expiresAt - Date.now() > 9 * 60 * 1000, true, 'invite TTL is ~10 min')
  assert.deepEqual((await rpc('pair.invites', {})).result.value, [], 'outgoing invites are not listed as incoming')
  const outgoing = (await rpc('pair.outgoing', {})).result.value
  assert.equal(outgoing.length, 1)
  assert.equal(outgoing[0].inviteId, out.inviteId)
  assert.deepEqual(outgoing[0].to, { deviceId: 'peer-9', name: 'Peer 9', host: '192.168.1.9', port: 8788, lanPort: 8788, lanAddrs: ['192.168.1.9'] })
  assert.equal(outgoing[0].status, 'pending')
  assert.equal(outgoing[0].legacy, false)
  const poll0 = await rpc('events.poll', {})
  assert.equal(poll0.result.value.outgoingInvites.length, 1, 'events.poll carries outgoingInvites')
  assert.equal(poll0.result.value.pairFailure, null)
  assert.equal(poll0.result.value.lastPairRejection, null)
  assertLossless(poll0.result.value, 'events.poll with outgoing invite')

  const unknown = await rpc('pair.invite', { deviceId: 'peer-nope' })
  assert.equal(unknown.result.ok, false)
  assert.match(unknown.result.error.message, /not discovered/)
  const noDiscovery = core.discovery
  core.discovery = null
  const off = await rpc('pair.invite', { deviceId: 'peer-9' })
  assert.equal(off.result.ok, false)
  assert.match(off.result.error.message, /discovery is not running/)
  core.discovery = noDiscovery
  // Delivery failure (invite() → null) throws 'invite not delivered' and stores no outgoing record.
  const realInvite = core.discovery.invite
  core.discovery.invite = () => null
  const undelivered = await rpc('pair.invite', { deviceId: 'peer-9' })
  assert.equal(undelivered.result.ok, false)
  assert.match(undelivered.result.error.message, /invite not delivered/)
  assert.equal((await rpc('pair.outgoing', {})).result.value.length, 1, 'no record kept for an undelivered invite')
  core.discovery.invite = realInvite

  // --- the INVITED side: an incoming invite is answered with a code + pair.accept over UDP ---
  const expiresAt = Date.now() + 10 * 60 * 1000
  core.storePairInvite({
    inviteId: 'inv-1',
    from: { deviceId: 'peer-9', name: 'Peer 9', platform: 'linux', lanPort: 8788, lanAddrs: ['192.168.1.9'] },
    expiresAt,
    flow: 'inviter-codes',
  }, { host: '192.168.1.9', port: 8789 })
  const pending = await rpc('pair.invites', {})
  assert.equal(pending.result.value.length, 1)
  assert.equal(pending.result.value[0].inviteId, 'inv-1')
  assert.equal(pending.result.value[0].from.deviceId, 'peer-9')
  assert.equal(pending.result.value[0].status, 'pending')
  assert.equal(pending.result.value[0].flow, 'inviter-codes')
  const poll1 = await rpc('events.poll', {})
  assert.equal(poll1.result.value.pendingInvites.length, 1)

  // accept:true needs NO code argument, does NOT dial, generates a code and sends pair.accept via discovery.respond.
  const accepted = await rpc('pair.respond', { inviteId: 'inv-1', accept: true })
  assert.equal(accepted.result.ok, true, 'the RPC itself succeeds; the outcome is in the value')
  const acceptValue = accepted.result.value
  assert.equal(acceptValue.ok, true)
  assert.match(acceptValue.code, /^\d{6}$/)
  assert.equal(acceptValue.uri.startsWith(`http://192.168.1.5:${lanPort}/pair?`), true, 'uri is the http /pair link')
  assert.deepEqual(parsePairUri(acceptValue.uri), { host: '192.168.1.5', port: lanPort, code: acceptValue.code, deviceId: core.deviceId })
  assert.deepEqual(acceptValue.endpoints, [`192.168.1.5:${lanPort}`])
  assert.equal(acceptValue.expiresAt, core.state.lanPairCodeExpiresAt)
  assert.equal(dials.length, 0, 'accepting an invite never dials')
  assert.equal(replies.length, 1, 'one UDP reply sent')
  assert.deepEqual(replies[0].target, { host: '192.168.1.9', port: 8789 }, 'reply goes to the invite source endpoint')
  assert.equal(replies[0].payload.type, 'pair.accept')
  assert.equal(replies[0].payload.inviteId, 'inv-1')
  assert.equal(replies[0].payload.from.deviceId, core.deviceId)
  assert.equal(replies[0].payload.from.lanPort, lanPort)
  assert.deepEqual(replies[0].payload.from.lanAddrs, ['192.168.1.5'])
  assert.equal(core.state.pendingInvites['inv-1'].status, 'accepted', 'invite stays listed while waiting for the dial')
  const acceptedList = (await rpc('pair.invites', {})).result.value
  assert.equal(acceptedList.length, 1)
  assert.equal(acceptedList[0].status, 'accepted')
  assert.equal(acceptedList[0].code, acceptValue.code)
  assert.equal(core.state.peers['peer-9'], undefined, 'accepting does not store a peer before the dial')
  assert.equal(core.room('room-default'), undefined, 'accepting does not join the default room before the dial')
  assert.equal(core.state.outbox.some(i => i.frame?.type === 'pair.accept' || i.frame?.type === 'pair.reject'), false, 'no lan/relay frame used for the reply')

  // Idempotent: accepting again keeps the same code and sends nothing new.
  const again = await rpc('pair.respond', { inviteId: 'inv-1', accept: true })
  assert.equal(again.result.value.ok, true)
  assert.equal(again.result.value.code, acceptValue.code)
  assert.equal(again.result.value.alreadyAccepted, true)
  assert.equal(replies.length, 1, 'idempotent accept sends no second datagram')
  assert.equal(core.state.pendingInvites['inv-1'].code, acceptValue.code)

  // --- the INVITER side: pair.accept → outgoing invite accepted → pair.dial types the code ---
  core.state.pendingInvites[out.inviteId].to = { deviceId: 'peer-9', name: 'Peer 9', host: '192.168.1.9', port: 8788, lanPort: 8788, lanAddrs: ['192.168.1.9'] }
  core.onPairAccept({
    type: 'pair.accept', inviteId: out.inviteId, expiresAt,
    from: { deviceId: 'peer-9', name: 'Peer 9 fresh', platform: 'linux', lanPort: 9999, lanAddrs: ['192.168.1.44'] },
  }, { host: '192.168.1.44', port: 7777 })
  const acceptedOut = (await rpc('pair.outgoing', {})).result.value[0]
  assert.equal(acceptedOut.status, 'accepted')
  assert.equal(acceptedOut.to.deviceId, 'peer-9')
  assert.equal(acceptedOut.to.name, 'Peer 9 fresh')
  assert.equal(acceptedOut.to.host, '192.168.1.44')
  assert.equal(acceptedOut.to.port, 9999)
  assert.equal(acceptedOut.to.lanPort, 9999)
  assert.deepEqual(acceptedOut.to.lanAddrs, ['192.168.1.44'])
  assert.equal(typeof acceptedOut.acceptedAt, 'number')

  // Missing/blank code → code-required, no dial.
  const missingCode = await rpc('pair.dial', { inviteId: out.inviteId, code: '   ' })
  assert.equal(missingCode.result.value.ok, false)
  assert.equal(missingCode.result.value.reason, 'code-required')
  assert.equal(dials.length, 0)

  // Dial fails → the concrete acceptor reason is surfaced (lan.connectFailure stub), invite kept for retry.
  dialResult = false
  failure = 'code-mismatch'
  const wrong = await rpc('pair.dial', { inviteId: out.inviteId, code: ' 000000 ' })
  assert.equal(wrong.result.value.ok, false)
  assert.equal(wrong.result.value.reason, 'code-mismatch')
  assert.equal(wrong.result.value.error, '配对码不正确')
  assert.deepEqual(dials.at(-1), { host: '192.168.1.44', port: 9999, expectedDeviceId: null, code: '000000' }, 'dial trims the typed code')
  assert.equal((await rpc('pair.outgoing', {})).result.value.length, 1, 'failed dial keeps the outgoing invite')
  const pollFail = await rpc('events.poll', {})
  assert.equal(pollFail.result.value.pairFailure.reason, 'code-mismatch')
  assert.equal(pollFail.result.value.status.pairFailure.reason, 'code-mismatch')
  assertLossless(pollFail.result.value, 'events.poll with pairFailure')

  // Dial succeeds with the right code → invite removed, failure cleared.
  dialResult = true
  failure = ''
  const right = await rpc('pair.dial', { inviteId: out.inviteId, code: '123456' })
  assert.deepEqual(right.result.value, { ok: true, deviceId: 'peer-9' })
  assert.equal(dials.at(-1).code, '123456')
  assert.equal(dials.at(-1).host, '192.168.1.44')
  assert.equal(dials.at(-1).port, 9999)
  assert.deepEqual((await rpc('pair.outgoing', {})).result.value, [])
  // (inv-1 was an incoming invite stored on this same core; the responder side only drops it
  //  when the inviter's dial reaches it via acceptLanHello — see pair-flow.test.mjs.)
  assert.equal((await rpc('pair.invites', {})).result.value.some(i => i.inviteId === 'inv-1' && i.status === 'accepted'), true)
  assert.equal((await rpc('events.poll', {})).result.value.pairFailure, null)

  // reject (accept:false): sends pair.reject over UDP and removes the invite.
  core.storePairInvite({
    inviteId: 'inv-2',
    from: { deviceId: 'peer-9', name: 'Peer 9', platform: 'linux', lanPort: 8788, lanAddrs: ['192.168.1.9'] },
    expiresAt,
  }, { host: '192.168.1.9', port: 8789 })
  const rejected = await rpc('pair.respond', { inviteId: 'inv-2', code: '999999', accept: false })
  assert.deepEqual(rejected.result.value, { ok: true, delivered: true })
  const rejReply = replies.at(-1)
  assert.equal(rejReply.payload.type, 'pair.reject')
  assert.equal(rejReply.payload.inviteId, 'inv-2')
  assert.deepEqual(rejReply.payload.from, { deviceId: core.deviceId, name: core.deviceName })
  assert.deepEqual(rejReply.target, { host: '192.168.1.9', port: 8789 })
  assert.equal((await rpc('pair.invites', {})).result.value.some(i => i.inviteId === 'inv-2'), false)

  // unknown invite id → {ok:false, reason:'invite-missing', error} (never a throw).
  const gone = await rpc('pair.respond', { inviteId: 'inv-nope', code: '123456', accept: true })
  assert.equal(gone.result.value.ok, false)
  assert.equal(gone.result.value.reason, 'invite-missing')
  assert.match(gone.result.value.error, /invite not found/)
  const goneDial = await rpc('pair.dial', { inviteId: 'inv-nope', code: '123456' })
  assert.equal(goneDial.result.value.ok, false)
  assert.equal(goneDial.result.value.reason, 'invite-missing')
  assert.match(goneDial.result.value.error, /invite not found/)

  // cancel: an outgoing invite can be withdrawn; cancelling a missing one is a harmless ok.
  const inv3 = (await rpc('pair.invite', { deviceId: 'peer-9' })).result.value
  assert.equal((await rpc('pair.outgoing', {})).result.value.some(i => i.inviteId === inv3.inviteId), true)
  assert.deepEqual((await rpc('pair.cancel', { inviteId: inv3.inviteId })).result.value, { ok: true })
  assert.equal((await rpc('pair.outgoing', {})).result.value.some(i => i.inviteId === inv3.inviteId), false)
  assert.deepEqual((await rpc('pair.cancel', { inviteId: 'inv-nope' })).result.value, { ok: true })

  // An incoming invite cannot be answered with pair.dial (it is not ours to dial) and an outgoing one
  // cannot be responded to.
  core.storePairInvite({
    inviteId: 'inv-in',
    from: { deviceId: 'peer-9', name: 'Peer 9', platform: 'linux', lanPort: 8788, lanAddrs: ['192.168.1.9'] },
    expiresAt,
  }, { host: '192.168.1.9', port: 8789 })
  const incomingDial = await rpc('pair.dial', { inviteId: 'inv-in', code: '123456' })
  assert.equal(incomingDial.result.value.ok, false)
  assert.equal(incomingDial.result.value.reason, 'invite-missing')
  core.storePairInvite({
    inviteId: 'inv-out-2',
    from: { deviceId: 'peer-9', name: 'Peer 9', platform: 'linux', lanPort: 8788, lanAddrs: ['192.168.1.9'] },
    expiresAt,
  }, { host: '192.168.1.9', port: 8789 })
  core.state.pendingInvites['inv-out-2'].direction = 'out'
  const outgoingRespond = await rpc('pair.respond', { inviteId: 'inv-out-2', accept: true })
  assert.equal(outgoingRespond.result.value.ok, false)
  assert.equal(outgoingRespond.result.value.reason, 'outgoing')
  assert.match(outgoingRespond.result.value.error, /cannot respond to an outgoing invite/)
})

test('新工具：4 个工具注册，共 18 个；schema 与 lossless 输出符合契约', async (t) => {
  const { tools, byName, core } = await startHost(t)
  const names = tools.map(x => x.name)
  assert.equal(tools.length, 18)
  assert.equal(new Set(names).size, 18)
  for (const name of ['pluribus_delete_room', 'pluribus_kick_device', 'pluribus_list_groups', 'pluribus_manage_group']) {
    assert.ok(names.includes(name), `${name} registered`)
  }
  // Existing 14 tools are untouched.
  for (const name of ['pluribus_list_devices', 'pluribus_list_rooms', 'pluribus_read_room', 'pluribus_send_message', 'pluribus_mention',
    'pluribus_share_session_snapshot', 'pluribus_list_tasks', 'pluribus_task_status', 'pluribus_cancel_task', 'pluribus_join_session',
    'pluribus_create_room', 'pluribus_invite_to_room', 'pluribus_rename_room', 'pluribus_leave_session']) {
    assert.ok(names.includes(name), `${name} still registered`)
  }
  for (const tool of tools) {
    assert.equal(tool.parameters.type, 'object')
    assert.equal(tool.parameters.additionalProperties, false)
    assert.ok(tool.parameters.properties && typeof tool.parameters.properties === 'object')
    assert.ok(Array.isArray(tool.parameters.required))
    assert.ok(tool.output?.schema && typeof tool.output.render === 'function')
  }
  assert.deepEqual(byName('pluribus_delete_room').parameters.required, ['roomId'])
  assert.deepEqual(byName('pluribus_kick_device').parameters.required, ['roomId', 'deviceId'])
  assert.deepEqual(byName('pluribus_list_groups').parameters.required, [])
  assert.deepEqual(byName('pluribus_manage_group').parameters.required, ['action'])
  assert.ok(Array.isArray(byName('pluribus_manage_group').parameters.properties.action.enum))
  assert.equal(byName('pluribus_kick_device').parameters.properties.deviceId.type, 'string')
  assert.equal(byName('pluribus_list_groups').parameters.properties.groups, undefined, 'no bogus params')

  // execute values are lossless JSON and match output.render.
  core.ensurePeerCard('peer-1', { name: 'Alpha' })
  const room = core.createRoom({ title: 'Tools', members: ['peer-1'] })
  core.ensureDefaultRoom()
  const list = await byName('pluribus_list_groups').execute({}, {})
  assertLossless(list, 'list_groups')
  assert.ok(Array.isArray(list.groups))
  const del = await byName('pluribus_delete_room').execute({ roomId: room.id }, {})
  assert.deepEqual(del, { ok: true, roomId: room.id })
  assert.equal(core.room(room.id), undefined)
  assertLossless(del, 'delete_room')
  for (const [name, value] of [['pluribus_list_groups', list], ['pluribus_delete_room', del]]) {
    const blocks = byName(name).output.render({}, value)
    assert.equal(blocks.length, 1)
    assert.deepEqual(JSON.parse(blocks[0].text), value)
    assert.equal(losslessProblems(value).length, 0, `${name} lossless`)
  }
})

test('工具：pluribus_manage_group 的 create/update/delete 与 add/rm 别名、设备名解析', async (t) => {
  const { byName, core } = await startHost(t)
  core.ensurePeerCard('peer-1', { name: 'Alpha' })
  core.ensurePeerCard('peer-2', { name: 'Beta' })
  const manage = byName('pluribus_manage_group')
  const list = byName('pluribus_list_groups')

  const created = await manage.execute({ action: 'create', name: 'Ops', memberDeviceIds: ['Alpha', 'peer-2'] }, {})
  assert.equal(created.group.name, 'Ops')
  assert.deepEqual(created.group.memberDeviceIds, ['peer-1', 'peer-2'])
  assertLossless(created, 'manage_group create')
  assert.equal((await list.execute({}, {})).groups.length, 1)

  // update: rename + member by deviceId
  const updated = await manage.execute({ action: 'update', groupId: created.group.id, name: 'Ops v2', memberDeviceIds: ['peer-1'] }, {})
  assert.equal(updated.group.name, 'Ops v2')
  assert.deepEqual(updated.group.memberDeviceIds, ['peer-1'])
  // update by group name also works (name is resolved like an id).
  const renamed = await manage.execute({ action: 'update', groupId: 'Ops v2', name: 'Ops v3' }, {})
  assert.equal(renamed.group.name, 'Ops v3')
  assert.deepEqual(renamed.group.memberDeviceIds, ['peer-1'], 'omitted memberDeviceIds keeps members')

  // reading back through the list tool
  const listed = await list.execute({}, {})
  assert.ok(listed.groups.some(g => g.id === created.group.id && g.name === 'Ops v3'))

  // delete by id, then add/rm aliases with a fresh group
  const deleted = await manage.execute({ action: 'delete', groupId: created.group.id }, {})
  assert.deepEqual(deleted, { ok: true })
  assert.deepEqual((await list.execute({}, {})).groups, [])
  const added = await manage.execute({ action: 'add', name: 'Devices', memberDeviceIds: ['Beta'] }, {})
  assert.equal(added.group.name, 'Devices')
  assert.deepEqual(added.group.memberDeviceIds, ['peer-2'])
  const removed = await manage.execute({ action: 'rm', groupId: 'Devices' }, {})
  assert.deepEqual(removed, { ok: true })
  assert.deepEqual((await list.execute({}, {})).groups, [])

  await assert.rejects(async () => manage.execute({ action: 'create' }, {}), /name is required/)
  await assert.rejects(async () => manage.execute({ action: 'update', groupId: 'nope', name: 'x' }, {}), /unknown group/)
  await assert.rejects(async () => manage.execute({ action: 'bogus' }, {}), /unknown action/)
  await assert.rejects(async () => manage.execute({ action: 'update', groupId: added.group.id }, {}), /unknown group|name and\/or/)
})

test('工具：pluribus_delete_room / pluribus_kick_device 生效，且拒绝非 owner', async (t) => {
  const { byName, core } = await startHost(t)
  core.ensurePeerCard('peer-1', { name: 'Alpha' })
  core.ensurePeerCard('peer-2', { name: 'Beta' })

  // kick by device name (resolved to deviceId) → { room } without the member
  const room = core.createRoom({ title: 'Kick', members: ['peer-1', 'peer-2'] })
  const kick = byName('pluribus_kick_device')
  const kicked = await kick.execute({ roomId: room.id, deviceId: 'Alpha' }, {})
  assertLossless(kicked, 'kick_device')
  assert.equal(kicked.room.id, room.id)
  assert.equal(kicked.room.members.some(m => m.deviceId === 'peer-1'), false)
  assert.equal(kicked.room.members.some(m => m.deviceId === 'peer-2'), true)
  assert.ok(core.state.outbox.some(item => item.to === 'peer-1' && item.frame.type === 'room.memberRemoved'))

  // kick by deviceId also works; kicking a non-member throws
  await assert.rejects(async () => kick.execute({ roomId: room.id, deviceId: 'peer-1' }, {}), /not a member/)
  await assert.rejects(async () => kick.execute({ roomId: 'room-none', deviceId: 'peer-2' }, {}), /unknown room/)

  // delete room via tool
  const room2 = core.createRoom({ title: 'Delete me', members: ['peer-2'] })
  const deleted = await byName('pluribus_delete_room').execute({ roomId: room2.id }, {})
  assert.deepEqual(deleted, { ok: true, roomId: room2.id })
  assert.equal(core.room(room2.id), undefined)
  assert.ok(core.state.outbox.some(item => item.to === 'peer-2' && item.frame.type === 'room.deleted' && item.frame.roomId === room2.id))

  // not the owner → rejects
  core.state.rooms['room-foreign'] = {
    id: 'room-foreign', title: 'Foreign', createdBy: 'peer-1', createdAt: 1, lastSeq: 0,
    members: [{ deviceId: 'peer-1', name: 'Alpha', role: 'owner' }, { deviceId: core.deviceId, name: core.deviceName, role: 'member' }],
    bindings: [],
  }
  core.state.messages['room-foreign'] = []
  await assert.rejects(async () => byName('pluribus_delete_room').execute({ roomId: 'room-foreign' }, {}), /owner/)
  await assert.rejects(async () => kick.execute({ roomId: 'room-foreign', deviceId: 'peer-1' }, {}), /owner/)
  assert.ok(core.room('room-foreign'), 'foreign room kept intact')
})
