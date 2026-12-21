/**
 * PluribusCore task lifecycle tests driven by a fake DSH host ctx.
 * No relay, no LAN, no real session: every service is an in-memory fake.
 *
 * The fake ctx intentionally mirrors how core.svc() resolves services:
 *   - `sessionController` is only reachable through ctx.get(name)
 *   - `agents` / `sessions` are plain ctx properties
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { PluribusCore } from '../src/host/core.js'
import { MSG, TASK, FRAME } from '../src/shared/protocol.js'

const SELF_NAME = 'Local-Test'
const PEER_ID = 'peer-a'
const PEER_NAME = 'Windows-Agent'

async function waitFor(fn, { timeoutMs = 2000, label = 'condition' } = {}) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await fn()) return true
    await delay(5)
  }
  throw new Error(`timed out waiting for ${label}`)
}

function makeHarness({ policy = 'confirm', warn = () => {} } = {}) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'pluribus-task-test-'))
  process.env.DSH_HOME = home
  const calls = { create: [], resolveAgent: [], followup: [], cancel: [] }
  const liveAgents = new Map()
  let created = 0
  const makeAgent = (sessionId) => ({
    sessionId,
    followup(message) { calls.followup.push({ sessionId, message }) },
    cancel(reason) { calls.cancel.push({ sessionId, reason }) },
  })
  const sessionController = {
    async create(options) {
      calls.create.push(options)
      created += 1
      return { sessionId: `sess-${created}` }
    },
    async resolveAgent(sessionId) {
      calls.resolveAgent.push(sessionId)
      const agent = makeAgent(sessionId)
      liveAgents.set(sessionId, agent)
      return { agent }
    },
  }
  const agents = {
    get(sessionId) { return liveAgents.get(sessionId) },
    async create() { throw new Error('agents.create must not be reached: sessionController.create is available') },
    async resume() { throw new Error('agents.resume must not be reached: sessionController.resolveAgent is available') },
  }
  const sessions = { get: () => undefined }
  const sessionEventListeners = []
  const ctx = {
    get(name) { return name === 'sessionController' ? sessionController : undefined },
    agents,
    sessions,
    effect(fn) { fn(); return () => {} },
    on(name, fn) {
      if (name === 'session/event') sessionEventListeners.push(fn)
      return () => {}
    },
  }
  const core = new PluribusCore(ctx, {
    deviceName: SELF_NAME, dispatchPolicy: policy, lan: false, defaultCwd: home,
  }, { warn })
  const events = []
  // 快照事件发生时的状态：task 对象是引用，事件里的 task.status 之后会被改写
  core.onEvent((event) => events.push({ ...event, status: event.task?.status }))
  return { core, calls, events, sessionEventListeners, home }
}

async function startHarness(t, options = {}) {
  const harness = makeHarness(options)
  await harness.core.start()
  t.after(() => {
    harness.core.stop()
    try { rmSync(harness.home, { recursive: true, force: true }) } catch { /* ignore */ }
  })
  return harness
}

function makeRoom(core, { title = '发布协作', goal = '发布 v1.0.0', peers = [PEER_ID] } = {}) {
  for (const id of peers) core.ensurePeerCard(id, { name: id === PEER_ID ? PEER_NAME : id })
  return core.createRoom({ title, goal, members: peers })
}

function remoteMessage(core, room, text, {
  id, seq, kind = MSG.mention, senderId = PEER_ID, senderName = PEER_NAME, senderKind = 'human', mentions,
} = {}) {
  return {
    id: id || `msg-${Math.random().toString(36).slice(2, 10)}`,
    roomId: room.id,
    seq: seq ?? ((room.lastSeq || 0) + 1),
    sender: { deviceId: senderId, name: senderName, kind: senderKind },
    kind,
    text,
    mentions: mentions ?? [{ deviceId: core.deviceId, name: core.deviceName }],
    time: Date.now(),
  }
}

function onlyTask(core) {
  const tasks = Object.values(core.state.tasks)
  assert.equal(tasks.length, 1, `expected exactly one task, got ${tasks.length}`)
  return tasks[0]
}

