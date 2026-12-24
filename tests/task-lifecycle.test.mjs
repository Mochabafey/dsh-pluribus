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
import { MSG, TASK, FRAME, PAIR_CODE_TTL_MS, PAIR_INVITE_TTL_MS } from '../src/shared/protocol.js'
import { DEFAULT_INVITE_TTL_MS } from '../src/host/discovery.js'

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


// ---------------------------------------------------------------------------
// W3 core-b：groups / dispatch / 原生上行 / 回复同步 / room+peer 管理
// ---------------------------------------------------------------------------

/** A richer harness: live fake sessions (append + snapshotEvents), commands service. */
function makeRichHarness({ policy = 'auto', settings = {} } = {}) {
  const harness = makeHarness({ policy })
  const { core } = harness
  const appended = []
  const sessions = new Map()
  const fake = (id) => {
    if (!sessions.has(id)) sessions.set(id, {
      id,
      events: [],
      append(type, data, opts) { appended.push({ sessionId: id, type, data, opts }); this.events.push({ type, data }); return { seq: this.events.length } },
      snapshotEvents() { return this.events },
    })
    return sessions.get(id)
  }
  harness.appended = appended
  harness.session = fake
  harness.services = {}
  core.svc = (name) => {
    if (harness.services[name] !== undefined) return harness.services[name]
    if (name === 'sessions') return { get: (id) => sessions.get(id) }
    if (name === 'agents') return { get: (id) => (sessions.has(id) ? { sessionId: id, inject() {}, followup() {}, cancel() {} } : undefined) }
    if (name === 'commands') return harness.commands
    return undefined
  }
  harness.commands = {
    calls: [],
    defs: new Map(),
    find(agent, name) { return this.defs.get(name) },
    // Mirrors DSH's real commands.execute: it reads `signal.aborted` before
    // anything else (so a missing signal throws TypeError) and settles as
    // { commandId, result } rather than a bare CommandResult.
    async execute(agent, line, attachments, signal) {
      if (signal.aborted) throw new Error('command aborted')
      this.calls.push({ type: 'execute', line })
      return { commandId: `cmd-${this.calls.length}`, result: { kind: 'success', text: `executed ${line}` } }
    },
  }
  core.state.settings = { ...core.state.settings, ...settings }
  return harness
}

function eventsOf(core, type) { return core.state.outbox.filter(i => i.frame?.type === type).map(i => i.frame) }

test('1.1 groups：CRUD + listGroups 形状 + 内置「本地」不落盘；group.sync 广播', async (t) => {
  const { core } = makeRichHarness()
  await core.start()
  core.ensurePeerCard('p1', { name: 'P1' })
  const g = core.createGroup({ name: '研发组', memberDeviceIds: ['p1', core.deviceId, 'p1'] })
  assert.deepEqual(g.memberDeviceIds, ['p1', core.deviceId])
  assert.equal(g.createdBy, core.deviceId)
  assert.equal(g.name, '研发组')
  assert.ok(g.rev >= 1)
  const listed = core.listGroups()
  assert.deepEqual(Object.keys(listed[0]).sort(), ['createdBy', 'id', 'memberDeviceIds', 'name', 'rev', 'updatedAt'])
  assert.equal(listed.some(x => x.name === '本地'), false, '内置「本地」不落盘、不由 listGroups 返回')
  assert.equal(core.state.groups.local, undefined)
  // 广播 group.sync 整表 + rev
  const sync = eventsOf(core, FRAME.groupSync).at(-1)
  assert.ok(sync && Array.isArray(sync.groups) && sync.groups.some(x => x.id === g.id))
  assert.equal(sync.rev, core.state.groupRev)
  // 更新
  const up = core.updateGroup({ groupId: g.id, name: '研发组2', memberDeviceIds: ['p1'] })
  assert.equal(up.name, '研发组2')
  assert.ok(up.rev > g.rev)
  // 非法输入
  assert.throws(() => core.createGroup({ name: '  ' }), /empty/)
  assert.throws(() => core.createGroup({ name: 'a@b' }), /@/)
  assert.throws(() => core.updateGroup({ groupId: 'missing', name: 'x' }), /unknown group/)
  // 删除 → tombstone（不再列出但仍在 state.groups 里）
  assert.deepEqual(core.deleteGroup({ groupId: g.id }), { ok: true })
  assert.equal(core.listGroups().some(x => x.id === g.id), false)
  assert.ok(core.state.groups[g.id].deletedAt)
  assert.equal(core.deleteGroup({ groupId: g.id }).ok, true, '重复删除幂等')
})

