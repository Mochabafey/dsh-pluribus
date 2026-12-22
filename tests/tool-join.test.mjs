import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'
import { PluribusCore } from '../src/host/core.js'

test('pluribus_join_session tool joins the calling session and creates a room when no roomId', async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'pluribus-tool-join-'))
  process.env.DSH_HOME = home
  const tools = []
  let core
  const ctx = {
    get(name) {
      if (name === 'connection') return { fetch: { register: () => () => {} } }
      return undefined
    },
    effect(fn) { fn(); return () => {} },
    on() { return () => {} },
    provide(name, value) { if (name === 'pluribus') core = value },
    tools: { register(tool) { tools.push(tool); return () => {} } },
    locale: undefined,
  }
  apply(ctx, { deviceName: 'ToolTest', lan: false })
  assert.ok(core, 'core provided')
  await core.start()
  t.after(() => { core.stop(); try { rmSync(home, { recursive: true, force: true }) } catch {} })
  const join = tools.find(x => x.name === 'pluribus_join_session')
  assert.ok(join)
  const r1 = await join.execute({ title: 'My room' }, { agent: { id: 'sess-tool-1' } })
  assert.equal(r1.bound, true)
  assert.ok(r1.roomId)
  assert.equal(core.state.bindings['sess-tool-1'].roomId, r1.roomId)
  assert.equal(core.room(r1.roomId).title, 'My room')
  // join an existing room
  const r2 = await join.execute({ roomId: r1.roomId, title: 'renamed' }, { agent: { id: 'sess-tool-2' } })
  assert.equal(r2.roomId, r1.roomId)
  assert.equal(core.state.bindings['sess-tool-2'].roomId, r1.roomId)
  // missing agent session throws
  await assert.rejects(async () => join.execute({}, {}), /needs an agent session/)
})

test('pluribus_create_room / invite / rename / leave_session tools work end to end', async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'pluribus-tools-room-'))
  process.env.DSH_HOME = home
  const tools = []
  let core
  const ctx = {
    get(name) { return name === 'connection' ? { fetch: { register: () => () => {} } } : undefined },
    effect(fn) { fn(); return () => {} }, on: () => () => {},
    provide(name, value) { if (name === 'pluribus') core = value },
    tools: { register(tool) { tools.push(tool); return () => {} } },
  }
  apply(ctx, { deviceName: 'ToolRoom', lan: false })
  await core.start()
  t.after(() => { core.stop(); try { rmSync(home, { recursive: true, force: true }) } catch {} })
  const byName = n => tools.find(x => x.name === n)
  assert.ok(byName('pluribus_create_room') && byName('pluribus_invite_to_room') && byName('pluribus_rename_room') && byName('pluribus_leave_session'))
  core.ensurePeerCard('peer-1', { name: 'Alpha' })
  const created = await byName('pluribus_create_room').execute({ title: 'Build', goal: 'ship', members: ['Alpha'], bind: true }, { agent: { id: 'sess-tool' } })
  const roomId = created.room.id
  assert.equal(core.room(roomId).title, 'Build')
  assert.equal(core.room(roomId).members.some(m => m.deviceId === 'peer-1'), true)
  assert.equal(core.state.bindings['sess-tool'].roomId, roomId)
  const renamed = await byName('pluribus_rename_room').execute({ roomId, title: 'Build v2' }, {})
  assert.equal(renamed.room.title, 'Build v2')
  const inv = await byName('pluribus_invite_to_room').execute({ roomId, devices: ['peer-1'] }, {})
  assert.equal(inv.room.members.filter(m => m.deviceId === 'peer-1').length, 1)
  await byName('pluribus_leave_session').execute({}, { agent: { id: 'sess-tool' } })
  assert.equal(core.state.bindings['sess-tool'], undefined)
})

test('pluribus_list_tasks filters by status/room and caps limit', async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'pluribus-tools-list-'))
  process.env.DSH_HOME = home
  const tools = []
  let core
  const ctx = {
    get(name) { return name === 'connection' ? { fetch: { register: () => () => {} } } : undefined },
    effect(fn) { fn(); return () => {} }, on: () => () => {},
    provide(name, value) { if (name === 'pluribus') core = value },
    tools: { register(tool) { tools.push(tool); return () => {} } },
  }
  apply(ctx, { deviceName: 'ListTasks', lan: false })
  await core.start()
  t.after(() => { core.stop(); try { rmSync(home, { recursive: true, force: true }) } catch {} })
  core.state.tasks.t1 = { id: 't1', roomId: 'r1', status: 'awaiting-confirm', createdAt: 1 }
  core.state.tasks.t2 = { id: 't2', roomId: 'r1', status: 'done', createdAt: 2 }
  core.state.tasks.t3 = { id: 't3', roomId: 'r2', status: 'done', createdAt: 3 }
  const list = tools.find(x => x.name === 'pluribus_list_tasks')
  const all = await list.execute({}, {})
  assert.equal(all.total, 3)
  const done = await list.execute({ status: 'done' }, {})
  assert.equal(done.total, 2)
  const r1 = await list.execute({ roomId: 'r1' }, {})
  assert.equal(r1.total, 2)
  const lim = await list.execute({ limit: 1 }, {})
  assert.equal(lim.tasks.length, 1)
})

