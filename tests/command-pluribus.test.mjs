/**
 * W4 surface-b — `/pluribus` slash command (v3 §5 1.11).
 *
 * The fake ctx carries a `commands` service (ctx.inject(['commands']) form, which
 * is what index.js uses when the host offers it). Assertions:
 *  - registration shape: name / description / input.hint / handler
 *  - join (default room by title and by id) / leave / say / pair / status /
 *    group add|rm|list / unknown subcommand
 *  - NO model message: the fake agent records followup/inject calls and every
 *    handler returns a plain {kind:'success'|'error', text} result
 *  - the plugin still loads when the commands service is missing (optional dep)
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { apply } from '../index.js'
import { MSG } from '../src/shared/protocol.js'

async function waitFor(fn, { timeoutMs = 3000, intervalMs = 5, label = 'condition' } = {}) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await fn()) return true
    await delay(intervalMs)
  }
  throw new Error(`timed out waiting for ${label}`)
}

/** Fake host ctx with a commands registry + an agent that must never be woken. */
async function startHost(t, { deviceName = 'Command-Test', withCommands = true, injectStyle = 'inject' } = {}) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'pluribus-command-'))
  process.env.DSH_HOME = home
  const disposers = []
  const tools = []
  const registered = []
  const wakeCalls = { followup: 0, inject: 0, append: 0 }
  const agent = {
    id: 'sess-1',
    followup() { wakeCalls.followup++ },
    inject() { wakeCalls.inject++ },
    append() { wakeCalls.append++ },
  }
  const commands = withCommands ? {
    register(definition) { registered.push(definition); return () => {} },
  } : undefined
  let core = null
  const ctx = {
    get(name) {
      if (name === 'connection') return { fetch: { register: () => () => {} } }
      if (name === 'agents') return { get: (id) => (id === agent.id ? agent : undefined) }
      if (name === 'commands') return commands
      return undefined
    },
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); return () => {} },
    on() { return () => {} },
    tools: { register(tool) { tools.push(tool); return () => {} } },
    provide(name, value) { if (name === 'pluribus') core = value },
    logger: { warn() {} },
    agents: { get: (id) => (id === agent.id ? agent : undefined) },
    sessions: { get: () => undefined },
  }
  if (injectStyle === 'inject') {
    ctx.inject = (deps, cb) => {
      if (deps.includes('commands') && commands) cb({ get: n => (n === 'commands' ? commands : undefined), commands })
    }
  }
  // 'get' style: no ctx.inject, the handler falls back to ctx.get('commands').
  apply(ctx, { deviceName, lan: false, discovery: false })
  await waitFor(() => core && core.statePath && core.timeoutTimer && core.deviceName === deviceName, { label: 'core started' })
  t.after(() => {
    for (const d of [...disposers].reverse()) { try { d() } catch { /* ignore */ } }
    try { core.stop() } catch { /* ignore */ }
    try { rmSync(home, { recursive: true, force: true }) } catch { /* ignore */ }
  })
  const definition = registered.find(d => d.name === 'pluribus')
  const run = async (rawInput, session = { id: 'sess-1' }) => {
    assert.ok(definition, '/pluribus command registered')
    return definition.handler({ agent: session, rawInput, commandId: 'cmd-1', attachments: [], signal: undefined })
  }
  return { core, tools, commands, registered, definition, run, agent, wakeCalls }
}

test('注册：/pluribus 定义带 name/description/input.hint/handler，且工具数仍为 18', async (t) => {
  const { definition, tools, registered } = await startHost(t)
  assert.ok(definition)
  assert.equal(definition.name, 'pluribus')
  assert.equal(typeof definition.description, 'string')
  assert.ok(definition.description.length > 0)
  assert.equal(typeof definition.input?.hint, 'string')
  assert.match(definition.input.hint, /join/)
  assert.match(definition.input.hint, /group/)
  assert.equal(typeof definition.handler, 'function')
  assert.equal(registered.filter(d => d.name === 'pluribus').length, 1)
  assert.equal(tools.length, 18, 'the command does not change the tool count')
})

test('commands 服务缺席 / ctx.inject 不存在时插件照常加载（可选依赖）', async (t) => {
  // no commands service, ctx.inject exists but never fires
  const a = await startHost(t, { withCommands: false, injectStyle: 'inject' })
  assert.equal(a.registered.length, 0)
  assert.ok(a.core)
  assert.equal(a.tools.length, 18)

  // no ctx.inject at all, no ctx.get('commands')
  const b = await startHost(t, { withCommands: false, injectStyle: 'get' })
  assert.equal(b.registered.length, 0)
  assert.ok(b.core)
})