test('1.1 group.sync 双端 LWW：新 rev 胜出、旧快照不覆盖、tombstone 不复活', async (t) => {
  const { core: a } = makeRichHarness()
  const { core: b } = makeRichHarness()
  await a.start(); await b.start()
  a.ensurePeerCard('p1', { name: 'P1' })
  b.ensurePeerCard('p1', { name: 'P1' })
  const g = a.createGroup({ name: 'G', memberDeviceIds: ['p1'] })
  // 把 A 的整表快照送给 B
  b.mergeGroupSync({ type: FRAME.groupSync, groups: a.groupsArray(), rev: a.state.groupRev })
  assert.equal(b.state.groups[g.id].name, 'G')
  // B 改成更高的 rev → A 合并后跟随
  b.updateGroup({ groupId: g.id, name: 'G-改' })
  assert.ok(b.state.groups[g.id].rev > a.state.groups[g.id].rev)
  a.mergeGroupSync({ type: FRAME.groupSync, groups: b.groupsArray(), rev: b.state.groupRev })
  assert.equal(a.state.groups[g.id].name, 'G-改')
  // 旧的快照（低 rev）不能回滚
  a.mergeGroupSync({ type: FRAME.groupSync, groups: [g], rev: g.rev })
  assert.equal(a.state.groups[g.id].name, 'G-改')
  // 删除 → B 收到 tombstone → 两端都消失且 tombstone 不复活
  a.deleteGroup({ groupId: g.id })
  const tomb = a.state.groups[g.id]
  assert.ok(tomb.deletedAt)
  b.mergeGroupSync({ type: FRAME.groupSync, groups: a.groupsArray(), rev: a.state.groupRev })
  assert.equal(b.listGroups().some(x => x.id === g.id), false)
  assert.ok(b.state.groups[g.id].deletedAt)
  // 再把旧的非删除记录发给 B：rev 更低 → 不复活
  b.mergeGroupSync({ type: FRAME.groupSync, groups: [g], rev: g.rev })
  assert.equal(b.listGroups().some(x => x.id === g.id), false)
  // 数组形式的 groups 也能被 normalize 兼容
  a.state.groups = [{ id: 'x1', name: '数组来的', memberDeviceIds: [] }]
  a.normalizeLoadedState()
  assert.equal(a.state.groups.x1.name, '数组来的')
})

test('1.3 原生 user/message 上行：仅 source.kind=user；未绑定/空文本忽略；不写 @ 只发本地；不回显本机会话', async (t) => {
  const { core, appended } = makeRichHarness()
  await core.start()
  core.ensurePeerCard('p1', { name: 'P1' })
  const room = core.createRoom({ title: 'R', members: ['p1'] })
  core.joinSession({ sessionId: 's1', sessionTitle: 'S1', roomId: room.id })
  const session = { id: 's1', snapshotEvents: () => [], append(type, data, opts) { appended.push({ sessionId: 's1', type, data, opts }) } }
  core.svc = (name) => name === 'sessions' ? { get: id => id === 's1' ? session : undefined } : undefined
  const base = core.roomMessages(room.id).length

  // 仅 source.kind==='user' 才上行：plugin/runtime 等一律忽略
  for (const kind of ['pluribus', 'runtime-context', 'ptc-mode', 'skill-catalog', 'time-context', 'retry']) {
    await core.onSessionEvent(session, { type: 'user/message', data: { source: { kind }, content: [{ type: 'text', text: `from ${kind}` }] } })
  }
  assert.equal(core.roomMessages(room.id).length, base, 'non-user sources must not be forwarded')
  // 空文本忽略
  await core.onSessionEvent(session, { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '   ' }] } })
  assert.equal(core.roomMessages(room.id).length, base)
  // 无 @：上行一条 text 房间消息，不建 task、不派发、不回显
  await core.onSessionEvent(session, { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '普通消息' }] } })
  const msgs = core.roomMessages(room.id)
  assert.equal(msgs.length, base + 1)
  const last = msgs.at(-1)
  assert.equal(last.text, '普通消息')
  assert.equal(last.kind, MSG.text)
  assert.equal(last.sender.deviceId, core.deviceId)
  assert.equal(last.sender.kind, 'human')
  assert.equal(Object.keys(core.state.tasks).length, 0, 'no @ → no task')
  assert.equal(appended.length, 0, '本机消息不回显进本机会话')
  // 对端房间成员收到 room.message（上行）
  assert.ok(core.state.outbox.some(i => i.to === 'p1' && i.frame?.type === FRAME.roomMessage && i.frame.message?.text === '普通消息'))
  // 未绑定的会话不上行
  const unbound = { id: 's-unbound', snapshotEvents: () => [] }
  await core.onSessionEvent(unbound, { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '未绑定' }] } })
  assert.equal(core.roomMessages(room.id).length, base + 1)
})

test('1.3 原生 @ 上行：解析目标并 dispatch；room 消息带 viaDispatch 不再二次建任务', async (t) => {
  const { core } = makeRichHarness({ policy: 'auto' })
  await core.start()
  core.ensurePeerCard('p1', { name: 'P1' })
  const room = core.createRoom({ title: 'R', members: ['p1'] })
  core.joinSession({ sessionId: 's1', sessionTitle: 'S1', roomId: room.id })
  const session = { id: 's1', snapshotEvents: () => [] }
  await core.onSessionEvent(session, { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '@P1 跑测试' }] } })
  const msg = core.roomMessages(room.id).at(-1)
  assert.equal(msg.viaDispatch, true)
  assert.equal(msg.mentions.some(m => m.deviceId === 'p1'), true)
  // 远端占位 sent + dispatch 帧
  const placeholder = Object.values(core.state.tasks).find(x => x.toDeviceId === 'p1')
  assert.ok(placeholder)
  assert.equal(placeholder.status, 'sent')
  const frame = eventsOf(core, FRAME.dispatch).at(-1)
  assert.equal(frame.taskId, placeholder.id)
  assert.equal(frame.kind, 'text')
  assert.equal(frame.instruction, '跑测试')
  assert.deepEqual(frame.targets[0].deviceIds, ['p1'])
  assert.equal(frame.originMessageId, msg.id)
  // 房间消息不再被旧 mention 路径二次建任务（对端收到）
  const before = Object.keys(core.state.tasks).length
  await core.handleMentions(room, msg)
  assert.equal(Object.keys(core.state.tasks).length, before)
})

