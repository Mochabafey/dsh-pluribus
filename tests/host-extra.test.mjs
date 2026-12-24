/**
 * Host-side tests for rooms, session bindings, history sharing, frame transport
 * selection and @mention parsing. Fake ctx only: no relay process, no LAN, no
 * real session. When nothing is connected outbound frames land in state.outbox,
 * so every outbound assertion reads that list.
 *
 * Also exercises the RPC mapping in index.js (room.join / binding.get /
 * room.leave / room.rename / room.invite / room.history.share) through a fake
 * `connection.fetch.register` route.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { PluribusCore } from '../src/host/core.js'
import { apply } from '../index.js'
import { MSG, FRAME, RELAY, PAIR_INVITE_TTL_MS } from '../src/shared/protocol.js'

const SELF_NAME = 'Local-Test'

async function waitFor(fn, { timeoutMs = 2500, intervalMs = 5, label = 'condition' } = {}) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await fn()) return true
    await delay(intervalMs)
  }
  throw new Error(`timed out waiting for ${label}`)
}

function makeCore(t, { policy = 'confirm', config = {} } = {}) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'pluribus-extra-test-'))
  process.env.DSH_HOME = home
  const ctx = {
    get: () => undefined,
    effect(fn) { fn(); return () => {} },
    on() { return () => {} },
    agents: { get: () => undefined },
    sessions: { get: () => undefined },
  }
  const core = new PluribusCore(ctx, { deviceName: SELF_NAME, dispatchPolicy: policy, lan: false, ...config }, { warn() {} })
  const events = []
  core.onEvent((event) => events.push(event))
  t.after(() => {
    core.stop()
    try { rmSync(home, { recursive: true, force: true }) } catch { /* ignore */ }
  })
  return { core, events }
}

async function startCore(t, options = {}) {
  const harness = makeCore(t, options)
  await harness.core.start()
  return harness
}

/** Outbound frames of one FRAME.* type, flattened as { to, ...frame }. */
function framesOfType(core, type) {
  return core.state.outbox
    .filter(item => item.frame?.type === type)
    .map(item => ({ to: item.to, ...item.frame }))
}

function roomMemberIds(room) {
  return room.members.map(m => m.deviceId)
}

// ------------------------------------------------------------------ room.join / leave

test('room.join 换房间：同一 session 先绑 A 再绑 B，A.bindings 清掉该 session；重复 join 幂等', async (t) => {
  const { core, events } = await startCore(t)
  core.ensurePeerCard('p1', { name: 'Alpha' })
  core.ensurePeerCard('p2', { name: 'Beta' })
  core.ensurePeerCard('p3', { name: 'Gamma' })
  const A = core.createRoom({ title: '房间 A', goal: '目标 A', members: ['p1'] })
  const B = core.createRoom({ title: '房间 B', goal: '目标 B', members: ['p2', 'p3'] })
  core.state.outbox.length = 0
  events.length = 0

  // ---- 第一次 join：绑 A
  const r1 = core.joinSession({ sessionId: 'sess-1', sessionTitle: '会话一', roomId: A.id })
  assert.deepEqual(r1, { roomId: A.id, sessionId: 'sess-1' })
  assert.equal(core.state.bindings['sess-1'].roomId, A.id)
  assert.equal(typeof core.state.bindings['sess-1'].joinedAt, 'number')
  assert.equal(core.state.bindings['sess-1'].mergeCursor, 0)

  const inA = A.bindings.filter(b => b.sessionId === 'sess-1')
  assert.equal(inA.length, 1)
  assert.equal(inA[0].deviceId, core.deviceId)
  assert.equal(inA[0].title, '会话一')
  assert.equal(inA[0].source, 'manual')
  assert.equal(typeof inA[0].joinedAt, 'number')
  assert.equal(B.bindings.some(b => b.sessionId === 'sess-1'), false)

  // A 的远端成员 p1 收到 room.bind 帧；B 的成员不收
  let binds = framesOfType(core, FRAME.roomBind)
  assert.deepEqual(binds.map(f => f.to), ['p1'])
  assert.equal(binds[0].roomId, A.id)
  assert.equal(binds[0].binding.deviceId, core.deviceId)
  assert.equal(binds[0].binding.sessionId, 'sess-1')
  assert.equal(binds[0].binding.title, '会话一')
  assert.equal(framesOfType(core, FRAME.roomMessage).filter(f => f.to === 'p1').length, 1, 'A 里会有一条加入协作的 system 消息扇出给 p1')

  const sysA = core.roomMessages(A.id).filter(m => m.kind === MSG.system)
  assert.equal(sysA.length, 1)
  assert.equal(sysA[0].sender.kind, 'system')
  assert.equal(sysA[0].sender.deviceId, core.deviceId)
  assert.match(sysA[0].text, /会话一/)
  assert.ok(events.some(e => e.type === 'message' && e.roomId === A.id))
  // 注：joinSession 本身不 emit 'rooms'（只通过 addRoomMessage emit 'message'；面板 join 后会自己 load()）
  assert.equal(events.some(e => e.type === 'rooms'), false)
  assert.equal(Object.keys(core.state.tasks).length, 0, 'join 不应派发远程任务')

  // ---- 换绑 B：A.bindings 清理、B.bindings 增加、state.bindings 指向 B
  core.state.outbox.length = 0
  events.length = 0
  const r2 = core.joinSession({ sessionId: 'sess-1', sessionTitle: '会话一', roomId: B.id })
  assert.deepEqual(r2, { roomId: B.id, sessionId: 'sess-1' })
  assert.equal(core.state.bindings['sess-1'].roomId, B.id)
  assert.equal(A.bindings.some(b => b.sessionId === 'sess-1'), false, 'A.bindings 必须清掉被换走的 session')
  const inB = B.bindings.filter(b => b.sessionId === 'sess-1')
  assert.equal(inB.length, 1)
  assert.equal(inB[0].deviceId, core.deviceId)
  assert.equal(inB[0].title, '会话一')
  assert.equal(A.bindings.length, 0)

  binds = framesOfType(core, FRAME.roomBind)
  assert.deepEqual(binds.map(f => f.to).sort(), ['p2', 'p3'])
  assert.ok(binds.every(f => f.roomId === B.id && f.binding.sessionId === 'sess-1'))
  assert.equal(core.roomMessages(B.id).filter(m => m.kind === MSG.system).length, 1)
  assert.match(core.roomMessages(B.id).find(m => m.kind === MSG.system).text, /会话一/)
  assert.equal(core.roomMessages(A.id).filter(m => m.kind === MSG.system).length, 1, 'A 里只保留最初那条 system 消息')

  // ---- 同一房间重复 join：room.bindings 不重复条目，title 原地更新
  core.state.outbox.length = 0
  core.joinSession({ sessionId: 'sess-1', sessionTitle: '会话一（改名）', roomId: B.id })
  assert.equal(B.bindings.filter(b => b.sessionId === 'sess-1').length, 1)
  assert.equal(B.bindings.find(b => b.sessionId === 'sess-1').title, '会话一（改名）')
  assert.equal(core.state.bindings['sess-1'].roomId, B.id)
  assert.equal(A.bindings.some(b => b.sessionId === 'sess-1'), false)

  // 其他 session 独立绑定，不受影响
  core.joinSession({ sessionId: 'sess-2', sessionTitle: '会话二', roomId: B.id })
  assert.equal(B.bindings.filter(b => b.deviceId === core.deviceId).length, 2)
  assert.equal(core.state.bindings['sess-1'].roomId, B.id)
  assert.equal(core.state.bindings['sess-2'].roomId, B.id)
  assert.equal(A.bindings.length, 0)

  // 参数校验
  assert.throws(() => core.joinSession({}), /sessionId required/)
  assert.throws(() => core.joinSession({ sessionId: 'sess-x', roomId: 'room-missing' }), /unknown room/)
})

test('room.leave / unbindSession：删掉 state.bindings[sessionId]；重复 leave 是 no-op；RPC 走通', async (t) => {
  const { core } = await startCore(t)
  const room = core.createRoom({ title: 'R', members: ['p1'] })
  core.joinSession({ sessionId: 's1', sessionTitle: 'S1', roomId: room.id })
  core.joinSession({ sessionId: 's2', sessionTitle: 'S2', roomId: room.id })
  assert.equal(core.state.bindings.s1.roomId, room.id)
  assert.equal(core.state.bindings.s2.roomId, room.id)

  // 离开 s1：只删 s1 的 state 绑定，s2 不受影响
  assert.equal(core.unbindSession('s1'), undefined)
  assert.equal('s1' in core.state.bindings, false)
  assert.equal(core.state.bindings.s2.roomId, room.id)

  // 重复 unbind / 不存在的 session 都是 no-op
  assert.equal(core.unbindSession('s1'), undefined)
  assert.equal(core.unbindSession('never-bound'), undefined)
  assert.equal(core.state.bindings.s2.roomId, room.id)

  // 离开 s2 后所有绑定清空
  core.unbindSession('s2')
  assert.deepEqual(core.state.bindings, {})

  // 没有绑定后，对端普通消息不再做 passive merge（不会去碰 sessions/agents）
  let injected = 0
  core.svc = () => ({ get: () => ({ inject() { injected += 1 } }) })
  await core.handleIncomingRoomMessage(room.id, {
    id: 'after-leave-1', seq: 50,
    sender: { deviceId: 'p1', name: 'Alpha', kind: 'human' },
    kind: MSG.text, text: 'after leave', mentions: [],
  })
  assert.equal(injected, 0)
  assert.equal(core.state.bindings.s1, undefined)
})

test('RPC（index.js）：room.join / binding.get / room.leave / room.rename / room.invite / room.history.share 走通', async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'pluribus-rpc-test-'))
  process.env.DSH_HOME = home
  let route = null
  let coreRef = null
  const disposers = []
  const tools = []
  const ctx = {
    get(name) {
      if (name === 'connection') return { fetch: { register(r) { route = r; return () => {} } } }
      return undefined
    },
    effect(fn) {
      const d = fn()
      if (typeof d === 'function') disposers.push(d)
      return () => {}
    },
    on() { return () => {} },
    tools: { register(tool) { tools.push(tool); return () => {} } },
    provide(name, value) { if (name === 'pluribus') coreRef = value },
    logger: { warn() {} },
    agents: { get: () => undefined },
    sessions: { get: () => undefined },
  }
  apply(ctx, { deviceName: 'RpcHost-Test', lan: false, dispatchPolicy: 'confirm' })
  t.after(() => {
    for (const d of [...disposers].reverse()) { try { d() } catch { /* ignore */ } }
    try { coreRef?.stop() } catch { /* ignore */ }
    try { rmSync(home, { recursive: true, force: true }) } catch { /* ignore */ }
  })
  await waitFor(() => route && coreRef && coreRef.deviceName === 'RpcHost-Test' && coreRef.timeoutTimer, { label: 'pluribus RPC route + core started' })
  assert.ok(tools.some(x => x.name === 'pluribus_send_message'))
  assert.ok(tools.some(x => x.name === 'pluribus_read_room'))
  assert.ok(tools.some(x => x.name === 'pluribus_cancel_task'))

  let rpcSeq = 0
  async function rpc(method, payload = {}) {
    const res = await route.fetch(new Request('http://pluribus.local/api/pluribus', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', method: 'pluribus', rpcId: `rpc-${++rpcSeq}`, payload: { method, payload } }),
    }))
    return res.json()
  }

  // rooms.create
  const created = await rpc('rooms.create', { title: 'RPC 房间', goal: 'RPC 目标' })
  assert.equal(created.type, 'server-response')
  assert.equal(created.rpcId, 'rpc-1')
  assert.equal(created.result.ok, true)
  const room = created.result.value
  assert.equal(room.title, 'RPC 房间')
  assert.equal(room.goal, 'RPC 目标')
  assert.deepEqual(roomMemberIds(room), [coreRef.deviceId])

  // room.join → binding.get
  const joined = await rpc('room.join', { sessionId: 'rpc-sess-1', sessionTitle: 'RPC 会话', roomId: room.id })
  assert.equal(joined.result.ok, true)
  assert.deepEqual(joined.result.value, { roomId: room.id, sessionId: 'rpc-sess-1' })
  let binding = await rpc('binding.get', { sessionId: 'rpc-sess-1' })
  assert.equal(binding.result.ok, true)
  assert.equal(binding.result.value.roomId, room.id)

  const msgs = await rpc('room.messages', { roomId: room.id, limit: 10 })
  assert.equal(msgs.result.ok, true)
  assert.equal(msgs.result.value.messages.length, 1)
  assert.equal(msgs.result.value.messages[0].kind, MSG.system)
  assert.match(msgs.result.value.messages[0].text, /RPC 会话/)

  // room.send（不带 mentions → text）
  const sent = await rpc('room.send', { roomId: room.id, text: 'hello from rpc', sessionId: 'rpc-sess-1' })
  assert.equal(sent.result.ok, true)
  assert.equal(sent.result.value.kind, MSG.text)
  assert.equal(sent.result.value.text, 'hello from rpc')
  assert.equal(sent.result.value.seq, 2)

  // room.leave → binding.get 变 null；重复 leave 仍 ok
  const left = await rpc('room.leave', { sessionId: 'rpc-sess-1' })
  assert.equal(left.result.ok, true)
  assert.deepEqual(left.result.value, { ok: true })
  binding = await rpc('binding.get', { sessionId: 'rpc-sess-1' })
  assert.equal(binding.result.value, null)
  assert.equal((await rpc('room.leave', { sessionId: 'rpc-sess-1' })).result.ok, true)
  assert.equal((await rpc('room.leave', {})).result.ok, true)

  // room.rename
  const renamed = await rpc('room.rename', { roomId: room.id, title: '改名后的 RPC 房间', goal: '新目标' })
  assert.equal(renamed.result.ok, true)
  assert.equal(renamed.result.value.title, '改名后的 RPC 房间')
  assert.equal(renamed.result.value.goal, '新目标')
  const listed = await rpc('rooms.list', {})
  assert.equal(listed.result.value.find(r => r.id === room.id).title, '改名后的 RPC 房间')

  // room.invite
  coreRef.ensurePeerCard('p9', { name: 'Peer 9' })
  const invited = await rpc('room.invite', { roomId: room.id, deviceIds: ['p9'] })
  assert.equal(invited.result.ok, true)
  assert.ok(invited.result.value.members.some(m => m.deviceId === 'p9'))

  // room.history.share → 无 relay 时落在 core.state.outbox
  coreRef.state.outbox.length = 0
  const shared = await rpc('room.history.share', { roomId: room.id, toDeviceId: 'p9', limit: 5 })
  assert.equal(shared.result.ok, true)
  const req = coreRef.state.outbox.map(i => i.frame).find(f => f.type === FRAME.roomHistoryRequest)
  assert.ok(req)
  assert.equal(req.to, undefined) // to 在 outbox 外层
  assert.equal(coreRef.state.outbox.find(i => i.frame === req).to, 'p9')
  assert.equal(req.limit, 5)

  // 未知方法 → ok:false + pluribus/internal
  const bad = await rpc('no.such.method', {})
  assert.equal(bad.result.ok, false)
  assert.equal(bad.result.error.code, 'pluribus/internal')
  assert.match(bad.result.error.message, /unknown pluribus method/)
})