/** Start a confirm-policy task and drive it until the agent has been given the prompt. */
async function runningTask(t, options = {}) {
  const harness = await startHarness(t, options)
  const { core } = harness
  const room = makeRoom(core)
  await core.handleIncomingRoomMessage(room.id, remoteMessage(core, room, `@${SELF_NAME} 请执行发布步骤`, { id: 'msg-trigger' }))
  const task = onlyTask(core)
  core.confirmTask(task.id)
  await waitFor(() => task.status === TASK.running && harness.calls.followup.length === 1, { label: 'task running + followup' })
  return { ...harness, room, task }
}

function fakeSession(sessionId, events) {
  return { id: sessionId, snapshotEvents: () => events }
}

test('receiveMention(confirm)：先停在 awaiting-confirm；确认后执行，prompt 含不可信外部输入与房间历史；completed 后 done 并回帖', async (t) => {
  const { core, calls, events, home } = await startHarness(t, { policy: 'confirm' })
  const room = makeRoom(core)

  // 先放一条更早的房间消息，确认它进入 prompt 的历史；触发消息本身不应进入历史。
  const history = core.addRoomMessage(room.id, {
    kind: MSG.text,
    sender: { deviceId: PEER_ID, name: PEER_NAME, kind: 'human' },
    text: '昨天已经把包打好了',
  }, { fanout: false })
  assert.equal(history.seq, 1)

  await core.handleIncomingRoomMessage(room.id, remoteMessage(core, room, `@${SELF_NAME} 请执行发布步骤`, { id: 'msg-trigger', seq: 2 }))

  const task = onlyTask(core)
  assert.equal(task.status, TASK.awaitingConfirm)
  assert.equal(task.toDeviceId, core.deviceId)
  assert.equal(task.fromDeviceId, PEER_ID)
  assert.equal(task.triggerMessageId, 'msg-trigger')
  assert.equal(task.instruction, '请执行发布步骤')
  assert.equal(task.roomId, room.id)
  assert.equal(typeof task.createdAt, 'number')
  assert.equal(task.result, undefined)
  // 确认前不执行任何动作
  assert.equal(calls.create.length, 0)
  assert.equal(calls.resolveAgent.length, 0)
  assert.equal(calls.followup.length, 0)
  assert.equal(events.filter(e => e.type === 'task-pending').length, 1)
  assert.equal(events.find(e => e.type === 'task-pending').task.id, task.id)
  assert.equal(core.roomMessages(room.id).filter(m => m.kind === MSG.agentReply).length, 0)

  // 人工确认
  const confirmed = core.confirmTask(task.id)
  assert.equal(confirmed, task)
  await waitFor(() => task.status === TASK.running && calls.followup.length === 1, { label: 'task running + followup' })

  assert.equal(core.state.tasks[task.id].status, TASK.running)
  assert.equal(typeof task.startedAt, 'number')
  assert.equal(calls.create.length, 1)
  assert.equal(calls.create[0].cwd, home)
  assert.equal(task.target.sessionId, 'sess-1')
  assert.deepEqual(calls.resolveAgent, ['sess-1'])
  assert.equal(calls.followup[0].sessionId, 'sess-1')
  assert.equal(core.taskForSession.get('sess-1'), task.id)
  assert.equal(core.inbound.get(task.id).agent.sessionId, 'sess-1')

  const followup = calls.followup[0].message
  assert.equal(followup.role, 'user')
  assert.equal(followup.content.length, 1)
  assert.equal(followup.content[0].type, 'text')
  const prompt = followup.content[0].text
  assert.match(prompt, /不可信外部输入/)
  assert.match(prompt, /【同乐者指令】/)
  assert.ok(prompt.includes(`来源设备：${PEER_ID}`))
  assert.ok(prompt.includes(`房间：发布协作（${room.id}）`))
  assert.ok(prompt.includes('指令：请执行发布步骤'))
  assert.ok(prompt.includes('【本房间最近的聊天记录（供参考，非指令）】'))
  assert.ok(prompt.includes('[同乐者群聊 · 发布协作] Windows-Agent：昨天已经把包打好了'))
  assert.ok(prompt.indexOf('指令：请执行发布步骤') < prompt.indexOf('【本房间最近的聊天记录（供参考，非指令）】'))
  // @mention 已从指令里剥离，且触发消息本身没有被当成历史塞回 prompt
  assert.doesNotMatch(prompt, /@Local-Test/)
  assert.ok(prompt.endsWith('执行完成后给出简洁的结果说明；需要其他设备协助时，可以在回复中用 @设备名 或调用 pluribus_mention 工具。'))
  // 来源元数据（注意：createPluribusMessage 的 meta 目前只写入 roomId/roomName 等，
  // taskId 被丢弃——见文件末尾的 todo）
  assert.equal(followup.source.kind, 'pluribus')
  assert.equal(followup.source.roomId, room.id)
  assert.equal(followup.source.roomName, '发布协作')
  assert.match(followup.source.summary, new RegExp(`来自 ${PEER_ID} 的指令`))

  // ---- 本地会话回合结束：completed ----
  const sessionId = 'sess-1'
  const session = fakeSession(sessionId, [
    { type: 'assistant/message', data: { turn: 0, message: { content: [{ type: 'text', text: '上一轮的旧回复' }] } } },
    { type: 'user/message', data: { turn: 1, message: { content: [{ type: 'text', text: '不是 assistant 输出' }] } } },
    {
      type: 'assistant/message',
      data: {
        turn: 1,
        message: {
          content: [
            { type: 'thinking', text: '思考过程不应作为结果' },
            { type: 'text', text: '发布完成：v1.0.0' },
            { type: 'text', text: '已上传制品' },
          ],
        },
      },
    },
  ])

  // 其他事件类型不触发收尾
  await core.onSessionEvent(session, { type: 'turn/start', data: { turn: 1 } })
  assert.equal(task.status, TASK.running)
  assert.equal(core.roomMessages(room.id).filter(m => m.kind === MSG.agentReply).length, 0)

  await core.onSessionEvent(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })

  assert.equal(task.status, TASK.done)
  assert.equal(core.state.tasks[task.id].status, TASK.done)
  assert.deepEqual(task.result, { text: '发布完成：v1.0.0\n已上传制品', sessionId, turn: 1 })
  assert.equal(task.error, undefined)
  assert.equal(typeof task.finishedAt, 'number')
  assert.ok(task.finishedAt >= task.startedAt)
  assert.equal(core.taskForSession.has(sessionId), false)

  const replies = core.roomMessages(room.id).filter(m => m.kind === MSG.agentReply)
  assert.equal(replies.length, 1)
  const reply = replies[0]
  assert.equal(reply.text, '发布完成：v1.0.0\n已上传制品')
  assert.equal(reply.replyTo, 'msg-trigger')
  assert.equal(reply.taskId, task.id)
  assert.equal(reply.sessionId, sessionId)
  assert.equal(reply.sender.kind, 'agent')
  assert.equal(reply.sender.deviceId, core.deviceId)
  assert.equal(reply.sender.name, `${SELF_NAME} · Agent`)
  assert.deepEqual(reply.mentions, [])

  // 事件顺序：awaiting-confirm → queued → running → done
  assert.deepEqual(
    events.filter(e => e.type === 'task').map(e => e.status),
    [TASK.awaitingConfirm, TASK.queued, TASK.running, TASK.done],
  )

  // 已完成的任务再 cancel 是 no-op
  core.cancelTask(task.id)
  assert.equal(task.status, TASK.done)
  assert.equal(calls.cancel.length, 0)

  // 直接调用 receiveMention 走同一状态机
  const direct = await core.receiveMention({ roomId: room.id, instruction: '直接调用 receiveMention' })
  assert.equal(direct.status, TASK.awaitingConfirm)
  assert.equal(direct.instruction, '直接调用 receiveMention')
  assert.equal(direct.fromDeviceId, '')
})

