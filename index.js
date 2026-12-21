/**
 * Host entry for @local/pluribus.
 * Registers the /api/pluribus RPC route (browser panel <-> Host), model tools,
 * and the relay client. The relay itself only forwards frames.
 */
import { PluribusCore } from './src/host/core.js'
import { registerDshGo } from './src/host/dshgo.js'
import { RPC_PATH, RPC_ENDPOINT } from './src/shared/protocol.js'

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
      return { code: core.newLanPairCode() }
    case 'lan.pair':
      return core.pairViaLan(payload)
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
      }
    }
    default:
      throw new Error(`unknown pluribus method: ${method}`)
  }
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
      render(_args, value) { return [{ type: 'text', text: JSON.stringify(value) }] },
    },
    async execute(args, exec) {
      return execute(args, exec)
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
    tool('pluribus_join_session', 'Join this conversation to a collaboration room so other devices\' room messages show up in it and the model can read them. With no roomId a new room is created. Use pluribus_list_rooms first to see existing rooms.',
      {
        properties: {
          roomId: { type: 'string', description: 'Room id to join. Omit to create a new room for this session.' },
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
  ]
  for (const t of tools) ctx.effect(() => ctx.tools.register(t), `pluribus: tool ${t.name}`)
}