// ------------------------------------------------------------------ invite / rename

test('room.invite：邀请 peers 进已有 room → members 增加、新成员收到 room.invite 帧（无 relay 进 outbox）；重复邀请不重复成员', async (t) => {
  const { core, events } = await startCore(t)
  core.ensurePeerCard('p1', { name: 'Alpha' })
  core.ensurePeerCard('p2', { name: 'Beta' })
  const room = core.createRoom({ title: '邀请测试', goal: 'g', members: ['p1'] })
  core.state.outbox.length = 0
  events.length = 0

  const returned = core.inviteToRoom({ roomId: room.id, deviceIds: ['p2', 'p3'] })
  assert.equal(returned, room)
  assert.deepEqual(roomMemberIds(room), [core.deviceId, 'p1', 'p2', 'p3'])
  assert.deepEqual(room.members.find(m => m.deviceId === 'p2'), { deviceId: 'p2', name: 'Beta', role: 'member' })
  assert.equal(room.members.find(m => m.deviceId === 'p3').name, 'p3', '没有 peer card 的成员名字回退为 deviceId')
  assert.equal(room.members.find(m => m.deviceId === 'p1').role, 'member')

  const invites = framesOfType(core, FRAME.roomInvite)
  assert.deepEqual(invites.map(f => f.to).sort(), ['p2', 'p3'])
  for (const f of invites) {
    assert.equal(f.from.deviceId, core.deviceId)
    assert.equal(f.from.name, SELF_NAME)
    assert.equal(f.room.id, room.id)
    assert.equal(f.room.title, '邀请测试')
    assert.equal(f.room.goal, 'g')
    assert.deepEqual(roomMemberIds(f.room), [core.deviceId, 'p1', 'p2', 'p3'])
  }
  assert.ok(events.some(e => e.type === 'rooms'))
  // 已存在的成员 p1 不会因为本次邀请再收到帧
  assert.equal(invites.some(f => f.to === 'p1'), false)

  // 重复邀请：members 不重复（含同一调用里重复传同一个 id）
  core.state.outbox.length = 0
  core.inviteToRoom({ roomId: room.id, deviceIds: ['p2', 'p2'] })
  assert.deepEqual(roomMemberIds(room), [core.deviceId, 'p1', 'p2', 'p3'])

  // 邀请自己：忽略自己，只给真正传了的其他 id 发帧
  core.state.outbox.length = 0
  core.inviteToRoom({ roomId: room.id, deviceIds: [core.deviceId] })
  assert.equal(room.members.filter(m => m.deviceId === core.deviceId).length, 1)
  assert.equal(core.state.outbox.length, 0)

  // 只有 p2 成为成员后，对它的重发邀请仍会带最新房间快照（重新同步）
  core.state.outbox.length = 0
  core.renameRoom({ roomId: room.id, title: '邀请测试-改' })
  core.state.outbox.length = 0
  core.inviteToRoom({ roomId: room.id, deviceIds: ['p2'] })
  const resync = framesOfType(core, FRAME.roomInvite)
  assert.equal(resync.length, 1)
  assert.equal(resync[0].to, 'p2')
  assert.equal(resync[0].room.title, '邀请测试-改')
  assert.deepEqual(roomMemberIds(room), [core.deviceId, 'p1', 'p2', 'p3'])

  assert.throws(() => core.inviteToRoom({ roomId: 'room-missing', deviceIds: ['p2'] }), /unknown room/)
  assert.throws(() => core.inviteToRoom({ roomId: 'room-missing', deviceIds: [] }), /unknown room/)
})

test('room.rename：trim + 截断并广播 room.invite 帧给所有远端成员；空白标题不覆盖；目标/标题长度受限', async (t) => {
  const { core, events } = await startCore(t)
  core.ensurePeerCard('p1', { name: 'Alpha' })
  core.ensurePeerCard('p2', { name: 'Beta' })
  const room = core.createRoom({ title: '旧标题', goal: '旧目标', members: ['p1', 'p2'] })
  core.state.outbox.length = 0
  events.length = 0

  const returned = core.renameRoom({ roomId: room.id, title: '  新标题  ', goal: '新目标' })
  assert.equal(returned, room)
  assert.equal(room.title, '新标题')
  assert.equal(room.goal, '新目标')

  const invites = framesOfType(core, FRAME.roomInvite)
  assert.deepEqual(invites.map(f => f.to).sort(), ['p1', 'p2'])
  for (const f of invites) {
    assert.equal(f.from.deviceId, core.deviceId)
    assert.equal(f.room.id, room.id)
    assert.equal(f.room.title, '新标题')
    assert.equal(f.room.goal, '新目标')
    assert.deepEqual(roomMemberIds(f.room), [core.deviceId, 'p1', 'p2'])
  }
  assert.ok(events.some(e => e.type === 'rooms'))
  assert.equal(core.readRoom({ roomId: room.id }).title, '新标题')

  // 空白标题不改标题；不传 goal 不改目标
  core.renameRoom({ roomId: room.id, title: '   ' })
  assert.equal(room.title, '新标题')
  assert.equal(room.goal, '新目标')
  core.renameRoom({ roomId: room.id, goal: '' })
  assert.equal(room.goal, '')

  // 超出上限时截断
  core.renameRoom({ roomId: room.id, title: 't'.repeat(200), goal: 'g'.repeat(600) })
  assert.equal(room.title.length, 120)
  assert.equal(room.goal.length, 500)

  // 未知房间
  assert.throws(() => core.renameRoom({ roomId: 'room-missing', title: 'x' }), /unknown room/)
})

// ------------------------------------------------------------------ readRoom / history

test('readRoom 分页：sinceSeq / beforeSeq 严格边界、limit 取最新 N 条，total 为过滤后总数、lastSeq 为房间最大 seq', async (t) => {
  const { core } = await startCore(t)
  const room = core.createRoom({ title: '分页测试' })
  for (let i = 1; i <= 12; i += 1) core.addRoomMessage(room.id, { text: `m${i}` }, { fanout: false })
  const seqs = r => r.messages.map(m => m.seq)
  const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i)

  assert.deepEqual(seqs(core.readRoom({ roomId: room.id })).length, 12)
  const all = core.readRoom({ roomId: room.id })
  assert.equal(all.roomId, room.id)
  assert.equal(all.title, '分页测试')
  assert.deepEqual(seqs(all), range(1, 12))
  assert.equal(all.total, 12)
  assert.equal(all.lastSeq, 12)
  assert.equal(all.messages[0].text, 'm1')

  // limit：取最新 N 条；total 不受 limit 影响
  const last3 = core.readRoom({ roomId: room.id, limit: 3 })
  assert.deepEqual(seqs(last3), [10, 11, 12])
  assert.equal(last3.total, 12)
  assert.equal(last3.lastSeq, 12)

  // sinceSeq：严格大于
  const since9 = core.readRoom({ roomId: room.id, sinceSeq: 9 })
  assert.deepEqual(seqs(since9), [10, 11, 12])
  assert.equal(since9.total, 3)
  assert.equal(since9.lastSeq, 12)
  assert.deepEqual(seqs(core.readRoom({ roomId: room.id, sinceSeq: 0 })), range(1, 12))

  // beforeSeq：严格小于
  const before4 = core.readRoom({ roomId: room.id, beforeSeq: 4 })
  assert.deepEqual(seqs(before4), [1, 2, 3])
  assert.equal(before4.total, 3)

  // 组合：sinceSeq=3, beforeSeq=8 → seq 4..7（total 4），limit=2 取这 4 条里最新 2 条
  const combo = core.readRoom({ roomId: room.id, sinceSeq: 3, beforeSeq: 8, limit: 2 })
  assert.deepEqual(seqs(combo), [6, 7])
  assert.equal(combo.total, 4)

  // 空结果仍返回 lastSeq
  const none1 = core.readRoom({ roomId: room.id, sinceSeq: 99 })
  assert.deepEqual(seqs(none1), [])
  assert.equal(none1.total, 0)
  assert.equal(none1.lastSeq, 12)
  const none2 = core.readRoom({ roomId: room.id, beforeSeq: 0 })
  assert.deepEqual(seqs(none2), [])
  assert.equal(none2.total, 0)
  assert.equal(none2.lastSeq, 12)
  // 空区间
  assert.deepEqual(seqs(core.readRoom({ roomId: room.id, sinceSeq: 8, beforeSeq: 4 })), [])

  // limit 边界：0 / 负数 / null 被夹到 1；小数被 slice 向零截断
  assert.deepEqual(seqs(core.readRoom({ roomId: room.id, limit: 0 })), [12])
  assert.deepEqual(seqs(core.readRoom({ roomId: room.id, limit: -5 })), [12])
  assert.deepEqual(seqs(core.readRoom({ roomId: room.id, limit: null })), [12])
  assert.deepEqual(seqs(core.readRoom({ roomId: room.id, limit: 2.9 })), [11, 12])
  assert.deepEqual(seqs(core.readRoom({ roomId: room.id, sinceSeq: 9, limit: null })), [12])

  assert.throws(() => core.readRoom({ roomId: 'room-missing' }), /unknown room/)
})

test('readRoom limit 上限 200：limit=500 只返回最新 200 条，total 仍是全部 250', async (t) => {
  const { core } = await startCore(t)
  const room = core.createRoom({ title: 'cap' })
  for (let i = 1; i <= 250; i += 1) core.addRoomMessage(room.id, { text: `m${i}` }, { fanout: false })

  const capped = core.readRoom({ roomId: room.id, limit: 500 })
  assert.equal(capped.messages.length, 200)
  assert.equal(capped.messages[0].seq, 51)
  assert.equal(capped.messages.at(-1).seq, 250)
  assert.equal(capped.total, 250)
  assert.equal(capped.lastSeq, 250)

  // 恰好 200 与默认 50
  assert.equal(core.readRoom({ roomId: room.id, limit: 200 }).messages.length, 200)
  assert.equal(core.readRoom({ roomId: room.id }).messages.length, 50)
  assert.equal(core.readRoom({ roomId: room.id }).messages[0].seq, 201)
})