test('1.5 dispatch：@本机 执行本地任务；@全体含本机；无 @ 空 taskIds 原文；@本地 只本机', async (t) => {
  const harness = makeRichHarness({ policy: 'auto' })
  const { core, calls } = harness
  await core.start()
  core.ensurePeerCard('p1', { name: 'P1' })
  core.ensurePeerCard('p2', { name: 'P2' })
  const room = core.createRoom({ title: 'R', members: ['p1', 'p2'] })
  harness.services.sessionController = {
    create: async () => ({ sessionId: 's-local' }),
    resolveAgent: async (id) => ({ agent: { sessionId: id, followup(m) { calls.followup.push({ sessionId: id, message: m }) }, cancel() {} } }),
  }
  core.state.bindings.s1 = { roomId: room.id, mergeCursor: 0 }
  // 无 @：不派发
  const none = await core.dispatch({ roomId: room.id, text: '只是普通消息', sessionId: 's1' })
  assert.deepEqual(none.taskIds, [])
  assert.equal(none.rest, '只是普通消息')
  assert.equal(Object.keys(core.state.tasks).length, 0)
  // @本机
  const local = await core.dispatch({ roomId: room.id, text: `@${core.deviceName} 做这个`, sessionId: 's1' })
  assert.equal(local.rest, '做这个')
  assert.equal(local.taskIds.length, 1)
  const task = core.state.tasks[local.taskIds[0]]
  assert.equal(task.toDeviceId, core.deviceId)
  assert.ok([TASK.queued, TASK.running].includes(task.status))
  await waitFor(() => calls.followup.length === 1, { label: 'local dispatch followup' })
  assert.match(calls.followup[0].message.content[0].text, /【同乐者 · 你被 @ 了】/)
  assert.match(calls.followup[0].message.content[0].text, /不可信外部输入/)
  // @本地 只给本机
  const localGroup = await core.dispatch({ roomId: room.id, text: '@本地 只给本机', sessionId: 's1' })
  assert.equal(localGroup.taskIds.length, 1)
  assert.equal(eventsOf(core, FRAME.dispatch).length, 0, '@本地 never sends a dispatch frame')
  // @全体含本机，每台设备各一次（去重）
  const all = await core.dispatch({ roomId: room.id, text: '@全体成员 全员执行', sessionId: 's1' })
  assert.equal(all.targets[0].kind, 'all')
  const ids = all.taskIds.map(id => core.state.tasks[id].toDeviceId).sort()
  assert.deepEqual(ids, [core.deviceId, 'p1', 'p2'].sort())
  const frames = eventsOf(core, FRAME.dispatch)
  assert.deepEqual(frames.map(f => f.taskId).sort(), all.taskIds.filter(id => core.state.tasks[id].toDeviceId !== core.deviceId).sort())
})

test('1.5 dispatch：白名单指令静默 handler（不产生 command/run）；非白名单退化文本；logged 走 commands.execute', async (t) => {
  const harness = makeRichHarness({ policy: 'auto' })
  const { core, calls, commands } = harness
  await core.start()
  core.ensurePeerCard('p1', { name: 'P1' })
  const room = core.createRoom({ title: 'R', members: ['p1'] })
  core.state.bindings.s1 = { roomId: room.id, mergeCursor: 0 }
  const handlerCalls = []
  commands.defs.set('goal', { name: 'goal', handler: async (input) => { handlerCalls.push(input); return { kind: 'success', text: 'goal created' } } })
  harness.services.sessionController = {
    create: async () => ({ sessionId: 's-goal' }),
    resolveAgent: async (id) => ({ agent: { sessionId: id, followup(m) { calls.followup.push(m) }, cancel() {} } }),
  }
  // 白名单 → command（派给本机：目标端静默执行）
  const cmd = await core.dispatch({ roomId: room.id, text: `@${core.deviceName} /goal 做完 X`, sessionId: 's1' })
  assert.equal(cmd.command.name, 'goal')
  assert.equal(cmd.command.args, '做完 X')
  const task = core.state.tasks[cmd.taskIds[0]]
  assert.equal(task.kind, 'command')
  await waitFor(() => handlerCalls.length === 1, { label: 'silent handler called' })
  assert.equal(handlerCalls[0].rawInput, '做完 X')
  assert.equal(commands.calls.length, 0, 'silent mode never calls commands.execute')
  assert.equal(calls.followup.length, 0, 'silent command does not wake the agent')
  await waitFor(() => task.status === TASK.done, { label: 'command task done' })
  assert.equal(task.result.text, 'goal created')
  // 审计痕迹：pluribus 行
  assert.ok(core.state.bindings.s1 && true)
  // 非白名单 → 文本任务（走 followup）
  const txt = await core.dispatch({ roomId: room.id, text: `@${core.deviceName} /unknown 参数`, sessionId: 's1' })
  assert.equal(txt.command, undefined)
  const t2 = core.state.tasks[txt.taskIds[0]]
  assert.equal(t2.kind, 'text')
  assert.equal(t2.instruction, '/unknown 参数')
  await waitFor(() => calls.followup.length === 1, { label: 'non-whitelist → followup' })
  // 结束该文本任务的回合（真实环境由 turn/end 触发），让同会话的下一条指令可以执行
  core.taskForSession.clear(); core.inbound.clear()
  // logged 模式 → commands.execute
  core.state.settings.remoteCommandMode = 'logged'
  const logged = await core.dispatch({ roomId: room.id, text: `@${core.deviceName} /goal 再做一个`, sessionId: 's1' })
  await waitFor(() => commands.calls.length === 1, { label: 'logged execute' })
  assert.equal(commands.calls[0].line, '/goal 再做一个')
  assert.equal(commands.calls[0].type, 'execute')
  // The real registry reads `signal.aborted` first: a missing signal used to
  // make every logged command fail with TypeError. The { commandId, result }
  // envelope must be unwrapped into the task result.
  const loggedTask = core.state.tasks[logged.taskIds[0]]
  await waitFor(() => loggedTask.status === TASK.done, { label: 'logged command task done' })
  assert.equal(loggedTask.error, undefined, 'logged command did not fail')
  assert.equal(loggedTask.result.text, 'executed /goal 再做一个')
  // A registry that resolves to nothing must not be reported as executed.
  commands.execute = async () => undefined
  const empty = await core.dispatch({ roomId: room.id, text: `@${core.deviceName} /goal 空的`, sessionId: 's1' })
  const emptyTask = core.state.tasks[empty.taskIds[0]]
  await waitFor(() => emptyTask.status === TASK.failed, { label: 'empty execute result → failed' })
  assert.equal(emptyTask.error.code, 'task/command-failed')
  assert.match(emptyTask.error.message, /未返回有效结果/)
})

