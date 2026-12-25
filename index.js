/**
 * Host entry for @local/pluribus.
 * Registers the /api/pluribus RPC route (browser panel <-> Host), model tools,
 * and the relay client. The relay itself only forwards frames.
 */
import { PluribusCore } from './src/host/core.js'
import { registerDshGo } from './src/host/dshgo.js'
import { RPC_PATH, RPC_ENDPOINT, MSG } from './src/shared/protocol.js'

export const name = 'pluribus'
export const inject = ['tools', 'connection']

export function apply(ctx, config = {}) {
  const log = ctx.logger || console
  const core = new PluribusCore(ctx, config, log)
  core.start().catch(err => log.warn?.(`[pluribus] start failed: ${err?.message || err}`))

  // ------------------------------------------------------------ RPC route
  const connection = ctx.get?.('connection')
  if (connection?.fetch?.register) {
    ctx.effect(() => connection.fetch.register({
      path: RPC_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      async fetch(request) {
        if (request.method !== 'POST') return new Response('method not allowed', { status: 405 })
        let body
        try { body = await request.json() } catch { return Response.json({ type: 'server-response', rpcId: 'invalid', result: { ok: false, error: { code: 'bad-request', message: 'body is not JSON', details: {} } } }) }
        const rpcId = typeof body?.rpcId === 'string' ? body.rpcId : 'invalid'
        const call = body?.payload
        if (body?.type !== 'client-request' || body?.method !== RPC_ENDPOINT || !call || typeof call.method !== 'string') {
          return Response.json({ type: 'server-response', rpcId, result: { ok: false, error: { code: 'bad-request', message: 'invalid pluribus request', details: {} } } })
        }
        try {
          const value = await handleRpc(core, call.method, call.payload || {})
          return Response.json({ type: 'server-response', rpcId, result: { ok: true, value } })
        } catch (error) {
          return Response.json({ type: 'server-response', rpcId, result: { ok: false, error: { code: 'pluribus/internal', message: error?.message || String(error), details: {} } } })
        }
      },
    }), 'pluribus: /api/pluribus route')
  } else {
    log.warn?.('[pluribus] connection.fetch is unavailable; the panel cannot reach the Host')
  }

  // ------------------------------------------------------------ tools
  registerTools(ctx, core)

  // ------------------------------------------------------------ /pluribus slash command
  registerCommand(ctx, core, log)

  ctx.provide?.('pluribus', core)

  // DSH Go native panel (no-op when the host has no dsh-go bridge).
  registerDshGo(ctx, core)
}