test('shareRoomHistory 产生 room.history.request 帧（无 relay 进 outbox）；收到对端请求回 room.history.response', async (t) => {
  const { core } = await startCore(t)
  const room = core.createRoom({ title: '历史共享' })
  for (let i = 1; i <= 5; i += 1) core.addRoomMessage(room.id, { text: `h${i}` }, { fanout: false })
  core.state.outbox.length = 0

  // 默认 limit=100
  const ret = core.shareRoomHistory({ roomId: room.id, toDeviceId: 'p1' })
  assert.equal(ret, undefined)
  let reqs = framesOfType(core, FRAME.roomHistoryRequest)
  assert.equal(reqs.length, 1)
  assert.equal(reqs[0].to, 'p1')
  assert.equal(reqs[0].roomId, room.id)
  assert.equal(reqs[0].limit, 100)
  assert.match(reqs[0].requestId, /^req-/)
  assert.deepEqual(reqs[0].chain, [])
  const firstRequestId = reqs[0].requestId

  // 自定义目标与 limit
  core.state.outbox.length = 0
  core.shareRoomHistory({ roomId: room.id, toDeviceId: 'p2', limit: 3 })
  reqs = framesOfType(core, FRAME.roomHistoryRequest)
  assert.equal(reqs.length, 1)
  assert.equal(reqs[0].to, 'p2')
  assert.equal(reqs[0].limit, 3)
  assert.equal(reqs[0].roomId, room.id)
  assert.notEqual(reqs[0].requestId, firstRequestId)
  assert.equal(core.state.outbox.length, 1, '无 relay 时请求帧落在 outbox')

  // 收到对端请求 → 回 room.history.response，带请求的 requestId 与最新 limit 条消息
  core.state.outbox.length = 0
  await core.onPeerFrame('p1', { type: FRAME.roomHistoryRequest, requestId: 'req-in-1', roomId: room.id, limit: 2 })
  let resps = framesOfType(core, FRAME.roomHistoryResponse)
  assert.equal(resps.length, 1)
  assert.equal(resps[0].to, 'p1')
  assert.equal(resps[0].requestId, 'req-in-1')
  assert.equal(resps[0].roomId, room.id)
  assert.deepEqual(resps[0].messages.map(m => m.seq), [4, 5])

  // 不传 limit → 默认给 100 条（这里 5 条全给）
  core.state.outbox.length = 0
  await core.onPeerFrame('p1', { type: FRAME.roomHistoryRequest, requestId: 'req-in-2', roomId: room.id })
  resps = framesOfType(core, FRAME.roomHistoryResponse)
  assert.equal(resps.length, 1)
  assert.deepEqual(resps[0].messages.map(m => m.seq), [1, 2, 3, 4, 5])
})

// ------------------------------------------------------------------ sendFrame