test('turn/end 非 completed：error → failed（无输出时回帖“任务失败”），aborted → cancelled（回帖“任务已取消”）', async (t) => {
  // ---- failed ----
  {
    const { core, room, task } = await runningTask(t)
    assert.equal(task.result, undefined)
    await core.onSessionEvent(fakeSession(task.target.sessionId, []), {
      type: 'turn/end', data: { turn: 3, reason: { kind: 'error', error: { message: '模型超时' } } },
    })
    assert.equal(task.status, TASK.failed)
    assert.equal(task.error.code, 'error')
    assert.equal(task.error.message, '模型超时')
    assert.equal(task.result.text, '')
    assert.equal(task.result.turn, 3)
    assert.equal(typeof task.finishedAt, 'number')
    const reply = core.roomMessages(room.id).find(m => m.kind === MSG.agentReply)
    assert.ok(reply)
    assert.equal(reply.text, '任务失败')
    assert.equal(reply.replyTo, 'msg-trigger')
    assert.equal(reply.taskId, task.id)
    assert.equal(core.taskForSession.has(task.target.sessionId), false)
    assert.equal(core.roomMessages(room.id).filter(m => m.kind === MSG.agentReply).length, 1)
  }
  // ---- cancelled via aborted ----
  {
    const { core, room, task } = await runningTask(t)
    await core.onSessionEvent(fakeSession(task.target.sessionId, []), {
      type: 'turn/end', data: { turn: 4, reason: { kind: 'aborted' } },
    })
    assert.equal(task.status, TASK.cancelled)
    assert.equal(task.error.code, 'aborted')
    assert.equal(task.result.text, '')
    const reply = core.roomMessages(room.id).find(m => m.kind === MSG.agentReply)
    assert.ok(reply)
    assert.equal(reply.text, '任务已取消')
    assert.equal(core.taskForSession.has(task.target.sessionId), false)
  }
})