/** One switch for every browser call; every method maps to the same core used by tools. */
async function handleRpc(core, method, payload) {
  switch (method) {
    case 'status.get':
      return core.status()
    case 'device.updateCard':
      return core.setDeviceName(payload.name)
    case 'profile.get':
      return core.profile()
    case 'profile.set':
      return core.setProfile({ userName: payload.userName, avatar: payload.avatar })
    case 'settings.set':
      return core.setSettings(payload)
    case 'devices.list':
      return core.listDevices()
    case 'rooms.list':
      return core.rooms()
    case 'rooms.create':
      return core.createRoom(payload)
    case 'room.messages':
      return core.readRoom(payload)
    case 'room.send':
      return core.sendMessage(payload)
    case 'room.join':
      return core.joinSession(payload)
    case 'room.rename':
      return core.renameRoom(payload)
    case 'room.leave':
      if (payload.sessionId) core.unbindSession(payload.sessionId)
      return { ok: true }
    case 'lan.pairCode':
      // Fresh code → hand back everything the UI needs to show it (text + QR URI).
      // `force:true` = manual refresh; without it an in-progress incoming invite
      // keeps the code it already showed (spec 11.1).
      core.newLanPairCode({ force: Boolean(payload.force) })
      return core.pairInfo()
    case 'lan.pair':
      return core.pairViaLan(payload)
    case 'pair.probe':
      // No-code search step: dial host:port, learn deviceId/name, never pair.
      return core.probePair({ host: payload.host, port: payload.port, timeoutMs: payload.timeoutMs })
    case 'room.bindTarget':
      return core.bindSession(payload.sessionId, payload.roomId)
    case 'room.invite':
      return core.inviteToRoom(payload)
    case 'room.history.share':
      return core.shareRoomHistory(payload)
    case 'tasks.list':
      return Object.values(core.state.tasks || {}).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    case 'tasks.pending':
      return Object.values(core.state.tasks || {}).filter(t => t.status === 'awaiting-confirm')
    case 'task.confirm':
      return core.confirmTask(payload.taskId)
    case 'task.deny':
      return core.denyTask(payload.taskId)
    case 'task.cancel':
      return core.cancelTask(payload.taskId)
    case 'task.mention':
      return core.mention(payload)
    case 'sessions.list': {
      const records = await core.svc('sessionQuery')?.listSessions?.() || []
      return records.map(r => ({
        sessionId: r.header?.id, cwd: r.header?.cwd, live: r.live,
        createdAt: r.header?.createdAt, updatedAt: r.updatedAt,
      }))
    }
    case 'binding.get':
      return core.state.bindings[payload.sessionId] || null
    case 'room.read':
      return core.markRoomRead(payload.roomId, payload.seq)
    case 'events.poll': {
      // The panel polls; return the current snapshot plus the persisted read cursors.
      return {
        status: core.status(),
        rooms: core.rooms(),
        peers: core.peers(),
        bindings: core.state.bindings,
        tasks: Object.values(core.state.tasks || {}),
        reads: core.state.reads || {},
        groups: core.listGroups(),
        discovered: core.listDiscovered(),
        pendingInvites: core.listPairInvites(),
        outgoingInvites: core.listOutgoingPairInvites(),
        pairFailure: core.lastPairFailure,
        lastPairRejection: core.state.lastPairRejection || null,
        blocked: core.state.blocked,
      }
    }
    // ------------------------------------------------------------ 1.11 / 2.2 admin RPC (§10.3)
    case 'discovery.list':
      return core.listDiscovered()
    case 'pair.invite':
      return core.invitePair({ deviceId: payload.deviceId })
    case 'pair.invites':
      return core.listPairInvites()
    case 'pair.outgoing':
      return core.listOutgoingPairInvites()
    case 'pair.respond':
      return await core.respondPairInvite({ inviteId: payload.inviteId, accept: payload.accept })
    case 'pair.dial':
      return await core.pairWithInvite({ inviteId: payload.inviteId, code: payload.code })
    case 'pair.cancel':
      return core.cancelOutgoingInvite({ inviteId: payload.inviteId })
    case 'groups.list':
      return core.listGroups()
    case 'group.create':
      return core.createGroup(payload)
    case 'group.update':
      return core.updateGroup(payload)
    case 'group.delete':
      core.deleteGroup({ groupId: payload.groupId })
      return { ok: true }
    case 'room.delete':
      core.deleteRoom({ roomId: payload.roomId })
      return { ok: true }
    case 'room.kick':
      return core.kickMember({ roomId: payload.roomId, deviceId: payload.deviceId })
    case 'peer.remove':
      return core.removePeer({ deviceId: payload.deviceId })
    case 'peer.block':
      return core.blockDevice({ deviceId: payload.deviceId })
    case 'peer.unblock':
      return core.unblockPeer({ deviceId: payload.deviceId })
    default:
      throw new Error(`unknown pluribus method: ${method}`)
  }
}

/**
 * Deep-clean one tool result through JSON so it satisfies DSH's lossless-JSON
 * output contract (own `undefined` fields, functions, non-finite numbers and
 * similar JS-only values never reach the tool pipeline's snapshot/validator).
 */
function losslessToolValue(name, value) {
  const json = JSON.stringify(value)
  if (json === undefined) throw new Error(`pluribus tool ${name} returned undefined; expected a JSON-serializable value`)
  return JSON.parse(json)
}