test('sendFrame：LAN 直连优先；LAN 不可用/发送失败回落中继；中继不可用或抛错进 outbox；chain 截断到 8；outbox 上限 500', async (t) => {
  const { core } = await startCore(t)
  core.ensurePeerCard('p1', { name: 'Alpha' })
  core.ensurePeerCard('p2', { name: 'Beta' })

  // ---- LAN 优先：即使 relay ready 也不走中继；frame 会补 chain（并截断到 8）
  const lanSent = []
  core.lan = {
    isConnected: id => id === 'p1',
    send: (id, frame) => { lanSent.push({ id, frame }); return true },
  }
  const relaySent = []
  core.relay = { readyState: 1, send: (text) => relaySent.push(JSON.parse(text)) }
  core.relayReady = true
  core.state.outbox.length = 0
  const chain10 = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j']
  const frame = { type: FRAME.card, card: { deviceId: 'x' }, chain: chain10 }
  assert.equal(core.sendFrame('p1', frame), true)
  assert.equal(lanSent.length, 1)
  assert.equal(lanSent[0].id, 'p1')
  assert.equal(lanSent[0].frame.type, FRAME.card)
  assert.deepEqual(lanSent[0].frame.chain, ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'])
  assert.equal(relaySent.length, 0, 'LAN 成功时不应走中继')
  assert.equal(core.state.outbox.length, 0)
  const peer1 = core.peers().find(p => p.deviceId === 'p1')
  assert.equal(peer1.transport, 'lan')
  assert.equal(peer1.lan, true)

  // 非数组 chain 归一为 []
  core.sendFrame('p1', { type: FRAME.card, chain: 'oops' })
  assert.deepEqual(lanSent.at(-1).frame.chain, [])

  // ---- LAN send 返回 false → 回落中继
  core.lan = { isConnected: () => true, send: () => false }
  relaySent.length = 0
  assert.equal(core.sendFrame('p2', { type: FRAME.card }), true)
  assert.equal(relaySent.length, 1)
  assert.deepEqual(relaySent[0], {
    type: RELAY.send, to: 'p2', from: core.deviceId,
    frame: { type: FRAME.card, chain: [] },
  })
  assert.equal(core.state.outbox.length, 0)
  const peer2 = core.peers().find(p => p.deviceId === 'p2')
  assert.equal(peer2.transport, 'relay')
  assert.equal(peer2.lan, false)

  // ---- LAN 未连接：不调用 lan.send，直接走中继
  let lanSendCalled = 0
  core.lan = { isConnected: () => false, send: () => { lanSendCalled += 1; return true } }
  relaySent.length = 0
  assert.equal(core.sendFrame('p1', { type: FRAME.card }), true)
  assert.equal(lanSendCalled, 0)
  assert.equal(relaySent.length, 1)
  assert.equal(relaySent[0].to, 'p1')

  // ---- 中继未就绪（relayReady=false）→ outbox
  core.lan = null
  core.relayReady = false
  core.state.outbox.length = 0
  assert.equal(core.sendFrame('p1', { type: FRAME.card, n: 1 }), false)
  assert.equal(core.state.outbox.length, 1)
  assert.equal(core.state.outbox[0].to, 'p1')
  assert.equal(core.state.outbox[0].frame.type, FRAME.card)
  assert.equal(core.state.outbox[0].frame.n, 1)
  assert.deepEqual(core.state.outbox[0].frame.chain, [])

  // ---- relay.readyState !== 1 → outbox（不调用 relay.send）
  let relaySendCalled = 0
  core.relayReady = true
  core.relay = { readyState: 0, send: () => { relaySendCalled += 1 } }
  core.state.outbox.length = 0
  assert.equal(core.sendFrame('p1', { type: FRAME.card }), false)
  assert.equal(relaySendCalled, 0)
  assert.equal(core.state.outbox.length, 1)

  // ---- relay.send 抛错 → 兜底进 outbox
  core.relay = { readyState: 1, send: () => { throw new Error('network down') } }
  core.state.outbox.length = 0
  assert.equal(core.sendFrame('p1', { type: FRAME.card }), false)
  assert.equal(core.state.outbox.length, 1)
  assert.equal(core.state.outbox[0].to, 'p1')

  // ---- outbox 上限 500：丢最旧的
  core.relay = null
  core.relayReady = false
  core.state.outbox.length = 0
  for (let i = 0; i < 505; i += 1) core.sendFrame('p2', { type: FRAME.card, n: i })
  assert.equal(core.state.outbox.length, 500)
  assert.equal(core.state.outbox[0].frame.n, 5)
  assert.equal(core.state.outbox.at(-1).frame.n, 504)
})

test('relay welcome：relayReady=true、peers 排除自己，并按入队顺序冲刷 outbox', async (t) => {
  const { core } = await startCore(t)
  core.ensurePeerCard('p1', { name: 'Alpha' })
  core.ensurePeerCard('p2', { name: 'Beta' })
  core.lan = null
  core.relay = { readyState: 1, send: () => {} }
  core.relayReady = false
  core.state.outbox.length = 0
  assert.equal(core.sendFrame('p1', { type: FRAME.card, n: 1 }), false)
  assert.equal(core.sendFrame('p2', { type: FRAME.card, n: 2 }), false)
  assert.equal(core.sendFrame('p1', { type: FRAME.card, n: 3 }), false)
  assert.equal(core.state.outbox.length, 3)

  const sent = []
  core.relay = { readyState: 1, send: (text) => sent.push(JSON.parse(text)) }
  await core.onRelayFrame({
    type: RELAY.welcome,
    protocol: 1,
    peers: {
      [core.deviceId]: { deviceId: core.deviceId, name: SELF_NAME },
      p1: { deviceId: 'p1', name: 'Alpha' },
      p3: { deviceId: 'p3', name: 'Gamma' },
    },
  })

  assert.equal(core.relayReady, true)
  // peers 来自 welcome 且去掉自己
  assert.deepEqual(core.peers().map(p => p.deviceId).sort(), ['p1', 'p3'])
  // outbox 按顺序冲刷
  assert.equal(core.state.outbox.length, 0)
  assert.deepEqual(sent.map(m => [m.type, m.to, m.frame.n]), [
    [RELAY.send, 'p1', 1],
    [RELAY.send, 'p2', 2],
    [RELAY.send, 'p1', 3],
  ])
  assert.ok(sent.every(m => m.from === core.deviceId && m.frame.type === FRAME.card))
})

// ------------------------------------------------------------------ sendMessage @mentions

test('sendMessage：text 里的 @name 自动解析为 mentions 且 kind 变 mention；无匹配/显式 mentions/显式 kind 的行为', async (t) => {
  const { core } = await startCore(t)
  core.ensurePeerCard('p1', { name: 'Alpha' })
  core.ensurePeerCard('p2', { name: 'Beta' })
  const room = core.createRoom({ title: '提及测试', members: ['p1', 'p2'] })
  core.state.outbox.length = 0

  const m1 = core.sendMessage({ roomId: room.id, text: '请 @Alpha 和 @Beta 看看' })
  assert.equal(m1.kind, MSG.mention)
  assert.deepEqual(m1.mentions, [
    { deviceId: 'p1', name: 'Alpha' },
    { deviceId: 'p2', name: 'Beta' },
  ])
  assert.equal(m1.text, '请 @Alpha 和 @Beta 看看', '原文保留 @ 不变')
  assert.equal(m1.roomId, room.id)
  assert.equal(m1.seq, 1)
  assert.equal(m1.transport, 'self')
  assert.deepEqual(m1.sender, { deviceId: core.deviceId, name: SELF_NAME, kind: 'agent' })
  assert.equal(core.roomMessages(room.id).at(-1), m1)
  assert.equal(room.lastSeq, 1)

  // 扇出给房间成员：每条 room.message 帧都带解析后的 mentions
  const fan = framesOfType(core, FRAME.roomMessage)
  assert.deepEqual(fan.map(f => f.to).sort(), ['p1', 'p2'])
  for (const f of fan) {
    assert.equal(f.roomId, room.id)
    assert.equal(f.message.id, m1.id)
    assert.equal(f.message.kind, MSG.mention)
    assert.deepEqual(f.message.mentions, m1.mentions)
  }

  // 大小写不敏感
  const m2 = core.sendMessage({ roomId: room.id, text: 'hello @alpha' })
  assert.equal(m2.kind, MSG.mention)
  assert.deepEqual(m2.mentions, [{ deviceId: 'p1', name: 'Alpha' }])

  // 无匹配 / 无 @ → kind 仍是 text
  const m3 = core.sendMessage({ roomId: room.id, text: 'nobody @NoSuchDevice here' })
  assert.equal(m3.kind, MSG.text)
  assert.deepEqual(m3.mentions, [])
  const m4 = core.sendMessage({ roomId: room.id, text: 'plain text' })
  assert.equal(m4.kind, MSG.text)
  assert.deepEqual(m4.mentions, [])

  // @all → 自己 + 所有 peers（顺序：自己在前，随后按 peers 顺序）
  const m5 = core.sendMessage({ roomId: room.id, text: '@all 开会' })
  assert.equal(m5.kind, MSG.mention)
  assert.deepEqual(m5.mentions, [
    { deviceId: core.deviceId, name: SELF_NAME },
    { deviceId: 'p1', name: 'Alpha' },
    { deviceId: 'p2', name: 'Beta' },
  ])
  // 自己发的 @自己 / @all 不会创建任务（handleMentions 忽略本机消息）
  await delay(20)
  assert.equal(Object.keys(core.state.tasks).length, 0)

  // 显式 mentions 覆盖自动解析（空数组也是“显式”，不做解析）
  const m6 = core.sendMessage({ roomId: room.id, text: 'hi @Beta', mentions: [] })
  assert.equal(m6.kind, MSG.text)
  assert.deepEqual(m6.mentions, [])
  const explicit = [{ deviceId: 'p9', name: 'Zed' }]
  const m7 = core.sendMessage({ roomId: room.id, text: 'hi @Beta', mentions: explicit })
  assert.equal(m7.kind, MSG.mention)
  assert.deepEqual(m7.mentions, explicit)

  // 显式 kind 覆盖 kind，但 mentions 仍自动解析
  const m8 = core.sendMessage({ roomId: room.id, text: 'hi @Beta', kind: MSG.text })
  assert.equal(m8.kind, MSG.text)
  assert.deepEqual(m8.mentions, [{ deviceId: 'p2', name: 'Beta' }])

  // senderKind / senderName
  const m9 = core.sendMessage({ roomId: room.id, text: 'from human', senderKind: 'human', senderName: 'Huang' })
  assert.equal(m9.kind, MSG.text)
  assert.deepEqual(m9.sender, { deviceId: core.deviceId, name: 'Huang', kind: 'human' })

  // 解析发生在 sendMessage：addRoomMessage 本身原样透传 text、不做 @ 解析
  const raw = core.addRoomMessage(room.id, { text: '@Alpha raw' }, { fanout: false })
  assert.equal(raw.kind, MSG.text)
  assert.deepEqual(raw.mentions, [])

  assert.throws(() => core.sendMessage({ roomId: 'room-missing', text: 'x' }), /unknown room/)
  assert.throws(() => core.addRoomMessage('room-missing', { text: 'x' }), /unknown room/)
})

/*
 * Bugs found while writing host-extra tests (all reproduced against
 * src/host/core.js as of 2026-12-21 01:00; source untouched). Each is a `todo`
 * so the suite stays green without weakening the real assertions above.
 *
 * 1. room.leave leaves a stale session in room.bindings + dispatch still reuses it.
 *    unbindSession() only deletes state.bindings[sessionId]. pickOrCreateSession()
 *    reads room.bindings, so:
 *      core.joinSession({ sessionId:'s1', roomId: room.id }); core.unbindSession('s1')
 *      // state.bindings.s1 === undefined, but room.bindings still has s1
 *      await core.receiveMention({ roomId: room.id, instruction:'do',
 *        message:{ id:'m', sender:{ deviceId:'p1' } } })
 *      // task.target.sessionId === 's1'; resolveAgent('s1') is called
 *    joinSession() only cleans the room named by state.bindings[sessionId], which
 *    leave already deleted, so "join A → leave → join B" also leaves s1 in A.bindings.
 *    joinSession() without roomId (create a fresh room) likewise never cleans the
 *    old room's bindings.
 *
 * 2. bindSession() (the room.bindTarget RPC) only updates state.bindings and never
 *    adds/removes room.bindings:
 *      core.joinSession({ sessionId:'s1', roomId: A.id }); core.bindSession('s1', B.id)
 *      // state.bindings.s1.roomId === B.id, but A.bindings still lists s1 and
 *      // B.bindings is [] → dispatch for B ignores the target and opens a new session.
 *
 * 3. mergeCursor leaks across rooms. bindSession() keeps prev.mergeCursor, and seq
 *    numbers are per-room, so joining a room whose sequence starts below the old
 *    cursor silently skips its first messages in passive merge:
 *      join A → peer posts A1..A3 (cursor 3) → join B → peer posts B1..B4
 *      // only B4 is injected into the session; B1..B3 are skipped (seq <= 3).
 *
 * 4. readRoom() limit validation: Math.min(200, limit) is NaN for non-numeric input
 *    and slice(-NaN) returns everything, bypassing the documented 200 cap:
 *      core.readRoom({ roomId, limit: 'abc' })  // 250 messages returned, expected ≤ 200
 *    Same for limit: NaN.
 *
 * 5. Peer room.bind frame replaces by deviceId only: if one peer has two sessions
 *    bound to the same room, the second room.bind frame overwrites the first, so
 *    room.bindings loses the first session.
 *
 * 6. inviteToRoom() does not dedupe deviceIds within one call: ['p2','p2'] keeps one
 *    member but sends two room.invite frames to p2.
 *
 * 7. Re-joining the same room appends another "会话「…」加入了协作" system message
 *    every time, even though room.bindings is updated in place.
 *
 * 8. createRoom() sends each member's room.invite frame INSIDE the loop that is
 *    still building room.members (core.js:405-415), and sendFrame() serializes
 *    immediately when a relay is connected. So with a live relay the first
 *    invitee only sees [self, p1], the second sees [self, p1, p2], etc.:
 *      core.ensurePeerCard('p1'..'p3'); core.relay = fake readyState 1 send(json=>captured.push(JSON.parse(json)))
 *      core.relayReady = true
 *      core.createRoom({ title:'T', members:['p1','p2','p3'] })
 *      // captured invites: p1.members=[self,p1], p2=[self,p1,p2], p3=[self,p1,p2,p3]
 *    Without a relay (outbox) the same frame objects are mutated before flush, so
 *    the bug is masked. Impact: early invitees' rooms never learn later members.
 */

// ---------------------------------------------------------------------------
// 回归：binding 一致性 / mergeCursor / limit / invite 快照（第 2 批 todo 转正）
// ---------------------------------------------------------------------------

test('回归：room.leave 清掉 room.bindings，之后 mention 不再复用已离开的 session', async (t) => {
  const { core } = await startCore(t)
  core.ensurePeerCard('p1', { name: 'Alpha' })
  const room = core.createRoom({ title: 'R', members: ['p1'] })
  core.joinSession({ sessionId: 's1', sessionTitle: 'S1', roomId: room.id })
  assert.ok(room.bindings.some(b => b.sessionId === 's1'))
  core.unbindSession('s1')
  assert.equal(room.bindings.some(b => b.sessionId === 's1'), false, 'room.bindings must drop the left session')
  assert.equal('s1' in core.state.bindings, false)
  // leaving must notify peers with a removal
  const removeFrames = core.state.outbox.filter(i => i.frame?.type === FRAME.roomBind && i.frame.binding?.removed)
  assert.ok(removeFrames.length >= 1)

  // Mention should now create a fresh session, not reuse s1
  let resolved = []
  core.svc = (name) => name === 'sessionController' ? {
    create: async () => ({ sessionId: 'fresh-1' }),
    resolveAgent: async (id) => { resolved.push(id); return { agent: { followup() {}, cancel() {} } } },
  } : undefined
  const task = await core.receiveMention({ roomId: room.id, instruction: 'do', message: { id: 'm1', sender: { deviceId: 'p1' } } })
  core.confirmTask(task.id)
  await delay(50)
  assert.equal(task.target.sessionId, 'fresh-1')
  assert.equal(resolved.includes('s1'), false)
})

test('回归：bindSession（room.bindTarget）维护 room.bindings，换房清旧房间条目', async (t) => {
  const { core } = await startCore(t)
  const A = core.createRoom({ title: 'A' })
  const B = core.createRoom({ title: 'B' })
  core.joinSession({ sessionId: 's1', sessionTitle: 'S1', roomId: A.id })
  core.bindSession('s1', B.id)
  assert.equal(core.state.bindings.s1.roomId, B.id)
  assert.equal(A.bindings.some(b => b.sessionId === 's1'), false)
  assert.equal(B.bindings.some(b => b.sessionId === 's1'), true)
})

test('回归：换房间后 mergeCursor 归零，新房间的低 seq 消息也会被 passive merge', async (t) => {
  const { core } = await startCore(t)
  core.ensurePeerCard('p1', { name: 'Alpha' })
  const A = core.createRoom({ title: 'A', members: ['p1'] })
  const B = core.createRoom({ title: 'B', members: ['p1'] })
  core.joinSession({ sessionId: 's1', sessionTitle: 'S1', roomId: A.id })
  let appended = 0
  core.svc = (name) => name === 'sessions' ? { get: () => ({ append() { appended += 1 } }) } : undefined
  for (let i = 1; i <= 3; i++) {
    await core.handleIncomingRoomMessage(A.id, { id: `a${i}`, seq: i, transport: 'lan', sender: { deviceId: 'p1', name: 'Alpha', kind: 'human' }, text: `A${i}`, mentions: [] })
  }
  assert.equal(appended, 3)
  // joinSession 的系统消息占了 seq 1，三条对端消息被本地重排为 2/3/4
  assert.equal(core.state.bindings.s1.mergeCursor, 4)
  core.joinSession({ sessionId: 's1', sessionTitle: 'S1', roomId: B.id })
  assert.equal(core.state.bindings.s1.mergeCursor, 0, 'cursor resets on room change')
  core.svc = (name) => name === 'sessions' ? { get: () => ({ append() { appended += 1 } }) } : undefined
  for (let i = 1; i <= 2; i++) {
    await core.handleIncomingRoomMessage(B.id, { id: `b${i}`, seq: i, transport: 'lan', sender: { deviceId: 'p1', name: 'Alpha', kind: 'human' }, text: `B${i}`, mentions: [] })
  }
  assert.equal(appended, 5, 'B1/B2 must also be merged (cursor reset)')
})

test('回归：readRoom 非数字 limit 回退到 50，不绕过 200 上限', async (t) => {
  const { core } = await startCore(t)
  const room = core.createRoom({ title: 'R' })
  for (let i = 0; i < 250; i++) core.addRoomMessage(room.id, { text: `m${i}` }, { fanout: false })
  assert.equal(core.readRoom({ roomId: room.id, limit: 'abc' }).messages.length, 50)
  assert.equal(core.readRoom({ roomId: room.id, limit: NaN }).messages.length, 50)
  assert.equal(core.readRoom({ roomId: room.id, limit: 500 }).messages.length, 200)
})

test('回归：对端 room.bind 按 deviceId+sessionId 匹配，同一设备两个 session 都保留', async (t) => {
  const { core } = await startCore(t)
  const room = core.createRoom({ title: 'R', members: ['p1'] })
  await core.onPeerFrame('p1', { type: FRAME.roomBind, roomId: room.id, binding: { deviceId: 'p1', sessionId: 'ps1', title: 'one' } })
  await core.onPeerFrame('p1', { type: FRAME.roomBind, roomId: room.id, binding: { deviceId: 'p1', sessionId: 'ps2', title: 'two' } })
  assert.equal(room.bindings.filter(b => b.deviceId === 'p1').length, 2)
  // removal via removed flag
  await core.onPeerFrame('p1', { type: FRAME.roomBind, roomId: room.id, binding: { deviceId: 'p1', sessionId: 'ps1', removed: true } })
  assert.deepEqual(room.bindings.filter(b => b.deviceId === 'p1').map(b => b.sessionId), ['ps2'])
})

test('回归：inviteToRoom 对重复 deviceIds 只发一份 room.invite 帧', async (t) => {
  const { core } = await startCore(t)
  core.ensurePeerCard('p2', { name: 'Beta' })
  const room = core.createRoom({ title: 'R' })
  core.state.outbox.length = 0
  core.inviteToRoom({ roomId: room.id, deviceIds: ['p2', 'p2', 'p2'] })
  const invites = core.state.outbox.filter(i => i.frame?.type === FRAME.roomInvite && i.to === 'p2')
  assert.equal(invites.length, 1)
  assert.equal(room.members.filter(m => m.deviceId === 'p2').length, 1)
})

test('回归：同一房间重复 join 不再追加第二条「加入了协作」system 消息', async (t) => {
  const { core } = await startCore(t)
  const room = core.createRoom({ title: 'R' })
  core.joinSession({ sessionId: 's1', sessionTitle: 'S1', roomId: room.id })
  assert.equal(core.roomMessages(room.id).filter(m => m.kind === MSG.system).length, 1)
  core.joinSession({ sessionId: 's1', sessionTitle: 'S1-renamed', roomId: room.id })
  assert.equal(core.roomMessages(room.id).filter(m => m.kind === MSG.system).length, 1)
})

test('回归：createRoom 先建完整成员表再发 invite（有 relay 时首个受邀者也能看到全部成员）', async (t) => {
  const { core } = await startCore(t)
  core.ensurePeerCard('p1', { name: 'Alpha' })
  core.ensurePeerCard('p2', { name: 'Beta' })
  core.ensurePeerCard('p3', { name: 'Gamma' })
  const captured = []
  core.relay = { readyState: 1, send(json) { captured.push(JSON.parse(json)) } }
  core.relayReady = true
  const room = core.createRoom({ title: 'T', members: ['p1', 'p2', 'p3'] })
  const invites = captured.filter(c => c.frame?.type === FRAME.roomInvite)
  assert.equal(invites.length, 3)
  assert.deepEqual(invites.map(i => i.to).sort(), ['p1', 'p2', 'p3'])
  for (const inv of invites) assert.deepEqual(inv.frame.room.members.map(m => m.deviceId), ['self-fake', 'p1', 'p2', 'p3'].map(x => x === 'self-fake' ? core.deviceId : x))
  assert.equal(room.members.length, 4)
})

test('pluribus_list_devices 返回的 self 卡片不会被 @ 解析误匹配，pluribus_mention 拒绝自己', async (t) => {
  const { core } = await startCore(t)
  core.ensurePeerCard('p1', { name: 'Alpha' })
  const devices = core.listDevices()
  assert.equal(devices.length, 2)
  const selfCard = devices.find(d => d.self)
  assert.equal(selfCard.transport, 'self')
  // @ parsing uses name/deviceId; transport: 'self' never becomes a mention target.
  const mentions = core.sendMessage({ roomId: core.createRoom({ title: 'R' }).id, text: `@${selfCard.name} 自己` }).mentions
  assert.equal(mentions.every(m => m.deviceId === core.deviceId), true)
  assert.equal(mentions.some(m => m.name === 'self' || m.deviceId === 'self'), false)
})

test('room.messages {limit:1} 返回按 seq 排序的最后一页（全局面板摘要依赖）', async (t) => {
  const { core } = await startCore(t)
  const room = core.createRoom({ title: 'R' })
  for (let i = 1; i <= 5; i++) core.addRoomMessage(room.id, { text: `m${i}` }, { fanout: false })
  const page1 = core.readRoom({ roomId: room.id, limit: 1 })
  assert.equal(page1.messages.length, 1)
  assert.equal(page1.messages[0].seq, 5)
  assert.equal(page1.messages[0].text, 'm5')
  // and with sinceSeq/beforeSeq filters it still picks the last of the filtered set
  const page2 = core.readRoom({ roomId: room.id, limit: 1, beforeSeq: 4 })
  assert.equal(page2.messages[0].seq, 3)
})

test('收到 room.history.response 会合并缺失的历史消息（按 id 去重、seq 冲突本地重排、不触发 mention/merge）', async (t) => {
  const { core } = await startCore(t)
  core.ensurePeerCard('p1', { name: 'Alpha' })
  const room = core.createRoom({ title: 'Hist' })
  core.addRoomMessage(room.id, { text: 'mine-1' }, { fanout: false }) // seq 1
  let mentioned = 0
  core.handleMentions = async () => { mentioned += 1 }
  // history page has a colliding seq 1 + two new messages
  await core.onPeerFrame('p1', {
    type: FRAME.roomHistoryResponse, roomId: room.id, requestId: 'q1',
    messages: [
      { id: 'h1', seq: 1, sender: { deviceId: 'p1', name: 'Alpha', kind: 'human' }, text: 'old-1', mentions: [] },
      { id: 'h2', seq: 2, sender: { deviceId: 'p1', name: 'Alpha', kind: 'human' }, text: 'old-2', mentions: [] },
    ],
  })
  const texts = core.roomMessages(room.id).map(m => m.text)
  assert.ok(texts.includes('old-1') && texts.includes('old-2'), 'history merged')
  const seqs = core.roomMessages(room.id).map(m => m.seq)
  assert.equal(new Set(seqs).size, seqs.length, 'no duplicate seq')
  assert.equal(mentioned, 0, 'history merge must not trigger mentions')
  // same page again is a no-op
  const before = core.roomMessages(room.id).length
  await core.onPeerFrame('p1', {
    type: FRAME.roomHistoryResponse, roomId: room.id, requestId: 'q2',
    messages: [{ id: 'h1', seq: 1, sender: { deviceId: 'p1', name: 'Alpha', kind: 'human' }, text: 'old-1', mentions: [] }],
  })
  assert.equal(core.roomMessages(room.id).length, before)
})

test('relay welcome 后自动向在线房间成员请求历史（补离线缺口）', async (t) => {
  const { core } = await startCore(t)
  core.ensurePeerCard('p1', { name: 'Alpha' })
  const room = core.createRoom({ title: 'Sync', members: ['p1'] })
  core.lan = null
  const sent = []
  core.relay = { readyState: 1, send: (text) => sent.push(JSON.parse(text)) }
  core.relayReady = false
  core.state.outbox.length = 0
  await core.onRelayFrame({
    type: RELAY.welcome, protocol: 1,
    peers: { [core.deviceId]: { deviceId: core.deviceId, name: SELF_NAME }, p1: { deviceId: 'p1', name: 'Alpha' } },
  })
  assert.ok(sent.some(m => m.frame?.type === FRAME.roomHistoryRequest && m.to === 'p1' && m.frame.roomId === room.id),
    'history request sent after welcome')
})

test('历史消息也校验签名：已知公钥的 peer 伪造/无签名历史被丢弃，真签名历史被接受', async (t) => {
  const { core } = await startCore(t)
  const peer = await (async () => {
    process.env.DSH_HOME = mkdtempSync(path.join(os.tmpdir(), 'pluribus-hist-sig-'))
    const { PluribusCore } = await import('../src/host/core.js')
    const p = new PluribusCore({ get: () => undefined, effect: fn => fn(), on: () => () => {}, agents: { get: () => undefined }, sessions: { get: () => undefined }, logger: { warn() {} } }, { deviceName: 'Peer', lan: false }, console)
    await p.start(); return p
  })()
  t.after(() => peer.stop())
  core.ensurePeerCard(peer.deviceId, { name: 'Peer', publicKey: peer.card().publicKey })
  const room = core.createRoom({ title: 'H', members: [peer.deviceId] })
  const forged = { id: 'f1', seq: 1, roomId: room.id, sender: { deviceId: peer.deviceId, name: 'Peer', kind: 'human' }, text: 'forged', mentions: [], time: Date.now(), sig: 'AAAA' }
  const unsigned = { id: 'f2', seq: 2, roomId: room.id, sender: { deviceId: peer.deviceId, name: 'Peer', kind: 'human' }, text: 'no sig', mentions: [], time: Date.now() }
  const good = { id: 'g1', seq: 3, roomId: room.id, sender: { deviceId: peer.deviceId, name: 'Peer', kind: 'human' }, text: 'good', mentions: [], time: Date.now() }
  peer.signMessage(good)
  await core.onPeerFrame(peer.deviceId, { type: FRAME.roomHistoryResponse, roomId: room.id, requestId: 'q', messages: [forged, unsigned, good] })
  const texts = core.roomMessages(room.id).map(m => m.text)
  assert.ok(!texts.includes('forged'))
  assert.ok(!texts.includes('no sig'))
  assert.ok(texts.includes('good'))
})

test('历史已合并的消息再以实时帧到达：不再处理（不重复建任务/mention）', async (t) => {
  const { core } = await startCore(t)
  core.ensurePeerCard('p1', { name: 'Alpha' })
  const room = core.createRoom({ title: 'Dup', members: ['p1'] })
  const msg = {
    id: 'hist-mention-1', seq: 1, roomId: room.id,
    sender: { deviceId: 'p1', name: 'Alpha', kind: 'human' },
    text: '@Local-Test do it', mentions: [{ deviceId: core.deviceId, name: 'Local-Test' }],
    kind: 'mention', time: Date.now(),
  }
  // history page merges it (no mentions triggered)
  await core.onPeerFrame('p1', { type: FRAME.roomHistoryResponse, roomId: room.id, requestId: 'q', messages: [msg] })
  assert.equal(Object.keys(core.state.tasks).length, 0)
  assert.equal(core.roomMessages(room.id).length, 1)
  // same message arrives live → must not create a task or duplicate
  await core.handleIncomingRoomMessage(room.id, msg)
  await new Promise(r => setTimeout(r, 30))
  assert.equal(Object.keys(core.state.tasks).length, 0, 'no task from already-merged history message')
  assert.equal(core.roomMessages(room.id).length, 1, 'no duplicate message')
})

test('room.history.request 的 limit 被夹到 1–200（非数字回退 100）', async (t) => {
  const { core } = await startCore(t)
  const room = core.createRoom({ title: 'H' })
  for (let i = 1; i <= 250; i++) core.addRoomMessage(room.id, { text: `m${i}` }, { fanout: false })
  core.state.outbox.length = 0
  await core.onPeerFrame('p1', { type: FRAME.roomHistoryRequest, requestId: 'r1', roomId: room.id, limit: 9999 })
  let resp = core.state.outbox.filter(i => i.frame?.type === FRAME.roomHistoryResponse).pop()
  assert.equal(resp.frame.messages.length, 200, 'limit clamped to 200')
  core.state.outbox.length = 0
  await core.onPeerFrame('p1', { type: FRAME.roomHistoryRequest, requestId: 'r2', roomId: room.id, limit: 'abc' })
  resp = core.state.outbox.filter(i => i.frame?.type === FRAME.roomHistoryResponse).pop()
  assert.equal(resp.frame.messages.length, 100, 'non-numeric limit falls back to 100')
})

// ---------------------------------------------------------------------------
// W2 0.4：LAN 恢复 flush outbox / 同步历史；dial 定时器；outbox 去重
// ---------------------------------------------------------------------------

test('0.4 onLanState(true)：flush outbox 走 LAN（即使没有 relay），并请求房间历史', async (t) => {
  const { core } = await startCore(t)
  core.ensurePeerCard('p1', { name: 'Alpha' })
  const room = core.createRoom({ title: 'Sync', members: ['p1'] })
  // offline: relay unset → frames land in outbox
  core.lan = null
  core.state.outbox.length = 0
  assert.equal(core.sendFrame('p1', { type: FRAME.card, card: { name: 'Alpha' }, n: 1 }), false)
  assert.equal(core.sendFrame('p1', { type: FRAME.card, card: { name: 'Alpha' }, n: 2 }), false)
  assert.equal(core.state.outbox.length, 2)

  // LAN comes back: frames queued for p1 go out over LAN; history request is queued too.
  const lanSent = []
  core.lan = {
    started: true,
    isConnected: id => id === 'p1',
    send: (id, frame) => { lanSent.push({ id, frame }); return true },
  }
  core.onLanState('p1', true)
  assert.equal(core.state.outbox.length, 0, 'outbox flushed on LAN recovery')
  assert.deepEqual(lanSent.filter(x => x.frame.type === FRAME.card).map(x => x.frame.n), [1, 2])
  const hist = lanSent.find(x => x.frame.type === FRAME.roomHistoryRequest)
  assert.ok(hist, 'room history requested after LAN (re)connect')
  assert.equal(hist.frame.roomId, room.id)
  assert.equal(core.peers().find(p => p.deviceId === 'p1').transport, 'lan')
})

test('0.4 onLanState(false) 不 flush；sendFrame 失败入 outbox 且相同帧不重复入队', async (t) => {
  const { core } = await startCore(t)
  core.ensurePeerCard('p1', { name: 'Alpha' })
  core.lan = null
  core.state.outbox.length = 0
  core.state.outbox.push({ to: 'p1', frame: { type: FRAME.card, n: 1, chain: [] } })
  core.onLanState('p1', false)
  assert.equal(core.state.outbox.length, 1, 'disconnect does not flush')
  // same frame twice → one outbox entry
  core.state.outbox.length = 0
  assert.equal(core.sendFrame('p1', { type: FRAME.card, n: 7 }), false)
  assert.equal(core.sendFrame('p1', { type: FRAME.card, n: 7 }), false)
  assert.equal(core.state.outbox.length, 1, 'identical pending frame is not duplicated')
  assert.equal(core.sendFrame('p1', { type: FRAME.card, n: 8 }), false)
  assert.equal(core.state.outbox.length, 2)
})

test('0.4 dialLanPeers 只在未连接时拨 LAN 端点；start() 设置 dial 定时器（unref），stop() 清理', async (t) => {
  const { core } = await startCore(t)
  assert.ok(core.dialTimer, 'dial timer created at start')
  core.stop()
  assert.equal(core.dialTimer, null, 'stop clears dial timer')
  assert.equal(core.discovery, null)

  const { core: c2 } = await startCore(t)
  c2.ensurePeerCard('p1', { name: 'Alpha', lanEndpoints: [{ host: '10.0.0.1', port: 8788 }] })
  c2.ensurePeerCard('p2', { name: 'Beta', lanEndpoints: [{ host: '10.0.0.2', port: 8788 }] })
  const calls = []
  c2.lan = {
    started: true,
    isConnected: id => id === 'p1',
    connect: (host, port, id) => { calls.push({ host, port, id }); return Promise.resolve(false) },
  }
  await c2.dialLanPeers()
  assert.deepEqual(calls, [{ host: '10.0.0.2', port: 8788, id: 'p2' }], 'connected peer p1 is not redialed')
})

// ---------------------------------------------------------------------------
// W2 0.6：发现接入 / listDiscovered / invitePair / listPairInvites / respondPairInvite
// ---------------------------------------------------------------------------

test('0.6 discovery 未启用 / LAN 未启动时 core.discovery 为 null；listDiscovered 返回 []', async (t) => {
  const { core } = await startCore(t) // lan:false
  assert.equal(core.discovery, null)
  assert.deepEqual(core.listDiscovered(), [])
  assert.equal(core.status().discoveryReady, false)
  const { core: c2 } = await startCore(t, { config: { discovery: false } })
  assert.equal(c2.discovery, null)
})

test('0.6 invitePair：生成 inviteId、记录 outgoing（带 to 端点 + legacy 标记）、返回 {inviteId, delivered:true, legacy}；未知设备/未送达抛错', async (t) => {
  const { core, events } = await startCore(t)
  const sent = []
  let deliver = true
  core.discovery = {
    started: true,
    list: () => [{ deviceId: 'd-b', name: 'B', host: '127.0.0.1', port: 9999, lanPort: 8788, lanAddrs: ['127.0.0.1'], pairFlow: 'inviter-codes' }],
    invite: (id, payload) => {
      if (!deliver) return null
      sent.push({ id, payload })
      return { type: 'pair.invite', inviteId: payload.inviteId, from: payload.from, expiresAt: payload.expiresAt, ...(payload.flow ? { flow: payload.flow } : {}) }
    },
  }
  const before = Date.now()
  const res = core.invitePair({ deviceId: 'd-b' })
  assert.match(res.inviteId, /\S/)
  assert.equal(res.delivered, true)
  assert.equal(res.legacy, false)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].id, 'd-b')
  assert.equal(sent[0].payload.inviteId, res.inviteId)
  assert.equal(sent[0].payload.from.deviceId, core.deviceId)
  assert.equal(sent[0].payload.flow, 'inviter-codes')
  // Invite TTL is now 10 minutes.
  assert.equal(sent[0].payload.expiresAt - before >= PAIR_INVITE_TTL_MS, true)
  assert.equal(sent[0].payload.expiresAt - before < PAIR_INVITE_TTL_MS + 2000, true)
  const rec = core.state.pendingInvites[res.inviteId]
  assert.equal(rec.direction, 'out')
  assert.equal(rec.status, 'pending')
  assert.equal(rec.legacy, false)
  assert.equal(rec.to.deviceId, 'd-b')
  assert.equal(rec.to.name, 'B')
  assert.equal(rec.to.host, '127.0.0.1')
  assert.equal(rec.to.port, 9999)
  assert.equal(rec.to.lanPort, 8788)
  assert.deepEqual(rec.to.lanAddrs, ['127.0.0.1'])
  assert.equal(rec.expiresAt, sent[0].payload.expiresAt)
  assert.equal(core.listPairInvites().some(i => i.inviteId === res.inviteId), false, 'outgoing invites are not listed as incoming')
  const outgoing = core.listOutgoingPairInvites()
  assert.equal(outgoing.length, 1)
  assert.equal(outgoing[0].inviteId, res.inviteId)
  assert.equal(outgoing[0].status, 'pending')
  assert.equal(outgoing[0].legacy, false)
  assert.equal(events.some(e => e.type === 'pair-outgoing' && e.outgoingInvites.length === 1), true, 'pair-outgoing emitted')
  assert.throws(() => core.invitePair({ deviceId: 'unknown' }), /not discovered/)
  // The device is listed but the datagram cannot be sent → no outgoing record is stored.
  deliver = false
  assert.throws(() => core.invitePair({ deviceId: 'd-b' }), /not delivered/)
  assert.equal(core.listOutgoingPairInvites().length, 1, 'undelivered invite is not stored')
  core.discovery = null
  assert.throws(() => core.invitePair({ deviceId: 'd-b' }), /discovery is not running/)
})