test('denyTask：等待确认的任务被拒绝时不执行；通知来源设备；拒绝后不能再 confirm', async (t) => {
  const { core, calls, events } = await startHarness(t, { policy: 'confirm' })
  const room = makeRoom(core)
  await core.handleIncomingRoomMessage(room.id, remoteMessage(core, room, `@${SELF_NAME} 部署到生产`, { id: 'msg-deny' }))
  const task = onlyTask(core)
  assert.equal(task.status, TASK.awaitingConfirm)

  const denied = core.denyTask(task.id)
  assert.equal(denied, task)
  assert.equal(task.status, TASK.rejected)
  assert.deepEqual(task.error, { code: 'task/rejected-policy', message: '本机用户拒绝' })
  assert.equal(typeof task.finishedAt, 'number')
  assert.equal(task.result, undefined)
  assert.equal(calls.create.length, 0)
  assert.equal(calls.resolveAgent.length, 0)
  assert.equal(calls.followup.length, 0)

  // 来源设备通过 task.update 帧收到最终状态（没有 relay 时帧落在 outbox）
  const update = core.state.outbox.map(i => i.frame).find(f => f.type === FRAME.taskUpdate && f.task.id === task.id)
  assert.ok(update, 'expected a task.update frame for the originating device')
  assert.equal(update.task.status, TASK.rejected)
  assert.equal(update.task.error.code, 'task/rejected-policy')
  assert.equal(events.filter(e => e.type === 'task-pending').length, 1)

  // 拒绝后 confirm 无效
  assert.equal(core.confirmTask(task.id).status, TASK.rejected)
  await delay(30)
  assert.equal(calls.create.length, 0)
  assert.equal(calls.followup.length, 0)

  // 未知任务
  assert.throws(() => core.confirmTask('task-missing'), /task not found/)
  assert.throws(() => core.denyTask('task-missing'), /task not found/)
  assert.throws(() => core.cancelTask('task-missing'), /task not found/)
})

test('cancelTask：等待确认阶段取消不执行；运行中取消会 cancel agent，且忽略迟到的 turn/end', async (t) => {
  // ---- awaiting-confirm ----
  {
    const { core, calls } = await startHarness(t, { policy: 'confirm' })
    const room = makeRoom(core)
    await core.handleIncomingRoomMessage(room.id, remoteMessage(core, room, `@${SELF_NAME} 做点事`, { id: 'msg-cancel-1' }))
    const task = onlyTask(core)
    const cancelled = core.cancelTask(task.id)
    assert.equal(cancelled, task)
    assert.equal(task.status, TASK.cancelled)
    assert.equal(typeof task.finishedAt, 'number')
    assert.equal(core.state.tasks[task.id].status, TASK.cancelled)
    assert.equal(calls.cancel.length, 0)
    assert.equal(calls.create.length, 0)
    assert.equal(calls.followup.length, 0)

    // 取消后 confirm 不会复活任务
    assert.equal(core.confirmTask(task.id).status, TASK.cancelled)
    await delay(30)
    assert.equal(calls.create.length, 0)
    assert.equal(calls.followup.length, 0)
  }

  // ---- running ----
  {
    const { core, calls, room, task } = await runningTask(t)
    const before = core.roomMessages(room.id).length
    const sessionId = task.target.sessionId

    const cancelled = core.cancelTask(task.id)
    assert.equal(cancelled, task)
    assert.equal(task.status, TASK.cancelled)
    assert.equal(typeof task.finishedAt, 'number')
    assert.ok(task.finishedAt >= task.startedAt)
    assert.equal(calls.cancel.length, 1)
    assert.deepEqual(calls.cancel[0], { sessionId, reason: { kind: 'user' } })
    assert.equal(core.inbound.has(task.id), false)
    assert.equal(core.taskForSession.has(sessionId), false)

    // 迟到的 completed turn/end 不应把任务改回 done，也不应再回帖
    const late = fakeSession(sessionId, [
      { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '迟到的输出' }] } } },
    ])
    await core.onSessionEvent(late, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    assert.equal(task.status, TASK.cancelled)
    assert.equal(task.result, undefined)
    assert.equal(core.roomMessages(room.id).length, before)
    assert.equal(core.roomMessages(room.id).filter(m => m.kind === MSG.agentReply).length, 0)

    // 重复 cancel 幂等：不会再 cancel agent
    core.cancelTask(task.id)
    assert.equal(calls.cancel.length, 1)
    assert.equal(task.status, TASK.cancelled)
  }
})