/** Minimal tool contract matching dsh-tools' defineTool output. */
function tool(name, description, parameters, execute) {
  const schema = { type: 'object', additionalProperties: false, properties: parameters.properties || {}, required: parameters.required || [] }
  return {
    name,
    description,
    parameters: schema,
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        const text = JSON.stringify(value)
        // JSON.stringify(undefined) is undefined, which is not a valid text block.
        return [{ type: 'text', text: text === undefined ? 'null' : text }]
      },
    },
    async execute(args, exec) {
      return losslessToolValue(name, await execute(args, exec))
    },
  }
}

function registerTools(ctx, core) {
  const tools = [
    tool('pluribus_list_devices', 'List devices known to cross-device collaboration (self and paired peers) with online state and dispatch policy.',
      { properties: {} },
      () => ({ devices: core.listDevices() })),
    tool('pluribus_list_rooms', 'List collaboration rooms this device has joined, with member devices and session bindings.',
      { properties: {} },
      () => ({ rooms: core.rooms() })),
    tool('pluribus_read_room', 'Read room chat history. Use sinceSeq to page forward or beforeSeq to page backward; returns at most 200 messages. When roomId is omitted, the room this session is bound to is used.',
      {
        properties: {
          roomId: { type: 'string', description: 'Room id. Defaults to the room this session is bound to.' },
          sinceSeq: { type: 'number', description: 'Only messages with seq greater than this.' },
          beforeSeq: { type: 'number', description: 'Only messages with seq less than this.' },
          limit: { type: 'number', description: 'Page size, default 50, max 200.' },
        },
      },
      (args, exec) => {
        const bound = exec?.agent?.id ? core.state.bindings[exec.agent.id]?.roomId : undefined
        const roomId = args.roomId || bound
        if (!roomId) throw new Error('roomId is required (this session is not bound to a room)')
        return core.readRoom({ ...args, roomId })
      }),
    tool('pluribus_send_message', 'Post a message into a room. @device mentions in the text notify those devices\' agents. Do not use this to send commands to yourself.',
      {
        properties: {
          roomId: { type: 'string', description: 'Room id. Defaults to the room this session is bound to.' },
          text: { type: 'string', description: 'Message text. Mention devices as @Name.' },
        },
        required: ['text'],
      },
      (args, exec) => {
        const bound = exec?.agent?.id ? core.state.bindings[exec.agent.id]?.roomId : undefined
        const roomId = args.roomId || bound
        if (!roomId) throw new Error('roomId is required (this session is not bound to a room)')
        return core.sendMessage({ ...args, roomId, sessionId: exec?.agent?.id })
      }),
    tool('pluribus_mention', 'Ask another device\'s agent to do work. Sends an @mention in the room; the target device reuses its bound session for the room or opens a new one. When roomId is omitted, the room this session is bound to is used.',
      {
        properties: {
          target: { type: 'string', description: 'Target device name or deviceId.' },
          instruction: { type: 'string', description: 'What the target agent should do.' },
          roomId: { type: 'string', description: 'Room id. Defaults to the room this session is bound to.' },
        },
        required: ['target', 'instruction'],
      },
      (args, exec) => {
        const peer = core.listDevices().find(d => d.name === args.target || d.deviceId === args.target)
        if (!peer) throw new Error(`unknown device: ${args.target}`)
        if (peer.self) throw new Error('use pluribus_send_message for your own device')
        const bound = exec?.agent?.id ? core.state.bindings[exec.agent.id]?.roomId : undefined
        const roomId = args.roomId || bound
        if (!roomId) throw new Error('roomId is required (this session is not bound to a room)')
        return core.mention({ roomId, targetDeviceId: peer.deviceId, instruction: args.instruction })
      }),
    tool('pluribus_share_session_snapshot', 'Post a read-only transcript snapshot of the current conversation into a collaboration room (so other devices can read what was discussed).',
      {
        properties: {
          roomId: { type: 'string', description: 'Room id. Defaults to the room this session is bound to.' },
        },
      },
      (args, exec) => {
        const sessionId = exec?.agent?.id
        if (!sessionId) throw new Error('pluribus_share_session_snapshot needs an agent session')
        const bound = core.state.bindings[sessionId]?.roomId
        const roomId = args.roomId || bound
        if (!roomId) throw new Error('roomId is required (this session is not bound to a room)')
        return core.shareSessionSnapshot({ sessionId, roomId })
      }),
    tool('pluribus_list_tasks', 'List cross-device tasks (optionally filter by status: awaiting-confirm, queued, running, done, failed, cancelled, rejected).',
      {
        properties: {
          status: { type: 'string', description: 'Only return tasks in this status.' },
          roomId: { type: 'string', description: 'Only return tasks in this room.' },
          limit: { type: 'number', description: 'Max tasks to return (default 20).' },
        },
      },
      (args) => {
        let list = Object.values(core.state.tasks || {})
        if (args.status) list = list.filter(t => t.status === args.status)
        if (args.roomId) list = list.filter(t => t.roomId === args.roomId)
        list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
        const max = Number.isFinite(Number(args.limit)) ? Math.max(1, Math.min(100, Number(args.limit))) : 20
        return { tasks: list.slice(0, max), total: list.length }
      }),
    tool('pluribus_task_status', 'Read the state and result of a cross-device task.',
      { properties: { taskId: { type: 'string', description: 'Task id.' } }, required: ['taskId'] },
      (args) => {
        const task = core.state.tasks[args.taskId]
        if (!task) throw new Error(`unknown task: ${args.taskId}`)
        return { task }
      }),
    tool('pluribus_cancel_task', 'Cancel a queued or running cross-device task.',
      { properties: { taskId: { type: 'string', description: 'Task id.' } }, required: ['taskId'] },
      (args) => ({ task: core.cancelTask(args.taskId) })),
    tool('pluribus_join_session', 'Join this conversation to a collaboration room so other devices\' room messages show up in it and the model can read them. With no roomId the default 「同乐者」 room is joined. Use pluribus_list_rooms first to see existing rooms.',
      {
        properties: {
          roomId: { type: 'string', description: 'Room id to join. Omit to join the default 「同乐者」 room.' },
          title: { type: 'string', description: 'New room title when roomId is omitted, or the session title to show to peers.' },
        },
      },
      (args, exec) => {
        const sessionId = exec?.agent?.id
        if (!sessionId) throw new Error('pluribus_join_session needs an agent session')
        const result = core.joinSession({ sessionId, sessionTitle: args.title, roomId: args.roomId, roomTitle: args.title })
        return { ...result, bound: true }
      }),
    tool('pluribus_create_room', 'Create a new collaboration room. Optionally invite devices by id or name, and bind the calling session to it.',
      {
        properties: {
          title: { type: 'string', description: 'Room title.' },
          goal: { type: 'string', description: 'Optional room goal / topic.' },
          members: { type: 'array', items: { type: 'string' }, description: 'Device ids or names to invite.' },
          bind: { type: 'boolean', description: 'Bind the calling session to the new room (default false).' },
        },
        required: ['title'],
      },
      (args, exec) => {
        const names = Array.isArray(args.members) ? args.members : []
        const ids = names.map((n) => {
          const hit = core.listDevices().find(d => d.deviceId === n || d.name === n)
          return hit ? hit.deviceId : n
        })
        const room = core.createRoom({ title: args.title, goal: args.goal || '', members: ids })
        if (args.bind && exec?.agent?.id) {
          core.joinSession({ sessionId: exec.agent.id, sessionTitle: args.title, roomId: room.id })
        }
        return { room }
      }),
    tool('pluribus_invite_to_room', 'Invite devices to an existing collaboration room (by device id or name).',
      {
        properties: {
          roomId: { type: 'string', description: 'Room id.' },
          devices: { type: 'array', items: { type: 'string' }, description: 'Device ids or names.' },
        },
        required: ['roomId', 'devices'],
      },
      (args) => {
        const ids = (Array.isArray(args.devices) ? args.devices : []).map((n) => {
          const hit = core.listDevices().find(d => d.deviceId === n || d.name === n)
          return hit ? hit.deviceId : n
        })
        return { room: core.inviteToRoom({ roomId: args.roomId, deviceIds: ids }) }
      }),
    tool('pluribus_rename_room', 'Rename a collaboration room and optionally update its goal.',
      {
        properties: {
          roomId: { type: 'string', description: 'Room id.' },
          title: { type: 'string', description: 'New title.' },
          goal: { type: 'string', description: 'Optional new goal.' },
        },
        required: ['roomId'],
      },
      (args) => ({ room: core.renameRoom({ roomId: args.roomId, title: args.title, goal: args.goal }) })),
    tool('pluribus_leave_session', 'Unbind the calling session from its collaboration room.',
      { properties: {} },
      (args, exec) => {
        if (!exec?.agent?.id) throw new Error('pluribus_leave_session needs an agent session')
        core.unbindSession(exec.agent.id)
        return { left: true }
      }),
    tool('pluribus_delete_room', 'Delete a collaboration room (room owner only). The room, its messages and session bindings are removed on every member and a room.deleted notice is broadcast. This cannot be undone.',
      {
        properties: {
          roomId: { type: 'string', description: 'Room id.' },
        },
        required: ['roomId'],
      },
      (args) => {
        core.deleteRoom({ roomId: args.roomId })
        return { ok: true, roomId: args.roomId }
      }),
    tool('pluribus_kick_device', 'Remove a device from a collaboration room (room owner only). The device keeps its chat history but stops receiving messages from the room. Accepts a device name or deviceId.',
      {
        properties: {
          roomId: { type: 'string', description: 'Room id.' },
          deviceId: { type: 'string', description: 'Device id or name to remove from the room.' },
        },
        required: ['roomId', 'deviceId'],
      },
      (args) => {
        const wanted = String(args.deviceId ?? args.target ?? '').replace(/^@/, '')
        const hit = core.listDevices().find(d => d.deviceId === wanted || d.name === wanted)
          || core.listDevices().find(d => String(d.name || '').toLowerCase() === wanted.toLowerCase())
        const deviceId = hit ? hit.deviceId : wanted
        if (!deviceId) throw new Error('deviceId is required')
        return { room: core.kickMember({ roomId: args.roomId, deviceId }) }
      }),
    tool('pluribus_list_groups', 'List the shared device groups (name, id, member device ids). The built-in 「本地」 group (this device) is implicit and not listed.',
      { properties: {} },
      () => ({ groups: core.listGroups() })),
    tool('pluribus_manage_group', 'Create, update or delete a shared device group. action "create" (alias "add") needs name and optional memberDeviceIds; action "update" needs groupId plus optional name and/or memberDeviceIds; action "delete" (alias "rm") needs groupId. Members may be device ids or device names.',
      {
        properties: {
          action: { type: 'string', enum: ['create', 'update', 'delete', 'add', 'rm'], description: 'create|add (same), update, delete|rm (same).' },
          name: { type: 'string', description: 'Group name (new name for update).' },
          groupId: { type: 'string', description: 'Group id (required for update/delete; a group name is also accepted).' },
          memberDeviceIds: { type: 'array', items: { type: 'string' }, description: 'Member device ids or names.' },
        },
        required: ['action'],
      },
      (args) => {
        const action = String(args.action || '').trim().toLowerCase()
        const groups = core.listGroups()
        const needle = String(args.groupId ?? '').trim()
        const group = groups.find(g => g.id === needle)
          || groups.find(g => String(g.name || '').toLowerCase() === needle.toLowerCase())
        const resolveMembers = () => (Array.isArray(args.memberDeviceIds) ? args.memberDeviceIds : []).map((raw) => {
          const value = String(raw ?? '').replace(/^@/, '')
          const hit = core.listDevices().find(d => d.deviceId === value || d.name === value)
            || core.listDevices().find(d => String(d.name || '').toLowerCase() === value.toLowerCase())
          return hit ? hit.deviceId : value
        })
        if (action === 'create' || action === 'add') {
          if (!args.name) throw new Error('name is required to create a group')
          return { group: core.createGroup({ name: args.name, memberDeviceIds: resolveMembers() }) }
        }
        if (action === 'update') {
          if (!group) throw new Error(`unknown group: ${args.groupId || ''}`)
          if (args.name === undefined && args.memberDeviceIds === undefined) throw new Error('update needs name and/or memberDeviceIds')
          return {
            group: core.updateGroup({
              groupId: group.id,
              ...(args.name !== undefined ? { name: args.name } : {}),
              ...(args.memberDeviceIds !== undefined ? { memberDeviceIds: resolveMembers() } : {}),
            }),
          }
        }
        if (action === 'delete' || action === 'rm') {
          if (!group) throw new Error(`unknown group: ${args.groupId || ''}`)
          core.deleteGroup({ groupId: group.id })
          return { ok: true }
        }
        throw new Error(`unknown action: ${args.action} (use create|update|delete|add|rm)`)
      }),
  ]
  for (const t of tools) ctx.effect(() => ctx.tools.register(t), `pluribus: tool ${t.name}`)
}