test('0.6 invitePair：旧版对端（pairFlow 为空）→ legacy:true 且 outgoing 记录带 legacy 标记', async (t) => {
  const { core } = await startCore(t)
  core.discovery = {
    started: true,
    list: () => [{ deviceId: 'old-b', name: 'Old B', host: '127.0.0.1', port: 9999, lanPort: 8788, lanAddrs: ['127.0.0.1'], pairFlow: '' }],
    invite: (id, payload) => ({ type: 'pair.invite', inviteId: payload.inviteId, from: payload.from, expiresAt: payload.expiresAt, ...(payload.flow ? { flow: payload.flow } : {}) }),
  }
  const res = core.invitePair({ deviceId: 'old-b' })
  assert.equal(res.delivered, true)
  assert.equal(res.legacy, true)
  const rec = core.state.pendingInvites[res.inviteId]
  assert.equal(rec.legacy, true)
  const list = core.listOutgoingPairInvites()
  assert.equal(list.length, 1)
  assert.equal(list[0].legacy, true)
})

test('0.6 onPairInvite：存 pendingInvites（带 host/port）并 emit；过期/自己/重复的去重', async (t) => {
  const { core, events } = await startCore(t)
  const invite = {
    type: 'pair.invite', inviteId: 'inv-1', expiresAt: Date.now() + 60_000,
    from: { deviceId: 'd-a', name: 'A', platform: 'linux', lanPort: 8788, lanAddrs: ['192.168.1.5'] },
    flow: 'inviter-codes',
  }
  core.onPairInvite(invite, { host: '192.168.1.9', port: 8789 })
  const list = core.listPairInvites()
  assert.equal(list.length, 1)
  assert.equal(list[0].inviteId, 'inv-1')
  assert.equal(list[0].from.deviceId, 'd-a')
  assert.equal(list[0].from.name, 'A')
  assert.equal(list[0].expiresAt, invite.expiresAt)
  assert.equal(list[0].status, 'pending')
  assert.equal(list[0].flow, 'inviter-codes')
  assert.equal('code' in list[0], false, 'pending invite has no code yet')
  assert.equal(events.filter(e => e.type === 'pair-invite').length, 1)
  assert.equal(events.filter(e => e.type === 'pair-invites').length >= 1, true)
  assert.equal(core.state.pendingInvites['inv-1'].host, '192.168.1.9')
  assert.equal(core.state.pendingInvites['inv-1'].port, 8789)
  // duplicate → no new event
  core.onPairInvite(invite, { host: '192.168.1.9', port: 8789 })
  assert.equal(events.filter(e => e.type === 'pair-invite').length, 1)
  // expired ignored
  core.onPairInvite({ ...invite, inviteId: 'inv-exp', expiresAt: Date.now() - 1 })
  assert.equal(core.listPairInvites().length, 1)
  // self ignored
  core.onPairInvite({ ...invite, inviteId: 'inv-self', from: { ...invite.from, deviceId: core.deviceId } })
  assert.equal(core.listPairInvites().length, 1)
  // pair.invite via LAN frame (onPeerFrame) is also stored
  await core.onPeerFrame('d-a', { type: FRAME.pairInvite, inviteId: 'inv-frame', from: { deviceId: 'd-a', name: 'A', lanPort: 8788, lanAddrs: ['192.168.1.5'] }, expiresAt: Date.now() + 60_000 })
  assert.equal(core.listPairInvites().some(i => i.inviteId === 'inv-frame'), true)
  // flow passthrough on the legacy frame path.
  await core.onPeerFrame('d-a', { type: FRAME.pairInvite, inviteId: 'inv-frame-flow', flow: 'inviter-codes', from: { deviceId: 'd-a', name: 'A', lanPort: 8788, lanAddrs: ['192.168.1.5'] }, expiresAt: Date.now() + 60_000 })
  assert.equal(core.state.pendingInvites['inv-frame-flow'].flow, 'inviter-codes')
  assert.equal(core.listPairInvites().find(i => i.inviteId === 'inv-frame').flow, '')
  // pair.reject / pair.revoke / pair.accept clear the matching invite
  await core.onPeerFrame('d-a', { type: FRAME.pairReject, inviteId: 'inv-frame' })
  assert.equal(core.listPairInvites().some(i => i.inviteId === 'inv-frame'), false)
  // pair.accept via frame must NOT accept an INCOMING invite (no crash, invite untouched).
  await core.onPeerFrame('d-a', { type: FRAME.pairAccept, inviteId: 'inv-frame-flow' })
  assert.equal(core.listPairInvites().some(i => i.inviteId === 'inv-frame-flow'), true, 'incoming invite is not accepted by a peer frame')
  core.onPairInvite({ ...invite, inviteId: 'inv-2' })
  await core.onPeerFrame('d-a', { type: FRAME.pairRevoke, inviteId: 'inv-2' })
  assert.equal(core.listPairInvites().some(i => i.inviteId === 'inv-2'), false)
})