test('join [房间]：默认房、按标题、按 id；leave 解绑；重复 join/leave 安全', async (t) => {
  const { core, run, wakeCalls } = await startHost(t)

  // /pluribus join (no arg) → default global room 「同乐者」
  const joined = await run('join')
  assert.equal(joined.kind, 'success')
  assert.match(joined.text, /已加入房间/)
  assert.equal(core.state.bindings['sess-1'].roomId, 'room-default')
  assert.equal(core.room('room-default').title, '同乐者')

  // /pluribus leave
  const left = await run('leave')
  assert.equal(left.kind, 'success')
  assert.match(left.text, /已离开/)
  assert.equal(core.state.bindings['sess-1'], undefined)

  // /pluribus leave again: no binding → still success (idempotent)
  const left2 = await run('leave')
  assert.equal(left2.kind, 'success')
  assert.match(left2.text, /没有绑定/)

  // join by room title → picks that room (no new room created)
  const room = core.createRoom({ title: 'Ops Room' })
  const byTitle = await run('join Ops Room')
  assert.equal(byTitle.kind, 'success')
  assert.equal(core.state.bindings['sess-1'].roomId, room.id)

  // join by room id
  const room2 = core.createRoom({ title: 'Second' })
  const byId = await run(`join ${room2.id}`)
  assert.equal(byId.kind, 'success')
  assert.equal(core.state.bindings['sess-1'].roomId, room2.id)

  // join with an unknown title → default room (roomTitle is used for the default room's rename rule)
  const unknown = await run('join No Such Room')
  assert.equal(unknown.kind, 'success')
  assert.equal(core.state.bindings['sess-1'].roomId, 'room-default')

  assert.equal(wakeCalls.followup, 0, 'commands never call agent.followup')
  assert.equal(wakeCalls.inject, 0, 'commands never call agent.inject')
  assert.equal(wakeCalls.append, 0, 'commands never append a model message')
})

test('say <文本>：只发房间、不 @ 不唤醒；未绑定/缺文本返回 error', async (t) => {
  const { core, run, wakeCalls } = await startHost(t)
  await run('join') // bind to default room
  const room = core.room('room-default')
  const before = core.roomMessages(room.id).length
  const tasksBefore = Object.keys(core.state.tasks || {}).length
  const outboxBefore = core.state.outbox.length

  const said = await run('say hello room, no mention')
  assert.equal(said.kind, 'success')
  assert.match(said.text, /已发送到房间/)
  const messages = core.roomMessages(room.id)
  assert.equal(messages.length, before + 1)
  const msg = messages[messages.length - 1]
  assert.equal(msg.text, 'hello room, no mention')
  assert.equal(msg.kind, MSG.text)
  assert.equal(msg.sender.kind, 'human')
  assert.equal(msg.sender.deviceId, core.deviceId)
  assert.deepEqual(msg.mentions, [], 'no mentions → handleMentions finds no target')
  assert.equal(Object.keys(core.state.tasks || {}).length, tasksBefore, 'no task created')
  assert.equal(wakeCalls.followup + wakeCalls.inject + wakeCalls.append, 0, 'say does not wake any agent')
  // the room message is still fanned out to other members (it is a normal room row)
  assert.equal(core.state.outbox.length >= outboxBefore, true)

  // multi-word text including spaces and a fake @ is kept verbatim but never mentions anyone
  const said2 = await run('say   spaced   text @Nobody hi')
  assert.equal(said2.kind, 'success')
  const last = core.roomMessages(room.id).at(-1)
  assert.equal(last.text, 'spaced   text @Nobody hi')
  assert.deepEqual(last.mentions, [])
  assert.equal(wakeCalls.followup + wakeCalls.inject + wakeCalls.append, 0)

  // no text → error
  const empty = await run('say')
  assert.equal(empty.kind, 'error')
  assert.match(empty.text, /say <文本>/)

  // unbound session → error
  const unbound = await run('say hi', { id: 'sess-unbound' })
  assert.equal(unbound.kind, 'error')
  assert.match(unbound.text, /尚未绑定房间/)
  assert.equal(wakeCalls.followup + wakeCalls.inject + wakeCalls.append, 0)
})