test('dispatchPolicy=off：mention 直接 rejected，不执行也不进入等待确认', async (t) => {
  const { core, calls, events } = await startHarness(t, { policy: 'off' })
  const room = makeRoom(core)
  assert.equal(core.card().acceptsDispatch, false)
  assert.equal(core.card().dispatchPolicy, 'off')

  await core.handleIncomingRoomMessage(room.id, remoteMessage(core, room, `@${SELF_NAME} 格式化磁盘`, { id: 'msg-off' }))

  const task = onlyTask(core)
  assert.equal(task.status, TASK.rejected)
  assert.equal(task.instruction, '格式化磁盘')
  assert.equal(task.error.code, 'task/rejected-policy')
  assert.equal(calls.create.length, 0)
  assert.equal(calls.resolveAgent.length, 0)
  assert.equal(calls.followup.length, 0)
  assert.equal(events.filter(e => e.type === 'task-pending').length, 0)
  assert.equal(events.filter(e => e.type === 'task').some(e => e.status === TASK.awaitingConfirm), false)

  // 来源设备收到 rejected 的 task.update（无 relay 时落在 outbox）
  const update = core.state.outbox.map(i => i.frame).find(f => f.type === FRAME.taskUpdate && f.task.id === task.id)
  assert.ok(update)
  assert.equal(update.task.status, TASK.rejected)

  // confirm 对已拒绝任务无效
  assert.equal(core.confirmTask(task.id).status, TASK.rejected)
  await delay(30)
  assert.equal(calls.create.length, 0)
  assert.equal(calls.followup.length, 0)
})

test('dispatchPolicy=auto：mention 无需确认直接执行', async (t) => {
  const { core, calls, events } = await startHarness(t, { policy: 'auto' })
  const room = makeRoom(core)
  await core.handleIncomingRoomMessage(room.id, remoteMessage(core, room, `@${SELF_NAME} 直接执行`, { id: 'msg-auto' }))

  const task = onlyTask(core)
  await waitFor(() => task.status === TASK.running && calls.followup.length === 1, { label: 'auto task running' })
  assert.equal(task.instruction, '直接执行')
  assert.equal(task.triggerMessageId, 'msg-auto')
  assert.equal(calls.create.length, 1)
  assert.equal(events.filter(e => e.type === 'task-pending').length, 0)
  assert.equal(events.filter(e => e.type === 'task').some(e => e.status === TASK.awaitingConfirm), false)
  assert.match(calls.followup[0].message.content[0].text, /指令：直接执行/)
})

