/**
 * Tool results must be lossless JSON.
 *
 * DSH's tool pipeline snapshots every `execute` value with a strict lossless-JSON
 * check and fails with INVALID_TOOL_OUTPUT when it finds an own `undefined`
 * field (room messages from `addRoomMessage` used to carry `replyTo/taskId/
 * sessionId: undefined`). index.js wraps every tool `execute` result through
 * JSON.parse(JSON.stringify(value)); these tests pin that contract for all
 * registered tools and for the `output.render` projection.
 *
 * Fake ctx only: no relay process, no LAN, no real DSH runtime.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'

const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms))

/**
 * Same rules as DSH's lossless-JSON validator: only null, booleans, strings,
 * finite non-negative-zero numbers, dense arrays and plain objects with own
 * enumerable string keys. `undefined`, functions, NaN/Infinity and -0 are not
 * lossless.
 */
function losslessProblems(value, at = 'value', seen = new WeakSet()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return []
  if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0) ? [] : [`${at} is not a lossless number`]
  if (Array.isArray(value)) {
    const problems = Object.keys(value).length === value.length ? [] : [`${at} is a sparse array`]
    for (let i = 0; i < value.length; i++) problems.push(...losslessProblems(value[i], `${at}[${i}]`, seen))
    return problems
  }
  if (typeof value === 'object') {
    if (seen.has(value)) return [`${at} is cyclic`]
    seen.add(value)
    const problems = []
    for (const key of Object.keys(value)) problems.push(...losslessProblems(value[key], `${at}.${key}`, seen))
    return problems
  }
  return [`${at} has non-JSON type ${typeof value}`]
}

function assertLossless(value, label = 'tool output') {
  assert.deepEqual(losslessProblems(value), [], `${label} must be lossless JSON`)
  assert.deepEqual(value, JSON.parse(JSON.stringify(value)), `${label} must survive a JSON round trip deeply equal`)
}

/**
 * Same fake ctx shape as tests/tool-join.test.mjs. `apply()` starts the core
 * without awaiting it, so wait until start() has finished loading state and
 * applied the configured device name before touching state.
 */
async function startHarness(t, { deviceName = 'Lossless', session } = {}) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'pluribus-tools-lossless-'))
  process.env.DSH_HOME = home
  const tools = []
  let core
  const ctx = {
    get(name) {
      if (name === 'connection') return { fetch: { register: () => () => {} } }
      if (name === 'sessions') return session ? { get: id => (id === session.id ? session : undefined) } : undefined
      return undefined
    },
    effect(fn) { fn(); return () => {} },
    on() { return () => {} },
    provide(name, value) { if (name === 'pluribus') core = value },
    tools: { register(tool) { tools.push(tool); return () => {} } },
    inject() {},
    logger: { warn() {} },
  }
  apply(ctx, { deviceName, lan: false })
  for (let i = 0; i < 400 && !(core?.statePath && core.deviceName === deviceName && core.timeoutTimer); i++) await delay(5)
  assert.ok(core, 'core provided')
  assert.equal(core.deviceName, deviceName, 'core finished starting')
  t.after(() => {
    try { core.stop() } catch { /* ignore */ }
    try { rmSync(home, { recursive: true, force: true }) } catch { /* ignore */ }
  })
  const byName = (name) => {
    const tool = tools.find(x => x.name === name)
    assert.ok(tool, `tool ${name} registered`)
    return tool
  }
  return { core, tools, byName }
}

test('pluribus_read_room 返回 lossless JSON：消息里的 undefined 字段被剥掉', async (t) => {
  const { core, byName } = await startHarness(t)
  const room = core.createRoom({ title: 'Lossless room' })
  core.addRoomMessage(room.id, { text: 'hello' }, { fanout: false })
  const page = await byName('pluribus_read_room').execute({ roomId: room.id }, {})
  assert.equal(page.messages.length, 1)
  assert.equal(page.messages[0].text, 'hello')
  for (const field of ['replyTo', 'taskId', 'sessionId']) {
    assert.equal(Object.hasOwn(page.messages[0], field), false, `${field} must not be an own undefined key`)
  }
  assertLossless(page, 'pluribus_read_room')
})

test('tool() 的 JSON 往返清洗覆盖嵌套 undefined / NaN / Infinity / -0 / 函数', async (t) => {
  const { core, byName } = await startHarness(t)
  const read = byName('pluribus_read_room')
  const originalReadRoom = core.readRoom
  core.readRoom = () => ({
    title: 'cleaned',
    messages: [{ id: 'm1', text: 'x', replyTo: undefined, taskId: undefined, sessionId: undefined }],
    skip: undefined,
    fn: () => 1,
    nan: NaN,
    inf: Infinity,
    negZero: -0,
    list: [1, undefined, 2],
    nested: { keep: true, drop: undefined },
  })
  try {
    const page = await read.execute({ roomId: 'room-any' }, {})
    assert.deepEqual(page, {
      title: 'cleaned',
      messages: [{ id: 'm1', text: 'x' }],
      nan: null,
      inf: null,
      negZero: 0,
      list: [1, null, 2],
      nested: { keep: true },
    })
    assertLossless(page, 'cleaned tool output')
  } finally {
    core.readRoom = originalReadRoom
  }
})