test('0.6 respondPairInvite(accept=false)：删 pending、经 discovery.respond 单播 UDP 发 pair.reject、返回 {ok:true,delivered}', async (t) => {
  const { core } = await startCore(t)
  const replies = []
  core.discovery = {
    started: true,
    respond(target, payload) { replies.push({ target, payload }); return true },
  }
  core.ensurePeerCard('d-a', { name: 'A' })
  core.onPairInvite({
    type: 'pair.invite', inviteId: 'inv-rej', expiresAt: Date.now() + 60_000,
    from: { deviceId: 'd-a', name: 'A', lanPort: 8788, lanAddrs: ['192.168.1.5'] },
  }, { host: '192.168.1.9', port: 8789 })
  core.state.outbox.length = 0
  const res = await core.respondPairInvite({ inviteId: 'inv-rej', accept: false })
  assert.deepEqual(res, { ok: true, delivered: true })
  assert.equal(core.state.pendingInvites['inv-rej'], undefined)
  assert.equal(replies.length, 1)
  assert.deepEqual(replies[0].target, { host: '192.168.1.9', port: 8789 })
  assert.equal(replies[0].payload.type, 'pair.reject')
  assert.equal(replies[0].payload.inviteId, 'inv-rej')
  assert.deepEqual(replies[0].payload.from, { deviceId: core.deviceId, name: core.deviceName })
  assert.equal(core.state.outbox.some(i => i.frame?.type === FRAME.pairReject), false, 'no relay/outbox pair.reject frame')
  // Not delivered is still reported as {ok:true, delivered:false} and the invite is dropped.
  core.onPairInvite({
    type: 'pair.invite', inviteId: 'inv-rej2', expiresAt: Date.now() + 60_000,
    from: { deviceId: 'd-a', name: 'A', lanPort: 8788, lanAddrs: ['192.168.1.5'] },
  }, { host: '192.168.1.9', port: 8789 })
  core.discovery.respond = () => false
  const res2 = await core.respondPairInvite({ inviteId: 'inv-rej2', accept: false })
  assert.deepEqual(res2, { ok: true, delivered: false })
  assert.equal(core.state.pendingInvites['inv-rej2'], undefined)
  // No discovery at all → delivered:false (no throw).
  core.onPairInvite({
    type: 'pair.invite', inviteId: 'inv-rej3', expiresAt: Date.now() + 60_000,
    from: { deviceId: 'd-a', name: 'A', lanPort: 8788, lanAddrs: ['192.168.1.5'] },
  }, { host: '192.168.1.9', port: 8789 })
  core.discovery = null
  const res3 = await core.respondPairInvite({ inviteId: 'inv-rej3', accept: false })
  assert.deepEqual(res3, { ok: true, delivered: false })
  // unknown invite
  const missing = await core.respondPairInvite({ inviteId: 'nope', accept: true })
  assert.equal(missing.ok, false)
  assert.equal(missing.reason, 'invite-missing')
})