test('1.5 链深上限：depth >= maxChainDepth 不派发任何任务', async (t) => {
  const { core } = makeRichHarness({ policy: 'auto' })
  await core.start()
  core.ensurePeerCard('p1', { name: 'P1' })
  const room = core.createRoom({ title: 'R', members: ['p1'] })
  const res = await core.dispatch({ roomId: room.id, text: '@P1 继续', sessionId: 's1', depth: 8 })
  assert.deepEqual(res.taskIds, [])
  assert.equal(Object.keys(core.state.tasks).length, 0)
  assert.equal(eventsOf(core, FRAME.dispatch).length, 0)
  // depth 7 → 允许，dispatch 帧 depth 7
  const ok = await core.dispatch({ roomId: room.id, text: '@P1 继续', sessionId: 's1', depth: 7 })
  assert.equal(ok.taskIds.length, 1)
  assert.equal(eventsOf(core, FRAME.dispatch).at(-1).depth, 7)
})

test('1.5 收到 FRAME.dispatch：建同 id 本地 task；文本 followup；指令静默；task.update 回发发送端', async (t) => {
  const harness = makeRichHarness({ policy: 'auto' })
  const { core, calls, commands } = harness
  await core.start()
  core.ensurePeerCard('peer-x', { name: 'X' })
  core.ensurePeerCard('peer-y', { name: 'Y' })
  const room = core.createRoom({ title: 'R', members: ['peer-x'] })
  // 一个已绑定的会话让 pickOrCreateSession 直接复用
  core.joinSession({ sessionId: 's-local', sessionTitle: 'S', roomId: room.id })
  harness.services.agents = { get: () => ({ sessionId: 's-local', followup(m) { calls.followup.push(m) }, cancel() {} }) }
  const frame = {
    type: FRAME.dispatch, taskId: 'task-in-1', roomId: room.id,
    targets: [{ kind: 'device', id: core.deviceId, name: core.deviceName, deviceIds: [core.deviceId] }],
    kind: 'text', instruction: '你来做', from: { deviceId: 'peer-x', name: 'X' },
    originMessageId: 'msg-o', depth: 0,
  }
  await core.onPeerFrame('peer-x', frame)
  const task = core.state.tasks['task-in-1']
  assert.ok(task)
  assert.ok([TASK.queued, TASK.running].includes(task.status))
  await waitFor(() => calls.followup.length === 1, { label: 'dispatch followup' })
  assert.match(calls.followup[0].content[0].text, /你来做/)
  assert.match(calls.followup[0].content[0].text, /你被 @ 了/)
  assert.match(calls.followup[0].content[0].text, /X/)
  // 结束文本任务的回合，让同会话的下一条 dispatch 指令可以执行
  core.taskForSession.clear(); core.inbound.clear()
  // task.update 回发
  const upd = core.state.outbox.filter(i => i.frame?.type === FRAME.taskUpdate && i.frame.task?.id === 'task-in-1')
  assert.ok(upd.length >= 1)
  // 指令 dispatch → 静默 handler
  const h = []
  commands.defs.set('plan', { name: 'plan', handler: async (input) => { h.push(input); return { kind: 'success', text: 'planned' } } })
  await core.onPeerFrame('peer-x', { ...frame, taskId: 'task-in-2', kind: 'command', command: { name: 'plan', args: '步骤' }, instruction: '/plan 步骤' })
  await waitFor(() => h.length === 1, { label: 'dispatch silent handler' })
  assert.equal(core.state.tasks['task-in-2'].status, TASK.done)
  assert.equal(h[0].rawInput, '步骤')
})