test('pluribus_list_devices/list_rooms/read_room tools exist and return sensible shapes', async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'pluribus-tools-list2-'))
  process.env.DSH_HOME = home
  const tools = []
  let core
  const ctx = {
    get(name) { return name === 'connection' ? { fetch: { register: () => () => {} } } : undefined },
    effect(fn) { fn(); return () => {} }, on: () => () => {},
    provide(name, value) { if (name === 'pluribus') core = value },
    tools: { register(tool) { tools.push(tool); return () => {} } },
  }
  apply(ctx, { deviceName: 'Lister', lan: false })
  await core.start()
  t.after(() => { core.stop(); try { rmSync(home, { recursive: true, force: true }) } catch {} })
  const byName = n => tools.find(x => x.name === n)
  const room = core.createRoom({ title: 'L' })
  core.addRoomMessage(room.id, { text: 'hello' }, { fanout: false })
  const devices = await byName('pluribus_list_devices').execute({}, {})
  assert.equal(devices.devices.length, 1)
  assert.equal(devices.devices[0].self, true)
  const rooms = await byName('pluribus_list_rooms').execute({}, {})
  assert.equal(rooms.rooms.length, 1)
  assert.equal(rooms.rooms[0].title, 'L')
  const page = await byName('pluribus_read_room').execute({ roomId: room.id }, {})
  assert.equal(page.messages.length, 1)
  assert.equal(page.messages[0].text, 'hello')
  // DSH tool output must be lossless JSON: no own undefined fields survive the JSON round trip.
  assert.deepEqual(page, JSON.parse(JSON.stringify(page)))
  for (const field of ['replyTo', 'taskId', 'sessionId']) {
    assert.equal(Object.hasOwn(page.messages[0], field), false, `${field} must not be an own undefined key`)
  }
  // tool count sanity
  assert.ok(tools.length >= 13)
})

test('pluribus_mention / pluribus_send_message 省略 roomId 时用会话绑定的房间', async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'pluribus-tools-roomdefault-'))
  process.env.DSH_HOME = home
  const tools = []
  let core
  const ctx = {
    get(name) { return name === 'connection' ? { fetch: { register: () => () => {} } } : undefined },
    effect(fn) { fn(); return () => {} }, on: () => () => {},
    provide(name, value) { if (name === 'pluribus') core = value },
    tools: { register(tool) { tools.push(tool); return () => {} } },
  }
  apply(ctx, { deviceName: 'DefaultRoom', lan: false })
  await core.start()
  t.after(() => { core.stop(); try { rmSync(home, { recursive: true, force: true }) } catch {} })
  core.ensurePeerCard('peer-1', { name: 'Alpha' })
  const room = core.createRoom({ title: 'Bound', members: ['peer-1'] })
  core.joinSession({ sessionId: 'sess-d', sessionTitle: 'S', roomId: room.id })
  const base = core.roomMessages(room.id).length // joinSession added a system message
  const mention = tools.find(x => x.name === 'pluribus_mention')
  const r = await mention.execute({ target: 'Alpha', instruction: 'do it' }, { agent: { id: 'sess-d' } })
  assert.ok(r.messageId)
  assert.equal(core.roomMessages(room.id).length, base + 1)
  const send = tools.find(x => x.name === 'pluribus_send_message')
  await send.execute({ text: 'hello' }, { agent: { id: 'sess-d' } })
  assert.equal(core.roomMessages(room.id).length, base + 2)
  // unbound session without roomId → clear error
  await assert.rejects(async () => mention.execute({ target: 'Alpha', instruction: 'x' }, { agent: { id: 'sess-none' } }), /roomId is required/)
})

test('pluribus_read_room 省略 roomId 用会话绑定的房间', async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'pluribus-tools-readdefault-'))
  process.env.DSH_HOME = home
  const tools = []
  let core
  const ctx = {
    get(name) { return name === 'connection' ? { fetch: { register: () => () => {} } } : undefined },
    effect(fn) { fn(); return () => {} }, on: () => () => {},
    provide(name, value) { if (name === 'pluribus') core = value },
    tools: { register(tool) { tools.push(tool); return () => {} } },
  }
  apply(ctx, { deviceName: 'ReadDefault', lan: false })
  await core.start()
  t.after(() => { core.stop(); try { rmSync(home, { recursive: true, force: true }) } catch {} })
  const room = core.createRoom({ title: 'R' })
  core.addRoomMessage(room.id, { text: 'hello' }, { fanout: false })
  core.joinSession({ sessionId: 'sess-r', sessionTitle: 'S', roomId: room.id })
  const read = tools.find(x => x.name === 'pluribus_read_room')
  const page = await read.execute({}, { agent: { id: 'sess-r' } })
  assert.equal(page.roomId, room.id)
  assert.ok(page.messages.some(m => m.text === 'hello'))
  await assert.rejects(async () => read.execute({}, { agent: { id: 'sess-none' } }), /roomId is required/)
})
