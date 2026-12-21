/**
 * Host room.read cursor + events.poll reads field.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PluribusCore } from '../src/host/core.js'
import { apply } from '../index.js'

async function start(t) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'pluribus-read-test-'))
  process.env.DSH_HOME = home
  const ctx = { get: () => undefined, effect(fn) { fn(); return () => {} }, on: () => () => {}, agents: { get: () => undefined }, sessions: { get: () => undefined } }
  const core = new PluribusCore(ctx, { deviceName: 'R', lan: false }, { warn() {} })
  await core.start()
  t.after(() => { core.stop(); try { rmSync(home, { recursive: true, force: true }) } catch {} })
  return core
}

test('markRoomRead clamps to lastSeq and advances monotonically', async (t) => {
  const core = await start(t)
  const room = core.createRoom({ title: 'r' })
  for (let i = 0; i < 5; i++) core.addRoomMessage(room.id, { text: `m${i}` }, { fanout: false })
  assert.equal(core.markRoomRead(room.id, 3).seq, 3)
  assert.equal(core.markRoomRead(room.id, 1).seq, 3, 'never goes backwards')
  assert.equal(core.markRoomRead(room.id, 999).seq, 5, 'clamped to lastSeq')
  assert.equal(core.state.reads[room.id], 5)
  assert.throws(() => core.markRoomRead('room-missing', 1), /unknown room/)
})

test('events.poll exposes reads and room.read RPC persists through the route', async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'pluribus-read-rpc-'))
  process.env.DSH_HOME = home
  let route
  const ctx = {
    get(name) { return name === 'connection' ? { fetch: { register(r) { route = r; return () => {} } } } : undefined },
    effect(fn) { fn(); return () => {} }, on: () => () => {}, provide() {},
    tools: { register: () => () => {} },
  }
  apply(ctx, { deviceName: 'RPC', lan: false })
  await new Promise(r => setTimeout(r, 50))
  const call = async (method, payload) => {
    const req = new Request('http://x/api/pluribus', { method: 'POST', body: JSON.stringify({ type: 'client-request', rpcId: 'r', method: 'pluribus', payload: { method, payload } }) })
    const res = await route.fetch(req)
    return res.json()
  }
  const created = await call('rooms.create', { title: 'r' })
  const rid = created.result.value.id
  const snap = await call('events.poll', {})
  assert.deepEqual(snap.result.value.reads, {})
  const read = await call('room.read', { roomId: rid, seq: 1 })
  assert.equal(read.result.ok, true)
  assert.equal(read.result.value.seq, 0, 'clamped to lastSeq 0')
  await new Promise(r => setTimeout(r, 400))
  const snap2 = await call('events.poll', {})
  assert.equal(typeof snap2.result.value.reads, 'object')
  t.after(() => { try { rmSync(home, { recursive: true, force: true }) } catch {} })
})

test('cancelTask on an outbound task copy forwards task.cancel to the owning device', async (t) => {
  const core = await start(t)
  core.ensurePeerCard('peer-1', { name: 'Peer' })
  // We are the origin device; the task lives on peer-1.
  const task = { id: 'task-out-1', toDeviceId: 'peer-1', fromDeviceId: core.deviceId, roomId: 'r', instruction: 'x', status: 'running', createdAt: Date.now() }
  core.state.tasks[task.id] = task
  core.state.outbox.length = 0
  core.cancelTask(task.id)
  assert.equal(task.status, 'cancelled')
  const cancelFrame = core.state.outbox.find(i => i.frame?.type === 'task.cancel' && i.to === 'peer-1')
  assert.ok(cancelFrame, 'task.cancel frame sent to the owning device')
  assert.equal(cancelFrame.frame.taskId, task.id)
})

test('a local (own) task cancel still cancels the agent and does not send task.cancel to a peer', async (t) => {
  const core = await start(t)
  const task = { id: 'task-local-1', toDeviceId: core.deviceId, fromDeviceId: 'peer-1', instruction: 'x', status: 'running', createdAt: Date.now() }
  core.state.tasks[task.id] = task
  core.state.outbox.length = 0
  core.cancelTask(task.id)
  assert.equal(task.status, 'cancelled')
  assert.equal(core.state.outbox.some(i => i.frame?.type === 'task.cancel'), false)
})

test('historyText 遵守 settings.mergeLimit（摘要上下文条数可配）', async (t) => {
  const core = await start(t)
  const room = core.createRoom({ title: 'H' })
  for (let i = 1; i <= 30; i++) core.addRoomMessage(room.id, { sender: { deviceId: 'p', name: 'P', kind: 'human' }, text: `msg-${i}` }, { fanout: false })
  core.setSettings({ mergeLimit: 5 })
  const out = core.historyText(room.id)
  assert.ok(out.includes('msg-30'), 'latest message included')
  assert.ok(out.includes('msg-26'), '5 newest messages included')
  assert.ok(!out.includes('msg-25'), 'older messages beyond mergeLimit excluded')
  assert.equal(out.split('\n').length, 5)
  // explicit limit still wins
  assert.equal(core.historyText(room.id, undefined, 2).split('\n').length, 2)
})