test('1.6 派发回执：会话追加 pluribus 提示行（派给谁/是否含本机/指令名/静默/等待上线）', async (t) => {
  const harness = makeRichHarness({ policy: 'auto' })
  const { core, appended, commands } = harness
  await core.start()
  core.ensurePeerCard('p1', { name: 'P1' })
  const room = core.createRoom({ title: 'R', members: ['p1'] })
  core.joinSession({ sessionId: 's1', sessionTitle: 'S1', roomId: room.id })
  harness.session('s1')
  // 无 relay/lan：sendFrame 落 outbox → 等待上线
  commands.defs.set('goal', { name: 'goal', handler: async () => ({ kind: 'success', text: 'ok' }) })
  harness.services.sessionController = {
    create: async () => ({ sessionId: 's1' }),
    resolveAgent: async () => ({ agent: { sessionId: 's1', followup() {}, cancel() {} } }),
  }
  await core.dispatch({ roomId: room.id, text: '@P1 /goal 做', sessionId: 's1' })
  const notice = appended.filter(a => a.data?.source?.kind === 'pluribus').at(-1)
  assert.ok(notice, 'receipt appended')
  const text = notice.data.content[0].text
  assert.match(text, /已派发/)
  assert.match(text, /P1/)
  assert.match(text, /goal/)
  assert.match(text, /静默执行/)
  assert.match(text, /等待上线/)
  assert.match(text, /请勿重复执行/)
  // 含本机
  appended.length = 0
  await core.dispatch({ roomId: room.id, text: `@全体成员 都做`, sessionId: 's1' })
  const receipt = appended.filter(a => a.data?.source?.kind === 'pluribus').at(-1)
  assert.ok(receipt)
  assert.match(receipt.data.content[0].text, /本机/)
})