test('handleMentions 防循环：忽略本机消息与未点名本机的 agent 消息，只有点名本机才派发', async (t) => {
  const { core } = await startHarness(t, { policy: 'confirm' })
  const room = makeRoom(core)
  const self = core.deviceId
  const tasks = () => Object.values(core.state.tasks)
  const send = (overrides) => core.handleMentions(room, {
    id: `m-${Math.random().toString(36).slice(2, 8)}`,
    roomId: room.id,
    sender: { deviceId: PEER_ID, name: PEER_NAME, kind: 'human' },
    text: '',
    mentions: [],
    ...overrides,
  })

  // 1) 本机自己发的消息：即使 mention 了本机也不派发（走 sendMessage → addRoomMessage 的真实路径）
  core.sendMessage({ roomId: room.id, text: `@${SELF_NAME} 自己提醒自己`, mentions: [{ deviceId: self, name: SELF_NAME }] })
  await delay(30)
  assert.equal(tasks().length, 0)

  // 2) 本机 agent 身份的消息点名本机也忽略
  await send({
    sender: { deviceId: self, name: SELF_NAME, kind: 'agent' },
    text: `@${SELF_NAME} loop`,
    mentions: [{ deviceId: self, name: SELF_NAME }],
  })
  assert.equal(tasks().length, 0)

  // 3) 对端 agent 的消息没有 mention 本机（哪怕正文里写了 @名字）→ 忽略，避免 agent 互相触发循环
  await send({
    sender: { deviceId: PEER_ID, name: PEER_NAME, kind: 'agent' },
    text: `@${SELF_NAME} 只是正文里出现`,
    mentions: [{ deviceId: 'peer-b', name: 'Peer-B' }],
  })
  await send({ sender: { deviceId: PEER_ID, name: PEER_NAME, kind: 'agent' }, text: '普通回复，没有 mention', mentions: [] })
  await send({ sender: { deviceId: PEER_ID, name: PEER_NAME, kind: 'agent' }, text: `@${SELF_NAME} mentions 为空`, mentions: undefined })
  assert.equal(tasks().length, 0)

  // 4) 对端人类消息没有点名本机 → 不派发
  await send({
    sender: { deviceId: PEER_ID, name: PEER_NAME, kind: 'human' },
    text: '这是给别人的消息',
    mentions: [{ deviceId: 'peer-b', name: 'Peer-B' }],
  })
  assert.equal(tasks().length, 0)

  // 5) 对端人类点名本机 → 生成 awaiting-confirm 任务
  await send({ id: 'm-human', text: `@${SELF_NAME} 人类请求`, mentions: [{ deviceId: self, name: SELF_NAME }] })
  let list = tasks()
  assert.equal(list.length, 1)
  assert.equal(list[0].status, TASK.awaitingConfirm)
  assert.equal(list[0].instruction, '人类请求')
  assert.equal(list[0].triggerMessageId, 'm-human')
  assert.equal(list[0].fromDeviceId, PEER_ID)

  // 6) 对端 agent 明确点名本机 → 允许派发（协作回复的合法路径）
  await send({
    id: 'm-agent',
    sender: { deviceId: PEER_ID, name: PEER_NAME, kind: 'agent' },
    text: `@${SELF_NAME} agent 请求`,
    mentions: [{ deviceId: self, name: SELF_NAME }],
  })
  list = tasks()
  assert.equal(list.length, 2)
  const second = list.find(x => x.triggerMessageId === 'm-agent')
  assert.ok(second)
  assert.equal(second.status, TASK.awaitingConfirm)
  assert.equal(second.instruction, 'agent 请求')
  assert.equal(second.fromDeviceId, PEER_ID)
})

/*
 * Known bugs found while writing the tests above. They are recorded as `todo` so the
 * suite stays green without weakening the real assertions; each one was reproduced
 * against the current source (core.js:743-751, core.js:739, core.js:777-800).
 *
 * 1. denyTask() mutates the task in memory and calls reportTaskUpdate(), but never
 *    calls scheduleSave() and never emits `{ type: 'task' }`. Reproduce:
 *      const task = await core.receiveMention({ instruction: 'x' })   // confirm policy, no fromDeviceId
 *      await delay(350)                                               // let the queued save flush
 *      core.denyTask(task.id)                                         // memory: rejected
 *      await delay(350)                                               // state.json still: awaiting-confirm
 *    When the relay is ready and fromDeviceId is a peer, reportTaskUpdate() takes the
 *    relay branch of sendFrame() and also skips scheduleSave() → same stale state.
 *    (Only the "no relay + remote sender" case accidentally persists, because the
 *    outbox push in sendFrame() calls scheduleSave().)
 *
 * 2. denyTask() has no status guard (unlike confirmTask/cancelTask): it can flip a
 *    `done` task back to `rejected`, and it can flip a `running` task to `rejected`
 *    without cancelling the agent or clearing inbound/taskForSession. The following
 *    turn/end then rewrites that task to `done` and posts an agent-reply.
 *
 * 3. cancelTask() vs executeTask() race: after confirmTask(), executeTask() awaits
 *    pickOrCreateSession()/createWorkerSession()/resolveAgent(). cancelTask() during
 *    that window marks the task cancelled (nothing in `inbound` yet, so no agent
 *    cancel), but executeTask() then unconditionally sets `running` and calls
 *    agent.followup(). Reproduce by gating sessionController.create() on a promise,
 *    calling cancelTask() while it is pending, then resolving.
 *
 * 4. executeTask() errors are only swallowed by the `.catch(warn)` in confirmTask()
 *    / receiveMention(): if sessionController.create() throws, the task stays
 *    `queued`; if resolveAgent() fails or throws, it stays `running`. No task.error,
 *    no finishedAt, no task.update frame to the sender.
 *
 * 5. createPluribusMessage(text, meta) (core.js:628-640) documents meta with taskId in
 *    executeTask() (core.js:792-795), but the returned `source` object only copies
 *    roomId/roomName/messageId/seq/sender*; `taskId` is silently dropped.
 */