test('0.6 respondPairInvite(accept=true)：被邀请方生成并展示码、经 discovery.respond 发 pair.accept，不拨号、不落 peer、不加入房间；失败保留 pending', async (t) => {
  const { core, events } = await startCore(t)
  const replies = []
  let sendOk = true
  core.discovery = {
    started: true,
    respond(target, payload) { replies.push({ target, payload }); return sendOk },
  }
  let dialed = 0
  core.lan = { started: true, isConnected: () => false, conns: new Map(), disconnect() {}, connect: async () => { dialed += 1; return true } }
  core.lanPort = 8788
  core.lanAddrs = [{ address: '192.168.1.5' }]
  core.onPairInvite({
    type: 'pair.invite', inviteId: 'inv-acc', expiresAt: Date.now() + 60_000,
    from: { deviceId: 'd-a', name: 'A', platform: 'linux', lanPort: 8788, lanAddrs: ['192.168.1.5'] },
  }, { host: '192.168.1.9', port: 8789 })
  core.state.outbox.length = 0
  // Failed delivery: the invite stays pending and NO peer/room is created.
  sendOk = false
  const undelivered = await core.respondPairInvite({ inviteId: 'inv-acc', accept: true })
  assert.equal(undelivered.ok, false)
  assert.equal(undelivered.reason, 'undelivered')
  assert.match(undelivered.error, /not delivered/)
  assert.equal(core.state.pendingInvites['inv-acc'].status, 'pending', 'pending kept for retry after an undelivered accept')
  assert.equal(core.state.peers['d-a'], undefined)
  assert.equal(core.room('room-default'), undefined)

  // Retry succeeds: a fresh code is generated, pair.accept is sent via discovery.respond.
  sendOk = true
  const ok = await core.respondPairInvite({ inviteId: 'inv-acc', accept: true })
  assert.equal(ok.ok, true)
  assert.match(ok.code, /^\d{6}$/)
  assert.equal(ok.code, core.state.lanPairCode)
  assert.equal(ok.expiresAt, core.state.lanPairCodeExpiresAt)
  assert.match(ok.uri, /^http:\/\/192\.168\.1\.5:8788\/pair\?/)
  assert.deepEqual(ok.endpoints, ['192.168.1.5:8788'])
  assert.equal(dialed, 0, 'accepting an invite must never dial')
  assert.equal(replies.length, 2)
  const acc = replies.at(-1)
  assert.deepEqual(acc.target, { host: '192.168.1.9', port: 8789 })
  assert.equal(acc.payload.type, 'pair.accept')
  assert.equal(acc.payload.inviteId, 'inv-acc')
  assert.equal(acc.payload.from.deviceId, core.deviceId)
  assert.equal(acc.payload.from.lanPort, 8788)
  assert.deepEqual(acc.payload.from.lanAddrs, ['192.168.1.5'])
  assert.equal(acc.payload.from.platform, process.platform)
  // Invite stays listed as accepted with the code (removed only when the inviter's dial lands).
  assert.equal(core.state.pendingInvites['inv-acc'].status, 'accepted')
  assert.equal(core.state.pendingInvites['inv-acc'].code, ok.code)
  const listed = core.listPairInvites()
  assert.equal(listed.length, 1)
  assert.equal(listed[0].status, 'accepted')
  assert.equal(listed[0].code, ok.code)
  assert.equal(events.some(e => e.type === 'pair-invites' && e.invites.some(i => i.status === 'accepted' && i.code === ok.code)), true)
  // No peer card / default room / relay-or-LAN frame is created by accepting.
  assert.equal(core.state.peers['d-a'], undefined)
  assert.equal(core.room('room-default'), undefined)
  assert.equal(core.state.outbox.some(i => i.frame?.type === FRAME.pairAccept), false)

  // Idempotent: a second accept:true keeps the same code and sends nothing.
  const again = await core.respondPairInvite({ inviteId: 'inv-acc', accept: true })
  assert.equal(again.ok, true)
  assert.equal(again.code, ok.code)
  assert.equal(again.alreadyAccepted, true)
  assert.equal(replies.length, 2, 'no second datagram for an already accepted invite')

  // Rejecting the invite clears the code that belongs to it.
  const rej = await core.respondPairInvite({ inviteId: 'inv-acc', accept: false })
  assert.deepEqual(rej, { ok: true, delivered: true })
  assert.equal(core.state.pendingInvites['inv-acc'], undefined)
  assert.equal(core.state.lanPairCode, '', 'the invite code is cleared on reject')
  assert.equal(core.pairInfo().code, '')
  assert.equal(core.pairInfo().uri, '')
  const lastReply = replies.at(-1)
  assert.equal(lastReply.payload.type, 'pair.reject')
  assert.equal(lastReply.payload.inviteId, 'inv-acc')
})

test('0.6 真实 DiscoveryService：UDP 信标发现 → 邀请（B 邀 A）→ A 接受并出码 → B 收到 pair.accept → B 输码拨号 → 双方连接并进默认房间', async (t) => {
  const net = await import('node:net')
  const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) }) })
  const { core: a } = await startCore(t, { config: { lan: true, lanPort: await freePort(), discovery: true, discoveryPort: 0, discoverySendAddresses: ['127.0.0.1'] } })
  const { core: b } = await startCore(t, { config: { lan: true, lanPort: await freePort(), discovery: true, discoveryPort: 0, discoverySendAddresses: ['127.0.0.1'] } })
  assert.ok(a.discovery?.started, 'discovery started for a')
  assert.ok(b.discovery?.started, 'discovery started for b')
  assert.notEqual(a.discovery.boundPort, b.discovery.boundPort)
  // Point a's beacon at b's discovery port (loopback only, no broadcast in tests).
  a.discovery.sendTargets = [{ host: '127.0.0.1', port: b.discovery.boundPort }]
  a.discovery.sendBeacon()
  await waitFor(() => b.listDiscovered().some(r => r.deviceId === a.deviceId), { label: 'b discovers a' })
  const rec = b.listDiscovered().find(r => r.deviceId === a.deviceId)
  assert.equal(rec.lanPort, a.lanPort)
  assert.equal(rec.host, '127.0.0.1')

  const { inviteId } = b.invitePair({ deviceId: a.deviceId })
  await waitFor(() => a.listPairInvites().some(i => i.inviteId === inviteId), { label: 'a receives pair invite' })
  const inv = a.listPairInvites().find(i => i.inviteId === inviteId)
  assert.equal(inv.from.deviceId, b.deviceId)
  assert.equal(inv.from.lanPort, b.lanPort)
  assert.equal(inv.flow, 'inviter-codes', 'new invites advertise the inviter-codes flow')
  assert.equal(inv.status, 'pending')

  // A (invited) accepts: it generates and shows the code; B (inviter) gets pair.accept and types it.
  const res = await a.respondPairInvite({ inviteId, accept: true })
  assert.equal(res.ok, true)
  assert.match(res.code, /^\d{6}$/)
  assert.equal(a.state.lanPairCode, res.code)
  assert.equal(a.state.peers[b.deviceId], undefined, 'A has not stored B yet (no dial from A)')
  await waitFor(() => b.listOutgoingPairInvites().some(i => i.inviteId === inviteId && i.status === 'accepted'), { label: 'b receives pair.accept' })
  const out = b.listOutgoingPairInvites().find(i => i.inviteId === inviteId)
  assert.equal(out.to.deviceId, a.deviceId)
  assert.equal(out.to.name, a.deviceName)
  assert.equal(out.to.host, '127.0.0.1')
  assert.equal(out.to.port, a.lanPort)
  assert.equal(out.to.lanPort, a.lanPort)
  assert.deepEqual(out.to.lanAddrs, a.lanAddrs.map(x => x.address))
  assert.equal(out.legacy, false)
  assert.equal(b.lastPairRejection, null)

  const dialed = await b.pairWithInvite({ inviteId, code: res.code })
  assert.deepEqual(dialed, { ok: true, deviceId: a.deviceId })
  await waitFor(() => a.lan.isConnected(b.deviceId) && b.lan.isConnected(a.deviceId), { label: 'LAN connected both ways' })
  await waitFor(() => (a.room('room-default')?.members || []).some(m => m.deviceId === b.deviceId)
    && (b.room('room-default')?.members || []).some(m => m.deviceId === a.deviceId), { label: 'both in default room' })
  assert.equal(a.room('room-default').title, '同乐者')
  assert.equal(b.room('room-default').title, '同乐者')
  // the successful dial removed the outgoing invite on B; A's accepted invite is gone too (acceptLanHello).
  await waitFor(() => a.listPairInvites().every(i => i.inviteId !== inviteId), { label: 'a cleared the accepted invite after the dial' })
  assert.equal(b.listOutgoingPairInvites().some(i => i.inviteId === inviteId), false)
  assert.equal(b.lastPairFailure, null)
  assert.equal(a.state.lanPairCode, '', 'the code was consumed by the successful dial')
  assert.equal(b.state.peers[a.deviceId]?.name, a.deviceName)
  assert.equal(a.state.peers[b.deviceId]?.name, b.deviceName)
  // both can talk in the default room after pairing
  a.sendMessage({ roomId: 'room-default', text: 'hello after pairing', senderKind: 'human' })
  await waitFor(() => b.roomMessages('room-default').some(m => m.text === 'hello after pairing'), { label: 'message delivered' })
  // and B can talk back
  b.sendMessage({ roomId: 'room-default', text: 'hello back', senderKind: 'human' })
  await waitFor(() => a.roomMessages('room-default').some(m => m.text === 'hello back'), { label: 'message delivered back' })
})

// ---------------------------------------------------------------------------
// W2 0.9：默认全局房间 ensureDefaultRoom / joinSession 无 roomId / 新配对自动加入
// ---------------------------------------------------------------------------

test('0.9 ensureDefaultRoom：无房间时创建「同乐者」(id room-default, default=true)，幂等；已有其它房间时仍建默认房间', async (t) => {
  const { core } = await startCore(t)
  assert.equal(core.rooms().length, 0, 'fresh install creates no room until asked')
  const room = core.ensureDefaultRoom()
  assert.equal(room.title, '同乐者')
  assert.equal(room.id, 'room-default')
  assert.equal(room.default, true)
  assert.equal(room.members.length, 1)
  assert.equal(room.members[0].deviceId, core.deviceId)
  assert.equal(core.ensureDefaultRoom(), room, 'idempotent')
  assert.equal(core.rooms().length, 1)
  const other = core.createRoom({ title: '其它' })
  assert.equal(core.ensureDefaultRoom(), room, 'still the same default room when other rooms exist')
  assert.equal(core.room(other.id).default, undefined)
})

test('0.9 joinSession 不带 roomId → 绑定默认全局房间（不新建房间）', async (t) => {
  const { core } = await startCore(t)
  const r1 = core.joinSession({ sessionId: 's1', sessionTitle: 'S1' })
  assert.equal(r1.roomId, 'room-default')
  assert.equal(core.state.bindings.s1.roomId, 'room-default')
  assert.equal(core.rooms().length, 1)
  assert.equal(core.room('room-default').title, '同乐者')
  // second session also binds to the same default room
  const r2 = core.joinSession({ sessionId: 's2', sessionTitle: 'S2' })
  assert.equal(r2.roomId, 'room-default')
  assert.equal(core.state.bindings.s2.roomId, 'room-default')
  assert.equal(core.rooms().length, 1)
  assert.equal(core.room('room-default').bindings.filter(b => b.deviceId === core.deviceId).length, 2)
  // explicit roomId still works
  const other = core.createRoom({ title: 'Other' })
  assert.equal(core.joinSession({ sessionId: 's3', roomId: other.id }).roomId, other.id)
})

test('0.9 新配对设备自动加入默认全局房间：acceptLanHello(pairCode) 与 acceptLanWelcome 都会发 room.invite', async (t) => {
  const { core } = await startCore(t)
  const code = core.newLanPairCode()
  assert.deepEqual(core.acceptLanHello('new-peer', { name: 'NewPeer', card: { name: 'NewPeer' }, pairCode: code }), { ok: true, reason: '' })
  const room = core.room('room-default')
  assert.ok(room, 'default room created on pairing')
  assert.equal(room.title, '同乐者')
  assert.equal(room.members.some(m => m.deviceId === 'new-peer'), true)
  const inv = core.state.outbox.find(i => i.frame?.type === FRAME.roomInvite && i.to === 'new-peer')
  assert.ok(inv, 'room.invite sent to the freshly paired device')
  assert.equal(inv.frame.room.id, 'room-default')

  // acceptLanWelcome path (dialer side) also joins the default room.
  core.acceptLanWelcome('dialer-peer', { name: 'DialerPeer' })
  assert.equal(core.room('room-default').members.some(m => m.deviceId === 'dialer-peer'), true)
  assert.ok(core.state.outbox.some(i => i.frame?.type === FRAME.roomInvite && i.to === 'dialer-peer'))

  // joining twice does not duplicate the member or resend invites.
  core.state.outbox.length = 0
  core.joinDefaultRoomFor('new-peer')
  assert.equal(core.room('room-default').members.filter(m => m.deviceId === 'new-peer').length, 1)
  assert.equal(core.state.outbox.some(i => i.frame?.type === FRAME.roomInvite && i.to === 'new-peer'), false)
  assert.equal(core.joinDefaultRoomFor(core.deviceId), undefined, 'self is not invited')
})