test('pair：返回本机 LAN 地址 + 新 6 位配对码；status：设备名/id/端口/地址/数量/绑定房间', async (t) => {
  const { core, run } = await startHost(t)
  core.lanAddrs = [{ address: '192.168.1.5' }, { address: '10.0.0.5' }]
  core.lanPort = 8788

  const pair = await run('pair')
  assert.equal(pair.kind, 'success')
  assert.match(pair.text, /192\.168\.1\.5:8788/)
  assert.match(pair.text, /10\.0\.0\.5:8788/)
  const code = core.state.lanPairCode
  assert.match(code, /^\d{6}$/)
  assert.ok(pair.text.includes(code), 'the freshly generated code is shown')
  // a second call generates a fresh code
  const pair2 = await run('pair')
  assert.equal(pair2.kind, 'success')
  assert.match(core.state.lanPairCode, /^\d{6}$/)
  assert.ok(pair2.text.includes(core.state.lanPairCode))

  // status before binding
  const st = await run('status')
  assert.equal(st.kind, 'success')
  assert.ok(st.text.includes(core.deviceName))
  assert.ok(st.text.includes(core.deviceId))
  assert.ok(st.text.includes('8788'))
  assert.ok(st.text.includes('192.168.1.5'))
  assert.match(st.text, /已配对设备：\d+ 个/)
  assert.match(st.text, /房间：\d+ 个/)
  assert.match(st.text, /当前会话绑定：未绑定/)

  // bound after join → status shows the room title
  await run('join')
  const st2 = await run('status')
  assert.ok(st2.text.includes('同乐者'))
  assert.match(st2.text, /当前会话绑定：「同乐者」/)
})

test('group add|rm|list：成员按设备名/deviceId 解析；未知 group 子命令/未知分组返回 error', async (t) => {
  const { core, run } = await startHost(t)
  core.ensurePeerCard('peer-1', { name: 'Alpha' })
  core.ensurePeerCard('peer-2', { name: 'Beta' })

  const empty = await run('group list')
  assert.equal(empty.kind, 'success')
  assert.match(empty.text, /还没有设备分组/)

  const added = await run('group add   "Ops Team"   Alpha  peer-2  @Ghost')
  assert.equal(added.kind, 'success')
  assert.match(added.text, /已创建设备分组「Ops Team」/)
  const groups = core.listGroups()
  assert.equal(groups.length, 1)
  assert.equal(groups[0].name, 'Ops Team')
  assert.deepEqual(groups[0].memberDeviceIds, ['peer-1', 'peer-2', 'Ghost'])

  const list = await run('group list')
  assert.equal(list.kind, 'success')
  assert.ok(list.text.includes('Ops Team'))
  assert.ok(list.text.includes('Alpha'))

  const groupId = groups[0].id
  const removed = await run(`group rm ${groupId}`)
  assert.equal(removed.kind, 'success')
  assert.match(removed.text, /已删除/)
  assert.equal(core.listGroups().length, 0)

  // add a group by quoted name then rm it by its display name (spaces included)
  const added2 = await run('group add "Beta Group" Beta')
  assert.equal(added2.kind, 'success')
  const removedByName = await run('group rm "Beta Group"')
  assert.equal(removedByName.kind, 'success')
  assert.equal(core.listGroups().length, 0)

  // errors
  const badGroup = await run('group bogus')
  assert.equal(badGroup.kind, 'error')
  assert.match(badGroup.text, /group add\|rm\|list/)
  const missingName = await run('group add')
  assert.equal(missingName.kind, 'error')
  assert.match(missingName.text, /缺少分组名称/)
  const missingRm = await run('group rm')
  assert.equal(missingRm.kind, 'error')
  const missingGroup = await run('group rm NoSuchGroup')
  assert.equal(missingGroup.kind, 'error')
  assert.match(missingGroup.text, /未找到分组/)
})

test('未知子命令 → error + 用法；空输入/help → success + 用法；不产生模型消息', async (t) => {
  const { run, wakeCalls } = await startHost(t)
  const unknown = await run('frobnicate')
  assert.equal(unknown.kind, 'error')
  assert.match(unknown.text, /未知子命令「frobnicate」/)
  assert.match(unknown.text, /用法：\/pluribus/)
  assert.match(unknown.text, /join \[房间\]/)
  assert.match(unknown.text, /say <文本>/)

  const empty = await run('')
  assert.equal(empty.kind, 'success')
  assert.match(empty.text, /用法：\/pluribus/)

  const help = await run('help')
  assert.equal(help.kind, 'success')
  assert.match(help.text, /group add <名称>/)

  // handlers always return a plain result object (the DSH command result shape)
  for (const out of [unknown, empty, help]) {
    assert.deepEqual(Object.keys(out).sort(), ['kind', 'text'])
    assert.ok(['success', 'error'].includes(out.kind))
    assert.equal(typeof out.text, 'string')
  }
  assert.equal(wakeCalls.followup + wakeCalls.inject + wakeCalls.append, 0)
})

test('缺少 agent.id 的 join/leave/say 返回 error 而不是抛出', async (t) => {
  const { run } = await startHost(t)
  for (const raw of ['join', 'leave', 'say hi']) {
    const out = await run(raw, {})
    assert.equal(out.kind, 'error', raw)
    assert.match(out.text, /需要会话/)
  }
})