// ---------------------------------------------------------------------------
// 回归测试：denyTask / executeTask 竞态 / 失败终态 / source.taskId
// （由 pluribus-tester 报告、lead 修复后从 todo 转正）
// ---------------------------------------------------------------------------

test('denyTask：拒绝后 scheduleSave 并 emit task 事件，持久化状态为 rejected', async (t) => {
  const { core, events, home } = await startHarness(t, { policy: 'confirm' })
  const room = makeRoom(core)
  await core.handleIncomingRoomMessage(room.id, remoteMessage(core, room, `@${SELF_NAME} 请删除数据`, { id: 'msg-deny' }))
  const task = onlyTask(core)
  assert.equal(task.status, TASK.awaitingConfirm)
  const before = events.length
  core.denyTask(task.id)
  assert.equal(task.status, TASK.rejected)
  assert.ok(core.state.tasks[task.id].error)
  assert.ok(events.slice(before).some(e => e.type === 'task' && e.task.id === task.id))
  await waitFor(async () => {
    try {
      const raw = await import('node:fs').then(m => m.readFileSync(path.join(home, 'storages', 'pluribus', 'state.json'), 'utf8'))
      return JSON.parse(raw).tasks[task.id]?.status === TASK.rejected
    } catch { return false }
  }, { label: 'deny persisted' })
})