test('0.9 收到对端默认房间的 room.invite 后保留 default 标记（同一 room-default 合并）', async (t) => {
  const { core } = await startCore(t)
  const local = core.ensureDefaultRoom()
  assert.equal(local.id, 'room-default')
  await core.onPeerFrame('p1', {
    type: FRAME.roomInvite,
    room: { id: 'room-default', title: '同乐者', members: [{ deviceId: 'p1', name: 'P1' }], bindings: [] },
  })
  assert.equal(core.room('room-default').default, true)
  assert.equal(core.room('room-default').members.some(m => m.deviceId === 'p1'), true)
  assert.equal(core.rooms().length, 1)
})

// ---------------------------------------------------------------------------
// 离线设备不再显示 LAN（持久化的 lan/transport 只是上一次运行的痕迹）
// ---------------------------------------------------------------------------

test('describeDevice/peers()：没有活的 LAN 连接就不算 LAN，离线设备是「离线」', async (t) => {
  const { core } = await startCore(t)
  core.ensurePeerCard('p1', { name: 'Alpha', lanEndpoints: [{ host: '10.0.0.1', port: 8788 }] })
  // A stale flag pair, as persisted by a run whose LAN socket died with the process.
  core.state.peers.p1.lan = true
  core.state.peers.p1.transport = 'lan'
  core.state.peers.p1.lastSeen = Date.now() - 10 * 60 * 1000
  core.lan = { isConnected: () => false }

  assert.equal(core.onlineOf(core.state.peers.p1), false)
  assert.equal(core.describeDevice('p1').transport, '离线', 'stale lan flag must not announce LAN')
  const stale = core.peers().find(p => p.deviceId === 'p1')
  assert.equal(stale.lan, false)
  assert.equal(stale.transport, 'offline')
  assert.equal(stale.online, false)

  // A live socket is what makes it LAN, even without the persisted flag.
  core.state.peers.p1.lan = true
  core.state.peers.p1.transport = 'lan'
  core.state.peers.p1.lastSeen = Date.now()
  core.lan = { isConnected: id => id === 'p1' }
  assert.equal(core.describeDevice('p1').transport, 'LAN')
  const live = core.peers().find(p => p.deviceId === 'p1')
  assert.equal(live.lan, true)
  assert.equal(live.transport, 'lan')

  // Reachable only through the relay → 中继; unknown peer → 离线.
  core.lan = { isConnected: () => false }
  core.state.peers.p1.transport = 'relay'
  assert.equal(core.describeDevice('p1').transport, '中继')
  assert.equal(core.describeDevice('nobody').transport, '离线')
})

test('start()：从 state 载入的 peer 不带着上一次运行的 lan/transport 启动', async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'pluribus-stale-lan-'))
  process.env.DSH_HOME = home
  mkdirSync(path.join(home, 'storages', 'pluribus'), { recursive: true })
  writeFileSync(path.join(home, 'storages', 'pluribus', 'state.json'), JSON.stringify({
    deviceId: 'dev-1', deviceName: 'Stale', rooms: {}, messages: {}, bindings: {}, outbox: [],
    peers: {
      p1: { deviceId: 'p1', name: 'Alpha', lan: true, transport: 'lan', lastSeen: Date.now() - 60_000 },
      p2: { deviceId: 'p2', name: 'Beta', transport: 'relay', lastSeen: Date.now() - 60_000 },
    },
  }))
  const ctx = { get: () => undefined, effect: fn => fn(), on: () => () => {}, agents: { get: () => undefined }, sessions: { get: () => undefined } }
  const core = new PluribusCore(ctx, { deviceName: 'Stale', lan: false }, { warn() {} })
  t.after(() => { core.stop(); try { rmSync(home, { recursive: true, force: true }) } catch { /* ignore */ } })
  await core.start()

  assert.equal(core.state.peers.p1.lan, false, 'persisted lan flag is reset at startup')
  assert.equal(core.state.peers.p1.transport, 'offline', 'persisted LAN transport is reset at startup')
  assert.equal(core.state.peers.p2.transport, 'relay', 'a relay hint is kept')
  assert.equal(core.describeDevice('p1').transport, '离线')
  // The peer is still known, only unconnected.
  assert.deepEqual(core.peers().map(p => p.deviceId).sort(), ['p1', 'p2'])
})

test('relay welcome/devices 整表替换 peers 时，保留仍有活 LAN 连接的 peer 的 lan 标记', async (t) => {
  const { core } = await startCore(t)
  core.ensurePeerCard('p1', { name: 'Alpha' })
  core.lan = { isConnected: id => id === 'p1' }
  core.onLanState('p1', true)
  assert.equal(core.peers().find(p => p.deviceId === 'p1').transport, 'lan')

  // The relay directory describes devices, not our sockets.
  await core.onRelayFrame({ type: RELAY.welcome, protocol: 1, peers: { p1: { deviceId: 'p1', name: 'Alpha' }, p2: { deviceId: 'p2', name: 'Beta' } } })
  assert.equal(core.state.peers.p1.lan, true, 'live LAN socket survives the snapshot')
  assert.equal(core.peers().find(p => p.deviceId === 'p1').transport, 'lan')
  assert.equal(core.peers().find(p => p.deviceId === 'p1').online, true)
  // A peer with no socket is untouched by the carry-over.
  assert.equal(core.state.peers.p2.lan, undefined)
  assert.equal(core.peers().find(p => p.deviceId === 'p2').transport, 'offline')

  // Same for a `devices` push.
  await core.onRelayFrame({ type: RELAY.devices, peers: { p1: { deviceId: 'p1', name: 'Alpha' } } })
  assert.equal(core.peers().find(p => p.deviceId === 'p1').transport, 'lan')

  // Once the socket is gone the next snapshot must not resurrect LAN.
  core.lan = { isConnected: () => false }
  await core.onRelayFrame({ type: RELAY.devices, peers: { p1: { deviceId: 'p1', name: 'Alpha' } } })
  assert.equal(core.state.peers.p1.lan, undefined)
  assert.equal(core.peers().find(p => p.deviceId === 'p1').transport, 'offline')
})

// ------------------------------------------------------------------ room ownership

test('room.invite 带 createdBy/createdAt：被邀请方能学到房主，不会变成无主房间', async (t) => {
  const { core, events } = await startCore(t)
  const room = core.createRoom({ title: 'R', members: ['p1'] })
  const invite = framesOfType(core, FRAME.roomInvite).find(f => f.to === 'p1')
  assert.ok(invite, 'p1 was invited')
  assert.equal(invite.room.createdBy, core.deviceId, 'invite carries the owner')
  assert.equal(typeof invite.room.createdAt, 'number')

  // A second device adopting that payload knows who owns it.
  const { core: b } = await startCore(t)
  await b.onPeerFrame('p1', { type: FRAME.roomInvite, room: invite.room, from: { deviceId: core.deviceId, name: 'A' } })
  const adopted = b.room(room.id)
  assert.equal(adopted.createdBy, core.deviceId)
  assert.equal(adopted.members.find(m => m.deviceId === b.deviceId).role, 'member')
  assert.equal(b.isRoomOwner(adopted), false, 'a member of a real owner\'s room is not the owner')
  assert.throws(() => b.deleteRoom({ roomId: room.id }), /only the room owner/)
})

test('无主房间（老版本 invite 丢了 createdBy）可以被本机成员删除/管理', async (t) => {
  const { core } = await startCore(t)
  // Exactly the live state that could not be deleted: createdBy empty, self is a plain member.
  core.state.rooms['room-legacy'] = {
    id: 'room-legacy', title: 'test', goal: '', createdBy: '', createdAt: 1797942971447,
    members: [{ deviceId: core.deviceId, name: 'DSH Device', role: 'member' }],
    bindings: [], lastSeq: 6,
  }
  core.state.messages['room-legacy'] = [{ id: 'm1', seq: 1, text: 'x' }]
  core.state.bindings.s1 = { roomId: 'room-legacy', mergeCursor: 0 }
  assert.equal(core.isRoomOwner(core.room('room-legacy')), true, 'ownerless room: any member may manage it')
  assert.deepEqual(core.deleteRoom({ roomId: 'room-legacy' }), { ok: true })
  assert.equal(core.room('room-legacy'), undefined)
  assert.equal(core.state.messages['room-legacy'], undefined)
  assert.equal(core.state.bindings.s1, undefined)

  // A room with a real, different owner stays protected.
  core.state.rooms['room-owned'] = {
    id: 'room-owned', title: 'owned', goal: '', createdBy: 'p9', createdAt: 1,
    members: [{ deviceId: 'p9', role: 'owner' }, { deviceId: core.deviceId, role: 'member' }],
    bindings: [], lastSeq: 0,
  }
  assert.equal(core.isRoomOwner(core.room('room-owned')), false)
  assert.throws(() => core.deleteRoom({ roomId: 'room-owned' }), /only the room owner/)

  // ...and so does one whose only owner is another device, even with createdBy empty.
  core.state.rooms['room-remote-owner'] = {
    id: 'room-remote-owner', title: 'remote', goal: '', createdBy: '', createdAt: 1,
    members: [{ deviceId: 'p9', role: 'owner' }, { deviceId: core.deviceId, role: 'member' }],
    bindings: [], lastSeq: 0,
  }
  assert.equal(core.isRoomOwner(core.room('room-remote-owner')), false, 'a room owned by someone else is not ownerless')
  assert.throws(() => core.deleteRoom({ roomId: 'room-remote-owner' }), /only the room owner/)
})

test('acceptInvite：已有无主房间被新 invite 补上 createdBy 后，本机不再是「可管理」', async (t) => {
  const { core } = await startCore(t)
  core.state.rooms['r1'] = {
    id: 'r1', title: 'old', goal: '', createdBy: '', createdAt: 1,
    members: [{ deviceId: core.deviceId, role: 'member' }], bindings: [], lastSeq: 0,
  }
  assert.equal(core.isRoomOwner(core.room('r1')), true)
  core.acceptInvite({ id: 'r1', title: 'new', goal: '', createdBy: 'p9', createdAt: 2, members: [{ deviceId: 'p9', role: 'owner' }, { deviceId: core.deviceId, role: 'member' }] })
  assert.equal(core.room('r1').createdBy, 'p9', 'owner learned from the newer invite')
  assert.equal(core.room('r1').title, 'new')
  assert.equal(core.isRoomOwner(core.room('r1')), false)
})

test('无主房间的远端管理指令只接受房间成员（不再接受任何设备）', async (t) => {
  const { core } = await startCore(t)
  core.ensurePeerCard('p1', { name: 'P1' })
  core.ensurePeerCard('outsider', { name: 'Outsider' })
  core.state.rooms['r-ownerless'] = {
    id: 'r-ownerless', title: '无主', goal: '', createdBy: '', createdAt: 1,
    members: [{ deviceId: 'p1', role: 'member' }, { deviceId: core.deviceId, role: 'member' }],
    bindings: [], lastSeq: 0,
  }
  core.state.rooms['r-owned'] = {
    id: 'r-owned', title: '有主', goal: '', createdBy: 'p1', createdAt: 1,
    members: [{ deviceId: 'p1', role: 'owner' }, { deviceId: core.deviceId, role: 'member' }],
    bindings: [], lastSeq: 0,
  }

  // A non-member must not be able to delete an ownerless room.
  await core.onPeerFrame('outsider', { type: FRAME.roomDeleted, roomId: 'r-ownerless', by: 'outsider' })
  assert.ok(core.room('r-ownerless'), 'outsider cannot delete an ownerless room')
  // ...nor remove its members.
  await core.onPeerFrame('outsider', { type: FRAME.roomMemberRemoved, roomId: 'r-ownerless', deviceId: 'p1', by: 'outsider' })
  assert.equal(core.room('r-ownerless').members.some(m => m.deviceId === 'p1'), true)

  // A member may (that is the whole point: nobody is left to own it).
  await core.onPeerFrame('p1', { type: FRAME.roomDeleted, roomId: 'r-ownerless', by: 'p1' })
  assert.equal(core.room('r-ownerless'), undefined)

  // A room with a real owner still only answers to that owner.
  await core.onPeerFrame('outsider', { type: FRAME.roomDeleted, roomId: 'r-owned', by: 'outsider' })
  assert.ok(core.room('r-owned'))
  await core.onPeerFrame('p1', { type: FRAME.roomDeleted, roomId: 'r-owned', by: 'p1' })
  assert.equal(core.room('r-owned'), undefined)
})