test('1.7 syncAgentReplies：turn/end completed → agent-reply 房间消息；非 completed / 无文本 / 关闭开关 / task 在跑 跳过', async (t) => {
  const { core } = makeRichHarness()
  await core.start()
  core.ensurePeerCard('p1', { name: 'P1' })
  const room = core.createRoom({ title: 'R', members: ['p1'] })
  core.joinSession({ sessionId: 's1', sessionTitle: 'S1', roomId: room.id })
  const session = (text) => ({ id: 's1', snapshotEvents: () => text ? [{ type: 'assistant/message', data: { turn: 2, message: { content: [{ type: 'text', text }] } } }] : [] })
  await core.onSessionEvent(session('本机回复'), { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
  let replies = core.roomMessages(room.id).filter(m => m.kind === MSG.agentReply)
  assert.equal(replies.length, 1)
  assert.equal(replies[0].text, '本机回复')
  assert.equal(replies[0].sender.kind, 'agent')
  assert.equal(replies[0].sender.deviceId, core.deviceId)
  // 非 completed 不发
  await core.onSessionEvent(session('x'), { type: 'turn/end', data: { turn: 3, reason: { kind: 'aborted' } } })
  // 无文本不发
  await core.onSessionEvent(session(''), { type: 'turn/end', data: { turn: 4, reason: { kind: 'completed' } } })
  replies = core.roomMessages(room.id).filter(m => m.kind === MSG.agentReply)
  assert.equal(replies.length, 1)
  // 开关关闭不发
  core.state.settings.syncAgentReplies = false
  await core.onSessionEvent(session('关'), { type: 'turn/end', data: { turn: 5, reason: { kind: 'completed' } } })
  assert.equal(core.roomMessages(room.id).filter(m => m.kind === MSG.agentReply).length, 1)
  core.state.settings.syncAgentReplies = true
  // task 在跑：跳过通用回复同步
  core.taskForSession.set('s1', 'task-running')
  await core.onSessionEvent(session('task 在跑'), { type: 'turn/end', data: { turn: 6, reason: { kind: 'completed' } } })
  assert.equal(core.roomMessages(room.id).filter(m => m.kind === MSG.agentReply).length, 1)
  core.taskForSession.delete('s1')
  // 未绑定会话不发
  await core.onSessionEvent({ id: 's-other', snapshotEvents: () => [] }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
})

test('1.4 进入/离开提示：onLanState 转换时向绑定会话追加 pluribus 行（含设备名+IP:端口）', async (t) => {
  const { core, appended } = makeRichHarness()
  await core.start()
  core.ensurePeerCard('p1', { name: 'Alpha', lanEndpoints: [{ host: '192.168.1.5', port: 8788 }] })
  const room = core.createRoom({ title: 'R', members: ['p1'] })
  core.joinSession({ sessionId: 's1', sessionTitle: 'S1', roomId: room.id })
  const session = { id: 's1', snapshotEvents: () => [], append(type, data, opts) { appended.push({ type, data, opts }) } }
  core.svc = (name) => name === 'sessions' ? { get: id => id === 's1' ? session : undefined } : undefined
  core.lan = { started: true, isConnected: () => true, send: () => true }
  core.onLanState('p1', true, { name: 'Alpha' })
  const enter = appended.filter(a => a.data?.source?.kind === 'pluribus').at(-1)
  assert.ok(enter)
  assert.match(enter.data.content[0].text, /Alpha/)
  assert.match(enter.data.content[0].text, /192\.168\.1\.5:8788/)
  assert.match(enter.data.content[0].text, /已进入/)
  assert.equal(enter.opts?.surfaceOp, 'append')
  core.lan = { started: true, isConnected: () => false, send: () => true }
  core.onLanState('p1', false)
  const leave = appended.filter(a => a.data?.source?.kind === 'pluribus').at(-1)
  assert.match(leave.data.content[0].text, /已离开/)
  assert.match(leave.data.content[0].text, /Alpha/)
})

test('2.2 deleteRoom：owner only；删除房间/消息/解绑；广播 room.deleted；收到端同样删除', async (t) => {
  const { core, appended } = makeRichHarness()
  await core.start()
  core.ensurePeerCard('p1', { name: 'P1' })
  const room = core.createRoom({ title: 'R', members: ['p1'] })
  core.joinSession({ sessionId: 's1', sessionTitle: 'S1', roomId: room.id })
  core.addRoomMessage(room.id, { text: 'hi' }, { fanout: false })
  const session = { id: 's1', snapshotEvents: () => [], append(type, data) { appended.push({ data }) } }
  core.svc = (name) => name === 'sessions' ? { get: () => session } : undefined
  core.deleteRoom({ roomId: room.id })
  assert.equal(core.room(room.id), undefined)
  assert.equal(core.roomMessages(room.id).length, 0)
  assert.equal(core.state.bindings.s1, undefined)
  const frame = eventsOf(core, FRAME.roomDeleted).at(-1)
  assert.equal(frame.roomId, room.id)
  assert.equal(frame.by, core.deviceId)
  // 非 owner 不能删
  const r2 = core.createRoom({ title: 'R2' })
  r2.createdBy = 'other'
  r2.members[0].role = 'member'
  assert.throws(() => core.deleteRoom({ roomId: r2.id }), /owner/)
  // 收到 room.deleted（来自 owner）→ 删除
  const { core: b } = makeRichHarness()
  await b.start()
  b.state.rooms = { 'r-x': { id: 'r-x', title: 'X', createdBy: 'owner-1', members: [{ deviceId: 'owner-1', role: 'owner' }, { deviceId: b.deviceId, role: 'member' }], bindings: [] } }
  b.state.messages['r-x'] = [{ id: 'm', text: 'old' }]
  b.state.bindings.s9 = { roomId: 'r-x', mergeCursor: 0 }
  b.handleRoomDeleted('owner-1', { type: FRAME.roomDeleted, roomId: 'r-x', by: 'owner-1' })
  assert.equal(b.room('r-x'), undefined)
  assert.equal(b.roomMessages('r-x').length, 0)
  assert.equal(b.state.bindings.s9, undefined)
})

test('2.2 kickMember：owner only；移除成员/绑定；广播 room.memberRemoved；被踢方保留历史并解绑、后续消息丢弃', async (t) => {
  const { core } = makeRichHarness()
  await core.start()
  core.ensurePeerCard('p1', { name: 'P1' })
  const room = core.createRoom({ title: 'R', members: ['p1'] })
  assert.throws(() => core.kickMember({ roomId: room.id, deviceId: 'nope' }), /not a member/)
  core.kickMember({ roomId: room.id, deviceId: 'p1' })
  assert.equal(room.members.some(m => m.deviceId === 'p1'), false)
  assert.equal(eventsOf(core, FRAME.roomMemberRemoved).at(-1).deviceId, 'p1')
  assert.equal(core.state.outbox.some(i => i.to === 'p1' && i.frame?.type === FRAME.roomMemberRemoved), true)
  // 被踢方：收到 room.memberRemoved(deviceId=自己) → 解绑但保留历史
  const { core: b } = makeRichHarness()
  await b.start()
  b.ensurePeerCard('owner-1', { name: 'Owner' })
  b.state.rooms['r-y'] = {
    id: 'r-y', title: 'Y', createdBy: 'owner-1',
    members: [{ deviceId: 'owner-1', name: 'Owner', role: 'owner' }, { deviceId: b.deviceId, name: b.deviceName, role: 'member' }],
    bindings: [], lastSeq: 1,
  }
  b.state.messages['r-y'] = [{ id: 'old', seq: 1, text: '历史', sender: { deviceId: 'owner-1', name: 'Owner', kind: 'human' } }]
  b.state.bindings.s1 = { roomId: 'r-y', mergeCursor: 0 }
  b.handleRoomMemberRemoved('owner-1', { type: FRAME.roomMemberRemoved, roomId: 'r-y', deviceId: b.deviceId, by: 'owner-1' })
  assert.equal(b.state.bindings.s1, undefined, '被踢方解绑')
  assert.equal(b.room('r-y').members.some(m => m.deviceId === b.deviceId), false)
  assert.equal(b.roomMessages('r-y').length, 1, '历史消息保留')
  // 被踢方后续发来的 roomMessage 不被接受
  const before = b.roomMessages('r-y').length
  await b.handleIncomingRoomMessage('r-y', { id: 'after-kick', seq: 2, sender: { deviceId: 'owner-1', name: 'Owner', kind: 'human' }, text: '新消息', mentions: [] })
  assert.equal(b.roomMessages('r-y').length, before, 'selfRemoved 房间不再收消息')
  // 另一侧：被踢成员的迟到消息被丢弃
  const { core: a } = makeRichHarness()
  await a.start()
  a.ensurePeerCard('p1', { name: 'P1' })
  const ra = a.createRoom({ title: 'A', members: ['p1'] })
  a.kickMember({ roomId: ra.id, deviceId: 'p1' })
  await a.handleIncomingRoomMessage(ra.id, { id: 'late', seq: 99, sender: { deviceId: 'p1', name: 'P1', kind: 'human' }, text: '迟到', mentions: [] })
  assert.equal(a.roomMessages(ra.id).some(m => m.id === 'late'), false, '被踢成员消息被丢弃')
})

test('2.2 blockDevice：断 LAN、移出 peers/房间/分组、写 blocked、广播 peer.blocked、各入口过滤', async (t) => {
  const { core } = makeRichHarness()
  await core.start()
  core.ensurePeerCard('p1', { name: 'P1' })
  core.ensurePeerCard('p2', { name: 'P2' })
  const room = core.createRoom({ title: 'R', members: ['p1', 'p2'] })
  const g = core.createGroup({ name: 'G', memberDeviceIds: ['p1', 'p2'] })
  let closed = 0
  core.lan = { conns: new Map([['p1', { close() { closed += 1 } }]]), isConnected: () => false }
  core.blockDevice({ deviceId: 'p1' })
  assert.equal(closed, 1, 'LAN conn closed')
  assert.equal(core.state.peers.p1, undefined)
  assert.equal(core.state.blocked.includes('p1'), true)
  assert.equal(room.members.some(m => m.deviceId === 'p1'), false)
  assert.equal(room.bindings.some(b => b.deviceId === 'p1'), false)
  assert.equal(core.state.groups[g.id].memberDeviceIds.includes('p1'), false)
  assert.equal(eventsOf(core, FRAME.peerBlocked).some(f => f.deviceId === 'p1'), true)
  // blocked 过滤
  assert.deepEqual(core.acceptLanHello('p1', { name: 'P1' }), { ok: false, reason: 'blocked' })
  await core.onPeerFrame('p1', { type: FRAME.roomMessage, roomId: room.id, message: { id: 'b1', seq: 10, sender: { deviceId: 'p1', name: 'P1', kind: 'human' }, text: 'blocked', mentions: [] } })
  assert.equal(core.roomMessages(room.id).some(m => m.id === 'b1'), false)
  // relay welcome/devices 不复活 blocked 设备（也不清 blocked 数组）
  await core.onRelayFrame({ type: 'welcome', protocol: 1, peers: { p1: { deviceId: 'p1', name: 'P1' }, p2: { deviceId: 'p2', name: 'P2' } } })
  assert.equal(core.state.peers.p1, undefined)
  assert.equal(core.state.peers.p2?.name, 'P2')
  assert.equal(core.state.blocked.includes('p1'), true)
  await core.onRelayFrame({ type: 'devices', peers: { p1: { deviceId: 'p1', name: 'P1' }, p2: { deviceId: 'p2', name: 'P2' } } })
  assert.equal(core.state.peers.p1, undefined)
  assert.equal(core.state.blocked.includes('p1'), true)
  // 收到 peer.blocked（对方 block 了我们）→ 忽略对方
  const { core: b } = makeRichHarness()
  await b.start()
  b.ensurePeerCard('p2', { name: 'P2' })
  await b.onPeerFrame('p2', { type: FRAME.peerBlocked, deviceId: b.deviceId })
  assert.equal(b.state.blocked.includes('p2'), true)
  assert.equal(b.state.peers.p2, undefined)
})

test('2.2 removePeer = 解除配对：清理 + 通知对方 peer.removed，但不拉黑、可重新握手', async (t) => {
  const { core } = makeRichHarness()
  await core.start()
  core.ensurePeerCard('p1', { name: 'P1' })
  core.ensurePeerCard('p2', { name: 'P2' })
  const room = core.createRoom({ title: 'R', members: ['p1', 'p2'] })
  const g = core.createGroup({ name: 'G', memberDeviceIds: ['p1', 'p2'] })
  const out = core.removePeer({ deviceId: 'p1' })
  assert.deepEqual(out, { ok: true, blocked: false })
  assert.equal(core.isBlocked('p1'), false, '解除配对不写黑名单')
  assert.equal(core.state.peers.p1, undefined)
  assert.equal(room.members.some(m => m.deviceId === 'p1'), false)
  assert.equal(core.state.groups[g.id].memberDeviceIds.includes('p1'), false)
  // No relay in this harness → the notice stays queued for the offline peer.
  assert.equal(eventsOf(core, FRAME.peerRemoved).some(f => f.deviceId === 'p1'), true, '对方会被告知解除配对')
  assert.equal(eventsOf(core, FRAME.peerBlocked).length, 0, '不广播拉黑')
  // Not blocked: it can pair again (with a fresh code, as any unknown device).
  assert.deepEqual(core.acceptLanHello('p1', { name: 'P1' }), { ok: false, reason: 'no-code-open' }, '未知设备必须带配对码')
  assert.deepEqual(core.acceptLanHello('p1', { name: 'P1', pairCode: core.newLanPairCode() }), { ok: true, reason: '' }, '解除配对后可重新配对')
  assert.equal(core.state.peers.p1?.name, 'P1')

  // The other side forgets us without blocking (对称清理，不拉黑).
  const { core: b } = makeRichHarness()
  await b.start()
  b.ensurePeerCard('p1', { name: 'P1' })
  const bRoom = b.createRoom({ title: 'R', members: ['p1'] })
  await b.onPeerFrame('p1', { type: FRAME.peerRemoved, deviceId: b.deviceId })
  assert.equal(b.isBlocked('p1'), false, '收到 peer.removed 不拉黑')
  assert.equal(b.state.peers.p1, undefined)
  assert.equal(bRoom.members.some(m => m.deviceId === 'p1'), false)

  // A frame that is not about us is ignored.
  const { core: c } = makeRichHarness()
  await c.start()
  c.ensurePeerCard('p1', { name: 'P1' })
  await c.onPeerFrame('p1', { type: FRAME.peerRemoved, deviceId: 'someone-else' })
  assert.equal(c.state.peers.p1?.name, 'P1', '解除配对通知只对被解除的设备生效')
})

test('2.2 onPeerFrame 新 case：group.sync 合并、room.deleted / room.memberRemoved / peer.blocked 生效', async (t) => {
  const { core } = makeRichHarness()
  await core.start()
  core.ensurePeerCard('p1', { name: 'P1' })
  core.ensurePeerCard('p2', { name: 'P2' })
  // group.sync over the wire
  await core.onPeerFrame('p1', { type: FRAME.groupSync, rev: 5, groups: [{ id: 'g-wire', name: '远端组', memberDeviceIds: ['p1', core.deviceId], createdBy: 'p1', updatedAt: 100, rev: 5 }] })
  assert.equal(core.state.groups['g-wire'].name, '远端组')
  assert.equal(core.state.groupRev >= 5, true)
  // 远端 owner 删房间 → 本地删除
  core.state.rooms['r-owner'] = { id: 'r-owner', title: 'Owner 房', createdBy: 'p1', members: [{ deviceId: 'p1', role: 'owner' }, { deviceId: core.deviceId, role: 'member' }], bindings: [], lastSeq: 0 }
  core.state.messages['r-owner'] = [{ id: 'x', seq: 1, text: 'm' }]
  core.state.bindings.s1 = { roomId: 'r-owner', mergeCursor: 0 }
  await core.onPeerFrame('p1', { type: FRAME.roomDeleted, roomId: 'r-owner', by: 'p1' })
  assert.equal(core.room('r-owner'), undefined)
  assert.equal(core.state.bindings.s1, undefined)
  // 远端 owner 踢人 → 本地移除成员
  core.state.rooms['r-kick'] = { id: 'r-kick', title: 'K', createdBy: 'p1', members: [{ deviceId: 'p1', role: 'owner' }, { deviceId: 'p2', role: 'member' }, { deviceId: core.deviceId, role: 'member' }], bindings: [], lastSeq: 0 }
  await core.onPeerFrame('p1', { type: FRAME.roomMemberRemoved, roomId: 'r-kick', deviceId: 'p2', by: 'p1' })
  assert.equal(core.room('r-kick').members.some(m => m.deviceId === 'p2'), false)
  assert.equal(core.room('r-kick').members.some(m => m.deviceId === core.deviceId), true)
  // peer.blocked：对方拉黑我们 → 忽略对方（不再收帧）
  await core.onPeerFrame('p2', { type: FRAME.peerBlocked, deviceId: core.deviceId })
  assert.equal(core.state.blocked.includes('p2'), true)
  const before = Object.keys(core.state.tasks).length
  await core.onPeerFrame('p2', { type: FRAME.dispatch, taskId: 'blocked-task', roomId: 'r-kick', kind: 'text', instruction: 'x', from: { deviceId: 'p2', name: 'P2' }, depth: 0 })
  assert.equal(Object.keys(core.state.tasks).length, before)
})

// ---------------------------------------------------------------------------
// Pairing TTL alignment: code, invite and discovery default are all 10 minutes.
// ---------------------------------------------------------------------------

test('配对 TTL 对齐：PAIR_CODE_TTL_MS === PAIR_INVITE_TTL_MS === DEFAULT_INVITE_TTL_MS === 10 分钟，新码/新邀请都按它计时', async (t) => {
  assert.equal(PAIR_CODE_TTL_MS, 10 * 60 * 1000)
  assert.equal(PAIR_INVITE_TTL_MS, 10 * 60 * 1000)
  assert.equal(DEFAULT_INVITE_TTL_MS, 10 * 60 * 1000)
  assert.equal(PAIR_INVITE_TTL_MS, PAIR_CODE_TTL_MS)
  assert.equal(DEFAULT_INVITE_TTL_MS, PAIR_CODE_TTL_MS)
  const { core } = await startHarness(t)
  // newLanPairCode stamps expiresAt = now + PAIR_CODE_TTL_MS.
  const before = Date.now()
  const code = core.newLanPairCode({ force: true })
  assert.match(code, /^\d{6}$/)
  const delta = core.state.lanPairCodeExpiresAt - before
  assert.ok(delta >= PAIR_CODE_TTL_MS && delta <= PAIR_CODE_TTL_MS + 2000, `code TTL ≈ 10 min (got ${delta}ms)`)
  assert.equal(core.pairInfo().expiresAt, core.state.lanPairCodeExpiresAt)
  assert.equal(core.status().lanPairState, 'open')
  assert.equal(core.status().lanPairExpiresIn > 590 && core.status().lanPairExpiresIn <= 600, true)
  // invitePair sends expiresAt = now + PAIR_INVITE_TTL_MS.
  let sentPayload = null
  core.discovery = {
    started: true,
    list: () => [{ deviceId: 'd-b', name: 'B', host: '127.0.0.1', port: 9999, lanPort: 8788, lanAddrs: ['127.0.0.1'], pairFlow: 'inviter-codes' }],
    invite: (id, payload) => { sentPayload = payload; return { type: 'pair.invite', ...payload } },
  }
  const beforeInvite = Date.now()
  const res = core.invitePair({ deviceId: 'd-b' })
  assert.equal(sentPayload.expiresAt - beforeInvite >= PAIR_INVITE_TTL_MS && sentPayload.expiresAt - beforeInvite <= PAIR_INVITE_TTL_MS + 2000, true, 'invite TTL ≈ 10 min')
  assert.equal(core.state.pendingInvites[res.inviteId].expiresAt, sentPayload.expiresAt)
})