// ------------------------------------------------------------------ /pluribus slash command (1.11)

/** Find a room by id or (case-insensitive) title; undefined when nothing matches. */
function findRoomByReference(core, reference) {
  const ref = String(reference ?? '').trim()
  if (!ref) return undefined
  const rooms = core.rooms()
  return rooms.find(r => r.id === ref)
    || rooms.find(r => String(r.title || '').trim().toLowerCase() === ref.toLowerCase())
}

function pluribusUsage() {
  return [
    '用法：/pluribus <子命令>',
    '  join [房间]      加入房间（房间 id 或标题；省略则加入默认房间「同乐者」）',
    '  leave            解除当前会话的房间绑定',
    '  say <文本>       向绑定的房间发一条消息（不 @、不唤醒任何 agent）',
    '  pair             显示本机 LAN 地址并生成新的 6 位配对码',
    '  status           显示本机状态',
    '  group add <名称> [成员...] | group rm <名称|id> | group list',
  ].join('\n')
}

/**
 * Register the `/pluribus` human slash command. The `commands` service is
 * optional: plugins that never use slash commands (or tests with a fake ctx)
 * must still load, so it is resolved lazily through `ctx.inject(['commands'])`
 * when present, else `ctx.get('commands')`; when neither yields a registry the
 * command is simply not registered. The handler never touches agents/sessions:
 * it only calls the core and returns `{kind, text}`, so no model message is
 * produced (DSH renders command results outside the model history).
 */