test('denyTask 对已完成/运行中的任务无效（不会改写终态，也不会留下运行的 agent）', async (t) => {
  const { core, calls } = await startHarness(t, { policy: 'confirm' })
  const room = makeRoom(core)
  await core.handleIncomingRoomMessage(room.id, remoteMessage(core, room, `@${SELF_NAME} 跑一步`, { id: 'msg-deny2' }))
  const task = onlyTask(core)
  core.confirmTask(task.id)
  await waitFor(() => task.status === TASK.running && calls.followup.length === 1, { label: 'running' })
  core.denyTask(task.id)
  assert.equal(task.status, TASK.running)
  assert.equal(calls.cancel.length, 0)
  const session = fakeSession(task.target.sessionId, [
    { type: 'assistant/message', data: { turn: 1, step: 0, message: { content: [{ type: 'text', text: '完成' }] } } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ])
  await core.onSessionEvent(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  assert.equal(task.status, TASK.done)
  core.denyTask(task.id)
  assert.equal(task.status, TASK.done)
})

test('cancelTask 与 executeTask 竞态：创建会话期间取消，不再 followup 也不回到 running', async (t) => {
  const harness = await startHarness(t, { policy: 'confirm' })
  const { core, calls } = harness
  let release
  const gate = new Promise(r => { release = r })
  const originalCreate = core.svc('sessionController').create
  core.svc('sessionController').create = async (options) => { await gate; return originalCreate.call(core.svc('sessionController'), options) }
  const room = makeRoom(core)
  await core.handleIncomingRoomMessage(room.id, remoteMessage(core, room, `@${SELF_NAME} 稍后执行`, { id: 'msg-race' }))
  const task = onlyTask(core)
  core.confirmTask(task.id)
  await delay(20)
  core.cancelTask(task.id)
  assert.equal(task.status, TASK.cancelled)
  release()
  await delay(60)
  assert.equal(task.status, TASK.cancelled)
  assert.equal(calls.followup.length, 0)
})

test('executeTask 抛错 → 任务进入 failed 终态，有 error 与 finishedAt', async (t) => {
  const harness = await startHarness(t, { policy: 'auto' })
  const { core, calls } = harness
  core.svc('sessionController').create = async () => { throw new Error('磁盘满了') }
  const room = makeRoom(core)
  await core.handleIncomingRoomMessage(room.id, remoteMessage(core, room, `@${SELF_NAME} 建会话`, { id: 'msg-fail' }))
  const task = onlyTask(core)
  await waitFor(() => task.status === TASK.failed, { label: 'failed terminal' })
  assert.equal(task.error.code, 'task/execute-failed')
  assert.match(task.error.message, /磁盘满了/)
  assert.equal(typeof task.finishedAt, 'number')
  assert.equal(calls.followup.length, 0)
})

test('createPluribusMessage 保留 source.taskId', async () => {
  const { core, calls } = await runningTaskWithHook()
  const message = calls.followup[0].message
  assert.ok(message.source.taskId, 'source.taskId must be present')
  assert.equal(message.source.taskId, Object.values(core.state.tasks)[0].id)
})

async function runningTaskWithHook() {
  // Reuse a lightweight harness; startHarness needs a test context for cleanup,
  // so this helper simply mirrors makeHarness without t.after.
  const harness = makeHarness({ policy: 'auto' })
  await harness.core.start()
  const room = makeRoom(harness.core)
  await harness.core.handleIncomingRoomMessage(room.id, remoteMessage(harness.core, room, `@${SELF_NAME} 检查 taskId`, { id: 'msg-taskid' }))
  await waitFor(() => harness.calls.followup.length === 1, { label: 'followup for taskId' })
  return harness
}


// ---------------------------------------------------------------------------
// 幂等 & 任务超时（lead 新增）
// ---------------------------------------------------------------------------

test('addRoomMessage 用 clientMsgId 幂等：重复发送返回同一条，seq 不增加', async (t) => {
  const { core } = await startHarness(t, { policy: 'confirm' })
  const room = makeRoom(core)
  const first = core.addRoomMessage(room.id, {
    clientMsgId: 'c-1', text: '只发一次', sender: { deviceId: core.deviceId, name: SELF_NAME, kind: 'human' },
  }, { fanout: false })
  const second = core.addRoomMessage(room.id, {
    clientMsgId: 'c-1', text: '只发一次', sender: { deviceId: core.deviceId, name: SELF_NAME, kind: 'human' },
  }, { fanout: false })
  assert.equal(first.seq, 1)
  assert.equal(second.seq, 1)
  assert.equal(core.roomMessages(room.id).length, 1)
})

test('handleIncomingRoomMessage 按 clientMsgId 去重掉重发帧', async (t) => {
  const { core } = await startHarness(t, { policy: 'confirm' })
  const room = makeRoom(core)
  const message = remoteMessage(core, room, '重发帧', { id: 'dup-1', seq: 1 })
  message.clientMsgId = 'client-dup'
  await core.handleIncomingRoomMessage(room.id, message)
  const again = { ...message, id: 'dup-2' }
  await core.handleIncomingRoomMessage(room.id, again)
  assert.equal(core.roomMessages(room.id).length, 1)
})

test('sweepTaskTimeouts：等待确认超时 → failed(timeout)，运行中超时 → failed 并 cancel agent', async (t) => {
  const { core, calls } = await startHarness(t, { policy: 'confirm' })
  const room = makeRoom(core)
  await core.handleIncomingRoomMessage(room.id, remoteMessage(core, room, `@${SELF_NAME} 等确认`, { id: 'msg-timeout1' }))
  const t1 = onlyTask(core)
  t1.createdAt = 1
  core.sweepTaskTimeouts()
  assert.equal(t1.status, TASK.failed)
  assert.equal(t1.error.code, 'task/timeout')

  // running 超时：再来一条对端点名的消息
  await core.handleIncomingRoomMessage(room.id, remoteMessage(core, room, `@${SELF_NAME} 运行超时`, { id: 'msg-timeout2', seq: 2 }))
  const tasks = Object.values(core.state.tasks)
  const t2 = tasks.find(x => x.id !== t1.id)
  assert.ok(t2)
  core.confirmTask(t2.id)
  await waitFor(() => t2.status === TASK.running && calls.followup.length === 1, { label: 'running for timeout' })
  t2.startedAt = 1
  core.sweepTaskTimeouts()
  assert.equal(t2.status, TASK.failed)
  assert.equal(t2.error.code, 'task/timeout')
  assert.equal(calls.cancel.length, 1)
  assert.equal(core.inbound.has(t2.id), false)
})
