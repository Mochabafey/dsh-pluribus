/**
 * Host-level tests for room message idempotency, transport labels and the
 * task timeout sweep. Uses an in-memory fake ctx (same pattern as
 * tests/task-lifecycle.test.mjs).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PluribusCore } from '../src/host/core.js'
import { TASK, MSG } from '../src/shared/protocol.js'

function makeCore(t, { policy = 'confirm' } = {}) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'pluribus-msg-test-'))
  process.env.DSH_HOME = home
  const calls = { create: 0, followup: 0 }
  const ctx = {
    get(name) {
      if (name === 'sessionController') {
        return {
          async create() { calls.create += 1; return { sessionId: 's-1' } },
          async resolveAgent(id) {
            return { agent: { sessionId: id, followup() { calls.followup += 1 }, cancel() {} } }
          },
        }
      }
      return undefined
    },
    agents: { get: () => undefined }, sessions: { get: () => undefined },
    effect(fn) { fn(); return () => {} }, on: () => () => {},
  }
  const core = new PluribusCore(ctx, { deviceName: 'Local', dispatchPolicy: policy, lan: false }, { warn() {} })
  t.after(() => { core.stop(); try { rmSync(home, { recursive: true, force: true }) } catch {} })
  return { core, calls }
}

test('addRoomMessage clientMsgId dedupe keeps seq stable', async (t) => {
  const { core } = makeCore(t)
  await core.start()
  const room = core.createRoom({ title: 'r' })
  const a = core.addRoomMessage(room.id, { clientMsgId: 'k1', text: 'a' }, { fanout: false })
  const b = core.addRoomMessage(room.id, { clientMsgId: 'k1', text: 'a' }, { fanout: false })
  assert.equal(a.seq, 1)
  assert.equal(b.seq, 1)
  assert.equal(core.roomMessages(room.id).length, 1)
  core.sendMessage({ roomId: room.id, text: 'b', clientMsgId: 'k2' })
  assert.equal(core.roomMessages(room.id).length, 2)
})

test('incoming duplicate clientMsgId is ignored', async (t) => {
  const { core } = makeCore(t)
  await core.start()
  const room = core.createRoom({ title: 'r' })
  const m = { id: 'x1', seq: 1, clientMsgId: 'dup', sender: { deviceId: 'peer', name: 'P', kind: 'human' }, text: 'hi', mentions: [] }
  await core.handleIncomingRoomMessage(room.id, m)
  await core.handleIncomingRoomMessage(room.id, { ...m, id: 'x2' })
  assert.equal(core.roomMessages(room.id).length, 1)
})

test('messages carry transport label and offline member remembers lastTransport', async (t) => {
  const { core } = makeCore(t)
  await core.start()
  const room = core.createRoom({ title: 'r', members: ['peer-1'] })
  core.ensurePeerCard('peer-1', { name: 'Peer' })
  await core.handleIncomingRoomMessage(room.id, {
    id: 'm1', seq: 1, clientMsgId: 'c1', transport: 'lan', sender: { deviceId: 'peer-1', name: 'Peer', kind: 'human' }, text: 'from lan', mentions: [],
  })
  const member = core.room(room.id).members.find(m => m.deviceId === 'peer-1')
  assert.equal(member.lastTransport, 'lan')
  assert.equal(core.roomMessages(room.id)[0].transport, 'lan')
})

test('sweepTaskTimeouts fails an old awaiting-confirm task', async (t) => {
  const { core } = makeCore(t)
  await core.start()
  const room = core.createRoom({ title: 'r', members: ['peer-1'] })
  await core.receiveMention({ roomId: room.id, instruction: 'do', message: { id: 't1', sender: { deviceId: 'peer-1' } } })
  const task = Object.values(core.state.tasks)[0]
  assert.equal(task.status, TASK.awaitingConfirm)
  task.createdAt = Date.now() - 10 * 24 * 3600 * 1000
  core.sweepTaskTimeouts()
  assert.equal(task.status, TASK.failed)
  assert.equal(task.error.code, 'task/timeout')
})

test('sweepTaskTimeouts cancels an old running task and clears inbound', async (t) => {
  const { core, calls } = makeCore(t, { policy: 'auto' })
  await core.start()
  const room = core.createRoom({ title: 'r', members: ['peer-1'] })
  await core.receiveMention({ roomId: room.id, instruction: 'do', message: { id: 't2', sender: { deviceId: 'peer-1' } } })
  const task = Object.values(core.state.tasks)[0]
  for (let i = 0; i < 100 && task.status !== TASK.running; i++) await new Promise(r => setTimeout(r, 10))
  assert.equal(task.status, TASK.running)
  task.startedAt = Date.now() - 10 * 24 * 3600 * 1000
  core.sweepTaskTimeouts()
  assert.equal(task.status, TASK.failed)
  assert.equal(task.error.code, 'task/timeout')
  assert.equal(core.inbound.has(task.id), false)
})

test('并发 seq 冲突：两台设备同发 seq 1，接收方本地重排且 lastSeq 递增、无重复 seq', async (t) => {
  const { core } = makeCore(t)
  await core.start()
  const room = core.createRoom({ title: 'R' })
  // local message occupies seq 1
  core.addRoomMessage(room.id, { text: 'local' }, { fanout: false })
  // a peer message also claims seq 1
  await core.handleIncomingRoomMessage(room.id, {
    id: 'peer-1', seq: 1, sender: { deviceId: 'peer', name: 'P', kind: 'human' }, text: 'peer', mentions: [], time: Date.now(),
  })
  const msgs = core.roomMessages(room.id)
  assert.equal(msgs.length, 2)
  assert.deepEqual(msgs.map(m => m.seq), [1, 2])
  assert.equal(msgs[1].text, 'peer')
  assert.equal(core.room(room.id).lastSeq, 2)
  // the incoming message keeps the seq it was signed with in sigSeq
  assert.equal(msgs[1].sigSeq, 1)
  // a later legit seq 3 is accepted unchanged
  await core.handleIncomingRoomMessage(room.id, {
    id: 'peer-2', seq: 3, sender: { deviceId: 'peer', name: 'P', kind: 'human' }, text: 'next', mentions: [], time: Date.now(),
  })
  assert.equal(core.roomMessages(room.id).length, 3)
  assert.equal(core.roomMessages(room.id)[2].seq, 3)
})

test('同会话两个任务串行：第二个等第一个 turn/end 后才 followup', async (t) => {
  const { core } = makeCore(t, { policy: 'auto' })
  await core.start()
  core.ensurePeerCard('p1', { name: 'P1' })
  const room = core.createRoom({ title: 'Q', members: ['p1'] })
  const followups = []
  core.svc = (name) => name === 'sessionController' ? {
    create: async () => ({ sessionId: 'sq' }),
    resolveAgent: async () => ({ agent: { followup(m) { followups.push(m) }, cancel() {} } }),
  } : undefined
  const send = (id, seq, text) => core.handleIncomingRoomMessage(room.id, {
    id, seq, sender: { deviceId: 'p1', name: 'P1', kind: 'human' }, text,
    mentions: [{ deviceId: core.deviceId, name: core.deviceName }], kind: 'mention',
  })
  await send('q1', 1, '@Local do one')
  for (let i = 0; i < 50 && followups.length < 1; i++) await new Promise(r => setTimeout(r, 10))
  await send('q2', 2, '@Local do two')
  await new Promise(r => setTimeout(r, 100))
  assert.equal(followups.length, 1, 'second task waits for the first turn to end')
  const firstId = core.taskForSession.get('sq')
  const session = { id: 'sq', snapshotEvents: () => [{ type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'one done' }] } } }] }
  await core.onSessionEvent(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  for (let i = 0; i < 50 && followups.length < 2; i++) await new Promise(r => setTimeout(r, 10))
  assert.equal(followups.length, 2, 'second task starts after the first ends')
  assert.notEqual(core.taskForSession.get('sq'), firstId)
})

test('stop() 释放等待中的 session waiter（不会留下悬挂 Promise）', async (t) => {
  const { core } = makeCore(t, { policy: 'auto' })
  await core.start()
  core.ensurePeerCard('p1', { name: 'P1' })
  const room = core.createRoom({ title: 'W', members: ['p1'] })
  core.svc = (name) => name === 'sessionController' ? {
    create: async () => ({ sessionId: 'sw' }),
    resolveAgent: async () => ({ agent: { followup() {}, cancel() {} } }),
  } : undefined
  const send = (id, seq, text) => core.handleIncomingRoomMessage(room.id, {
    id, seq, sender: { deviceId: 'p1', name: 'P1', kind: 'human' }, text,
    mentions: [{ deviceId: core.deviceId, name: core.deviceName }], kind: 'mention',
  })
  await send('w1', 1, '@Local one')
  await new Promise(r => setTimeout(r, 50))
  await send('w2', 2, '@Local two')
  await new Promise(r => setTimeout(r, 50))
  assert.equal(core.sessionWaiters.size, 1)
  core.stop()
  assert.equal(core.sessionWaiters.size, 0)
  await new Promise(r => setTimeout(r, 20))
})

test('addRoomMessage 限制文本长度（>16000 截断）与 mentions 数量（≤50）', async (t) => {
  const { core } = makeCore(t)
  await core.start()
  const room = core.createRoom({ title: 'Limits' })
  const big = 'x'.repeat(20000)
  const msg = core.addRoomMessage(room.id, { text: big }, { fanout: false })
  assert.ok(msg.text.length <= 16200, 'text is truncated')
  assert.match(msg.text, /已截断/)
  const mentions = Array.from({ length: 80 }, (_, i) => ({ deviceId: 'p' + i, name: 'P' + i }))
  const m2 = core.addRoomMessage(room.id, { text: 'hi', mentions }, { fanout: false })
  assert.equal(m2.mentions.length, 50)
})

test('mention chain depth cap: messages at/after maxChainDepth do not create tasks', async (t) => {
  const { core } = makeCore(t, { policy: 'confirm' })
  await core.start()
  core.ensurePeerCard('p1', { name: 'P1' })
  const room = core.createRoom({ title: 'Chain', members: ['p1'] })
  const send = (id, depth) => core.handleIncomingRoomMessage(room.id, {
    id, seq: undefined, chainDepth: depth,
    sender: { deviceId: 'p1', name: 'P1', kind: 'agent' }, text: '@Local go',
    mentions: [{ deviceId: core.deviceId, name: core.deviceName }], kind: 'mention',
  })
  await send('d1', 0)
  assert.equal(Object.keys(core.state.tasks).length, 1, 'depth 0 allowed')
  await send('d2', 8)
  assert.equal(Object.keys(core.state.tasks).length, 1, 'depth 8 (maxChainDepth) blocked')
  await send('d3', 3)
  assert.equal(Object.keys(core.state.tasks).length, 2, 'depth 3 allowed')
})

// ---------------------------------------------------------------------------
// 0.1 消息字段 lossless；0.8 发送端 sent task / confirm reportTaskUpdate
// ---------------------------------------------------------------------------
import { FRAME } from '../src/shared/protocol.js'

test('0.1 addRoomMessage 只在有值时写 replyTo/taskId/sessionId（无 own undefined 键，JSON 往返深度相等）', async (t) => {
  const { core } = makeCore(t)
  await core.start()
  const room = core.createRoom({ title: 'lossless' })
  const msg = core.addRoomMessage(room.id, { text: 'plain' }, { fanout: false })
  for (const field of ['replyTo', 'taskId', 'sessionId']) {
    assert.equal(Object.hasOwn(msg, field), false, `${field} must not be an own undefined key`)
  }
  assert.deepEqual(msg, JSON.parse(JSON.stringify(msg)))
  // with values → keys are written (even falsy-but-defined ones like '').
  const withMeta = core.addRoomMessage(room.id, { text: 'meta', replyTo: 'm0', taskId: 't1', sessionId: 's1' }, { fanout: false })
  assert.equal(withMeta.replyTo, 'm0')
  assert.equal(withMeta.taskId, 't1')
  assert.equal(withMeta.sessionId, 's1')
  assert.deepEqual(withMeta, JSON.parse(JSON.stringify(withMeta)))
  // every message in the room (and readRoom page) round-trips losslessly.
  const page = core.readRoom({ roomId: room.id })
  assert.deepEqual(page, JSON.parse(JSON.stringify(page)))
  for (const m of page.messages) assert.deepEqual(m, JSON.parse(JSON.stringify(m)))
})

test('0.1 createPluribusMessage 的 source 不带 undefined 键，JSON 往返深度相等', async (t) => {
  const { core } = makeCore(t)
  await core.start()
  const bare = core.createPluribusMessage('hello')
  assert.equal(bare.source.kind, 'pluribus')
  assert.equal(bare.source.form, 'notice')
  for (const field of ['roomId', 'roomName', 'messageId', 'seq', 'senderDeviceId', 'senderName', 'senderKind', 'taskId']) {
    assert.equal(Object.hasOwn(bare.source, field), false, `${field} must not be an own undefined key`)
  }
  assert.deepEqual(bare, JSON.parse(JSON.stringify(bare)))
  const full = core.createPluribusMessage('hi', {
    roomId: 'r1', roomName: 'R', messageId: 'm1', seq: 3, senderDeviceId: 'p1',
    senderName: 'P', senderKind: 'human', taskId: 't1', summary: 'sum',
  })
  assert.equal(full.source.roomId, 'r1')
  assert.equal(full.source.seq, 3)
  assert.equal(full.source.senderName, 'P')
  assert.equal(full.source.taskId, 't1')
  assert.equal(full.source.summary, 'sum')
  assert.deepEqual(full, JSON.parse(JSON.stringify(full)))
  // partial meta → only the given keys appear.
  const partial = core.createPluribusMessage('hi', { roomId: 'r2' })
  assert.equal(Object.hasOwn(partial.source, 'roomName'), false)
  assert.equal(Object.hasOwn(partial.source, 'taskId'), false)
  assert.deepEqual(partial, JSON.parse(JSON.stringify(partial)))
})

test('0.8 dispatchPolicy 默认 auto：未配置 policy 时 mention 直接执行，不进 awaiting-confirm', async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'pluribus-policy-auto-'))
  process.env.DSH_HOME = home
  const calls = { followup: 0 }
  const ctx = {
    get(name) {
      if (name === 'sessionController') return {
        create: async () => ({ sessionId: 'sa-1' }),
        resolveAgent: async (id) => ({ agent: { followup() { calls.followup += 1 }, cancel() {} } }),
      }
      return undefined
    },
    agents: { get: () => undefined }, sessions: { get: () => undefined },
    effect(fn) { fn(); return () => {} }, on: () => () => {},
  }
  const core = new PluribusCore(ctx, { deviceName: 'Auto', lan: false }, { warn() {} })
  t.after(() => { core.stop(); try { rmSync(home, { recursive: true, force: true }) } catch {} })
  await core.start()
  assert.equal(core.state.settings.dispatchPolicy, 'auto')
  const room = core.createRoom({ title: 'r', members: ['peer-1'] })
  const task = await core.receiveMention({ roomId: room.id, instruction: 'do', message: { id: 'auto1', sender: { deviceId: 'peer-1' } } })
  assert.notEqual(task.status, TASK.awaitingConfirm)
  for (let i = 0; i < 100 && calls.followup === 0; i++) await new Promise(r => setTimeout(r, 10))
  assert.equal(calls.followup, 1, 'auto policy runs the task without confirmation')
})

test('0.8 confirm 分支也 reportTaskUpdate：来源设备在 outbox 收到 awaiting-confirm 的 task.update', async (t) => {
  const { core } = makeCore(t, { policy: 'confirm' })
  await core.start()
  core.ensurePeerCard('peer-1', { name: 'Peer' })
  const room = core.createRoom({ title: 'r', members: ['peer-1'] })
  core.state.outbox.length = 0
  const task = await core.receiveMention({ roomId: room.id, instruction: 'do', message: { id: 'cf1', sender: { deviceId: 'peer-1', name: 'Peer' } } })
  assert.equal(task.status, TASK.awaitingConfirm)
  const upd = core.state.outbox.find(i => i.to === 'peer-1' && i.frame?.type === FRAME.taskUpdate && i.frame.task?.id === task.id)
  assert.ok(upd, 'task.update sent to the originating device while awaiting confirmation')
  assert.equal(upd.frame.task.status, TASK.awaitingConfirm)
})

test('0.8 发送端 mention() 建本地 task（status sent），收到目标端 task.update 后由 sent 推进并最终替换', async (t) => {
  const { core } = makeCore(t, { policy: 'auto' })
  await core.start()
  core.ensurePeerCard('peer-1', { name: 'Peer' })
  const room = core.createRoom({ title: 'r', members: ['peer-1'] })
  core.state.outbox.length = 0
  const res = core.mention({ roomId: room.id, targetDeviceId: 'peer-1', instruction: 'do it' })
  assert.equal(res.messageId !== undefined, true)
  assert.equal(Array.isArray(res.taskIds), true)
  assert.equal(res.taskIds.length, 1)
  const sent = core.state.tasks[res.taskIds[0]]
  assert.ok(sent, 'sender-side local task exists')
  assert.equal(sent.status, 'sent')
  assert.equal(sent.outbound, true)
  assert.equal(sent.toDeviceId, 'peer-1')
  assert.equal(sent.triggerMessageId, res.messageId)
  assert.equal(core.roomMessages(room.id).find(m => m.id === res.messageId).taskId, sent.id)
  // listDevices-style listing sees the sent task
  assert.ok(Object.values(core.state.tasks).some(x => x.status === 'sent'))

  // target device reports running (its own task id) → placeholder is replaced
  const remoteId = 'task-remote-1'
  await core.onPeerFrame('peer-1', {
    type: FRAME.taskUpdate,
    task: { id: remoteId, roomId: room.id, triggerMessageId: res.messageId, instruction: 'do it', status: TASK.running, fromDeviceId: core.deviceId, toDeviceId: 'peer-1', createdAt: Date.now() },
  })
  assert.equal(core.state.tasks[res.taskIds[0]], undefined, 'sent placeholder replaced')
  assert.equal(core.state.tasks[remoteId].status, TASK.running)
  assert.equal(core.state.tasks[remoteId].outbound, true)
  assert.equal(core.state.tasks[remoteId].localTaskId, res.taskIds[0])
  // a later update with the same remote id updates in place
  await core.onPeerFrame('peer-1', {
    type: FRAME.taskUpdate,
    task: { ...core.state.tasks[remoteId], status: TASK.done, result: { text: 'ok' } },
  })
  assert.equal(core.state.tasks[remoteId].status, TASK.done)
  assert.equal(core.state.tasks[remoteId].result.text, 'ok')
  assert.equal(Object.keys(core.state.tasks).length, 1)
})

test('0.8 发送端 task 仅对远端目标建；@本机（自己）不建 sent task；等待确认的远端 task.update 也会替换 sent', async (t) => {
  const { core } = makeCore(t, { policy: 'auto' })
  await core.start()
  core.ensurePeerCard('peer-1', { name: 'Peer' })
  const room = core.createRoom({ title: 'r', members: ['peer-1'] })
  const res = core.mention({
    roomId: room.id, targetDeviceId: 'peer-1', instruction: 'do',
    mentions: [{ deviceId: 'peer-1', name: 'Peer' }, { deviceId: core.deviceId, name: core.deviceName }],
  })
  assert.equal(res.taskIds.length, 1, 'only the remote target gets a task')
  assert.equal(core.state.tasks[res.taskIds[0]].toDeviceId, 'peer-1')
  await core.onPeerFrame('peer-1', {
    type: FRAME.taskUpdate,
    task: { id: 'task-awaiting', roomId: room.id, triggerMessageId: res.messageId, status: TASK.awaitingConfirm, fromDeviceId: core.deviceId, toDeviceId: 'peer-1' },
  })
  assert.equal(core.state.tasks['task-awaiting'].status, TASK.awaitingConfirm)
  assert.equal(core.state.tasks[res.taskIds[0]], undefined)
})