function registerCommand(ctx, core, log) {
  const definition = {
    name: 'pluribus',
    description: '同乐者：加入/离开协作房间、发房间消息、配对码与状态、设备分组',
    input: { hint: 'join [房间] | leave | say <文本> | pair | status | group add|rm|list' },
    handler: (invocation) => handlePluribusCommand(core, invocation),
  }
  const register = (scope, commands) => {
    if (!commands || typeof commands.register !== 'function') return
    // Prefer the injected scope's lifetime so a service reload re-registers cleanly.
    const effect = typeof scope?.effect === 'function' ? (fn) => scope.effect(fn) : (fn) => ctx.effect(fn)
    effect(() => commands.register(definition))
  }
  try {
    if (typeof ctx.inject === 'function') ctx.inject(['commands'], (scope) => {
      const commands = scope?.commands ?? scope?.get?.('commands')
      if (commands) register(scope, commands)
    })
    else {
      const commands = ctx.get?.('commands') ?? ctx.commands
      if (commands) register(ctx, commands)
    }
  } catch (error) { log?.warn?.(`[pluribus] /pluribus command not registered: ${error?.message || error}`) }
}

/** Split on whitespace, honoring "double quoted" arguments (e.g. group names with spaces). */
function splitCommandArgs(text) {
  const out = []
  let current = ''
  let quote = ''
  let touched = false
  for (const ch of String(text ?? '')) {
    if (quote) {
      if (ch === quote) quote = ''
      else current += ch
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; touched = true; continue }
    if (/\s/.test(ch)) {
      if (touched || current) out.push(current)
      current = ''
      touched = false
      continue
    }
    current += ch
  }
  if (touched || current) out.push(current)
  return out
}