test('tool() 把 execute 返回 undefined 变成明确错误，而不是把 undefined 交给 DSH', async (t) => {
  const { core, byName } = await startHarness(t)
  const share = byName('pluribus_share_session_snapshot')
  const original = core.shareSessionSnapshot
  core.shareSessionSnapshot = () => undefined
  try {
    await assert.rejects(
      async () => share.execute({ roomId: 'room-any' }, { agent: { id: 'sess-lossless' } }),
      /returned undefined/,
    )
  } finally {
    core.shareSessionSnapshot = original
  }
})

test('output.render 对 undefined 也产出合法 text 块（JSON.stringify(undefined) === undefined）', async (t) => {
  const { byName } = await startHarness(t)
  const tool = byName('pluribus_list_devices')
  const blocks = tool.output.render({}, undefined)
  assert.deepEqual(blocks, [{ type: 'text', text: 'null' }])
  assertLossless(blocks, 'output.render')
})

test('全部 18 个工具的 execute 返回值都是 lossless JSON（JSON 往返深度相等），schema 不变', async (t) => {
  const session = {
    id: 'sess-lossless',
    snapshotEvents: () => [
      { type: 'user/message', data: { message: { content: [{ type: 'text', text: 'hi' }] } } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'hello' }] } } },
    ],
  }
  const { core, tools, byName } = await startHarness(t, { session })
  core.ensurePeerCard('peer-1', { name: 'Alpha' })
  const room = core.createRoom({ title: 'All tools', members: ['peer-1'] })
  core.addRoomMessage(room.id, { text: 'hello @Alpha' }, { fanout: false })
  const task = {
    id: 'task-lossless', roomId: room.id, status: 'awaiting-confirm', createdAt: 1,
    instruction: 'do it', toDeviceId: core.deviceId, fromDeviceId: 'peer-1',
  }
  core.state.tasks[task.id] = task
  const exec = { agent: { id: 'sess-lossless' } }

  const calls = [
    ['pluribus_list_devices', {}],
    ['pluribus_list_rooms', {}],
    ['pluribus_read_room', { roomId: room.id }],
    ['pluribus_send_message', { roomId: room.id, text: 'hi from tool' }, exec],
    ['pluribus_mention', { roomId: room.id, target: 'Alpha', instruction: 'do it' }, exec],
    ['pluribus_list_tasks', {}],
    ['pluribus_task_status', { taskId: task.id }],
    ['pluribus_join_session', { roomId: room.id, title: 'Bound' }, exec],
    ['pluribus_share_session_snapshot', { roomId: room.id }, exec],
    ['pluribus_create_room', { title: 'Created by tool' }],
    ['pluribus_invite_to_room', { roomId: room.id, devices: ['peer-1'] }],
    ['pluribus_rename_room', { roomId: room.id, title: 'Renamed by tool' }],
    ['pluribus_cancel_task', { taskId: task.id }],
    ['pluribus_leave_session', {}, exec],
    ['pluribus_list_groups', {}],
    ['pluribus_manage_group', { action: 'create', name: 'Lossless Group', memberDeviceIds: ['peer-1'] }],
    ['pluribus_kick_device', { roomId: room.id, deviceId: 'peer-1' }],
    ['pluribus_delete_room', { roomId: room.id }],
  ]

  assert.equal(tools.length, 18)
  assert.deepEqual(new Set(calls.map(c => c[0])), new Set(tools.map(x => x.name)), 'every registered tool is exercised')

  for (const tool of tools) {
    assert.equal(tool.parameters.type, 'object', `${tool.name} parameters.type`)
    assert.equal(tool.parameters.additionalProperties, false, `${tool.name} parameters.additionalProperties`)
    assert.ok(tool.parameters.properties && typeof tool.parameters.properties === 'object', `${tool.name} parameters.properties`)
    assert.ok(Array.isArray(tool.parameters.required), `${tool.name} parameters.required`)
    assert.ok(tool.output?.schema && typeof tool.output.render === 'function', `${tool.name} output contract`)
  }

  for (const [name, args, toolExec] of calls) {
    const tool = byName(name)
    const value = await tool.execute(args, toolExec || {})
    assertLossless(value, name)
    const blocks = tool.output.render(args, value)
    assertLossless(blocks, `${name} output.render`)
    assert.equal(blocks.length, 1)
    assert.equal(blocks[0].type, 'text')
    assert.deepEqual(JSON.parse(blocks[0].text), value, `${name} render text is the JSON of its value`)
  }
})