/** Parse "group add 名字 成员1 成员2" / "group rm 名字|id" / "group list". */
function parseGroupArgs(rawInput) {
  const rest = String(rawInput ?? '').trim()
  const parts = splitCommandArgs(rest)
  const action = (parts.shift() || 'list').toLowerCase()
  if (action === 'list' || action === 'ls') return { action: 'list' }
  if (action === 'add' || action === 'create' || action === 'new') {
    if (!parts.length) return { action: 'add', error: '缺少分组名称：/pluribus group add <名称> [成员...]' }
    return { action: 'add', name: parts.shift(), members: parts }
  }
  if (action === 'rm' || action === 'remove' || action === 'delete' || action === 'del') {
    if (!parts.length) return { action: 'rm', error: '缺分组名称或 id：/pluribus group rm <名称|id>' }
    return { action: 'rm', name: parts.join(' ') }
  }
  return { action, error: `未知 group 子命令「${action}」，用法：group add|rm|list` }
}

function handlePluribusCommand(core, invocation) {
  const agent = invocation?.agent
  const sessionId = agent?.id
  const rawInput = String(invocation?.rawInput ?? '')
  const match = rawInput.match(/^\s*(\S+)([\s\S]*)$/)
  const sub = (match?.[1] || '').toLowerCase()
  const rest = (match?.[2] || '').trim()
  try {
    switch (sub) {
      case 'join': {
        if (!sessionId) return { kind: 'error', text: '需要会话（agent.id）才能加入房间' }
        let roomId
        if (rest) {
          const room = findRoomByReference(core, rest)
          if (room) roomId = room.id
        }
        const result = core.joinSession({
          sessionId,
          sessionTitle: roomId ? undefined : rest || undefined,
          roomId,
          roomTitle: roomId ? undefined : rest || undefined,
        })
        const room = core.room(result?.roomId)
        return { kind: 'success', text: `已加入房间「${room?.title || result?.roomId}」（${result?.roomId}）` }
      }
      case 'leave': {
        if (!sessionId) return { kind: 'error', text: '需要会话（agent.id）才能离开房间' }
        const prev = core.state.bindings?.[sessionId]
        core.unbindSession(sessionId)
        return { kind: 'success', text: prev ? `已离开房间（${prev.roomId}），会话保持原样` : '当前会话没有绑定任何房间' }
      }
      case 'say': {
        if (!sessionId) return { kind: 'error', text: '需要会话（agent.id）才能发消息' }
        if (!rest) return { kind: 'error', text: '用法：/pluribus say <文本>' }
        const binding = core.state.bindings?.[sessionId]
        const room = binding?.roomId ? core.room(binding.roomId) : undefined
        if (!room) return { kind: 'error', text: '当前会话尚未绑定房间；先 /pluribus join [房间]' }
        // Room-only message: senderKind 'human', mentions explicitly [] so
        // handleMentions has no target and mergeIntoBoundSessions skips the
        // local sender. No agent.followup/inject → nobody is woken.
        const msg = core.addRoomMessage(room.id, {
          kind: MSG.text,
          sender: { deviceId: core.deviceId, name: core.deviceName, kind: 'human' },
          text: rest,
          mentions: [],
        })
        return { kind: 'success', text: `已发送到房间「${room.title}」（#${msg.seq}）` }
      }
      case 'pair': {
        // Manual command → force a fresh code (it is an explicit user action).
        const code = core.newLanPairCode({ force: true })
        const info = core.pairInfo()
        const addrs = (info.endpoints || []).length ? info.endpoints : []
        const lines = ['同乐者配对信息（10 分钟内有效；对方打开配对链接，或在「配对」里输入地址 + 本机配对码）：']
        if (addrs.length) for (const endpoint of addrs) lines.push(`  地址：${endpoint}`)
        else lines.push('  地址：未检测到 LAN 地址（请检查网络或使用中继）')
        lines.push(`  配对码：${code}`)
        if (info.uri) lines.push(`  配对链接：${info.uri}`)
        return { kind: 'success', text: lines.join('\n') }
      }
      case 'status': {
        const status = core.status()
        const rooms = core.rooms()
        const binding = sessionId ? core.state.bindings?.[sessionId] : undefined
        const boundRoom = binding?.roomId ? core.room(binding.roomId) : undefined
        const groups = core.listGroups()
        const lines = [
          `同乐者状态`,
          `  设备：${status.deviceName}（${status.deviceId}）`,
          `  LAN：${status.lanReady ? '监听中' : status.lanError ? '未就绪' : '未启用'} 端口 ${status.lanPort || '-'}`,
          `  地址：${status.lanAddrs?.length ? status.lanAddrs.join(', ') : '-'}`,
          `  已配对设备：${status.peers} 个`,
          `  房间：${status.rooms} 个${rooms.length ? `（${rooms.slice(0, 8).map(r => r.title).join('、')}${rooms.length > 8 ? '…' : ''}）` : ''}`,
          `  当前会话绑定：${boundRoom ? `「${boundRoom.title}」（${boundRoom.id}）` : '未绑定'}`,
          `  分组：${groups.length} 个${groups.length ? `（${groups.slice(0, 8).map(g => g.name).join('、')}）` : ''}`,
          `  已发现设备：${status.discovered} 个，待处理配对邀请：${status.pendingInvites} 个，已发出邀请：${status.outgoingInvites || 0} 个`,
        ]
        return { kind: 'success', text: lines.join('\n') }
      }
      case 'group': {
        const parsed = parseGroupArgs(rest)
        if (parsed.error) return { kind: 'error', text: parsed.error }
        if (parsed.action === 'list') {
          const groups = core.listGroups()
          if (!groups.length) return { kind: 'success', text: '还没有设备分组（内置「本地」= 本机）。用 /pluribus group add <名称> [成员...] 新建。' }
          const lines = ['设备分组：', ...groups.map((g) => {
            const names = (g.memberDeviceIds || []).map((id) => core.listDevices().find(d => d.deviceId === id)?.name || id)
            return `  ${g.name}（${g.id}）成员：${names.length ? names.join('、') : '（空）'}`
          })]
          return { kind: 'success', text: lines.join('\n') }
        }
        const resolveMembers = (tokens) => tokens.map((raw) => {
          const value = String(raw ?? '').replace(/^@/, '')
          const hit = core.listDevices().find(d => d.deviceId === value || d.name === value)
            || core.listDevices().find(d => String(d.name || '').toLowerCase() === value.toLowerCase())
          return hit ? hit.deviceId : value
        })
        const findGroup = (nameOrId) => {
          const needle = String(nameOrId ?? '').trim()
          return core.listGroups().find(g => g.id === needle)
            || core.listGroups().find(g => String(g.name || '').toLowerCase() === needle.toLowerCase())
        }
        if (parsed.action === 'add') {
          const group = core.createGroup({ name: parsed.name, memberDeviceIds: resolveMembers(parsed.members || []) })
          return { kind: 'success', text: `已创建设备分组「${group.name}」（${group.id}），成员 ${group.memberDeviceIds.length} 个` }
        }
        if (parsed.action === 'rm') {
          const group = findGroup(parsed.name)
          if (!group) return { kind: 'error', text: `未找到分组「${parsed.name}」（用 /pluribus group list 查看）` }
          core.deleteGroup({ groupId: group.id })
          return { kind: 'success', text: `已删除设备分组「${group.name}」` }
        }
        return { kind: 'error', text: pluribusUsage() }
      }
      case '':
      case 'help':
        return { kind: 'success', text: pluribusUsage() }
      default:
        return { kind: 'error', text: `未知子命令「${sub}」。\n${pluribusUsage()}` }
    }
  } catch (error) {
    return { kind: 'error', text: `同乐者命令失败：${error?.message || error}` }
  }
}
