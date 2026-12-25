/**
 * Client-half tests for client.js — no DOM, no real React.
 *
 * `client.js` is a browser bundle: it calls window.__ModuleLoader__.load({id, factory})
 * where factory(require) receives the platform module table ('react' etc).
 * We evaluate it in a fresh vm context with a stub loader, then either call the
 * exported pure helpers (`__test`) or render slot components with a tiny hook
 * runtime that turns createElement output into a plain element tree.
 *
 * v3 IA: the native conversation carries the chat — only the @ button / member
 * overlay / source header / placeholder / task dock / pairing overlay and the
 * management page (`main` key pluribus + sidebar.panellist) remain.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import vm from 'node:vm'

const clientPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../client.js')
const source = readFileSync(clientPath, 'utf8')

/** Minimal static React stub: enough for the factory to close over. */
const staticReact = {
  createElement(type, props, ...children) {
    return { type, props: { ...(props || {}), children: children.length <= 1 ? children[0] : children } }
  },
  useState(v) { return [v, () => {}] },
  useEffect() {},
  useCallback(f) { return f },
  useRef(v) { return { current: v } },
}

/** Load the bundle in a vm sandbox with a fake window.__ModuleLoader__. */
function loadBundle(react) {
  const registrations = []
  const windowListeners = {}
  const sandbox = {
    window: {
      __ModuleLoader__: { load(reg) { registrations.push(reg) } },
      addEventListener(type, fn) { (windowListeners[type] ||= []).push(fn) },
      removeEventListener(type, fn) { windowListeners[type] = (windowListeners[type] || []).filter(f => f !== fn) },
    },
    console, setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask, Date,
  }
  vm.runInNewContext(source, sandbox, { filename: clientPath })
  assert.equal(registrations.length, 1, 'bundle must call __ModuleLoader__.load exactly once')
  const reg = registrations[0]
  const required = []
  const exports = reg.factory((spec) => {
    required.push(spec)
    if (spec === 'react') return react || staticReact
    throw new Error(`unexpected require: ${spec}`)
  })
  exports.__windowListeners = windowListeners
  return { reg, exports, required, windowListeners }
}

/** Apply the plugin against a fake ctx; collect slot registrations and locale dictionaries. */
function applyPlugin(exports, { rpc, localeDicts, service } = {}) {
  const registered = []
  const dicts = localeDicts || {}
  const effects = []
  const ctx = {
    effect(fn) { effects.push(fn()); return () => {} },
    connection: rpc ? { rpc: { call: rpc } } : undefined,
    ...(service ? { get: (name) => (name in service ? service[name] : undefined), ...service } : {}),
    locale: {
      register(ns, d) { dicts[ns] = d; return () => {} },
      bind(ns) {
        return (key, params) => {
          const template = dicts[ns]?.zh?.[key] ?? dicts[ns]?.en?.[key] ?? key
          if (!params) return template
          return template.replace(/\{(\w+)\}/g, (m, name) => (name in params ? String(params[name]) : m))
        }
      },
    },
    slots: {
      inject(name, cb) { return cb() },
      register(options, component) { registered.push({ name: options.name, options, component }); return () => {} },
    },
  }
  exports.apply(ctx)
  return { ctx, registered, dicts, effects }
}

// ---------------------------------------------------------------- tiny hook runtime

function createHookRuntime(Component, props) {
  const hooks = []
  let index = 0
  let dirty = false
  let tree = null
  let unmounted = false
  const cleanups = []
  const React = {
    createElement(type, p, ...children) {
      return { type, props: { ...(p || {}), children: children.length <= 1 ? children[0] : children } }
    },
    useState(initial) {
      const i = index++
      if (!(i in hooks)) hooks[i] = { value: typeof initial === 'function' ? initial() : initial }
      const slot = hooks[i]
      return [slot.value, (next) => {
        if (unmounted) return
        const value = typeof next === 'function' ? next(slot.value) : next
        if (!Object.is(value, slot.value)) { slot.value = value; dirty = true }
      }]
    },
    useEffect(fn, deps) {
      const i = index++
      const prev = hooks[i]
      const changed = !prev || !deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]))
      if (changed) {
        // React runs the previous effect's cleanup before re-running an effect
        // whose deps changed. Mirror that so listeners/timers are released.
        if (prev && typeof prev.cleanup === 'function') { try { prev.cleanup() } catch { /* ignore */ } }
        hooks[i] = { deps: deps || [], fn, pending: true }
      }
    },
    useCallback(fn, deps) {
      const i = index++
      const prev = hooks[i]
      if (prev && deps && deps.length === prev.deps.length && deps.every((d, k) => Object.is(d, prev.deps[k]))) return prev.fn
      hooks[i] = { fn, deps: deps || [] }
      return fn
    },
    useRef(initial) {
      const i = index++
      if (!(i in hooks)) hooks[i] = { current: initial }
      return hooks[i]
    },
  }
  function render() {
    index = 0
    dirty = false
    tree = Component(props)
    for (let i = 0; i < hooks.length; i++) {
      const slot = hooks[i]
      if (slot && slot.pending) {
        slot.pending = false
        const out = slot.fn()
        if (typeof out === 'function') { slot.cleanup = out; cleanups.push(out) }
      }
    }
    return tree
  }
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  async function settle(max = 12) {
    let n = 0
    render()
    await sleep(8)
    while (dirty && n < max) {
      n += 1
      render()
      await sleep(8)
    }
    return tree
  }
  function unmount() {
    unmounted = true
    for (const fn of cleanups.splice(0)) { try { fn() } catch { /* ignore */ } }
  }
  return { render, settle, unmount, react: React, get tree() { return tree } }
}

function walk(node, visit, expanded = new Set()) {
  if (node === null || node === undefined) return
  if (typeof node !== 'object') { visit(node); return }
  if (Array.isArray(node)) { for (const child of node) walk(child, visit, expanded); return }
  visit(node)
  if (node.props && node.props.children !== undefined) walk(node.props.children, visit, expanded)
  // Stateless function children (e.g. TaskCard) are rendered by React, not by
  // our hook runtime: expand them so their text/buttons are visible to the walk.
  if (typeof node.type === 'function' && node.type !== node.props?.__root) {
    if (!expanded.has(node)) {
      expanded.add(node)
      walk(node.type(node.props), visit, expanded)
    }
  }
}

/** Cross-realm values from the vm sandbox have a different Array/Object prototype; compare plain JSON. */
const plain = (value) => JSON.parse(JSON.stringify(value))
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function textOf(node) {
  let out = ''
  walk(node, (n) => { if (typeof n === 'string') out += n })
  return out
}

function findAll(tree, predicate) {
  const out = []
  walk(tree, (n) => { if (n && typeof n === 'object' && predicate(n)) out.push(n) })
  return out
}

function findByTypeAndText(tree, type, text, exact = true) {
  let found = null
  walk(tree, (n) => {
    if (found || !n || n.type !== type) return
    const t = textOf(n).trim()
    if (exact ? t === text : t.includes(text)) found = n
  })
  return found
}

function buttonsByText(tree, text) {
  return findAll(tree, n => n.type === 'button' && textOf(n).trim() === text)
}

// ---------------------------------------------------------------- mock RPC host

function createMockHost(overrides = {}) {
  const calls = []
  const db = {
    status: {
      deviceId: 'dev-self', deviceName: 'MacBook', relayReady: true, relayUrl: 'wss://relay.example/pluribus',
      lanReady: true, lanPort: 8788, lanAddrs: ['192.168.50.174', '10.0.0.5'], peers: 2, rooms: 1,
      settings: { dispatchPolicy: 'auto', remoteCommandMode: 'silent', syncAgentReplies: true, passiveMerge: true, mergeLimit: 20, commandWhitelist: ['goal', 'plan'] },
    },
    rooms: [{
      id: 'room-a', title: '发布计划', goal: 'ship', lastSeq: 4,
      members: [{ deviceId: 'dev-self', name: 'MacBook', role: 'owner' }, { deviceId: 'peer-1', name: 'Windows' }],
      bindings: [{ deviceId: 'dev-self', sessionId: 'sess-1', title: '' }],
    }],
    peers: [
      { deviceId: 'peer-1', name: 'Windows', transport: 'lan', online: true, lastSeen: Date.now() - 5000, lanPort: 8788, lanAddrs: ['192.168.50.200'] },
      { deviceId: 'peer-2', name: 'Linux', transport: 'relay', online: true, lastSeen: Date.now() - 60000 },
    ],
    bindings: { 'sess-1': { roomId: 'room-a', joinedAt: 1 } },
    messages: [
      { id: 'm1', seq: 1, sender: { deviceId: 'peer-1', name: 'Windows', kind: 'human' }, text: 'hello from windows', transport: 'lan', time: 1766260000000 },
      { id: 'm2', seq: 2, sender: { deviceId: 'peer-1', name: 'Windows', kind: 'human' }, text: 'second', transport: 'lan', time: 1766260001000 },
      { id: 'm3', seq: 3, sender: { deviceId: 'dev-self', name: 'MacBook', kind: 'human' }, text: 'third', transport: 'self', time: 1766260002000 },
      { id: 'm4', seq: 4, sender: { deviceId: 'dev-self', name: 'MacBook', kind: 'human' }, text: 'fourth', transport: 'self', time: 1766260003000 },
    ],
    tasks: [],
    groups: [{ id: 'group-fe', name: '前端组', memberDeviceIds: ['dev-self', 'peer-1'], createdBy: 'dev-self', updatedAt: 1, rev: 1 }],
    discovered: [{ deviceId: 'peer-9', name: 'Linux Box', platform: 'linux', lanPort: 8788, lanAddrs: ['192.168.50.62'], lastSeen: Date.now() - 2000 }],
    pendingInvites: [],
    outgoingInvites: [],
    pairFailure: null,
    lastPairRejection: null,
    pairCode: '222222',
    profile: { userName: '', userId: 'DSHO317', avatar: '' },
    pairCodeCalls: [],
    pairRespondCalls: [],
    pairDialCalls: [],
    blocked: [],
    reads: {},
    ...overrides,
  }
  const rpc = async (apiPath, endpoint, body) => {
    calls.push({ apiPath, endpoint, method: body.method, payload: body.payload || {} })
    try {
      return { ok: true, value: await service(body.method, body.payload || {}) }
    } catch (error) {
      return { ok: false, error: { code: 'test', message: error.message } }
    }
  }
  async function service(method, payload) {
    switch (method) {
      case 'events.poll':
        return {
          status: db.status, rooms: db.rooms, peers: db.peers, bindings: db.bindings, tasks: db.tasks,
          groups: db.groups, discovered: db.discovered, pendingInvites: db.pendingInvites,
          outgoingInvites: db.outgoingInvites, pairFailure: db.pairFailure, lastPairRejection: db.lastPairRejection,
          blocked: db.blocked, reads: db.reads,
        }
      case 'discovery.list': return db.discovered
      case 'pair.invites': return db.pendingInvites
      case 'pair.outgoing': return db.outgoingInvites
      case 'pair.invite': {
        const id = 'inv-' + (calls.filter(c => c.method === 'pair.invite').length + 1)
        const target = (db.discovered || []).find(d => d.deviceId === payload.deviceId) || {}
        const legacy = db.inviteLegacy === true || target.pairFlow === 'legacy'
        if (db.inviteUndelivered === true) throw new Error('invite not delivered')
        const invite = {
          inviteId: id, to: { deviceId: payload.deviceId, name: target.name || payload.deviceId, host: target.lanAddrs?.[0] || '', port: target.lanPort || 0, lanPort: target.lanPort || 0, lanAddrs: target.lanAddrs || [] },
          status: 'pending', expiresAt: Date.now() + 600000, createdAt: Date.now(), legacy,
        }
        db.outgoingInvites = [...(db.outgoingInvites || []), invite]
        return { inviteId: id, delivered: true, legacy }
      }
      case 'pair.respond': {
        db.pairRespondCalls.push(payload)
        const inv = db.pendingInvites.find(i => i.inviteId === payload.inviteId)
        if (!inv) return { ok: false, reason: 'invite-missing', error: 'invite not found or expired' }
        if (!payload.accept) {
          db.pendingInvites = db.pendingInvites.filter(i => i.inviteId !== payload.inviteId)
          return { ok: true, delivered: true }
        }
        const code = '333333'
        db.pendingInvites = db.pendingInvites.map(i => i.inviteId === payload.inviteId ? { ...i, status: 'accepted', code } : i)
        return {
          ok: true, code, endpoints: ['192.168.50.174:8788'], expiresAt: Date.now() + 600000,
          uri: 'http://192.168.50.174:8788/pair?host=192.168.50.174&port=8788&code=' + code + '&deviceId=dev-self',
        }
      }
      case 'pair.dial': {
        db.pairDialCalls.push(payload)
        const inv = (db.outgoingInvites || []).find(i => i.inviteId === payload.inviteId)
        if (!inv) return { ok: false, reason: 'invite-missing', error: 'invite not found or expired' }
        if (inv.status !== 'accepted') return { ok: false, reason: 'not-accepted', error: 'waiting for the other device to accept' }
        if (payload.code === '111111') {
          db.outgoingInvites = db.outgoingInvites.filter(i => i.inviteId !== payload.inviteId)
          return { ok: true, deviceId: inv.to?.deviceId || 'peer-9' }
        }
        if (payload.code === '222222') return { ok: false, reason: 'code-burned', error: '配对码已失效，请让对方重新生成' }
        return { ok: false, reason: 'code-mismatch', error: '配对码不正确' }
      }
      case 'pair.cancel': {
        db.outgoingInvites = (db.outgoingInvites || []).filter(i => i.inviteId !== payload.inviteId)
        return { ok: true }
      }
      case 'profile.get':
        if (db.profileGetError) throw new Error(String(db.profileGetError))
        return { ...db.profile }
      case 'profile.set': {
        if (db.profileSetDeferred && typeof db.profileSetDeferred === 'function') await db.profileSetDeferred()
        if (db.profileSetError) throw new Error(String(db.profileSetError))
        const name = String(payload.userName ?? '').trim()
        if (!name) throw new Error('profile name must not be empty')
        if (name.includes('@')) throw new Error('profile name must not contain "@"')
        if (name.length > 32) throw new Error('profile name must be at most 32 characters')
        db.profile = { ...db.profile, userName: name, ...(typeof payload.avatar === 'string' ? { avatar: payload.avatar } : {}) }
        return { ...db.profile }
      }
      case 'room.messages':
        return { roomId: payload.roomId, messages: (db.messagesByRoom && db.messagesByRoom[payload.roomId]) || db.messages }
      case 'binding.get':
        return db.bindings[payload.sessionId] || null
      case 'rooms.list':
        return db.rooms
      case 'rooms.create': {
        const room = {
          id: 'room-new', title: payload.title || '未命名协作', goal: payload.goal || '', lastSeq: 0,
          members: [{ deviceId: 'dev-self', name: 'MacBook' }],
        }
        db.rooms.push(room)
        if (payload.boundSessionId) db.bindings[payload.boundSessionId] = { roomId: room.id, joinedAt: 2 }
        return room
      }
      case 'room.rename': {
        const room = db.rooms.find(r => r.id === payload.roomId)
        if (!room) throw new Error(`unknown room ${payload.roomId}`)
        if (payload.title) room.title = payload.title
        if (payload.goal !== undefined) room.goal = payload.goal
        return room
      }
      case 'room.invite': {
        const room = db.rooms.find(r => r.id === payload.roomId)
        if (!room) throw new Error(`unknown room ${payload.roomId}`)
        for (const id of payload.deviceIds || []) {
          if (!room.members.some(m => m.deviceId === id)) {
            const peer = db.peers.find(p => p.deviceId === id)
            room.members.push({ deviceId: id, name: peer?.name || id })
          }
        }
        return room
      }
      case 'room.join': {
        if (!db.rooms.some(r => r.id === payload.roomId)) throw new Error('unknown room')
        db.bindings[payload.sessionId] = { roomId: payload.roomId, joinedAt: 2 }
        return { roomId: payload.roomId, sessionId: payload.sessionId }
      }
      case 'room.leave':
        delete db.bindings[payload.sessionId]
        return { ok: true }
      case 'room.delete': {
        const i = db.rooms.findIndex(r => r.id === payload.roomId)
        if (i < 0) throw new Error(`unknown room ${payload.roomId}`)
        db.rooms.splice(i, 1)
        return { ok: true }
      }
      case 'room.kick': {
        const room = db.rooms.find(r => r.id === payload.roomId)
        if (!room) throw new Error(`unknown room ${payload.roomId}`)
        room.members = room.members.filter(m => m.deviceId !== payload.deviceId)
        return room
      }
      case 'peer.remove': {
        db.peers = db.peers.filter(p => p.deviceId !== payload.deviceId)
        return { ok: true, blocked: false }
      }
      case 'peer.block': {
        db.peers = db.peers.filter(p => p.deviceId !== payload.deviceId)
        if (!db.blocked.includes(payload.deviceId)) db.blocked = [...db.blocked, payload.deviceId]
        return { ok: true, blocked: true }
      }
      case 'peer.unblock': {
        const had = db.blocked.includes(payload.deviceId)
        db.blocked = db.blocked.filter(id => id !== payload.deviceId)
        return { ok: true, unblocked: had }
      }
      case 'groups.list': return db.groups
      case 'group.create': {
        const g = { id: 'group-new', name: payload.name, memberDeviceIds: payload.memberDeviceIds || [], createdBy: 'dev-self', updatedAt: 2, rev: 2 }
        db.groups.push(g)
        return g
      }
      case 'group.update': {
        const g = db.groups.find(x => x.id === payload.groupId)
        if (!g) throw new Error(`unknown group ${payload.groupId}`)
        if (payload.name !== undefined) g.name = payload.name
        if (payload.memberDeviceIds !== undefined) g.memberDeviceIds = payload.memberDeviceIds
        return g
      }
      case 'group.delete': {
        db.groups = db.groups.filter(x => x.id !== payload.groupId)
        return { ok: true }
      }
      case 'lan.pairCode': {
        db.pairCodeCalls.push(payload || {})
        if (payload && payload.force) db.pairCode = db.pairCode === '222222' ? '444444' : '222222'
        const st = db.status || {}
        if (db.pairCodeState && db.pairCodeState !== 'open') {
          return {
            code: '', host: '', port: 0, deviceId: st.deviceId || 'dev-self', state: db.pairCodeState,
            expiresAt: 0, endpoints: [], uri: '', pluribusUri: '',
          }
        }
        const code = db.pairCode
        const addrs = Array.isArray(st.lanAddrs) ? st.lanAddrs : []
        const port = Number(st.lanPort) || 0
        const host = addrs[0] || ''
        const endpoints = port ? addrs.map(a => `${a}:${port}`) : []
        const open = Boolean(host && port)
        const base = { code: open ? code : '', host, port, deviceId: st.deviceId || 'dev-self', state: open ? 'open' : 'none', expiresAt: open ? Date.now() + 600000 : 0, endpoints }
        return {
          ...base,
          uri: open ? 'http://' + host + ':' + port + '/pair?host=' + host + '&port=' + port + '&code=' + code + '&deviceId=' + (st.deviceId || 'dev-self') : '',
          pluribusUri: open ? 'pluribus://pair?host=' + host + '&port=' + port + '&code=' + code + '&deviceId=' + (st.deviceId || 'dev-self') : '',
        }
      }
      case 'lan.pair': {
        if (payload.code === '111111') { db.pairFailure = null; return true }
        db.pairFailure = { reason: 'code-mismatch', message: '配对码不正确', at: Date.now() }
        return false
      }
      case 'pair.probe': {
        db.probeCalls = db.probeCalls || []
        db.probeCalls.push(payload)
        if (db.probeResult) return db.probeResult
        if (db.probeError) throw new Error(String(db.probeError))
        return {
          ok: true, deviceId: 'peer-probe-1', name: 'Windows-22H2',
          lanPort: 8788, lanAddrs: ['192.168.50.62'], endpoints: ['192.168.50.62:8788'],
        }
      }
      case 'device.updateCard':
        db.status.deviceName = payload.name
        return db.status
      case 'settings.set': {
        db.status.settings = { ...db.status.settings, ...payload }
        return db.status.settings
      }
      case 'task.confirm': {
        const task = db.tasks.find(t => t.id === payload.taskId)
        if (!task) throw new Error('task not found')
        if (task.status === 'awaiting-confirm') task.status = 'queued'
        return task
      }
      case 'task.deny': {
        const task = db.tasks.find(t => t.id === payload.taskId)
        if (!task) throw new Error('task not found')
        if (task.status === 'awaiting-confirm') task.status = 'rejected'
        return task
      }
      case 'task.cancel': {
        const task = db.tasks.find(t => t.id === payload.taskId)
        if (!task) throw new Error('task not found')
        task.status = 'cancelled'
        return task
      }
      default:
        throw new Error(`unexpected pluribus rpc: ${method}`)
    }
  }
  return { calls, db, rpc }
}

const T = (dicts) => (key, params) => {
  const template = dicts.zh[key] ?? key
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (m, name) => (name in params ? String(params[name]) : m))
}

/** Load the bundle with the hook runtime's React so hooks are stateful. */
function mountSlot(slotName, { rpc, sessionId = 'sess-1', extraProps = {}, service, registered: given, beforeMount } = {}) {
  // The hook runtime needs the bundle's React and vice versa: the proxy reads
  // the runtime once the factory has closed over it.
  let rt = null
  const proxy = {
    createElement: (type, p, ...children) => rt.react.createElement(type, p, ...children),
    useState: (v) => rt.react.useState(v),
    useEffect: (fn, deps) => rt.react.useEffect(fn, deps),
    useCallback: (fn, deps) => rt.react.useCallback(fn, deps),
    useRef: (v) => rt.react.useRef(v),
  }
  const { exports, windowListeners } = loadBundle(proxy)
  if (typeof beforeMount === 'function') beforeMount(exports)
  const { registered, dicts } = applyPlugin(exports, { rpc, service })
  const slot = registered.find(r => r.name === slotName)
  assert.ok(slot, `${slotName} registered`)
  const ctx = {
    connection: { rpc: { call: rpc } },
    ...(service ? { get: (name) => (name in service ? service[name] : undefined), ...service } : {}),
  }
  const props = {
    sessionId,
    t: T(dicts.pluribus),
    ctx,
    ...extraProps,
  }
  rt = createHookRuntime(slot.component, props)
  rt.slot = slot
  rt.exports = exports
  rt.dicts = dicts
  rt.registered = registered
  rt.windowListeners = windowListeners
  return rt
}

// ================================================================ bundle & registration

test('browser bundle loads in a vm and registers the v3 slots (no conversation.view / header utilities)', () => {
  const { reg, exports, required } = loadBundle()
  assert.equal(reg.id, '@local/pluribus')
  assert.deepEqual(required, ['react'])
  assert.deepEqual(plain(exports.inject), ['slots', 'connection', 'locale'])
  assert.equal(typeof exports.apply, 'function')

  const { registered, dicts } = applyPlugin(exports)
  assert.equal(registered.length, 8)
  assert.equal(registered.some(r => r.name === 'conversation.view'), false, 'conversation.view must NOT be registered (v3 1.8)')
  assert.equal(registered.some(r => r.name === 'conversation.session.header.utilities'), false, 'header JoinButton must NOT be registered (v3 1.8)')

  const at = registered.find(r => r.name === 'conversation.input.left')
  const overlay = registered.find(r => r.name === 'conversation.input.overlay')
  const before = registered.find(r => r.name === 'conversation.chat.user.before')
  const placeholder = registered.find(r => r.name === 'conversation.input.placeholder')
  const dock = registered.find(r => r.name === 'conversation.composer.dock')
  const pair = registered.find(r => r.name === 'shell.overlay')
  const main = registered.find(r => r.name === 'main')
  const side = registered.find(r => r.name === 'sidebar.panellist')
  assert.ok(at && overlay && before && placeholder && dock && pair && main && side, 'all eight slots registered')

  // §10.7 exact ids / orders
  assert.equal(at.options.id, 'pluribus-at')
  assert.equal(at.options.order, 60)
  assert.equal(overlay.options.id, 'pluribus-members')
  assert.equal(overlay.options.order, 10)
  assert.equal(before.options.select && typeof before.options.select, 'function', 'chat.user.before has a pure select')
  assert.equal(placeholder.options.select && typeof placeholder.options.select, 'function', 'input.placeholder has a pure select')
  assert.equal(dock.options.id, 'pluribus-tasks')
  assert.equal(dock.options.order, 20)
  assert.equal(pair.options.id, 'pluribus.pair-request')
  assert.equal(main.options.key, 'pluribus')
  assert.equal(side.options.id, 'pluribus')
  assert.equal(side.options.order, 30)
  assert.equal(side.options.label(), '同乐者', 'sidebar label localized')
  for (const r of [at, overlay, before, placeholder, dock, pair, main, side]) {
    assert.equal(typeof r.component, 'function', `${r.name} has a component`)
  }
  // the @ button and the overlay are independent entries of two separate list slots
  assert.notEqual(at.options.id, overlay.options.id)
  assert.ok(!registered.some(r => /^sidebar\.panel\./.test(r.name || '')), 'no sidebar.panel.* factory slot registrations')
  assert.equal(dicts.pluribus.zh['view.pluribus'], '同乐者')
  assert.equal(dicts.pluribus.en['view.pluribus'], 'Pluribus')
})

test('sidebar icon renders an inline svg that follows the requested size', () => {
  const { exports } = loadBundle()
  const { registered } = applyPlugin(exports)
  const side = registered.find(r => r.name === 'sidebar.panellist')
  const Icon = side.component
  for (const size of [16, 18, undefined]) {
    const tree = Icon({ size, active: false })
    assert.equal(tree.type, 'svg')
    const expected = typeof size === 'number' ? size : 16
    assert.equal(tree.props.width, expected)
    assert.equal(tree.props.height, expected)
    assert.equal(tree.props.viewBox, '0 0 16 16')
    assert.equal(tree.props['aria-hidden'], 'true')
    const children = []
    walk(tree, (n) => { if (n && typeof n === 'object' && (n.type === 'path' || n.type === 'rect' || n.type === 'circle')) children.push(n) })
    assert.ok(children.length >= 3, 'icon draws its shapes')
    for (const shape of children) {
      assert.ok(shape.props.stroke === 'currentColor' || shape.props.fill === 'currentColor', 'icon uses currentColor')
    }
  }
})

test('zh and en dictionaries have identical, complete key sets', () => {
  const { exports } = loadBundle()
  const { dicts } = applyPlugin(exports)
  const { zh, en } = dicts.pluribus
  assert.deepEqual(plain(Object.keys(zh).sort()), plain(Object.keys(en).sort()))
  for (const [key, value] of Object.entries(zh)) {
    assert.equal(typeof value, 'string', `zh.${key}`)
    assert.ok(value.length > 0, `zh.${key} empty`)
    assert.equal(typeof en[key], 'string', `en.${key}`)
    assert.ok(en[key].length > 0, `en.${key} empty`)
  }
  assert.ok(zh['room.invite.submit'] && en['room.invite.submit'], 'room invite copy in both locales')
  assert.ok(zh['lan.title'] && en['lan.title'], 'LAN copy in both locales')
  assert.ok(zh['at.title'] && en['at.title'], '@ overlay copy in both locales')
  assert.ok(zh['pair.request.title'] && en['pair.request.title'], 'pair request copy in both locales')
  // every literal t('...') call in the bundle resolves in both dictionaries
  const literal = /t\('([^']+)'\)/g
  let match
  while ((match = literal.exec(source)) !== null) {
    const key = match[1]
    assert.ok(key in zh, `literal key "${key}" missing from zh`)
    assert.ok(key in en, `literal key "${key}" missing from en`)
  }
  // dynamic status labels
  for (const status of ['queued', 'sent', 'awaiting-confirm', 'running', 'done', 'failed', 'cancelled', 'rejected']) {
    assert.ok(`task.status.${status}` in zh, `zh missing task.status.${status}`)
    assert.ok(`task.status.${status}` in en, `en missing task.status.${status}`)
  }
})

test('bundle keeps platform imports and DOM usage out; CSS uses DSH tokens + focus-visible', () => {
  assert.ok(!source.includes("@deepseek-ai/"), 'no @deepseek-ai require')
  assert.ok(!/\bdocument\./.test(source), 'no DOM access: the overlay is portaled via the slot-provided useDocumentPortal hook, not document.*')
  assert.ok(!/querySelector|getElementById|createElement\('div'\)/.test(source), 'no raw DOM element creation')
  const { exports } = loadBundle()
  const { css } = exports.__test
  for (const token of [
    '--dsw-radius-md', '--dsw-radius-sm', '--dsw-alias-button-primary-fill',
    '--dsw-alias-button-primary-hover', '--dsw-alias-interactive-bg-hover',
    '--dsw-alias-interactive-bg-active', '--dsw-elevation-prominent', 'focus-visible',
  ]) {
    assert.ok(css.includes(token), `css should use ${token}`)
  }
  for (const cls of ['.pluribus-panel', '.pluribus-menu', '.pluribus-input', '.pluribus-check', '.pluribus-code', '.pluribus-lan-addr',
    '.pluribus-members', '.pluribus-at-btn', '.pluribus-source', '.pluribus-dock', '.pluribus-pair-dialog']) {
    assert.ok(css.includes(cls), `css should define ${cls}`)
  }
  // the @ overlay uses the slot's document-portal hook when present, and a fixed
  // position fallback when it is not (so no document.* is needed in the bundle).
  assert.match(source, /useDocumentPortal/, 'uses the slot-provided portal hook')
  assert.match(css, /\.pluribus-members \{[^}]*position:fixed/, 'overlay falls back to position:fixed')
})

// ================================================================ pure helpers

test('inviteCandidates: excludes self and current members, maps fallbacks', () => {
  const { exports } = loadBundle()
  const { inviteCandidates } = exports.__test
  const peers = [
    { deviceId: 'me', name: 'Me' },
    { deviceId: 'p1', name: 'Windows', transport: 'lan', online: true },
    { deviceId: 'p2', transport: 'relay' },
    null,
    { name: 'no-id' },
  ]
  const room = { members: [{ deviceId: 'p1' }, { deviceId: 'me' }] }
  const list = inviteCandidates(peers, room, 'me')
  assert.deepEqual(plain(list.map(p => p.deviceId)), ['p2'])
  assert.equal(list[0].name, 'p2')
  assert.equal(list[0].transport, 'relay')
  assert.equal(list[0].online, true)
  assert.deepEqual(plain(inviteCandidates(peers, null, 'me').map(p => p.deviceId)), ['p1', 'p2'])
  assert.deepEqual(plain(inviteCandidates(undefined, { members: [] }, 'me')), [])
  assert.deepEqual(plain(inviteCandidates([{ deviceId: 'x', name: 'X' }], { members: [] }, 'me').map(p => p.deviceId)), ['x'])
})

test('lanEndpointLabels formats lanAddrs:lanPort and tolerates missing fields', () => {
  const { exports } = loadBundle()
  const { lanEndpointLabels } = exports.__test
  assert.deepEqual(plain(lanEndpointLabels({ lanPort: 8788, lanAddrs: ['192.168.50.174'] })), ['192.168.50.174:8788'])
  assert.deepEqual(plain(lanEndpointLabels({ lanPort: 8790, lanAddrs: ['10.0.0.2', '192.168.1.9'] })), ['10.0.0.2:8790', '192.168.1.9:8790'])
  assert.deepEqual(plain(lanEndpointLabels({ lanPort: 8788, lanAddrs: [] })), [])
  assert.deepEqual(plain(lanEndpointLabels({ lanPort: null, lanAddrs: ['192.168.1.9'] })), [])
  assert.deepEqual(plain(lanEndpointLabels(null)), [])
  assert.deepEqual(plain(lanEndpointLabels({ lanPort: 8788, lanAddrs: ['', null, '10.0.0.2'] })), ['10.0.0.2:8788'])
})

test('deviceEndpoint / inviteEndpoints resolve ip:port from peer cards, status and invites', () => {
  const { exports } = loadBundle()
  const { deviceEndpoint, inviteEndpoints } = exports.__test
  assert.equal(deviceEndpoint({ lanEndpoints: [{ host: '10.0.0.2', port: 8788 }], lanAddrs: ['192.168.1.9'], lanPort: 9000 }), '10.0.0.2:8788')
  assert.equal(deviceEndpoint({ lanAddrs: ['192.168.1.9'], lanPort: 8788 }), '192.168.1.9:8788')
  assert.equal(deviceEndpoint({ address: '1.2.3.4:5' }), '1.2.3.4:5')
  assert.equal(deviceEndpoint({}), '')
  assert.equal(deviceEndpoint(null), '')
  const invite = { from: { lanPort: 8788, lanAddrs: ['192.168.50.62', '10.0.0.8'] } }
  assert.deepEqual(plain(inviteEndpoints(invite)), ['192.168.50.62:8788', '10.0.0.8:8788'])
  assert.deepEqual(plain(inviteEndpoints({ from: { lanAddrs: ['1.1.1.1'] } })), [])
  assert.deepEqual(plain(inviteEndpoints(null)), [])
})

test('unreadCounts: unseen rooms start at lastSeq (no badge), then count new seqs', () => {
  const { exports } = loadBundle()
  const { unreadCounts } = exports.__test
  const rooms = [{ id: 'r1', lastSeq: 5 }, { id: 'r2', lastSeq: 0 }, { id: 'r3' }, { id: 'r4', lastSeq: 9 }, null]
  assert.deepEqual(plain(unreadCounts(rooms, {})), { r1: 0, r2: 0, r3: 0, r4: 0 })
  assert.deepEqual(plain(unreadCounts(rooms, { r1: 2, r2: 0, r3: 0, r4: 12 })), { r1: 3, r2: 0, r3: 0, r4: 0 })
  assert.deepEqual(plain(unreadCounts([], {})), {})
  assert.deepEqual(plain(unreadCounts(undefined, undefined)), {})
})

test('toggleId adds/removes without mutating the input array', () => {
  const { exports } = loadBundle()
  const { toggleId } = exports.__test
  const original = ['p1']
  const added = toggleId(original, 'p2')
  assert.deepEqual(plain(added), ['p1', 'p2'])
  assert.deepEqual(original, ['p1'], 'input not mutated')
  assert.deepEqual(plain(toggleId(added, 'p1')), ['p2'])
  assert.deepEqual(plain(toggleId(undefined, 'x')), ['x'])
  assert.deepEqual(plain(toggleId([], 'x')), ['x'])
})

test('applySnapshot keeps messages and merges poll fields; new v3 arrays survive', () => {
  const { exports } = loadBundle()
  const { applySnapshot } = exports.__test
  const prev = {
    status: null, rooms: [], peers: [], tasks: [],
    binding: { roomId: 'old' },
    messages: [{ id: 'm-keep', seq: 1, text: 'keep me' }],
  }
  const snap = {
    status: { deviceId: 'd1', lanPort: 8788 },
    rooms: [{ id: 'r1', title: 'R1' }],
    peers: [{ deviceId: 'p1' }],
    tasks: [{ id: 't1' }],
    groups: [{ id: 'g1', name: 'G' }],
    discovered: [{ deviceId: 'd9' }],
    pendingInvites: [{ inviteId: 'i1' }],
    blocked: ['x'],
    bindings: { 'sess-1': { roomId: 'r1' } },
  }
  const next = applySnapshot(prev, snap, 'sess-1')
  assert.deepEqual(plain(next.messages), plain(prev.messages), 'messages must survive an events.poll merge')
  assert.deepEqual(plain(next.rooms), plain(snap.rooms))
  assert.deepEqual(plain(next.peers), plain(snap.peers))
  assert.deepEqual(plain(next.tasks), plain(snap.tasks))
  assert.deepEqual(plain(next.groups), plain(snap.groups))
  assert.deepEqual(plain(next.discovered), plain(snap.discovered))
  assert.deepEqual(plain(next.pendingInvites), plain(snap.pendingInvites))
  assert.deepEqual(plain(next.blocked), plain(snap.blocked))
  assert.deepEqual(plain(next.binding), { roomId: 'r1' })
  assert.equal(next.status.lanPort, 8788)
  assert.deepEqual(plain(prev.messages), [{ id: 'm-keep', seq: 1, text: 'keep me' }], 'prev not mutated')

  const unbound = applySnapshot(next, { ...snap, bindings: {} }, 'sess-1')
  assert.equal(unbound.binding, null)
  assert.deepEqual(plain(unbound.messages), plain(prev.messages))

  const safe = applySnapshot(prev, undefined, 'sess-1')
  assert.deepEqual(plain(safe.messages), plain(prev.messages))
  assert.deepEqual(plain(safe.rooms), [])
  assert.deepEqual(plain(safe.tasks), [])
  const fromNull = applySnapshot(null, snap, 'sess-1')
  assert.deepEqual(plain(fromNull.messages), [])
  assert.deepEqual(plain(fromNull.rooms), plain(snap.rooms))
  assert.deepEqual(plain(fromNull.binding), { roomId: 'r1' })
})

test('sameBinding compares roomId presence', () => {
  const { exports } = loadBundle()
  const { sameBinding } = exports.__test
  assert.equal(sameBinding(null, undefined), true)
  assert.equal(sameBinding({ roomId: 'a' }, { roomId: 'a', joinedAt: 9 }), true)
  assert.equal(sameBinding({ roomId: 'a' }, { roomId: 'b' }), false)
  assert.equal(sameBinding(null, { roomId: 'a' }), false)
  assert.equal(sameBinding({ roomId: 'a' }, null), false)
})

test('applyPanelSnapshot merges poll data and keeps bindings (never drops fields)', () => {
  const { exports } = loadBundle()
  const { applyPanelSnapshot } = exports.__test
  const prev = { status: { deviceId: 'd1' }, rooms: [], peers: [], tasks: [], bindings: { s1: { roomId: 'r1' } }, extra: 1 }
  const snap = {
    status: { deviceId: 'd2', lanPort: 8788 },
    rooms: [{ id: 'r1', lastSeq: 3 }],
    peers: [{ deviceId: 'p1' }],
    tasks: [{ id: 't1', status: 'running' }],
    groups: [{ id: 'g1' }], discovered: [{ deviceId: 'd9' }], pendingInvites: [{ inviteId: 'i1' }], blocked: ['b'],
  }
  const next = applyPanelSnapshot(prev, snap)
  assert.equal(next.extra, 1, 'unrelated fields survive')
  assert.equal(next.status.deviceId, 'd2')
  assert.deepEqual(plain(next.rooms), plain(snap.rooms))
  assert.deepEqual(plain(next.peers), plain(snap.peers))
  assert.deepEqual(plain(next.tasks), plain(snap.tasks))
  assert.deepEqual(plain(next.groups), plain(snap.groups))
  assert.deepEqual(plain(next.discovered), plain(snap.discovered))
  assert.deepEqual(plain(next.pendingInvites), plain(snap.pendingInvites))
  assert.deepEqual(plain(next.blocked), plain(snap.blocked))
  assert.deepEqual(plain(next.bindings), { s1: { roomId: 'r1' } }, 'bindings survive a snapshot without bindings')
  const withBindings = applyPanelSnapshot(next, { ...snap, bindings: { s1: { roomId: 'r2' } } })
  assert.deepEqual(plain(withBindings.bindings), { s1: { roomId: 'r2' } })
  const safe = applyPanelSnapshot(prev, null)
  assert.deepEqual(plain(safe.rooms), [])
  assert.deepEqual(plain(safe.bindings), { s1: { roomId: 'r1' } })
  const empty = applyPanelSnapshot(null, undefined)
  assert.equal(empty.status, null)
  assert.deepEqual(plain(empty.rooms), [])
  assert.deepEqual(plain(empty.bindings), {})
})

test('seedSeen seeds each room at its lastSeq; unreadCounts then counts only newer messages', () => {
  const { exports } = loadBundle()
  const { seedSeen, unreadCounts } = exports.__test
  const rooms = [{ id: 'r1', lastSeq: 5 }, { id: 'r2', lastSeq: 0 }]
  const seen = seedSeen({}, rooms)
  assert.deepEqual(plain(seen), { r1: 5, r2: 0 })
  assert.deepEqual(plain(unreadCounts(rooms, seen)), { r1: 0, r2: 0 })
  const moved = [{ id: 'r1', lastSeq: 7 }, { id: 'r2', lastSeq: 0 }]
  assert.deepEqual(plain(unreadCounts(moved, seen)), { r1: 2, r2: 0 })
  const kept = seedSeen({ r1: 6 }, moved)
  assert.equal(kept.r1, 6)
  assert.equal(kept.r2, 0)
  assert.deepEqual(plain(seedSeen(undefined, undefined)), {})
})

test('seedSeenFromReads: prefers the Host-persisted read cursor and never goes below lastSeq baseline', async () => {
  const { exports } = loadBundle()
  const f = exports.__test.seedSeenFromReads
  const rooms = [{ id: 'r1', lastSeq: 50 }, { id: 'r2', lastSeq: 10 }]
  const out = f({}, rooms, { r1: 20 })
  assert.equal(out.r1, 20)
  assert.equal(out.r2, 10)
  assert.equal(f({ r1: 30 }, [{ id: 'r1', lastSeq: 50 }], { r1: 20 }).r1, 30)
  const fallback = f({}, rooms, null)
  assert.equal(fallback.r1, 50)
  assert.equal(fallback.r2, 10)
})

test('lastMessageOf / messagePreview / stampLabel pick and format the latest message', () => {
  const { exports } = loadBundle()
  const { lastMessageOf, messagePreview, stampLabel } = exports.__test
  const msgs = [
    { id: 'a', seq: 1, sender: { name: 'Mac' }, text: 'first' },
    { id: 'c', seq: 9, sender: { name: 'Win', deviceId: 'p1' }, text: 'third\nline   here' },
    { id: 'b', seq: 4, sender: { name: 'Mac' }, text: 'second' },
    null,
  ]
  const last = lastMessageOf(msgs)
  assert.equal(last.id, 'c')
  assert.equal(messagePreview(last), 'Win: third line here')
  assert.equal(messagePreview(last, 8), 'Win: thi…')
  assert.equal(messagePreview(null), '')
  assert.equal(messagePreview({ seq: 1, text: 'no sender' }), 'no sender')
  assert.equal(messagePreview({ seq: 1, sender: { name: 'OnlyName' } }), 'OnlyName')
  assert.equal(lastMessageOf(undefined), null)
  assert.equal(lastMessageOf([]), null)

  const now = new Date(2026, 11, 21, 10, 30, 0).getTime()
  assert.equal(stampLabel(new Date(2026, 11, 21, 9, 5, 0).getTime(), now), '09:05')
  assert.equal(stampLabel(new Date(2026, 11, 20, 23, 59, 0).getTime(), now), '12/20 23:59')
  assert.equal(stampLabel('not a date', now), '')
  assert.equal(stampLabel(undefined, now), '')
})

test('panelTaskGroups splits pending / active / recent, newest first, recent capped', () => {
  const { exports } = loadBundle()
  const { panelTaskGroups } = exports.__test
  const tasks = [
    { id: 't1', status: 'awaiting-confirm', createdAt: 100 },
    { id: 't2', status: 'awaiting-confirm', createdAt: 300 },
    { id: 't3', status: 'running', startedAt: 200, createdAt: 200 },
    { id: 't4', status: 'queued', createdAt: 50 },
    { id: 't5', status: 'done', finishedAt: 400, createdAt: 10 },
    { id: 't6', status: 'failed', finishedAt: 350, createdAt: 20 },
    { id: 't7', status: 'cancelled', finishedAt: 150, createdAt: 30 },
    { id: 't8', status: 'rejected', finishedAt: 250, createdAt: 40 },
    null,
  ]
  const g = panelTaskGroups(tasks, 2)
  assert.deepEqual(plain(g.pending.map(t => t.id)), ['t2', 't1'])
  assert.deepEqual(plain(g.active.map(t => t.id)), ['t3', 't4'])
  assert.deepEqual(plain(g.recent.map(t => t.id)), ['t5', 't6'])
  assert.deepEqual(plain(panelTaskGroups(undefined).pending), [])
  assert.deepEqual(plain(panelTaskGroups([])), { pending: [], active: [], recent: [] })
  assert.deepEqual(plain(panelTaskGroups(tasks, 0).recent), [])
})

test('taskIsLocal: tasks addressed elsewhere (or unknown target) are not actionable locally', () => {
  const { exports } = loadBundle()
  const { taskIsLocal } = exports.__test
  assert.equal(taskIsLocal({ id: 't', toDeviceId: 'me' }, 'me'), true)
  assert.equal(taskIsLocal({ id: 't' }, 'me'), true)
  assert.equal(taskIsLocal({ id: 't', toDeviceId: 'peer' }, 'me'), false)
  assert.equal(taskIsLocal(null, 'me'), false)
})

test('boundSessionForRoom: bindings map first, then the room binding table for this device', () => {
  const { exports } = loadBundle()
  const { boundSessionForRoom } = exports.__test
  const room = { id: 'r1', bindings: [{ deviceId: 'me', sessionId: 'from-room' }, { deviceId: 'peer', sessionId: 'other' }] }
  assert.equal(boundSessionForRoom(room, { s9: { roomId: 'r1' } }, 'me'), 's9')
  assert.equal(boundSessionForRoom(room, {}, 'me'), 'from-room')
  assert.equal(boundSessionForRoom(room, { s9: { roomId: 'other' } }, 'me'), 'from-room')
  assert.equal(boundSessionForRoom({ id: 'r1', bindings: [{ deviceId: 'peer', sessionId: 'other' }] }, {}, 'me'), null)
  assert.equal(boundSessionForRoom(null, {}, 'me'), null)
  assert.equal(boundSessionForRoom(room, undefined, 'me'), 'from-room')
})

test('openSessionAction returns a bound opener only when uiWorkspace is injected', () => {
  const { exports } = loadBundle()
  const { openSessionAction, openManagePage } = exports.__test
  assert.equal(openSessionAction({}), null)
  assert.equal(openSessionAction({ get: () => undefined }), null)
  assert.equal(openSessionAction({ get: () => ({}) }), null)
  const calls = []
  const ui = { openSession: (id) => calls.push(id) }
  const open = openSessionAction({ get: (name) => (name === 'uiWorkspace' ? ui : undefined) })
  assert.equal(typeof open, 'function')
  open('sess-1')
  assert.deepEqual(calls, ['sess-1'])
  assert.equal(openSessionAction({ get: () => { throw new Error('nope') } }), null)

  // openManagePage → ctx.layout.selectPanel('pluribus') (or ctx.get('layout'))
  const picked = []
  assert.equal(openManagePage({ get: (n) => (n === 'layout' ? { selectPanel: id => picked.push(id) } : undefined) }), true)
  assert.deepEqual(picked, ['pluribus'])
  assert.equal(openManagePage({ layout: { selectPanel: id => picked.push(id) } }), true)
  assert.deepEqual(picked, ['pluribus', 'pluribus'])
  assert.equal(openManagePage({}), false)
  assert.equal(openManagePage({ get: () => { throw new Error('x') } }), false)
})

test('busyDeviceIds counts queued/running tasks per target device only', async () => {
  const { exports } = loadBundle()
  const f = exports.__test.busyDeviceIds
  const tasks = [
    { id: 'a', status: 'running', toDeviceId: 'd1' },
    { id: 'b', status: 'queued', toDeviceId: 'd1' },
    { id: 'c', status: 'done', toDeviceId: 'd1' },
    { id: 'd', status: 'awaiting-confirm', toDeviceId: 'd2' },
    { id: 'e', status: 'running' },
  ]
  const out = f(tasks)
  assert.equal(out.d1, 2)
  assert.equal(out.d2, undefined)
  assert.equal(Object.keys(out).length, 1)
  assert.equal(Object.keys(f(null)).length, 0)
})

// ================================================================ @ dispatch (1.10)

test('memberSections: 全体成员 / built-in 本地 + shared groups / devices, with search', () => {
  const { exports } = loadBundle()
  const { memberSections, flattenMembers } = exports.__test
  const status = { deviceId: 'me', deviceName: 'MacBook', lanPort: 8788, lanAddrs: ['192.168.50.174'] }
  const peers = [
    { deviceId: 'p1', name: 'Windows', transport: 'lan', online: true, lanPort: 8788, lanAddrs: ['192.168.50.200'] },
    { deviceId: 'p2', name: 'Linux', transport: 'relay', online: false },
    { deviceId: 'me', name: 'MacBook' }, // self in peers is ignored (already listed from status)
  ]
  const groups = [{ id: 'g1', name: '前端组', memberDeviceIds: ['me', 'p1'] }]
  const s = memberSections({ status, peers, groups })
  assert.equal(s.all.kind, 'all')
  assert.equal(s.all.token, '全体成员')
  assert.deepEqual(plain(s.groups.map(g => g.name)), ['本地', '前端组'])
  assert.equal(s.groups[0].builtin, true)
  assert.equal(s.groups[1].builtin, false)
  assert.deepEqual(plain(s.devices.map(d => d.name)), ['MacBook', 'Windows', 'Linux'])
  assert.equal(s.devices[0].isSelf, true)
  assert.equal(s.devices[1].endpoint, '192.168.50.200:8788')
  assert.equal(s.devices[1].online, true)
  assert.equal(s.devices[2].online, false)
  // tokens are the plain names
  assert.deepEqual(plain(flattenMembers(s).map(i => i.token || i.name)), ['全体成员', '本地', '前端组', 'MacBook', 'Windows', 'Linux'])
  // search filters all three sections
  const hit = memberSections({ status, peers, groups, query: '前端' })
  assert.equal(hit.all, null)
  assert.deepEqual(plain(hit.groups.map(g => g.name)), ['前端组'])
  assert.deepEqual(plain(hit.devices.map(d => d.name)), [])
  const hitDevice = memberSections({ status, peers, groups, query: 'win' })
  assert.deepEqual(plain(hitDevice.devices.map(d => d.name)), ['Windows'])
  assert.deepEqual(plain(hitDevice.groups.map(g => g.name)), [])
  assert.equal(hitDevice.all, null)
  const hitEp = memberSections({ status, peers, groups, query: '50.200' })
  assert.deepEqual(plain(hitEp.devices.map(d => d.name)), ['Windows'])
  // empty / missing input never throws
  assert.deepEqual(plain(memberSections({}).groups.map(g => g.name)), ['本地'])
  assert.deepEqual(plain(memberSections().devices), [])
})

test('insertPlainMention inserts plain text "@name " via insertText + captureInsertion first', () => {
  const { exports } = loadBundle()
  const { insertPlainMention } = exports.__test
  const log = []
  const actions = {
    captureInsertion: () => { log.push('capture'); return { rev: 7, from: 0, to: 0 } },
    insertText: (text, span) => { log.push(['insert', text, span]); return true },
    setDraft: (t) => log.push(['setDraft', t]),
  }
  const res = insertPlainMention(actions, 'Windows')
  assert.deepEqual(plain(res), { ok: true, via: 'insertText', text: '@Windows ' })
  assert.equal(log[0], 'capture')
  assert.deepEqual(plain(log[1]), ['insert', '@Windows ', { rev: 7, from: 0, to: 0 }])
  assert.equal(log.length, 2, 'setDraft not called when insertText succeeds')
})

test('insertPlainMention falls back to setDraft (DSH InputActions), then to manual', () => {
  const { exports } = loadBundle()
  const { insertPlainMention } = exports.__test
  // insertText returns false (draft changed) → setDraft
  const log = []
  const res = insertPlainMention({
    captureInsertion: () => ({}),
    insertText: () => false,
    setDraft: (t) => log.push(t),
  }, '前端组')
  assert.deepEqual(plain(res), { ok: true, via: 'setDraft', text: '@前端组 ' })
  assert.deepEqual(log, ['@前端组 '])
  // insertText throws → setDraft
  const log2 = []
  const res2 = insertPlainMention({ captureInsertion: () => ({}), insertText: () => { throw new Error('stale') }, setDraft: t => log2.push(t) }, 'Linux')
  assert.equal(res2.via, 'setDraft')
  assert.deepEqual(log2, ['@Linux '])
  // no inputActions at all → manual
  assert.deepEqual(plain(insertPlainMention(null, 'Windows')), { ok: false, via: 'manual', text: '@Windows ' })
  assert.deepEqual(plain(insertPlainMention({}, 'Windows')), { ok: false, via: 'manual', text: '@Windows ' })
  // only setDraft available
  const log3 = []
  const res3 = insertPlainMention({ setDraft: t => log3.push(t) }, '本地')
  assert.equal(res3.via, 'setDraft')
  assert.deepEqual(log3, ['@本地 '])
})

test('@ button toggles the overlay open state for its session only', async () => {
  const mock = createMockHost()
  const rt = mountSlot('conversation.input.left', { rpc: mock.rpc, sessionId: 'sess-1' })
  try {
    const tree = await rt.settle()
    const btn = findAll(tree, n => n.type === 'button' && String(n.props.className).includes('pluribus-at-btn'))[0]
    assert.ok(btn, '@ button rendered')
    assert.equal(btn.props['aria-expanded'], false)
    assert.equal(textOf(btn).trim(), '@')
    btn.props.onClick()
    const after = await rt.settle()
    const btn2 = findAll(after, n => n.type === 'button' && String(n.props.className).includes('pluribus-at-btn'))[0]
    assert.equal(btn2.props['aria-expanded'], true)
    assert.equal(rt.exports.__test.atMenu.isOpen('sess-1'), true)
    assert.equal(rt.exports.__test.atMenu.isOpen('sess-2'), false)
    btn2.props.onClick()
    assert.equal(rt.exports.__test.atMenu.isOpen('sess-1'), false)
  } finally {
    rt.exports.__test.atMenu.set('sess-1', false)
    rt.unmount()
  }
})

test('MembersOverlay: renders 全体成员 / 分组 / 设备 with online dot, IP, transport + search + 管理分组', async () => {
  const mock = createMockHost()
  const rt = mountSlot('conversation.input.overlay', { rpc: mock.rpc, sessionId: 'sess-1', extraProps: { inputActions: {} } })
  try {
    // closed → nothing rendered
    assert.equal(rt.tree, null)
    rt.exports.__test.atMenu.set('sess-1', true)
    const tree = await rt.settle(20)
    const text = textOf(tree)
    assert.ok(text.includes('全体成员'), '全体成员 row')
    assert.ok(text.includes('分组'), '分组 heading')
    assert.ok(text.includes('前端组'), 'shared group row')
    assert.ok(text.includes('本地'), 'built-in 本地 row')
    assert.ok(text.includes('设备'), '设备 heading')
    assert.ok(text.includes('MacBook'), 'self device')
    assert.ok(text.includes('Windows') && text.includes('Linux'), 'peer devices')
    assert.ok(text.includes('192.168.50.200:8788'), 'device endpoint ip:port')
    assert.ok(text.includes('局域网直连') && text.includes('经中继'), 'transport labels')
    assert.ok(text.includes('管理分组…'), 'manage groups entry')
    // search input exists and filters the rows
    const search = findAll(tree, n => n.type === 'input' && String(n.props.className).includes('pluribus-members-search'))[0]
    assert.ok(search, 'search input')
    search.props.onChange({ target: { value: '前端' } })
    const filtered = await rt.settle()
    assert.ok(textOf(filtered).includes('前端组'))
    assert.ok(!textOf(filtered).includes('Windows'), 'search filtered devices out')
    // clicking a device row inserts plain text through inputActions
    const inserted = []
    const rt2 = mountSlot('conversation.input.overlay', {
      rpc: mock.rpc, sessionId: 'sess-1',
      extraProps: { inputActions: { captureInsertion: () => ({}), insertText: (t) => { inserted.push(t); return true }, setDraft: t => inserted.push(['set', t]) } },
    })
    try {
      rt2.exports.__test.atMenu.set('sess-1', true)
      const t2 = await rt2.settle(20)
      const row = findAll(t2, n => n.type === 'button' && textOf(n).trim().startsWith('Windows'))[0]
      assert.ok(row, 'Windows member row is a button')
      row.props.onClick()
      assert.deepEqual(inserted, ['@Windows '], 'plain @名字 text inserted (no markup)')
      assert.equal(rt2.exports.__test.atMenu.isOpen('sess-1'), false, 'overlay closes after choosing')
    } finally { rt2.exports.__test.atMenu.set('sess-1', false); rt2.unmount() }
  } finally {
    rt.exports.__test.atMenu.set('sess-1', false)
    rt.unmount()
  }
})

test('MembersOverlay: selection falls back to setDraft, then shows the manual hint', async () => {
  const mock = createMockHost()
  const rt = mountSlot('conversation.input.overlay', {
    rpc: mock.rpc, sessionId: 'sess-1', extraProps: { inputActions: { setDraft: () => {} } },
  })
  try {
    rt.exports.__test.atMenu.set('sess-1', true)
    let tree = await rt.settle(20)
    const all = findAll(tree, n => n.type === 'button' && textOf(n).trim().startsWith('全体成员'))[0]
    assert.ok(all, '全体成员 row')
    all.props.onClick()
    assert.equal(rt.exports.__test.atMenu.isOpen('sess-1'), false, 'setDraft path closes the overlay')
  } finally { rt.exports.__test.atMenu.set('sess-1', false); rt.unmount() }

  const rt2 = mountSlot('conversation.input.overlay', { rpc: mock.rpc, sessionId: 'sess-1', extraProps: { inputActions: {} } })
  try {
    rt2.exports.__test.atMenu.set('sess-1', true)
    let tree = await rt2.settle(20)
    const all = findAll(tree, n => n.type === 'button' && textOf(n).trim().startsWith('全体成员'))[0]
    all.props.onClick()
    tree = await rt2.settle()
    assert.equal(rt2.exports.__test.atMenu.isOpen('sess-1'), true, 'overlay stays open when insertion is impossible')
    assert.ok(textOf(tree).includes('请手动输入 @全体成员'), 'manual fallback hint shown')
  } finally { rt2.exports.__test.atMenu.set('sess-1', false); rt2.unmount() }
})

test('MembersOverlay: ↑↓/Enter/Esc only while open — window keydown listener mounted and removed', async () => {
  const mock = createMockHost()
  const rt = mountSlot('conversation.input.overlay', {
    rpc: mock.rpc, sessionId: 'sess-1',
    extraProps: { inputActions: { captureInsertion: () => ({}), insertText: () => true } },
  })
  try {
    const count = () => (rt.windowListeners.keydown || []).length
    assert.equal(count(), 0, 'no window keydown listener while closed')
    rt.exports.__test.atMenu.set('sess-1', true)
    await rt.settle(20)
    assert.equal(count(), 1, 'listener mounted only while open')
    const handler = rt.windowListeners.keydown[0]
    // ArrowDown moves the active row, Enter selects it → inserts the token of that row
    const inserted = []
    const rt2 = mountSlot('conversation.input.overlay', {
      rpc: mock.rpc, sessionId: 'sess-1',
      extraProps: { inputActions: { captureInsertion: () => ({}), insertText: (t) => { inserted.push(t); return true } } },
    })
    try {
      rt2.exports.__test.atMenu.set('sess-1', true)
      await rt2.settle(20)
      const h2 = rt2.windowListeners.keydown[0]
      let prevented = 0
      const ev = (key) => ({ key, preventDefault: () => { prevented += 1 } })
      h2(ev('ArrowDown'))
      await rt2.settle()
      h2(ev('Enter'))
      await rt2.settle()
      assert.deepEqual(inserted, ['@本地 '], 'first ArrowDown → built-in 本地, Enter inserts it')
      assert.equal(prevented, 2, 'both ArrowDown and Enter are taken over by the open overlay')
      assert.equal(rt2.exports.__test.atMenu.isOpen('sess-1'), false, 'Enter closed the overlay')
      assert.equal((rt2.windowListeners.keydown || []).length, 0, 'listener removed after close')
    } finally { rt2.exports.__test.atMenu.set('sess-1', false); rt2.unmount() }
    // Esc closes without inserting
    let prevented = false
    handler({ key: 'Escape', preventDefault: () => { prevented = true } })
    await rt.settle()
    assert.equal(prevented, true)
    assert.equal(rt.exports.__test.atMenu.isOpen('sess-1'), false)
    assert.equal(count(), 0, 'listener cleaned up')
  } finally { rt.exports.__test.atMenu.set('sess-1', false); rt.unmount() }
})

test('MembersOverlay: portals through the slot-provided useDocumentPortal hook (no document.* in the bundle)', async () => {
  const mock = createMockHost()
  let portalCalls = 0
  const Portal = (props) => { portalCalls += 1; return { type: 'portal', props: { children: props.children } } }
  const rt = mountSlot('conversation.input.overlay', {
    rpc: mock.rpc, sessionId: 'sess-1', extraProps: { inputActions: {}, useDocumentPortal: () => Portal },
  })
  try {
    rt.exports.__test.atMenu.set('sess-1', true)
    const tree = await rt.settle(20)
    let portal = null
    walk(tree, (n) => { if (!portal && n && n.type === 'portal') portal = n })
    assert.ok(portalCalls >= 1, 'the document portal from props is used')
    assert.ok(portal, 'overlay rendered through the portal component')
    assert.ok(textOf(portal).includes('全体成员'), 'overlay content inside the portal')
    assert.ok(textOf(portal).includes('管理分组…'))
  } finally { rt.exports.__test.atMenu.set('sess-1', false); rt.unmount() }
})

test('PluribusPanel: group + room edit drafts survive a poll refresh (2.1)', async () => {
  const mock = createMockHost()
  const rt = mountSlot('main', { rpc: mock.rpc })
  try {
    await rt.settle(30)
    const groupInput = findAll(rt.tree, n => n.type === 'input' && n.props.value === '前端组')[0]
    assert.ok(groupInput, 'group name input prefilled')
    groupInput.props.onChange({ target: { value: '草稿组' } })
    const roomInput = findAll(rt.tree, n => n.type === 'input' && n.props['aria-label'] === '房间标题' && n.props.value === '发布计划')[0]
    assert.ok(roomInput, 'room title input prefilled')
    roomInput.props.onChange({ target: { value: '草稿房间' } })
    await rt.settle()
    buttonsByText(rt.tree, '刷新')[0].props.onClick()
    await rt.settle(30)
    assert.ok(findAll(rt.tree, n => n.type === 'input' && n.props.value === '草稿组').length >= 1, 'group draft not overwritten by poll')
    assert.ok(findAll(rt.tree, n => n.type === 'input' && n.props.value === '草稿房间').length >= 1, 'room draft not overwritten by poll')
    assert.equal(mock.calls.some(c => c.method === 'group.update' || c.method === 'room.rename'), false, 'no save call before pressing save')
  } finally { rt.unmount() }
})

test('MembersOverlay: 管理分组… opens the management page (layout.selectPanel) when available', async () => {
  const mock = createMockHost()
  const picked = []
  const rt = mountSlot('conversation.input.overlay', {
    rpc: mock.rpc, sessionId: 'sess-1',
    service: { layout: { selectPanel: (id) => picked.push(id) } },
    extraProps: { inputActions: {} },
  })
  try {
    rt.exports.__test.atMenu.set('sess-1', true)
    const tree = await rt.settle(20)
    const manage = findAll(tree, n => n.type === 'button' && textOf(n).trim() === '管理分组…')[0]
    assert.ok(manage, '管理分组… row')
    manage.props.onClick()
    assert.deepEqual(picked, ['pluribus'], 'management page selected')
    assert.equal(rt.exports.__test.atMenu.isOpen('sess-1'), false, 'overlay closed after navigating')
  } finally { rt.exports.__test.atMenu.set('sess-1', false); rt.unmount() }
})

// ================================================================ source header / placeholder / dock

test('chat.user.before select is a pure function of the owner source kind', () => {
  const { exports } = loadBundle()
  const { selectPluribusSource, selectPlaceholder, noteBoundSessions } = exports.__test
  const src = { kind: 'pluribus', senderName: 'Windows', senderDeviceId: 'peer-1', roomName: '发布计划', seq: 4 }
  assert.equal(selectPluribusSource({ source: src, kind: 'user' }), src, 'pluribus source selected')
  assert.equal(selectPluribusSource({ source: { kind: 'user' }, kind: 'user' }), null)
  assert.equal(selectPluribusSource({ source: { kind: 'runtime-context' }, kind: 'user' }), null)
  assert.equal(selectPluribusSource({ source: undefined, kind: 'user' }), null)
  assert.equal(selectPluribusSource(undefined), null)
  // legacy xdev rows from pre-rename sessions still render
  const legacy = { kind: 'xdev', senderName: 'old' }
  assert.equal(selectPluribusSource({ source: legacy, kind: 'user' }), legacy)
  // placeholder chain: unbound sessions decline (the native placeholder must
  // survive), bound sessions get the stable static hint object
  assert.equal(selectPlaceholder({ sessionId: 'sess-1' }), null, 'unbound session declines')
  assert.equal(selectPlaceholder({}), null)
  assert.equal(selectPlaceholder(null), null)
  noteBoundSessions({ bindings: { 'sess-1': { roomId: 'room-a' } } })
  const hint = selectPlaceholder({ sessionId: 'sess-1' })
  assert.ok(hint && typeof hint === 'object')
  assert.equal(hint.hint, 'placeholder.hint')
  assert.equal(selectPlaceholder({ sessionId: 'sess-2' }), null, 'a binding-less id still declines')
  assert.equal(selectPlaceholder({ sessionId: 'sess-1' }), hint, 'stable static object')
  // a room-less binding entry (stale row) does not count as bound
  noteBoundSessions({ bindings: { 'sess-3': {} } })
  assert.equal(selectPlaceholder({ sessionId: 'sess-3' }), null)
  // a later poll that dropped the binding revokes the hint again
  noteBoundSessions({ bindings: {} })
  assert.equal(selectPlaceholder({ sessionId: 'sess-1' }), null)
  // malformed snapshots leave the previous set alone
  noteBoundSessions({ bindings: { 'sess-1': { roomId: 'room-a' } } })
  noteBoundSessions(null)
  noteBoundSessions({})
  assert.equal(selectPlaceholder({ sessionId: 'sess-1' }), hint)
})

test('SourceHeader renders avatar · device · IP:port · transport · time · type from the matched source', async () => {
  const mock = createMockHost()
  const source = { kind: 'pluribus', senderName: 'Windows', senderDeviceId: 'peer-1', roomId: 'room-a', roomName: '发布计划', seq: 4, summary: '群聊 Windows: hi' }
  const rt = mountSlot('conversation.chat.user.before', { rpc: mock.rpc, sessionId: 'sess-1', extraProps: { matched: source } })
  try {
    const tree = await rt.settle(20)
    const text = textOf(tree)
    assert.ok(text.includes('Windows'), 'sender name')
    assert.ok(text.includes('W'), 'avatar initial')
    assert.ok(text.includes('192.168.50.200:8788'), 'endpoint resolved from the peer card (Host source has no endpoint)')
    assert.ok(text.includes('局域网直连'), 'transport label')
    assert.ok(text.includes('房间消息'), 'source type label')
    assert.ok(text.includes('发布计划'), 'room name')
    assert.ok(text.includes('#4'), 'seq')
    assert.match(text, /\d\d:\d\d/, 'message time resolved from the room log by seq (Host source carries no time)')
    assert.ok(mock.calls.some(c => c.method === 'events.poll'), 'endpoint/transport looked up via events.poll')
    assert.ok(mock.calls.some(c => c.method === 'room.messages' && c.payload.roomId === 'room-a' && c.payload.sinceSeq === 3), 'message looked up by seq')
    assert.equal(findAll(tree, n => String(n.props?.className || '').includes('pluribus-source-avatar')).length, 1, 'avatar element')
  } finally { rt.unmount() }
})

test('SourceHeader: explicit endpoint/transport/time in the source win; task type + time shown', async () => {
  const mock = createMockHost()
  const source = {
    kind: 'pluribus', senderName: 'MacBook', senderDeviceId: 'dev-self',
    senderEndpoint: '10.9.9.9:8788', senderTransport: 'relay', time: 1766260000000, taskId: 'task-9', form: 'notice',
  }
  const rt = mountSlot('conversation.chat.user.before', { rpc: mock.rpc, sessionId: 'sess-1', extraProps: { matched: source } })
  try {
    const tree = await rt.settle(20)
    const text = textOf(tree)
    assert.ok(text.includes('10.9.9.9:8788'), 'explicit endpoint used')
    assert.ok(text.includes('经中继'), 'explicit transport used')
    assert.ok(text.includes('任务'), 'taskId → task type')
    assert.ok(text.includes('task-9'), 'task id')
    assert.match(text, /\d\d:\d\d/, 'time rendered')
    assert.ok(text.includes('M'), 'avatar initial')
  } finally { rt.unmount() }
})

test('SourceHeader survives a malformed source and unknown sender', async () => {
  const mock = createMockHost()
  const rt = mountSlot('conversation.chat.user.before', { rpc: mock.rpc, sessionId: 'sess-1', extraProps: { matched: null } })
  try {
    const tree = await rt.settle(10)
    const text = textOf(tree)
    assert.ok(text.includes('未知来源'), 'unknown source fallback')
    assert.ok(findAll(tree, n => String(n.props?.className || '').includes('pluribus-source')).length >= 1)
  } finally { rt.unmount() }
  const { exports } = loadBundle()
  const { sourceHeaderModel, sourceType } = exports.__test
  assert.equal(sourceType({ taskId: 't' }), 'task')
  assert.equal(sourceType({ form: 'notice' }), 'notice')
  assert.equal(sourceType({}), 'room')
  assert.equal(sourceType(null), 'room')
  const m = sourceHeaderModel({ senderName: 'Windows', senderDeviceId: 'peer-1' })
  assert.equal(m.initial, 'W')
  assert.equal(m.name, 'Windows')
  assert.equal(sourceHeaderModel(null).name, '')
})

test('conversation.input.placeholder chain renders the static @ hint (+ bound room from ctx)', async () => {
  const mock = createMockHost()
  const rt = mountSlot('conversation.input.placeholder', { rpc: mock.rpc, sessionId: 'sess-1', extraProps: { matched: { hint: 'placeholder.hint' } } })
  try {
    const tree = await rt.settle(20)
    const text = textOf(tree)
    assert.ok(text.includes('@ 派发'), 'dispatch hint')
    assert.ok(text.includes('指令写在 @ 之后'), 'command ordering hint')
    assert.ok(text.includes('已加入房间「发布计划」'), 'bound room title resolved in the component from events.poll')

    // The selector's only input is the owner (`sessionId`); the bound-session
    // set it reads is fed by the component's own events.poll.
    const { selectPlaceholder, PLACEHOLDER_HINT } = rt.exports.__test
    assert.equal(selectPlaceholder({ sessionId: 'sess-1' }), PLACEHOLDER_HINT, 'bound session elects the hint')
    assert.equal(selectPlaceholder({ sessionId: 'sess-unbound' }), null, 'unbound session keeps the native placeholder')
    // Leaving the room revokes it on the next poll.
    delete mock.db.bindings['sess-1']
    await new Promise(resolve => setTimeout(resolve, 5200))
    assert.equal(selectPlaceholder({ sessionId: 'sess-1' }), null, 'hint revoked after the binding is gone')
  } finally { rt.unmount() }
})

test('TaskDock: pending task bar renders confirm/deny, calls task.confirm with the task id', async () => {
  const tasks = [
    { id: 'task-local', roomId: 'room-a', toDeviceId: 'dev-self', fromDeviceId: 'peer-1', status: 'awaiting-confirm', instruction: '帮我跑一下构建', createdAt: 1766260000000 },
    { id: 'task-peer', roomId: 'room-a', toDeviceId: 'peer-2', status: 'awaiting-confirm', instruction: '发给别人的任务', createdAt: 1766260001000 },
  ]
  const mock = createMockHost({ tasks })
  const rt = mountSlot('conversation.composer.dock', { rpc: mock.rpc, sessionId: 'sess-1' })
  try {
    const tree = await rt.settle(20)
    const text = textOf(tree)
    assert.ok(text.includes('帮我跑一下构建'), 'local pending instruction shown')
    assert.ok(!text.includes('发给别人的任务'), 'peer-addressed awaiting-confirm task is not actionable locally')
    const allow = buttonsByText(tree, '允许')
    assert.equal(allow.length, 1, 'one local pending task → one allow button')
    allow[0].props.onClick()
    await rt.settle(30)
    assert.deepEqual(plain(mock.calls.find(c => c.method === 'task.confirm').payload), { taskId: 'task-local' })
    assert.equal(mock.db.tasks.find(t => t.id === 'task-local').status, 'queued')
    // now queued → appears as active with a cancel button
    const after = textOf(rt.tree)
    assert.ok(after.includes('帮我跑一下构建'), 'queued task still listed')
    assert.ok(after.includes('取消'), 'cancel offered for the queued task')
    assert.equal(buttonsByText(rt.tree, '允许').length, 0, 'confirmed task no longer offers 允许')
  } finally { rt.unmount() }
})

test('TaskDock: deny + cancel call the matching RPCs; waiting (undelivered) hint is shown without buttons', async () => {
  const tasks = [
    { id: 'task-local', roomId: 'room-a', toDeviceId: 'dev-self', status: 'awaiting-confirm', instruction: '待确认任务', createdAt: 1 },
    { id: 'task-run', roomId: 'room-a', toDeviceId: 'dev-self', status: 'running', instruction: '正在执行的任务', createdAt: 2 },
    { id: 'task-wait', roomId: 'room-a', toDeviceId: 'peer-2', status: 'sent', waiting: true, instruction: '等待上线任务', createdAt: 3 },
  ]
  const mock = createMockHost({ tasks })
  const rt = mountSlot('conversation.composer.dock', { rpc: mock.rpc, sessionId: 'sess-1' })
  try {
    let tree = await rt.settle(20)
    assert.ok(textOf(tree).includes('等待上线'), 'undelivered hint shown')
    assert.ok(textOf(tree).includes('等待上线任务'))
    buttonsByText(tree, '拒绝')[0].props.onClick()
    await rt.settle(30)
    assert.deepEqual(plain(mock.calls.find(c => c.method === 'task.deny').payload), { taskId: 'task-local' })
    assert.equal(mock.db.tasks.find(t => t.id === 'task-local').status, 'rejected')
    tree = rt.tree
    const cancel = buttonsByText(tree, '取消')[0]
    assert.ok(cancel, 'cancel for the running task')
    cancel.props.onClick()
    await rt.settle(30)
    assert.deepEqual(plain(mock.calls.find(c => c.method === 'task.cancel').payload), { taskId: 'task-run' })
    assert.equal(mock.db.tasks.find(t => t.id === 'task-run').status, 'cancelled')
  } finally { rt.unmount() }
})

test('TaskDock renders nothing without pending/active/waiting tasks and scopes active tasks to the bound room', async () => {
  const mock = createMockHost({ tasks: [] })
  const rt = mountSlot('conversation.composer.dock', { rpc: mock.rpc, sessionId: 'sess-1' })
  try {
    const tree = await rt.settle(20)
    assert.equal(tree, null, 'no dock when there is nothing to show')
  } finally { rt.unmount() }

  const { exports } = loadBundle()
  const { dockTasks } = exports.__test
  const tasks = [
    { id: 'p', status: 'awaiting-confirm', toDeviceId: 'me' },
    { id: 'p-other', status: 'awaiting-confirm', toDeviceId: 'peer' },
    { id: 'a', status: 'running', toDeviceId: 'me', roomId: 'r1' },
    { id: 'a-other-room', status: 'running', toDeviceId: 'me', roomId: 'r2' },
    { id: 'w', status: 'sent', waiting: true, roomId: 'r1' },
    { id: 'w-other-room', status: 'sent', waiting: true, roomId: 'r2' },
  ]
  const d = dockTasks(tasks, { selfId: 'me', roomId: 'r1' })
  assert.deepEqual(plain(d.pending.map(t => t.id)), ['p'])
  assert.deepEqual(plain(d.active.map(t => t.id)), ['a'])
  assert.deepEqual(plain(d.waiting.map(t => t.id)), ['w'])
  assert.deepEqual(plain(dockTasks(null).pending), [])
})

// ================================================================ pairing request overlay (two modes, one code side)

const makeIncoming = (over = {}) => ({
  inviteId: 'inv-1', from: { deviceId: 'peer-9', name: 'Linux Box', platform: 'linux', lanPort: 8788, lanAddrs: ['192.168.50.62'] },
  expiresAt: Date.now() + 60000, status: 'pending', flow: 'inviter-codes', ...over,
})
const makeOutgoing = (over = {}) => ({
  inviteId: 'out-1', to: { deviceId: 'peer-9', name: 'Linux Box', host: '192.168.50.62', port: 8788, lanPort: 8788, lanAddrs: ['192.168.50.62'] },
  status: 'pending', expiresAt: Date.now() + 60000, createdAt: Date.now(), legacy: false, ...over,
})

test('PairRequestOverlay (invitee): pending invite shows 同意/拒绝 ONLY — no code input, no local code before accept', async () => {
  const mock = createMockHost({ pendingInvites: [makeIncoming()] })
  const rt = mountSlot('shell.overlay', { rpc: mock.rpc })
  try {
    const tree = await rt.settle(30)
    const text = textOf(tree)
    assert.ok(text.includes('同乐者配对请求'), 'dialog title')
    assert.ok(text.includes('Linux Box'), 'inviter name')
    assert.ok(text.includes('linux'), 'platform')
    assert.ok(text.includes('192.168.50.62:8788'), 'inviter endpoint')
    assert.ok(text.includes('同意') && text.includes('拒绝'), 'only agree/reject actions')
    assert.equal(findAll(tree, n => n.type === 'input').length, 0, 'NO code input on the invited side')
    assert.ok(!text.includes('222222'), 'no local code shown before agreeing')
    assert.ok(!text.includes('333333'), 'no code shown before agreeing')
    assert.equal(mock.calls.some(c => c.method === 'lan.pairCode'), false, 'lan.pairCode never called by the invitee overlay')
    assert.equal(mock.calls.some(c => c.method === 'pair.respond'), false, 'nothing sent before a click')
    assert.equal(findAll(tree, n => n.type === 'button' && n.props.disabled === true).length, 0, 'buttons enabled')
  } finally { rt.unmount() }
})

test('PairRequestOverlay (invitee): 同意 → pair.respond {inviteId, accept:true} WITHOUT code; dialog stays open and shows the returned code + waiting text', async () => {
  const mock = createMockHost({ pendingInvites: [makeIncoming()] })
  const rt = mountSlot('shell.overlay', { rpc: mock.rpc })
  try {
    let tree = await rt.settle(30)
    buttonsByText(tree, '同意')[0].props.onClick()
    await rt.settle(40)
    const call = mock.calls.find(c => c.method === 'pair.respond')
    assert.ok(call, 'pair.respond called')
    assert.deepEqual(plain(call.payload), { inviteId: 'inv-1', accept: true }, 'exactly {inviteId, accept} — no code field ever sent')
    assert.ok(rt.tree !== null, 'dialog does NOT auto-dismiss after agreeing')
    const text = textOf(rt.tree)
    assert.ok(text.includes('333333'), 'returned 6-digit code shown')
    assert.ok(text.includes('已同意，等待对方输入配对码'), 'waiting text')
    assert.ok(text.includes('Linux Box'), 'target name kept')
    assert.ok(text.includes('关闭') && text.includes('拒绝'), 'close / reject still available')
    assert.equal(findAll(rt.tree, n => n.type === 'input').length, 0, 'still no code input on the invitee side')
  } finally { rt.unmount() }
})

test('PairRequestOverlay (invitee): accepted invite from a poll snapshot keeps showing its code; 拒绝 → pair.respond accept:false and closes', async () => {
  const mock = createMockHost({ pendingInvites: [makeIncoming({ status: 'accepted', code: '654321' })] })
  const rt = mountSlot('shell.overlay', { rpc: mock.rpc })
  try {
    let tree = await rt.settle(30)
    let text = textOf(tree)
    assert.ok(text.includes('654321'), 'accepted invite code from the poll is shown')
    assert.ok(text.includes('已同意，等待对方输入配对码'), 'waiting text')
    assert.equal(findAll(tree, n => n.type === 'input').length, 0, 'no code input')
    buttonsByText(tree, '拒绝')[0].props.onClick()
    await rt.settle(30)
    const call = mock.calls.find(c => c.method === 'pair.respond')
    assert.deepEqual(plain(call.payload), { inviteId: 'inv-1', accept: false }, 'reject payload has no code')
    assert.equal(rt.tree, null, 'dialog dismissed after rejecting')
  } finally { rt.unmount() }
})

test('PairRequestOverlay (invitee): 拒绝 on a pending invite closes and shows the next pending invite behind it', async () => {
  const mock = createMockHost({ pendingInvites: [makeIncoming(), makeIncoming({ inviteId: 'inv-2', from: { deviceId: 'peer-10', name: 'Second Box', lanPort: 8788, lanAddrs: ['192.168.50.70'] } })] })
  const rt = mountSlot('shell.overlay', { rpc: mock.rpc })
  try {
    let tree = await rt.settle(30)
    assert.ok(textOf(tree).includes('Linux Box'))
    buttonsByText(tree, '拒绝')[0].props.onClick()
    await rt.settle(40)
    assert.deepEqual(plain(mock.calls.find(c => c.method === 'pair.respond').payload), { inviteId: 'inv-1', accept: false })
    assert.ok(rt.tree !== null, 'next invite keeps the dialog open')
    assert.ok(textOf(rt.tree).includes('Second Box'), 'newer pending invite shown next')
  } finally { rt.unmount() }
})

test('PairRequestOverlay (invitee): 同意 failure keeps the dialog open with the backend error', async () => {
  const mock = createMockHost({ pendingInvites: [makeIncoming()] })
  const baseRpc = mock.rpc
  const rpc = async (api, ep, body) => {
    if (body.method === 'pair.respond') return { ok: true, value: { ok: false, reason: 'undelivered', error: 'pair accept not delivered' } }
    return baseRpc(api, ep, body)
  }
  const rt = mountSlot('shell.overlay', { rpc })
  try {
    const tree = await rt.settle(30)
    buttonsByText(tree, '同意')[0].props.onClick()
    await rt.settle(30)
    assert.ok(rt.tree !== null, 'stays open on failure')
    const text = textOf(rt.tree)
    assert.ok(text.includes('邀请未送达'), 'mapped undelivered text shown')
    assert.ok(text.includes('同意'), 'agree button still available for retry')
  } finally { rt.unmount() }
})

test('PairRequestOverlay (invitee): an expired invite shows 邀请已过期 and can be closed', async () => {
  const mock = createMockHost({ pendingInvites: [makeIncoming({ expiresAt: Date.now() - 1000 })] })
  const rt = mountSlot('shell.overlay', { rpc: mock.rpc })
  try {
    const tree = await rt.settle(30)
    const text = textOf(tree)
    assert.ok(text.includes('邀请已过期'), 'expired notice shown')
    const close = buttonsByText(tree, '关闭')[0]
    assert.ok(close, 'close button available')
    close.props.onClick()
    await rt.settle(20)
    assert.equal(rt.tree, null, 'closed')
  } finally { rt.unmount() }
})

test('PairRequestOverlay (inviter): outgoing pending opens immediately, shows 等待对方同意…, code input disabled and no pair.dial before accept', async () => {
  const mock = createMockHost({ outgoingInvites: [makeOutgoing()] })
  const rt = mountSlot('shell.overlay', { rpc: mock.rpc })
  try {
    const tree = await rt.settle(30)
    const text = textOf(tree)
    assert.ok(text.includes('Linux Box'), 'target name')
    assert.ok(text.includes('等待对方同意…'), 'pending status text')
    const input = findAll(tree, n => n.type === 'input' && String(n.props.className).includes('pluribus-pair-code-input'))[0]
    assert.ok(input, 'code input visible')
    assert.equal(input.props.disabled, true, 'input disabled until accepted')
    const pair = buttonsByText(tree, '配对')[0]
    assert.ok(pair, 'pair button rendered')
    assert.equal(pair.props.disabled, true, 'cannot submit before accepted')
    pair.props.onClick()
    await rt.settle(20)
    assert.equal(mock.calls.some(c => c.method === 'pair.dial'), false, 'pair.dial never called while pending')
    assert.ok(rt.tree !== null, 'dialog stays open')
    const cancel = buttonsByText(tree, '取消')[0]
    cancel.props.onClick()
    await rt.settle(30)
    assert.deepEqual(plain(mock.calls.find(c => c.method === 'pair.cancel').payload), { inviteId: 'out-1' })
    assert.equal(rt.tree, null, 'dismissed after cancel')
  } finally { rt.unmount() }
})

test('PairRequestOverlay (inviter): accepted → hint + input + 配对 → pair.dial {inviteId, code}; success closes', async () => {
  const mock = createMockHost({ outgoingInvites: [makeOutgoing({ status: 'accepted' })] })
  const rt = mountSlot('shell.overlay', { rpc: mock.rpc })
  try {
    let tree = await rt.settle(30)
    assert.ok(textOf(tree).includes('对方已同意，请输入配对码'), 'accepted hint')
    const input = findAll(tree, n => n.type === 'input' && String(n.props.className).includes('pluribus-pair-code-input'))[0]
    assert.equal(input.props.disabled, false, 'input enabled once accepted')
    input.props.onChange({ target: { value: '111111' } })
    tree = await rt.settle()
    const pair = buttonsByText(tree, '配对')[0]
    assert.equal(pair.props.disabled, false, 'pair enabled with a code')
    pair.props.onClick()
    await rt.settle(40)
    const call = mock.calls.find(c => c.method === 'pair.dial')
    assert.ok(call, 'pair.dial called')
    assert.deepEqual(plain(call.payload), { inviteId: 'out-1', code: '111111' })
    assert.equal(rt.tree, null, 'dialog closes after successful pair.dial')
  } finally { rt.unmount() }
})

test('PairRequestOverlay (inviter): failed pair.dial stays open and maps code-mismatch → 配对码不正确', async () => {
  const mock = createMockHost({ outgoingInvites: [makeOutgoing({ status: 'accepted' })] })
  const rt = mountSlot('shell.overlay', { rpc: mock.rpc })
  try {
    let tree = await rt.settle(30)
    let input = findAll(tree, n => n.type === 'input' && String(n.props.className).includes('pluribus-pair-code-input'))[0]
    input.props.onChange({ target: { value: '000000' } })
    tree = await rt.settle()
    buttonsByText(tree, '配对')[0].props.onClick()
    await rt.settle(40)
    assert.ok(rt.tree !== null, 'stays open for retry')
    assert.ok(textOf(rt.tree).includes('配对码不正确'), `mapped code-mismatch text: ${textOf(rt.tree).slice(0, 200)}`)
    assert.equal(mock.calls.filter(c => c.method === 'pair.dial').length, 1)
    // retry with the right code succeeds
    input = findAll(rt.tree, n => n.type === 'input' && String(n.props.className).includes('pluribus-pair-code-input'))[0]
    input.props.onChange({ target: { value: '111111' } })
    tree = await rt.settle()
    buttonsByText(tree, '配对')[0].props.onClick()
    await rt.settle(40)
    assert.equal(mock.calls.filter(c => c.method === 'pair.dial').length, 2, 'two attempts made')
    assert.equal(rt.tree, null, 'dismissed after the successful retry')
  } finally { rt.unmount() }
})

test('PairRequestOverlay (inviter): reason code-burned shows its own 「配对码已失效，请让对方重新生成」 (distinct from expired)', async () => {
  const mock = createMockHost({ outgoingInvites: [makeOutgoing({ status: 'accepted' })] })
  const rt = mountSlot('shell.overlay', { rpc: mock.rpc })
  try {
    let tree = await rt.settle(30)
    const input = findAll(tree, n => n.type === 'input' && String(n.props.className).includes('pluribus-pair-code-input'))[0]
    input.props.onChange({ target: { value: '222222' } })
    tree = await rt.settle()
    buttonsByText(tree, '配对')[0].props.onClick()
    await rt.settle(40)
    const text = textOf(rt.tree)
    assert.ok(text.includes('配对码已失效，请让对方重新生成'), `code-burned text: ${text.slice(0, 200)}`)
    assert.ok(!text.includes('已过期'), 'burned is not rendered as expired')
  } finally { rt.unmount() }
})

test('PairRequestOverlay (inviter): legacy outgoing invite shows the old-version hint', async () => {
  const mock = createMockHost({ outgoingInvites: [makeOutgoing({ legacy: true })] })
  const rt = mountSlot('shell.overlay', { rpc: mock.rpc })
  try {
    const tree = await rt.settle(30)
    const text = textOf(tree)
    assert.ok(text.includes('对方版本较旧，请改用二维码/手动方式'), 'legacy hint shown')
  } finally { rt.unmount() }
})

test('PairRequestOverlay (inviter): peer rejection closes the dialog and shows 「对方拒绝了配对邀请」', async () => {
  const mock = createMockHost({ outgoingInvites: [makeOutgoing()] })
  const rt = mountSlot('shell.overlay', { rpc: mock.rpc })
  try {
    await rt.settle(30)
    assert.ok(rt.tree !== null, 'dialog open while outgoing pending')
    // peer rejects: invite disappears from the poll and lastPairRejection names it
    mock.db.outgoingInvites = []
    mock.db.lastPairRejection = { inviteId: 'out-1', deviceId: 'peer-9', name: 'Linux Box', at: Date.now() }
    // the overlay polls every 2s; wait for the next poll, then let React settle
    await sleep(2200)
    let tree = await rt.settle(60)
    assert.ok(rt.tree !== null, 'transient notice surface stays mounted')
    assert.ok(textOf(rt.tree).includes('对方拒绝了配对邀请'), `rejection notice: ${textOf(rt.tree).slice(0, 200)}`)
    buttonsByText(rt.tree, '关闭')[0].props.onClick()
    tree = await rt.settle(20)
    assert.equal(rt.tree, null, 'notice dismissed')
  } finally { rt.unmount() }
})

test('PairRequestOverlay (inviter): expired outgoing invite auto-closes with 「邀请已过期」 notice', async () => {
  const mock = createMockHost({ outgoingInvites: [makeOutgoing({ expiresAt: Date.now() - 500 })] })
  const rt = mountSlot('shell.overlay', { rpc: mock.rpc })
  try {
    await rt.settle(30)
    assert.ok(rt.tree !== null)
    assert.ok(textOf(rt.tree).includes('邀请已过期'), 'expired notice shown')
    assert.ok(!textOf(rt.tree).includes('等待对方同意…'), 'no longer waiting')
  } finally { rt.unmount() }
})

test('PairRequestOverlay: both incoming and outgoing exist → incoming is shown first', async () => {
  const mock = createMockHost({ pendingInvites: [makeIncoming()], outgoingInvites: [makeOutgoing()] })
  const rt = mountSlot('shell.overlay', { rpc: mock.rpc })
  try {
    const tree = await rt.settle(30)
    const text = textOf(tree)
    assert.ok(text.includes('来自') || text.includes('Linux Box'))
    assert.ok(text.includes('同意'), 'incoming actions shown')
    assert.ok(text.includes('拒绝'))
    assert.equal(text.includes('等待对方同意…'), false, 'outgoing status not shown while incoming is first')
    assert.equal(findAll(tree, n => n.type === 'input').length, 0, 'no code input while incoming is shown')
  } finally { rt.unmount() }
})

test('PairRequestOverlay renders nothing without a pending/outgoing invite (and never calls pair.respond)', async () => {
  const mock = createMockHost({ pendingInvites: [], outgoingInvites: [] })
  const rt = mountSlot('shell.overlay', { rpc: mock.rpc })
  try {
    const tree = await rt.settle(20)
    assert.equal(tree, null)
    assert.equal(mock.calls.some(c => c.method === 'pair.respond'), false)
    assert.equal(mock.calls.some(c => c.method === 'pair.dial'), false)
  } finally { rt.unmount() }
})

// ================================================================ management page (2.1 / 2.3)

const sampleTasks = () => ([
  { id: 'task-local', roomId: 'room-a', toDeviceId: 'dev-self', fromDeviceId: 'peer-1', status: 'awaiting-confirm', instruction: '帮我跑一下构建', createdAt: 1766260000000 },
  { id: 'task-run', roomId: 'room-a', toDeviceId: 'dev-self', status: 'running', instruction: '正在执行的任务', createdAt: 1766260001000 },
  { id: 'task-peer', roomId: 'room-a', toDeviceId: 'peer-2', status: 'awaiting-confirm', instruction: '发给别人的任务', createdAt: 1766260002000 },
  { id: 'task-done', roomId: 'room-a', toDeviceId: 'dev-self', status: 'done', instruction: '已完成的任务', createdAt: 1766260000000, finishedAt: 1766260005000, result: { text: '结果在这里' } },
])

test('PluribusPanel: the only management page — local, pairing, devices, groups, rooms, tasks', async () => {
  const mock = createMockHost({ tasks: sampleTasks() })
  const opened = []
  const rt = mountSlot('main', { rpc: mock.rpc, service: { uiWorkspace: { openSession: (id) => opened.push(id) } } })
  try {
    const tree = await rt.settle(30)
    const text = textOf(tree)
    // local + settings
    assert.ok(text.includes('MacBook'), 'device name')
    assert.ok(text.includes('dev-self'), 'deviceId')
    assert.ok(text.includes('192.168.50.174:8788'), 'LAN address:port')
    assert.ok(text.includes('中继状态: 已连接'))
    assert.ok(text.includes('局域网监听: 已就绪'))
    for (const label of ['本机', '配对', '设备', '分组', '房间', '任务']) assert.ok(text.includes(label), `section ${label}`)
    assert.ok(text.includes('远程指令策略'), 'dispatch policy')
    assert.ok(text.includes('指令执行方式'), 'remoteCommandMode')
    assert.ok(text.includes('同步本机 Agent 回复到房间'), 'syncAgentReplies')
    assert.ok(text.includes('指令白名单'), 'commandWhitelist')
    // pairing
    assert.ok(text.includes('Linux Box'), 'discovered device listed')
    assert.ok(text.includes('邀请配对'), 'invite button')
    assert.ok(text.includes('刷新'), 'pairing card refresh button')
    assert.ok(text.includes('222222'), 'auto-generated pairing code shown on entry (unpinned)')
    assert.ok(text.includes('对方配对码'), 'manual other-code input')
    assert.ok(text.includes('配对 URI'), 'pairing URI input (third entry method)')
    assert.ok(text.includes('对方 IP'), 'IP input')
    assert.ok(text.includes('6 位配对码'), '6-digit code label')
    assert.ok(text.includes('已发出的邀请'), 'outgoing invites section')
    // personal info card (local self-defined profile; default mock is unset)
    assert.ok(text.includes('个人信息'), 'personal info section')
    assert.ok(text.includes('未设置'), 'local profile unset placeholder (not an account)')
    assert.equal(text.includes('账号不可用'), false, 'never the DeepSeek account card')
    // devices
    assert.ok(text.includes('Windows') && text.includes('Linux'), 'peers listed')
    assert.ok(text.includes('192.168.50.200:8788'), 'peer endpoint')
    assert.ok(text.includes('解除配对'), 'unpair button')
    // groups (the shared group name lives in an input value)
    assert.ok(findAll(tree, n => n.type === 'input' && n.props.value === '前端组').length >= 1, 'shared group listed')
    assert.ok(text.includes('本地'), 'built-in 本地 shown')
    assert.ok(text.includes('新建分组'), 'new group control')
    // rooms
    assert.ok(text.includes('发布计划'), 'room title')
    assert.ok(text.includes('删除房间'), 'delete room control')
    assert.ok(text.includes('移除成员'), 'kick control')
    assert.ok(text.includes('打开会话'), 'open bound session link')
    // tasks
    assert.ok(text.includes('帮我跑一下构建') && text.includes('已完成的任务') && text.includes('结果在这里'))
    assert.ok(text.includes('等待确认'))
    // calls
    assert.ok(mock.calls.some(c => c.method === 'events.poll'))
    assert.ok(mock.calls.some(c => c.method === 'discovery.list'), 'discovery.list called')
    assert.ok(mock.calls.some(c => c.method === 'pair.invites'), 'pair.invites called')
    assert.equal(rt.slot.options.key, 'pluribus')
    assert.equal(rt.slot.options.name, 'main')
    assert.equal(tree.type, 'div')
    assert.ok(String(tree.props.className).includes('pluribus-global'))
  } finally { rt.unmount() }
})

test('PluribusPanel: rename draft survives poll refreshes (2.1) and only device.updateCard saves it', async () => {
  const mock = createMockHost()
  const rt = mountSlot('main', { rpc: mock.rpc })
  try {
    await rt.settle(30)
    const input = () => findAll(rt.tree, n => n.type === 'input' && String(n.props.className).includes('pluribus-name-input'))[0]
    assert.equal(input().props.value, 'MacBook', 'draft initialised from the first snapshot')
    input().props.onChange({ target: { value: '新名字' } })
    let tree = await rt.settle()
    assert.equal(input().props.value, '新名字', 'draft updated by typing')
    // a poll refresh with the OLD Host name must not overwrite the draft
    findByTypeAndText(rt.tree, 'button', '刷新').props.onClick()
    await rt.settle(30)
    assert.equal(input().props.value, '新名字', 'poll (applyPanelSnapshot) must NOT reset the rename draft')
    assert.equal(mock.calls.some(c => c.method === 'device.updateCard'), false, 'no rename call before saving')
    // save
    const save = buttonsByText(rt.tree, '保存名称')[0]
    assert.ok(save, 'save name button')
    assert.equal(save.props.disabled, false)
    save.props.onClick()
    await rt.settle(40)
    const call = mock.calls.find(c => c.method === 'device.updateCard')
    assert.ok(call, 'device.updateCard called')
    assert.deepEqual(plain(call.payload), { name: '新名字' })
    assert.equal(mock.db.status.deviceName, '新名字')
    assert.equal(input().props.value, '新名字', 'draft still intact after the post-save poll')
  } finally { rt.unmount() }
})

test('PluribusPanel: an empty/invalid name is not sent (client-side validation)', async () => {
  const mock = createMockHost()
  const rt = mountSlot('main', { rpc: mock.rpc })
  try {
    await rt.settle(30)
    const input = findAll(rt.tree, n => n.type === 'input' && String(n.props.className).includes('pluribus-name-input'))[0]
    input.props.onChange({ target: { value: 'bad@name' } })
    await rt.settle()
    buttonsByText(rt.tree, '保存名称')[0].props.onClick()
    await rt.settle(20)
    assert.equal(mock.calls.some(c => c.method === 'device.updateCard'), false, 'invalid name not sent')
    assert.ok(textOf(rt.tree).includes('不能包含 @'), 'validation error shown')
  } finally { rt.unmount() }
})

test('PluribusPanel: settings controls call settings.set with the right payloads', async () => {
  const mock = createMockHost()
  const rt = mountSlot('main', { rpc: mock.rpc })
  try {
    await rt.settle(30)
    const selects = findAll(rt.tree, n => n.type === 'select')
    const policy = selects.find(s => s.props['aria-label'] === '远程指令策略')
    assert.ok(policy, 'dispatch policy select')
    assert.equal(policy.props.value, 'auto')
    policy.props.onChange({ target: { value: 'confirm' } })
    await rt.settle(30)
    assert.deepEqual(plain(mock.calls.find(c => c.method === 'settings.set').payload), { dispatchPolicy: 'confirm' })

    const mode = findAll(rt.tree, n => n.type === 'select').find(s => s.props['aria-label'] === '指令执行方式')
    assert.ok(mode, 'remoteCommandMode select')
    mode.props.onChange({ target: { value: 'logged' } })
    await rt.settle(30)
    assert.deepEqual(plain(mock.calls.filter(c => c.method === 'settings.set').pop().payload), { remoteCommandMode: 'logged' })

    // syncAgentReplies switch (role=switch) flips to false
    const switches = findAll(rt.tree, n => n.type === 'button' && n.props.role === 'switch')
    assert.ok(switches.length >= 2, 'two switches (sync replies + passive merge)')
    switches[0].props.onClick()
    await rt.settle(30)
    assert.deepEqual(plain(mock.calls.filter(c => c.method === 'settings.set').pop().payload), { syncAgentReplies: false })

    // mergeLimit + whitelist save buttons
    const limitInput = findAll(rt.tree, n => n.type === 'input' && n.props['aria-label'] === '上下文条数上限')[0]
    assert.ok(limitInput, 'mergeLimit input')
    limitInput.props.onChange({ target: { value: '33' } })
    await rt.settle()
    buttonsByText(rt.tree, '保存上限')[0].props.onClick()
    await rt.settle(30)
    assert.deepEqual(plain(mock.calls.filter(c => c.method === 'settings.set').pop().payload), { mergeLimit: 33 })

    const wlInput = findAll(rt.tree, n => n.type === 'input' && n.props['aria-label'] === '指令白名单')[0]
    assert.ok(wlInput, 'whitelist input')
    wlInput.props.onChange({ target: { value: 'goal, /plan ,test' } })
    await rt.settle()
    buttonsByText(rt.tree, '保存白名单')[0].props.onClick()
    await rt.settle(30)
    assert.deepEqual(plain(mock.calls.filter(c => c.method === 'settings.set').pop().payload), { commandWhitelist: ['goal', 'plan', 'test'] })
  } finally { rt.unmount() }
})

test('PluribusPanel: pairing card — auto code on entry, QR (http URI), manual address+code, paste link', async () => {
  const mock = createMockHost()
  const rt = mountSlot('main', { rpc: mock.rpc })
  try {
    let tree = await rt.settle(30)
    // Unpinned entry: ONE lan.pairCode {} (no force) → code shown.
    const auto = mock.calls.filter(c => c.method === 'lan.pairCode')
    assert.equal(auto.length, 1, 'entering the page rotates the code exactly once')
    assert.deepEqual(plain(auto[0].payload), {}, 'auto rotation is not forced')
    assert.ok(textOf(tree).includes('222222'), 'auto-generated code displayed')
    // QR uses the http://…/pair?… URI (new form) + endpoints next to it.
    const svg = findAll(tree, n => n.type === 'svg' && n.props.className === 'pluribus-pair-qrcode')[0]
    assert.ok(svg, 'pairing QR code rendered as inline SVG')
    assert.equal(svg.props['aria-label'], 'http://192.168.50.174:8788/pair?host=192.168.50.174&port=8788&code=222222&deviceId=dev-self')
    const pathEl = findAll(svg, n => n.type === 'path')[0]
    assert.ok(pathEl && pathEl.props.d.startsWith('M'), 'dark modules drawn as one path')
    assert.ok(textOf(tree).includes('192.168.50.174:8788'), 'LAN endpoints listed next to the QR code')
    // manual 刷新 → lan.pairCode {force:true} and the new code appears
    findAll(tree, n => n.type === 'button' && String(n.props.className).includes('pluribus-pair-refresh'))[0].props.onClick()
    await rt.settle(30)
    const forced = mock.calls.filter(c => c.method === 'lan.pairCode').pop()
    assert.deepEqual(plain(forced.payload), { force: true })
    assert.ok(textOf(rt.tree).includes('444444'), 'forced refresh shows the rotated code')
    // manual pair: IP + port + 6-digit code (three separate inputs) → lan.pair {host, port, code}
    const ipInput = findAll(rt.tree, n => n.type === 'input' && n.props['aria-label'] === '对方 IP')[0]
    assert.ok(ipInput, 'manual IP input')
    const portInput = findAll(rt.tree, n => n.type === 'input' && n.props['aria-label'] === '端口')[0]
    assert.ok(portInput, 'manual port input')
    ipInput.props.onChange({ target: { value: '192.168.50.62' } })
    portInput.props.onChange({ target: { value: '8788' } })
    const codeCells = findAll(rt.tree, n => n.type === 'input' && String(n.props.className).includes('pluribus-pair-code-cell'))
    assert.equal(codeCells.length, 6, 'six independent code cells')
    codeCells[0].props.onChange({ target: { value: '1' } })
    tree = await rt.settle()
    // typing advances through the cells: fill 2..6 one by one
    for (let i = 1; i < 6; i += 1) {
      const cells = findAll(rt.tree, n => n.type === 'input' && String(n.props.className).includes('pluribus-pair-code-cell'))
      cells[i].props.onChange({ target: { value: '1' } })
      tree = await rt.settle()
    }
    findAll(tree, n => n.type === 'button' && String(n.props.className).includes('pluribus-manual-connect'))[0].props.onClick()
    await rt.settle(30)
    let call = mock.calls.find(c => c.method === 'lan.pair')
    assert.ok(call, 'lan.pair called')
    assert.deepEqual(plain(call.payload), { host: '192.168.50.62', port: 8788, code: '111111' })
    assert.ok(textOf(rt.tree).includes('配对成功'), 'success notice')
  } finally { rt.unmount() }
})

test('PluribusPanel: failed manual pair reads pairFailure from the poll and shows the mapped text', async () => {
  const mock = createMockHost()
  const rt = mountSlot('main', { rpc: mock.rpc })
  try {
    await rt.settle(30)
    const ipInput = findAll(rt.tree, n => n.type === 'input' && n.props['aria-label'] === '对方 IP')[0]
    ipInput.props.onChange({ target: { value: '192.168.50.62' } })
    const portInput = findAll(rt.tree, n => n.type === 'input' && n.props['aria-label'] === '端口')[0]
    portInput.props.onChange({ target: { value: '8788' } })
    await rt.settle()
    // paste six digits into the first cell → all six cells fill automatically
    const firstCell = findAll(rt.tree, n => n.type === 'input' && String(n.props.className).includes('pluribus-pair-code-cell'))[0]
    firstCell.props.onChange({ target: { value: '000000' } })
    await rt.settle()
    const filled = findAll(rt.tree, n => n.type === 'input' && String(n.props.className).includes('pluribus-pair-code-cell')).map(c => c.props.value)
    assert.deepEqual(filled, ['0', '0', '0', '0', '0', '0'], 'pasting 6 digits fills all six cells')
    findAll(rt.tree, n => n.type === 'button' && String(n.props.className).includes('pluribus-manual-connect'))[0].props.onClick()
    await rt.settle(40)
    assert.equal(mock.calls.some(c => c.method === 'lan.pair'), true)
    const alerts = findAll(rt.tree, n => n.type === 'div' && n.props.role === 'alert')
    assert.ok(alerts.some(a => textOf(a).includes('配对码不正确')), `pairFailure mapped from poll: ${textOf(rt.tree).slice(0, 300)}`)
  } finally { rt.unmount() }
})

test('PluribusPanel: paste pairing link — http://…/pair?... parsed then lan.pair {host, port, code}; pluribus:// also works; invalid link rejected', async () => {
  const mock = createMockHost()
  const rt = mountSlot('main', { rpc: mock.rpc })
  try {
    await rt.settle(30)
    const paste = () => findAll(rt.tree, n => n.type === 'input' && String(n.props.className).includes('pluribus-paste-input'))[0]
    assert.ok(paste(), 'paste pairing URL input')
    paste().props.onChange({ target: { value: 'http://192.168.50.62:8788/pair?host=192.168.50.62&port=8788&code=111111&deviceId=peer-9' } })
    let tree = await rt.settle()
    const connect = findAll(tree, n => n.type === 'button' && String(n.props.className).includes('pluribus-manual-connect'))[0]
    assert.ok(connect, 'shared connect button (input info card)')
    connect.props.onClick()
    await rt.settle(30)
    let call = mock.calls.find(c => c.method === 'lan.pair')
    assert.ok(call, 'lan.pair called from pasted link')
    assert.deepEqual(plain(call.payload), { host: '192.168.50.62', port: 8788, code: '111111' })
    // legacy pluribus:// link
    paste().props.onChange({ target: { value: 'pluribus://pair?host=192.168.50.70&port=8788&code=111111&deviceId=peer-10' } })
    tree = await rt.settle()
    findAll(tree, n => n.type === 'button' && String(n.props.className).includes('pluribus-manual-connect'))[0].props.onClick()
    await rt.settle(30)
    call = mock.calls.filter(c => c.method === 'lan.pair').pop()
    assert.deepEqual(plain(call.payload), { host: '192.168.50.70', port: 8788, code: '111111' })
    // invalid link: no lan.pair call, error shown
    const before = mock.calls.filter(c => c.method === 'lan.pair').length
    paste().props.onChange({ target: { value: 'https://example.com/not-a-pair' } })
    tree = await rt.settle()
    findAll(tree, n => n.type === 'button' && String(n.props.className).includes('pluribus-manual-connect'))[0].props.onClick()
    await rt.settle(20)
    assert.equal(mock.calls.filter(c => c.method === 'lan.pair').length, before, 'invalid link not sent')
    assert.ok(textOf(rt.tree).includes('无效的配对链接'), 'invalid link error')
  } finally { rt.unmount() }
})

test('C1 input card: six code cells — typing advances, Backspace moves back, arrows move, Enter submits', async () => {
  const mock = createMockHost()
  const rt = mountSlot('main', { rpc: mock.rpc })
  try {
    let tree = await rt.settle(30)
    const cells = () => findAll(rt.tree, n => n.type === 'input' && String(n.props.className).includes('pluribus-pair-code-cell'))
    assert.equal(cells().length, 6, 'six cells')
    const ip = findAll(rt.tree, n => n.type === 'input' && n.props['aria-label'] === '对方 IP')[0]
    ip.props.onChange({ target: { value: '192.168.50.62' } })
    const port = findAll(rt.tree, n => n.type === 'input' && n.props['aria-label'] === '端口')[0]
    port.props.onChange({ target: { value: '8788' } })
    // type digits one by one (each onChange simulates typing into that cell)
    for (let i = 0; i < 6; i += 1) {
      const c = cells()[i]
      assert.equal(c.props['data-code-index'], i, 'cell index order')
      c.props.onChange({ target: { value: String(i + 1) } })
      tree = await rt.settle()
    }
    assert.deepEqual(cells().map(c => c.props.value), ['1', '2', '3', '4', '5', '6'], 'each typed digit lands in its cell')
    // Backspace on an empty cell goes back and clears the previous digit
    const c5 = cells()[5]
    c5.props.onChange({ target: { value: '' } })
    tree = await rt.settle()
    assert.deepEqual(cells().map(c => c.props.value), ['1', '2', '3', '4', '5', ''], 'cleared last cell')
    let prevented = false
    cells()[5].props.onKeyDown({ key: 'Backspace', preventDefault() { prevented = true } })
    tree = await rt.settle()
    assert.equal(prevented, true, 'Backspace on an empty cell is handled')
    assert.deepEqual(cells().map(c => c.props.value), ['1', '2', '3', '4', '', ''], 'Backspace cleared the previous cell')
    // Arrow keys move without changing digits
    cells()[4].props.onKeyDown({ key: 'ArrowLeft', preventDefault() {} })
    cells()[4].props.onKeyDown({ key: 'ArrowRight', preventDefault() {} })
    tree = await rt.settle()
    assert.deepEqual(cells().map(c => c.props.value), ['1', '2', '3', '4', '', ''], 'arrows do not change digits')
    // Enter submits when the code is complete again
    cells()[4].props.onChange({ target: { value: '5' } })
    tree = await rt.settle()
    cells()[5].props.onChange({ target: { value: '6' } })
    tree = await rt.settle()
    assert.deepEqual(cells().map(c => c.props.value), ['1', '2', '3', '4', '5', '6'])
    cells()[5].props.onKeyDown({ key: 'Enter', preventDefault() {} })
    await rt.settle(30)
    const call = mock.calls.find(c => c.method === 'lan.pair')
    assert.ok(call, 'Enter submits via the shared connect action')
    assert.deepEqual(plain(call.payload), { host: '192.168.50.62', port: 8788, code: '123456' })
  } finally { rt.unmount() }
})

test('C1 input card: pasting 6 digits into one cell fills all six; non-digits stripped; incomplete code is refused client-side', async () => {
  const mock = createMockHost()
  const rt = mountSlot('main', { rpc: mock.rpc })
  try {
    await rt.settle(30)
    const ip = findAll(rt.tree, n => n.type === 'input' && n.props['aria-label'] === '对方 IP')[0]
    ip.props.onChange({ target: { value: '192.168.50.62' } })
    const port = findAll(rt.tree, n => n.type === 'input' && n.props['aria-label'] === '端口')[0]
    port.props.onChange({ target: { value: '8788' } })
    let tree = await rt.settle()
    // onPaste with a full 6-digit clipboard
    const first = findAll(rt.tree, n => n.type === 'input' && String(n.props.className).includes('pluribus-pair-code-cell'))[0]
    let prevented = false
    first.props.onPaste({ clipboardData: { getData: () => '12-34 56' }, preventDefault() { prevented = true } })
    tree = await rt.settle()
    assert.equal(prevented, true, 'paste is handled')
    assert.deepEqual(findAll(rt.tree, n => n.type === 'input' && String(n.props.className).includes('pluribus-pair-code-cell')).map(c => c.props.value), ['1', '2', '3', '4', '5', '6'], '6 digits pasted fill all cells; separators stripped')
    // Paste 4 digits: fills 4 cells, and 连接 must refuse (needs 6)
    findAll(rt.tree, n => n.type === 'input' && String(n.props.className).includes('pluribus-pair-code-cell'))[0].props.onPaste({ clipboardData: { getData: () => '9876' }, preventDefault() {} })
    tree = await rt.settle()
    assert.deepEqual(findAll(rt.tree, n => n.type === 'input' && String(n.props.className).includes('pluribus-pair-code-cell')).map(c => c.props.value), ['9', '8', '7', '6', '', ''], 'partial paste fills only 4 cells')
    const before = mock.calls.filter(c => c.method === 'lan.pair').length
    findAll(rt.tree, n => n.type === 'button' && String(n.props.className).includes('pluribus-manual-connect'))[0].props.onClick()
    await rt.settle(20)
    assert.equal(mock.calls.filter(c => c.method === 'lan.pair').length, before, 'incomplete code is not sent')
    assert.ok(textOf(rt.tree).includes('请填写 6 位配对码'), 'incomplete-code error shown')
  } finally { rt.unmount() }
})

test('C1 input card: IP:port pasted into the IP field is split automatically (legacy compat); missing IP/port give specific errors', async () => {
  const mock = createMockHost()
  const rt = mountSlot('main', { rpc: mock.rpc })
  try {
    await rt.settle(30)
    const ip = findAll(rt.tree, n => n.type === 'input' && n.props['aria-label'] === '对方 IP')[0]
    ip.props.onChange({ target: { value: '192.168.50.62:8788' } })
    await rt.settle()
    findAll(rt.tree, n => n.type === 'input' && String(n.props.className).includes('pluribus-pair-code-cell'))[0].props.onChange({ target: { value: '111111' } })
    await rt.settle()
    findAll(rt.tree, n => n.type === 'button' && String(n.props.className).includes('pluribus-manual-connect'))[0].props.onClick()
    await rt.settle(30)
    const call = mock.calls.find(c => c.method === 'lan.pair')
    assert.ok(call, 'legacy ip:port in the IP field works')
    assert.deepEqual(plain(call.payload), { host: '192.168.50.62', port: 8788, code: '111111' })

    // missing IP → specific message, no RPC
    const before = mock.calls.filter(c => c.method === 'lan.pair').length
    ip.props.onChange({ target: { value: '' } })
    await rt.settle()
    findAll(rt.tree, n => n.type === 'button' && String(n.props.className).includes('pluribus-manual-connect'))[0].props.onClick()
    await rt.settle(20)
    assert.equal(mock.calls.filter(c => c.method === 'lan.pair').length, before)
    assert.ok(textOf(rt.tree).includes('请填写对方 IP'), 'missing IP error')
    // bad port → specific message
    ip.props.onChange({ target: { value: '192.168.50.62' } })
    const port = findAll(rt.tree, n => n.type === 'input' && n.props['aria-label'] === '端口')[0]
    port.props.onChange({ target: { value: '99999' } })
    await rt.settle()
    findAll(rt.tree, n => n.type === 'button' && String(n.props.className).includes('pluribus-manual-connect'))[0].props.onClick()
    await rt.settle(20)
    assert.equal(mock.calls.filter(c => c.method === 'lan.pair').length, before)
    assert.ok(textOf(rt.tree).includes('有效端口'), 'bad-port error')
  } finally { rt.unmount() }
})

test('C1 input card: URI paste goes through parsePairUri; URI wins when both are filled; no-code URI is refused with a message', async () => {
  const mock = createMockHost()
  const rt = mountSlot('main', { rpc: mock.rpc })
  try {
    await rt.settle(30)
    const uri = () => findAll(rt.tree, n => n.type === 'input' && String(n.props.className).includes('pluribus-paste-input'))[0]
    assert.ok(uri(), 'pairing URI input exists')
    uri().props.onChange({ target: { value: 'http://192.168.50.62:8788/pair?host=192.168.50.62&port=8788&code=111111&deviceId=peer-9' } })
    await rt.settle()
    findAll(rt.tree, n => n.type === 'button' && String(n.props.className).includes('pluribus-manual-connect'))[0].props.onClick()
    await rt.settle(30)
    let call = mock.calls.find(c => c.method === 'lan.pair')
    assert.ok(call, 'URI paste pairs')
    assert.deepEqual(plain(call.payload), { host: '192.168.50.62', port: 8788, code: '111111' })
    // URI without a code → refused client-side
    const before = mock.calls.filter(c => c.method === 'lan.pair').length
    uri().props.onChange({ target: { value: 'http://192.168.50.62:8788/pair?host=192.168.50.62&port=8788' } })
    await rt.settle()
    findAll(rt.tree, n => n.type === 'button' && String(n.props.className).includes('pluribus-manual-connect'))[0].props.onClick()
    await rt.settle(20)
    assert.equal(mock.calls.filter(c => c.method === 'lan.pair').length, before, 'no-code URI not sent')
    assert.ok(textOf(rt.tree).includes('链接里没有配对码'), 'no-code URI error')
    // invalid URI → invalid message
    uri().props.onChange({ target: { value: 'https://example.com/nope' } })
    await rt.settle()
    findAll(rt.tree, n => n.type === 'button' && String(n.props.className).includes('pluribus-manual-connect'))[0].props.onClick()
    await rt.settle(20)
    assert.ok(textOf(rt.tree).includes('无效的配对链接'), 'invalid URI error')
  } finally { rt.unmount() }
})

test('C1 pairing card: 配对URL row shows the http URI with the code and disappears when no code is open', async () => {
  const mock = createMockHost()
  const rt = mountSlot('main', { rpc: mock.rpc })
  try {
    await rt.settle(30)
    const row = findAll(rt.tree, n => n.type === 'code' && String(n.props.className).includes('pluribus-pair-uri-row'))[0]
    assert.ok(row, '配对URL row present while the code is open')
    assert.ok(textOf(row).startsWith('http://192.168.50.174:8788/pair?'), 'row carries the http pairing URI')
    assert.ok(textOf(rt.tree).includes('配对链接'), 'label uses pair.card.uri')
    assert.ok(findAll(rt.tree, n => n.type === 'button' && String(n.props.className).includes('pluribus-pair-uri-copy')).length === 1, 'copy button for the URI')
    // The pairing card has all five rows: device name, ID, IP, code, URL.
    const card = findAll(rt.tree, n => n.type === 'div' && String(n.props.className).includes('pluribus-admin-item'))[0]
    const cardText = textOf(card)
    assert.ok(cardText.includes('MacBook') && cardText.includes('dev-self') && cardText.includes('192.168.50.174:8788') && cardText.includes('222222') && cardText.includes('http://'), 'name + ID + IP + code + URL')
  } finally { rt.unmount() }
  // no code open (expired) → no stale URI row
  const mock2 = createMockHost({ pairCodeState: 'expired' })
  const rt2 = mountSlot('main', { rpc: mock2.rpc })
  try {
    await rt2.settle(30)
    assert.equal(findAll(rt2.tree, n => n.type === 'code' && String(n.props.className).includes('pluribus-pair-uri-row')).length, 0, 'no stale URI when expired')
    assert.equal(findAll(rt2.tree, n => n.type === 'svg' && n.props.className === 'pluribus-pair-qrcode').length, 0, 'no stale QR when expired')
    assert.equal(textOf(rt2.tree).includes('192.168.50.174:8788/pair?'), false, 'no stale URI text')
  } finally { rt2.unmount() }
})

test('PluribusPanel: invite discovered — pair.invite {deviceId}; legacy shows old-version hint; undelivered shows 邀请未送达', async () => {
  const mock = createMockHost()
  const rt = mountSlot('main', { rpc: mock.rpc })
  try {
    let tree = await rt.settle(30)
    buttonsByText(tree, '邀请配对')[0].props.onClick()
    await rt.settle(30)
    const call = mock.calls.find(c => c.method === 'pair.invite')
    assert.ok(call, 'pair.invite called')
    assert.deepEqual(plain(call.payload), { deviceId: 'peer-9' })
    assert.ok(textOf(rt.tree).includes('已向 Linux Box 发送配对邀请，等待对方同意'), 'sent notice')
    // outgoing invite now appears in the list (pending, no code input before accept)
    assert.ok(textOf(rt.tree).includes('已发出的邀请'))
    assert.ok(textOf(rt.tree).includes('等待对方同意…'))
    assert.equal(findAll(rt.tree, n => n.type === 'input' && String(n.props.className).includes('pluribus-outgoing-code-input')).length, 0, 'no code input for a pending outgoing invite')
  } finally { rt.unmount() }

  // legacy peer
  const legacyMock = createMockHost({ inviteLegacy: true })
  const rt2 = mountSlot('main', { rpc: legacyMock.rpc })
  try {
    await rt2.settle(30)
    buttonsByText(rt2.tree, '邀请配对')[0].props.onClick()
    await rt2.settle(30)
    assert.ok(textOf(rt2.tree).includes('对方版本较旧，请改用二维码/手动方式'), 'legacy hint on invite')
  } finally { rt2.unmount() }

  // undelivered: pair.invite throws → error notice 邀请未送达, NOT 已发送
  const failMock = createMockHost({ inviteUndelivered: true })
  const rt3 = mountSlot('main', { rpc: failMock.rpc })
  try {
    await rt3.settle(30)
    buttonsByText(rt3.tree, '邀请配对')[0].props.onClick()
    await rt3.settle(30)
    const text = textOf(rt3.tree)
    assert.ok(text.includes('邀请未送达'), 'undelivered notice shown')
    assert.ok(!text.includes('已向 Linux Box 发送配对邀请'), 'not reported as sent')
  } finally { rt3.unmount() }
})

test('PluribusPanel: incoming invite row — pending shows 同意/拒绝 only (no code input); 同意 → pair.respond {inviteId, accept:true} → row shows code + waiting', async () => {
  const pendingInvites = [{ inviteId: 'inv-7', from: { deviceId: 'peer-7', name: 'Old Linux', lanPort: 8788, lanAddrs: ['192.168.50.62'] }, expiresAt: Date.now() + 60000, status: 'pending' }]
  const mock = createMockHost({ pendingInvites })
  const rt = mountSlot('main', { rpc: mock.rpc })
  try {
    let tree = await rt.settle(30)
    assert.ok(textOf(tree).includes('Old Linux'), 'pending invite listed')
    // The invitee row itself has NO code input (the only code inputs are the 6 cells of the
    // manual input info card, not the incoming invite row).
    assert.equal(findAll(tree, n => n.type === 'input' && String(n.props['aria-label'] || '').includes('对方配对码')).length, 0, 'no single other-code input anymore')
    assert.equal(findAll(tree, n => n.type === 'input' && String(n.props.className).includes('pluribus-pair-code-cell')).length, 6, 'only the manual card has the 6 code cells')
    const incomingRow = findAll(tree, n => n.type === 'div' && String(n.props.className).includes('pluribus-incoming-item'))[0]
    assert.ok(incomingRow, 'incoming invite row present')
    assert.equal(findAll(incomingRow, n => n.type === 'input').length, 0, 'incoming row has no input at all')
    const acceptBtns = buttonsByText(tree, '同意')
    assert.ok(acceptBtns.length >= 1, 'agree button for the pending invite')
    acceptBtns[0].props.onClick()
    await rt.settle(40)
    const call = mock.calls.find(c => c.method === 'pair.respond')
    assert.ok(call, 'pair.respond called')
    assert.deepEqual(plain(call.payload), { inviteId: 'inv-7', accept: true }, 'no code is ever sent by the invited side')
    tree = await rt.settle(30)
    const text = textOf(tree)
    assert.ok(text.includes('333333'), 'row shows the returned code')
    assert.ok(text.includes('已同意，等待对方输入配对码'), 'waiting hint in the row')
    assert.ok(text.includes('拒绝'), 'reject still available for the accepted invite')
  } finally { rt.unmount() }
})

test('PluribusPanel: outgoing invite row — accepted shows input + 配对 → pair.dial; failure mapped; 取消 → pair.cancel', async () => {
  const outgoingInvites = [{ inviteId: 'out-9', to: { deviceId: 'peer-9', name: 'Linux Box', host: '192.168.50.62', port: 8788, lanPort: 8788, lanAddrs: ['192.168.50.62'] }, status: 'accepted', expiresAt: Date.now() + 60000, createdAt: Date.now(), legacy: false }]
  const mock = createMockHost({ outgoingInvites })
  const rt = mountSlot('main', { rpc: mock.rpc })
  try {
    let tree = await rt.settle(30)
    assert.ok(textOf(tree).includes('对方已同意，请输入配对码'), 'accepted outgoing hint')
    let input = findAll(tree, n => n.type === 'input' && String(n.props.className).includes('pluribus-outgoing-code-input'))[0]
    assert.ok(input, 'outgoing code input')
    input.props.onChange({ target: { value: '000000' } })
    tree = await rt.settle()
    buttonsByText(tree, '配对')[0].props.onClick()
    await rt.settle(40)
    let call = mock.calls.find(c => c.method === 'pair.dial')
    assert.deepEqual(plain(call.payload), { inviteId: 'out-9', code: '000000' })
    assert.ok(textOf(rt.tree).includes('配对码不正确'), 'failed dial error mapped and shown')
    // retry with the right code
    input = findAll(rt.tree, n => n.type === 'input' && String(n.props.className).includes('pluribus-outgoing-code-input'))[0]
    input.props.onChange({ target: { value: '111111' } })
    tree = await rt.settle()
    buttonsByText(tree, '配对')[0].props.onClick()
    await rt.settle(40)
    assert.ok(textOf(rt.tree).includes('配对成功'), 'success notice')
  } finally { rt.unmount() }

  // cancel path
  const mock2 = createMockHost({ outgoingInvites: [{ ...outgoingInvites[0], status: 'pending' }] })
  const rt2 = mountSlot('main', { rpc: mock2.rpc })
  try {
    await rt2.settle(30)
    assert.equal(findAll(rt2.tree, n => n.type === 'input' && String(n.props.className).includes('pluribus-outgoing-code-input')).length, 0, 'no code input while pending')
    buttonsByText(rt2.tree, '取消')[0].props.onClick()
    await rt2.settle(30)
    const call = mock2.calls.find(c => c.method === 'pair.cancel')
    assert.deepEqual(plain(call.payload), { inviteId: 'out-9' })
  } finally { rt2.unmount() }
})

test('PluribusPanel: group CRUD calls group.create / group.update / group.delete', async () => {
  const mock = createMockHost()
  const rt = mountSlot('main', { rpc: mock.rpc })
  try {
    await rt.settle(30)
    // new group
    const newInput = findAll(rt.tree, n => n.type === 'input' && n.props['aria-label'] === '新建分组')[0]
    assert.ok(newInput, 'new group name input')
    newInput.props.onChange({ target: { value: '测试组' } })
    await rt.settle()
    buttonsByText(rt.tree, '新建分组')[0].props.onClick()
    await rt.settle(30)
    let call = mock.calls.find(c => c.method === 'group.create')
    assert.ok(call, 'group.create called')
    assert.deepEqual(plain(call.payload), { name: '测试组', memberDeviceIds: [] })
    assert.ok(mock.db.groups.some(g => g.name === '测试组'))

    // edit the existing group name + member checkbox
    const groupInputs = findAll(rt.tree, n => n.type === 'input' && n.props['aria-label'] === '分组名')
    assert.ok(groupInputs.length >= 2, 'group name inputs per shared group')
    const fe = groupInputs.find(i => i.props.value === '前端组')
    assert.ok(fe, '前端组 name input')
    fe.props.onChange({ target: { value: '前端改名' } })
    await rt.settle()
    buttonsByText(rt.tree, '保存分组')[0].props.onClick()
    await rt.settle(30)
    call = mock.calls.find(c => c.method === 'group.update')
    assert.ok(call, 'group.update called')
    assert.equal(call.payload.groupId, 'group-fe')
    assert.equal(call.payload.name, '前端改名')
    assert.deepEqual(plain(call.payload.memberDeviceIds), ['dev-self', 'peer-1'])

    // member checkbox toggles draft → save sends the toggled set
    const checks = findAll(rt.tree, n => n.type === 'input' && n.props.type === 'checkbox')
    assert.ok(checks.length > 0, 'group member checkboxes')
    checks[0].props.onChange()
    await rt.settle()
    buttonsByText(rt.tree, '保存分组')[0].props.onClick()
    await rt.settle(30)
    call = mock.calls.filter(c => c.method === 'group.update').pop()
    assert.ok(!call.payload.memberDeviceIds.includes('dev-self'), 'toggled member (self) removed from the draft sent')
    assert.ok(call.payload.memberDeviceIds.includes('peer-1'), 'other members kept')

    // delete needs a second click
    const before = mock.calls.filter(c => c.method === 'group.delete').length
    buttonsByText(rt.tree, '删除分组')[0].props.onClick()
    await rt.settle()
    assert.equal(mock.calls.filter(c => c.method === 'group.delete').length, before, 'first click only arms the confirmation')
    buttonsByText(rt.tree, '再点一次：删除分组')[0].props.onClick()
    await rt.settle(30)
    assert.equal(mock.calls.filter(c => c.method === 'group.delete').length, before + 1, 'second click calls group.delete')
    assert.deepEqual(plain(mock.calls.filter(c => c.method === 'group.delete').pop().payload), { groupId: 'group-fe' })
  } finally { rt.unmount() }
})

test('PluribusPanel: room CRUD — rooms.create / room.rename / room.invite / room.delete (two-step)', async () => {
  const mock = createMockHost()
  const rt = mountSlot('main', { rpc: mock.rpc })
  try {
    await rt.settle(30)
    // new room with title, goal and an invited member
    const titleInput = findAll(rt.tree, n => n.type === 'input' && n.props['aria-label'] === '房间标题' && n.props.value === '')[0]
    assert.ok(titleInput, 'new room title input (the empty one)')
    titleInput.props.onChange({ target: { value: '联调发布' } })
    const goalInput = findAll(rt.tree, n => n.type === 'input' && n.props['aria-label'] === '目标（可选）' && n.props.value === '')[0]
    goalInput.props.onChange({ target: { value: '一起发版' } })
    await rt.settle()
    buttonsByText(rt.tree, '创建')[0].props.onClick()
    await rt.settle(30)
    let call = mock.calls.find(c => c.method === 'rooms.create')
    assert.ok(call, 'rooms.create called')
    assert.equal(call.payload.title, '联调发布')
    assert.equal(call.payload.goal, '一起发版')
    assert.ok(mock.db.rooms.some(r => r.title === '联调发布'))

    // rename existing room via its inline draft
    const roomTitleInputs = findAll(rt.tree, n => n.type === 'input' && n.props['aria-label'] === '房间标题' && n.props.value === '发布计划')
    assert.ok(roomTitleInputs.length >= 1, 'per-room title input prefilled')
    roomTitleInputs[0].props.onChange({ target: { value: '新房间名' } })
    await rt.settle()
    // The personal card also has a 保存 button now; the room's own save button is the
    // one inside the room row (class pluribus-room-save / or the one after the title input).
    const roomSaveButtons = findAll(rt.tree, n => n.type === 'button' && textOf(n).trim() === '保存'
      && String(n.props.className).includes('pluribus-room-save'))
    const saves = roomSaveButtons.length ? roomSaveButtons : buttonsByText(rt.tree, '保存')
    assert.ok(saves.length >= 1, 'room save buttons')
    saves[0].props.onClick()
    await rt.settle(30)
    call = mock.calls.find(c => c.method === 'room.rename')
    assert.ok(call, 'room.rename called')
    assert.equal(call.payload.roomId, 'room-a')
    assert.equal(call.payload.title, '新房间名')
    assert.equal(mock.db.rooms.find(r => r.id === 'room-a').title, '新房间名')

    // invite a non-member (peer-2) to room-a
    const roomCard = findAll(rt.tree, n => n.type === 'div' && String(n.props.className) === 'pluribus-global-room' && textOf(n).includes('新房间名'))[0]
    assert.ok(roomCard, 'room card rendered')
    const checks = findAll(roomCard, n => n.type === 'input' && n.props.type === 'checkbox')
    assert.ok(checks.length >= 1, 'invite candidates offered')
    checks[0].props.onChange()
    await rt.settle()
    const card2 = findAll(rt.tree, n => n.type === 'div' && String(n.props.className) === 'pluribus-global-room' && textOf(n).includes('新房间名'))[0]
    buttonsByText(card2, '邀请')[0].props.onClick()
    await rt.settle(30)
    call = mock.calls.find(c => c.method === 'room.invite')
    assert.ok(call, 'room.invite called')
    assert.equal(call.payload.roomId, 'room-a')
    assert.ok(call.payload.deviceIds.length === 1)

    // delete room: two-step confirmation, no RPC on first click
    const card3 = findAll(rt.tree, n => n.type === 'div' && String(n.props.className) === 'pluribus-global-room' && textOf(n).includes('新房间名'))[0]
    buttonsByText(card3, '删除房间')[0].props.onClick()
    await rt.settle()
    assert.equal(mock.calls.some(c => c.method === 'room.delete'), false, 'first click arms only')
    const confirm = buttonsByText(rt.tree, '再点一次：删除房间')[0]
    assert.ok(confirm, 'second-step confirm button appears')
    confirm.props.onClick()
    await rt.settle(30)
    call = mock.calls.find(c => c.method === 'room.delete')
    assert.ok(call, 'room.delete called after confirmation')
    assert.deepEqual(plain(call.payload), { roomId: 'room-a' })
    assert.equal(mock.db.rooms.some(r => r.id === 'room-a'), false)
  } finally { rt.unmount() }
})

test('PluribusPanel: destructive actions (kick member / unpair) require a second click before the RPC', async () => {
  const mock = createMockHost()
  const rt = mountSlot('main', { rpc: mock.rpc })
  try {
    await rt.settle(30)
    // kick peer-1 from room-a
    let k = buttonsByText(rt.tree, '移除成员')
    assert.ok(k.length >= 1, 'kick buttons rendered for non-self members')
    k[0].props.onClick()
    await rt.settle()
    assert.equal(mock.calls.some(c => c.method === 'room.kick'), false, 'kick not sent on the first click')
    const kc = buttonsByText(rt.tree, '再点一次：移除成员')[0]
    assert.ok(kc, 'kick confirm appears')
    kc.props.onClick()
    await rt.settle(30)
    let call = mock.calls.find(c => c.method === 'room.kick')
    assert.ok(call, 'room.kick called after confirm')
    assert.deepEqual(plain(call.payload), { roomId: 'room-a', deviceId: 'peer-1' })
    assert.ok(!mock.db.rooms.find(r => r.id === 'room-a').members.some(m => m.deviceId === 'peer-1'))

    // unpair peer-2 (two-step): find the unpair button in the row that names Linux
    const linuxRow = findAll(rt.tree, n => n.type === 'div' && String(n.props.className) === 'pluribus-global-device' && textOf(n).includes('Linux'))[0]
    assert.ok(linuxRow, 'Linux peer row')
    const unpair = findAll(linuxRow, n => n.type === 'button' && textOf(n).trim() === '解除配对')
    assert.ok(unpair.length === 1, 'unpair button rendered for the Linux peer')
    unpair[0].props.onClick()
    await rt.settle()
    assert.equal(mock.calls.some(c => c.method === 'peer.remove'), false, 'peer.remove not sent on first click')
    const uc = buttonsByText(rt.tree, '再点一次：解除配对')[0]
    assert.ok(uc, 'unpair confirm appears')
    uc.props.onClick()
    await rt.settle(30)
    call = mock.calls.find(c => c.method === 'peer.remove')
    assert.ok(call, 'peer.remove called after confirm')
    assert.equal(call.payload.deviceId, 'peer-2')
    assert.equal(mock.db.blocked.includes('peer-2'), false, '解除配对不拉黑')
    assert.equal(mock.db.peers.some(p => p.deviceId === 'peer-2'), false)
    // cancel path: arming then 取消 must not call
    const unpair2 = buttonsByText(rt.tree, '解除配对')
    if (unpair2.length) {
      unpair2[0].props.onClick()
      await rt.settle()
      buttonsByText(rt.tree, '取消')[0].props.onClick()
      await rt.settle()
      assert.equal(mock.calls.filter(c => c.method === 'peer.remove').length, 1, 'cancel disarms without calling')
    }

    // 拉黑 is a separate two-step action on the remaining peer.
    const winRow = findAll(rt.tree, n => n.type === 'div' && String(n.props.className) === 'pluribus-global-device' && textOf(n).includes('Windows'))[0]
    assert.ok(winRow, 'Windows peer row')
    const block = findAll(winRow, n => n.type === 'button' && textOf(n).trim() === '拉黑')
    assert.equal(block.length, 1, 'block button rendered next to unpair')
    block[0].props.onClick()
    await rt.settle()
    assert.equal(mock.calls.some(c => c.method === 'peer.block'), false, 'peer.block not sent on first click')
    buttonsByText(rt.tree, '再点一次：拉黑')[0].props.onClick()
    await rt.settle(30)
    call = mock.calls.find(c => c.method === 'peer.block')
    assert.ok(call, 'peer.block called after confirm')
    assert.equal(call.payload.deviceId, 'peer-1')
    assert.ok(mock.db.blocked.includes('peer-1'), '拉黑 writes the block list')
    assert.equal(mock.db.peers.some(p => p.deviceId === 'peer-1'), false)
    assert.ok(textOf(rt.tree).includes('已拉黑 1 台'), 'the blocked device moved to the blocked section')
  } finally { rt.unmount() }
})

test('PluribusPanel: blocked devices get their own row with a 解除拉黑 button (the only way back)', async () => {
  const mock = createMockHost({ blocked: ['peer-9', 'peer-8'] })
  const rt = mountSlot('main', { rpc: mock.rpc })
  try {
    await rt.settle(30)
    const text = textOf(rt.tree)
    assert.ok(text.includes('已拉黑 2 台'), 'blocked count shown in the devices section')
    assert.ok(text.includes('peer-9') && text.includes('peer-8'), 'blocked ids listed')
    const buttons = buttonsByText(rt.tree, '解除拉黑')
    assert.equal(buttons.length, 2, 'one unblock button per blocked device')
    // unblocking is a single click (it only lifts a local block, nothing is destroyed)
    buttons[0].props.onClick()
    await rt.settle(30)
    const call = mock.calls.find(c => c.method === 'peer.unblock')
    assert.ok(call, 'peer.unblock called')
    assert.equal(call.payload.deviceId, 'peer-9')
    assert.equal(mock.db.blocked.includes('peer-9'), false, 'device is no longer blocked')
    assert.equal(buttonsByText(rt.tree, '解除拉黑').length, 1, 'the unblocked row is gone after the poll')
    // no blocked devices → no section at all
    const clean = createMockHost()
    const rt2 = mountSlot('main', { rpc: clean.rpc })
    try {
      await rt2.settle(30)
      assert.equal(buttonsByText(rt2.tree, '解除拉黑').length, 0)
      assert.equal(textOf(rt2.tree).includes('已拉黑'), false)
    } finally { rt2.unmount() }
  } finally { rt.unmount() }
})

test('PluribusPanel: task confirm / deny / cancel buttons call the task RPCs with the right payloads', async () => {
  const mock = createMockHost({ tasks: sampleTasks() })
  const rt = mountSlot('main', { rpc: mock.rpc })
  try {
    await rt.settle(30)
    const labels = () => findAll(rt.tree, n => n.type === 'button').map(b => textOf(b).trim())
    assert.ok(labels().includes('允许') && labels().includes('拒绝'), 'confirm/deny for the local pending task')
    assert.ok(labels().includes('取消'), 'cancel for the running task')
    assert.equal(labels().filter(l => l === '允许').length, 1, 'only the local pending task is actionable')
    buttonsByText(rt.tree, '允许')[0].props.onClick()
    await rt.settle(30)
    let call = mock.calls.find(c => c.method === 'task.confirm')
    assert.deepEqual(plain(call.payload), { taskId: 'task-local' })
    assert.equal(mock.db.tasks.find(t => t.id === 'task-local').status, 'queued')
    assert.ok(!findAll(rt.tree, n => n.type === 'button' && textOf(n).trim() === '允许').length, 'no 允许 left')
    // add a fresh pending task, refresh, deny it
    mock.db.tasks.push({ id: 'task-local-2', roomId: 'room-a', toDeviceId: 'dev-self', status: 'awaiting-confirm', instruction: '第二个待确认', createdAt: 1766260009000 })
    buttonsByText(rt.tree, '刷新')[0].props.onClick()
    await rt.settle(30)
    buttonsByText(rt.tree, '拒绝')[0].props.onClick()
    await rt.settle(30)
    call = mock.calls.find(c => c.method === 'task.deny')
    assert.deepEqual(plain(call.payload), { taskId: 'task-local-2' })
    assert.equal(mock.db.tasks.find(t => t.id === 'task-local-2').status, 'rejected')
    buttonsByText(rt.tree, '取消')[0].props.onClick()
    await rt.settle(30)
    call = mock.calls.find(c => c.method === 'task.cancel')
    assert.deepEqual(plain(call.payload), { taskId: 'task-run' })
    assert.equal(mock.db.tasks.find(t => t.id === 'task-run').status, 'cancelled')
  } finally { rt.unmount() }
})

test('PluribusPanel: refresh re-polls; unread tag + 标为已读; bound session opens via uiWorkspace', async () => {
  const mock = createMockHost()
  const opened = []
  const rt = mountSlot('main', {
    rpc: mock.rpc,
    service: { uiWorkspace: { openSession: (id) => opened.push(id) } },
  })
  try {
    await rt.settle(30)
    const before = mock.calls.filter(c => c.method === 'events.poll').length
    assert.ok(before >= 1)
    await buttonsByText(rt.tree, '刷新')[0].props.onClick()
    await rt.settle(20)
    assert.ok(mock.calls.filter(c => c.method === 'events.poll').length > before, 'refresh re-polls')
    // unread
    mock.db.rooms[0].lastSeq = 6
    mock.db.messages.push(
      { id: 'm5', seq: 5, sender: { deviceId: 'peer-1', name: 'Windows', kind: 'human' }, text: 'fifth', transport: 'lan', time: 1766260005000 },
      { id: 'm6', seq: 6, sender: { deviceId: 'peer-1', name: 'Windows', kind: 'human' }, text: 'sixth', transport: 'lan', time: 1766260006000 },
    )
    buttonsByText(rt.tree, '刷新')[0].props.onClick()
    await rt.settle(30)
    assert.ok(textOf(rt.tree).includes('2 条新消息'), 'unread tag shown')
    assert.ok(textOf(rt.tree).includes('Windows: sixth'), 'preview follows the new lastSeq')
    buttonsByText(rt.tree, '标为已读')[0].props.onClick()
    await rt.settle(10)
    assert.ok(!textOf(rt.tree).includes('条新消息'), 'unread cleared after mark-read')
    // open bound session
    buttonsByText(rt.tree, '打开会话')[0].props.onClick()
    assert.deepEqual(opened, ['sess-1'])
  } finally { rt.unmount() }
})

test('PluribusPanel: without uiWorkspace the room row stays read-only (bound session id shown, no jump)', async () => {
  const mock = createMockHost()
  const rt = mountSlot('main', { rpc: mock.rpc })
  try {
    await rt.settle(30)
    assert.equal(findAll(rt.tree, n => n.type === 'button' && textOf(n).trim() === '打开会话').length, 0)
    assert.ok(textOf(rt.tree).includes('sess-1'), 'bound session id read-only')
  } finally { rt.unmount() }
})

test('PluribusPanel: empty state renders without rooms/peers/tasks/groups; errors surface in a role=alert', async () => {
  const emptyMock = createMockHost({
    rooms: [], peers: [], tasks: [], groups: [], discovered: [], pendingInvites: [], bindings: {},
    status: { deviceId: 'dev-self', deviceName: 'MacBook', relayReady: false, lanReady: false, lanPort: null, lanAddrs: [], settings: {} },
  })
  const rt = mountSlot('main', { rpc: emptyMock.rpc })
  try {
    const tree = await rt.settle(30)
    const text = textOf(tree)
    assert.ok(text.includes('还没有房间'), 'empty rooms hint')
    assert.ok(text.includes('还没有其他设备'), 'empty peers hint')
    assert.ok(text.includes('还没有同乐者任务'), 'empty tasks hint')
    assert.ok(text.includes('还没有共享分组'), 'empty groups hint')
    assert.ok(text.includes('还没有发现局域网内的同乐者设备'), 'empty discovery hint')
    assert.ok(text.includes('没有待处理的配对邀请'), 'empty invites hint')
    assert.ok(text.includes('中继状态: 未连接'))
    assert.ok(text.includes('局域网监听: 未就绪'))
    assert.ok(!text.includes(':8788'), 'no stale LAN address')
  } finally { rt.unmount() }

  const failing = createMockHost()
  failing.rpc = async () => ({ ok: false, error: { code: 'boom', message: 'poll exploded' } })
  const rt2 = mountSlot('main', { rpc: failing.rpc })
  try {
    const tree = await rt2.settle(20)
    const alerts = findAll(tree, n => n.type === 'div' && n.props.role === 'alert')
    assert.ok(alerts.length >= 1, 'error shown in a role=alert region')
    assert.ok(textOf(alerts[0]).includes('poll exploded'))
  } finally { rt2.unmount() }
})

test('PluribusPanel: unmount clears the poll timer (no calls after unmount)', async () => {
  const mock = createMockHost()
  const rt = mountSlot('main', { rpc: mock.rpc })
  await rt.settle(20)
  const before = mock.calls.length
  assert.ok(before > 0, 'initial load issued RPCs')
  rt.unmount()
  await sleep(2300)
  assert.equal(mock.calls.length, before, 'no polling after unmount')
})

test('PluribusPanel: malformed snapshot / sparse rooms never crash; no stale arrays', async () => {
  const mock = createMockHost({
    rooms: [
      { id: 'r-sparse', title: '', lastSeq: 2, members: [], bindings: [] },
      { id: 'r-second', title: '第二房间', lastSeq: 1, members: [{ deviceId: 'peer-1', name: 'Windows' }], bindings: [{ deviceId: 'peer-1', sessionId: 'remote-sess', title: 'remote' }] },
    ],
    peers: [{ deviceId: 'peer-1', name: 'Windows' }, { deviceId: 'peer-3' }],
    bindings: {}, messages: [],
    tasks: [{ id: 't-weird', status: 'queued', toDeviceId: 'dev-self' }],
  })
  const rt = mountSlot('main', { rpc: mock.rpc })
  try {
    const tree = await rt.settle(30)
    const text = textOf(tree)
    assert.ok(text.includes('第二房间'), 'second room rendered')
    assert.ok(text.includes('peer-3'), 'peer without name falls back to deviceId')
    assert.ok(text.includes('r-sparse'), 'sparse room falls back to its id as the title')
    const opens = findAll(tree, n => n.type === 'button' && textOf(n).trim() === '打开会话')
    assert.equal(opens.length, 0, 'no local bound session → no open-session jump')
  } finally { rt.unmount() }
})

test('PluribusPanel: root-scoped markup uses <style> with the shared css and DSH tokens', async () => {
  const mock = createMockHost()
  const rt = mountSlot('main', { rpc: mock.rpc })
  try {
    const tree = await rt.settle(30)
    assert.equal(tree.type, 'div')
    assert.ok(String(tree.props.className).includes('pluribus-global'))
    const styles = findAll(tree, n => n.type === 'style')
    assert.ok(styles.length >= 1, 'one inline <style> with the shared css string')
    const cssText = textOf(styles[0])
    assert.ok(cssText.includes('.pluribus-global'))
    assert.ok(cssText.includes('--dsw-radius-lg'))
    assert.ok(cssText.includes('--dsw-alias-bg-layer-1'))
    assert.ok(cssText.includes('--dsh-frame-top-clearance'))
    assert.ok(cssText.includes('focus-visible'))
  } finally { rt.unmount() }
})

test('native fidelity: switch/checkbox styles match DSH primitives and labels are localized', () => {
  const { exports } = loadBundle()
  const cssText = exports.__test.css
  assert.match(cssText, /\.pluribus-switch \{[^}]*width:36px[^}]*background:var\(--dsw-alias-border-l3\)/)
  assert.match(cssText, /\.pluribus-switch\.on \{ background:var\(--dsw-alias-brand-primary\)/)
  assert.match(cssText, /\.pluribus-switch-knob \{[^}]*width:16px[^}]*height:16px[^}]*background:var\(--dsw-alias-switch-thumb\)/)
  assert.match(cssText, /\.pluribus-switch\.on \.pluribus-switch-knob \{ background:var\(--dsw-alias-label-primary-foreground\); transform:translateX\(16px\)/)
  assert.match(cssText, /\.pluribus-switch:focus-visible \{[^}]*outline-offset:2px/)
  assert.match(cssText, /\.pluribus-check input \{[^}]*appearance:none;[^}]*width:16px; height:16px;[^}]*border:0\.5px solid var\(--dsw-alias-border-l4\)/)
  assert.match(cssText, /\.pluribus-check input:checked \{[^}]*background:var\(--dsw-alias-button-primary-fill\)/)
  const { dicts } = applyPlugin(exports)
  for (const key of ['task.unnamed', 'transport.self', 'at.button', 'pair.request.title']) {
    assert.ok(dicts.pluribus.zh[key] && dicts.pluribus.en[key], `${key} localized`)
  }
  assert.equal(source.includes("className: 'pluribus-tag' }, 'Agent')"), false)
  assert.equal(source.includes("className: 'pluribus-tag' }, 'self')"), false)
  assert.equal(source.includes(": '任务')"), false)
  assert.equal(source.includes("'view.pluribus': '同乐者'"), true)
  assert.equal(source.includes("'view.pluribus': 'Pluribus'"), true)
  assert.equal(/\/api\/xdev/.test(source), false)
  assert.match(source, /conn\.rpc\.call\('\/api', 'pluribus'/)
})

// ---- regression guards for the v3 IA ----

test('v3 1.8: no conversation.view / header utility code or registration remains', () => {
  assert.equal(/conversation\.view/.test(source), false, 'conversation.view removed from the bundle')
  assert.equal(/conversation\.session\.header\.utilities/.test(source), false, 'header utilities slot removed from the bundle')
  assert.equal(/function\s+PluribusView\b/.test(source), false, 'PluribusView component removed')
  assert.equal(/function\s+JoinButton\b/.test(source), false, 'JoinButton component removed')
  assert.equal(/pluribus-header-btn/.test(source), false, 'old header button css removed')
})

test('v3 0.7/1.10: shell.overlay + input.overlay use root/session scopes as registered', () => {
  const { exports } = loadBundle()
  const { registered } = applyPlugin(exports)
  const pair = registered.find(r => r.name === 'shell.overlay')
  const at = registered.find(r => r.name === 'conversation.input.left')
  const overlay = registered.find(r => r.name === 'conversation.input.overlay')
  const dock = registered.find(r => r.name === 'conversation.composer.dock')
  assert.ok(pair.options.inject && typeof pair.options.inject === 'function', 'pair overlay injects ctx')
  assert.equal(at.options.order, 60)
  assert.equal(overlay.options.order, 10)
  assert.equal(dock.options.order, 20)
  assert.equal(overlay.options.order > 1, true, 'member overlay sits after native slash-menu(0) / command-popup(1) without touching them')
})

test('v3 2.1: drafts live in separate state — applyPanelSnapshot carries no draft fields', () => {
  const { exports } = loadBundle()
  const { applyPanelSnapshot } = exports.__test
  const prev = { status: null, rooms: [], peers: [], tasks: [], bindings: {}, groups: [], discovered: [], pendingInvites: [], blocked: [] }
  const snap = { status: { deviceId: 'd', deviceName: 'Host Name' }, rooms: [{ id: 'r1', title: 'Host title' }], peers: [], tasks: [], bindings: {}, groups: [{ id: 'g', name: 'Host group' }], discovered: [], pendingInvites: [], blocked: [] }
  const next = applyPanelSnapshot(prev, snap)
  for (const forbidden of ['nameDraft', 'roomDrafts', 'groupDrafts', 'draft']) {
    assert.equal(forbidden in next, false, `applyPanelSnapshot must not own ${forbidden}`)
  }
  // snapshot arrays replace cleanly, no draft bleed
  assert.equal(next.rooms[0].title, 'Host title')
  assert.equal(next.groups[0].name, 'Host group')
})

// ---------------------------------------------------------------- QR encoder (inlined in client.js)

// Golden vectors frozen from an independent build of the same encoder: each matrix was
// rendered to a PNG and read back byte-for-byte by jsQR, ZXing (PURE_BARCODE) and Apple
// Vision, and is module-identical to node-qrcode's output for the same input.
// Canonical form: one char per module, row-major, '#' dark / '.' light, rows joined by '\n'
// (no trailing newline), UTF-8, SHA-256.
const QR_URI = 'pluribus://pair?host=192.168.5.5&port=8788&code=123456&deviceId=9a7522ac-e218-456c-86c3-aef611ba9aec'
const QR_GOLDEN = [
  { id: 'hello', text: 'HELLO', version: 1, size: 21, sha256: '956b61f34d0cde4dcef805bd28a2fb720b576915521805cb284f68546442b25f' },
  { id: 'pluribus-uri', text: QR_URI, version: 6, size: 41, sha256: '77facd8b9b7dd470d47a4fd4f5b24a6e5515e85c2d3f0e2ba31ea33ba7402986' },
  { id: 'ascii-200', text: QR_URI + '&name=Studio-MacBook-Pro&os=macOS-15.8&ts=1766558400&scope=local&note=pairing-request-please-confirm', version: 10, size: 57, sha256: '624166730c7642c9dc240d63c34113afdfb0a090892b5e11d648f5499118c4c7' },
  { id: 'utf8-cjk', text: '配对 test ✓', version: 2, size: 25, sha256: '959890e953875d5c5c93ba6aef1ff64b6d7134c195a4877d3525428de984bfff' },
  { id: 'utf8-astral', text: 'pair 🔗 ok', version: 1, size: 21, sha256: 'a133b3737765543e18a06c964e56cb158e12b561fd82c3b9d30590549ca74e49' },
]
const qrCanonical = (modules) => modules.map(row => row.map(d => (d ? '#' : '.')).join('')).join('\n')
const qrDigest = (modules) => createHash('sha256').update(qrCanonical(modules), 'utf8').digest('hex')

test('qrEncode: inlined encoder matches the decoder-verified golden vectors', () => {
  const { qrEncode } = loadBundle().exports.__test
  for (const g of QR_GOLDEN) {
    const q = qrEncode(g.text)
    assert.equal(q.version, g.version, `${g.id}: version`)
    assert.equal(q.size, g.size, `${g.id}: size`)
    assert.equal(q.size, 17 + 4 * q.version, `${g.id}: size formula`)
    assert.equal(qrDigest(q.modules), g.sha256, `${g.id}: matrix`)
  }
  // Deterministic.
  assert.equal(qrDigest(qrEncode(QR_URI).modules), qrDigest(qrEncode(QR_URI).modules))
})

test('qrEncode: structure (finders, timing, dark module, format info) and failure modes', () => {
  const { qrEncode } = loadBundle().exports.__test
  const q = qrEncode(QR_URI)
  const m = q.modules
  // Finder patterns: dark 7x7 ring with a dark 3x3 centre in three corners.
  for (const [y0, x0] of [[0, 0], [0, q.size - 7], [q.size - 7, 0]]) {
    for (let y = 0; y < 7; y++) for (let x = 0; x < 7; x++) {
      const ring = y === 0 || y === 6 || x === 0 || x === 6
      const centre = y >= 2 && y <= 4 && x >= 2 && x <= 4
      assert.equal(m[y0 + y][x0 + x], ring || centre, `finder ${y0},${x0} module ${y},${x}`)
    }
  }
  // Timing patterns alternate on row 6 / column 6.
  for (let i = 8; i < q.size - 8; i++) {
    assert.equal(m[6][i], i % 2 === 0, `timing row ${i}`)
    assert.equal(m[i][6], i % 2 === 0, `timing col ${i}`)
  }
  // Dark module.
  assert.equal(m[q.size - 8][8], true)
  // Format information: EC level M (bits 00) + mask id, BCH(15,5), XOR 0x5412 — both copies agree.
  const readFormat = () => {
    let a = 0
    for (let i = 0; i < 15; i++) {
      const row = i < 6 ? i : i < 8 ? i + 1 : q.size - 15 + i
      a |= (m[row][8] ? 1 : 0) << i
    }
    return a
  }
  const readFormat2 = () => {
    let b = 0
    for (let i = 0; i < 15; i++) {
      const col = i < 8 ? q.size - 1 - i : i < 9 ? 7 : 14 - i
      b |= (m[8][col] ? 1 : 0) << i
    }
    return b
  }
  const f1 = readFormat()
  assert.equal(f1, readFormat2(), 'both format-info copies are identical')
  assert.equal((f1 ^ 0x5412) >>> 13, 0b00, 'EC level M')
  assert.ok((f1 ^ 0x5412) >>> 10 <= 0b111, 'mask id in range')
  // A real pairing URI is far below the level-M capacity; nonsense input throws.
  // (The bundle runs in a vm realm, so match on the error name, not the prototype.)
  assert.throws(() => qrEncode(42), { name: 'TypeError' })
  assert.throws(() => qrEncode('x'.repeat(3000)), { name: 'RangeError' })
})

test('qrMatrixSvg: renders dark modules as one path inside a 4-module quiet zone', () => {
  const { qrEncode, qrMatrixSvg } = loadBundle().exports.__test
  const uri = QR_URI
  const svg = qrMatrixSvg(uri)
  const q = qrEncode(uri)
  const total = q.size + 8
  assert.equal(svg.type, 'svg')
  assert.equal(svg.props.viewBox, `0 0 ${total} ${total}`)
  assert.equal(svg.props['aria-label'], uri)
  assert.equal(svg.props.shapeRendering, 'crispEdges')
  const rect = svg.props.children[0]
  assert.deepEqual({ w: rect.props.width, h: rect.props.height, fill: rect.props.fill }, { w: total, h: total, fill: '#fff' })
  const path = svg.props.children[1]
  assert.equal(path.props.fill, '#000')
  // Every dark module is covered exactly once, and nothing is drawn in the quiet zone.
  const covered = new Set()
  for (const m of path.props.d.matchAll(/M(\d+) (\d+)h(\d+)v1h-\3z/g)) {
    const x = Number(m[1]), y = Number(m[2]), w = Number(m[3])
    assert.ok(x >= 4 && y >= 4 && x + w <= q.size + 4 && y <= q.size + 3, `run ${m[0]} stays inside the symbol`)
    for (let i = 0; i < w; i++) covered.add(`${x + i - 4},${y - 4}`)
  }
  let dark = 0
  for (let y = 0; y < q.size; y++) for (let x = 0; x < q.size; x++) {
    if (!q.modules[y][x]) continue
    dark++
    assert.ok(covered.has(`${x},${y}`), `dark module ${x},${y} is drawn`)
  }
  assert.equal(covered.size, dark, 'no module is drawn twice')
  // Unencodable text degrades to null (the address + code text is still shown).
  assert.equal(qrMatrixSvg('x'.repeat(3000)), null)
})

// ================================================================ pairing card: pin / auto-rotate / states / failures

test('pairFailureText: maps every reason in zh+en; code-burned is its own key distinct from expired; prefers a non-generic backend error', () => {
  const { exports } = loadBundle()
  const { dicts } = applyPlugin(exports)
  const t = (key, params) => {
    const template = dicts.pluribus.zh[key] ?? key
    return params ? template.replace(/\{(\w+)\}/g, (m, name) => (name in params ? String(params[name]) : m)) : template
  }
  const { pairFailureText } = exports.__test
  for (const reason of ['no-code-open', 'code-mismatch', 'code-expired', 'code-burned', 'blocked', 'timeout', 'unreachable', 'not-accepted', 'invite-missing', 'code-required', 'undelivered', 'unknown']) {
    for (const lang of ['zh', 'en']) {
      assert.ok(dicts.pluribus[lang][`pair.fail.${reason}`], `${lang} has pair.fail.${reason}`)
    }
  }
  assert.notEqual(dicts.pluribus.zh['pair.fail.code-burned'], dicts.pluribus.zh['pair.fail.code-expired'], 'burned ≠ expired')
  assert.equal(dicts.pluribus.zh['pair.fail.code-burned'], '配对码已失效，请让对方重新生成')
  assert.equal(pairFailureText(t, 'code-burned', 'pairing failed'), '配对码已失效，请让对方重新生成', 'generic English error loses to mapping')
  assert.equal(pairFailureText(t, 'code-mismatch', ''), '配对码不正确')
  assert.equal(pairFailureText(t, 'code-mismatch', 'pairing failed: wrong code'), '配对码不正确')
  assert.equal(pairFailureText(t, 'code-mismatch', '对方已升级，请重试'), '对方已升级，请重试', 'specific backend message wins')
  // The Host's known-reason zh text is a dictionary echo → in en it maps to en, not Chinese
  const tEn = (key, params) => {
    const template = dicts.pluribus.en[key] ?? key
    return params ? template.replace(/\{(\w+)\}/g, (m, name) => (name in params ? String(params[name]) : m)) : template
  }
  assert.equal(pairFailureText(tEn, 'code-mismatch', dicts.pluribus.zh['pair.fail.code-mismatch']), dicts.pluribus.en['pair.fail.code-mismatch'], 'known-reason zh echo maps to the active locale')
  assert.equal(pairFailureText(tEn, 'code-burned', ''), dicts.pluribus.en['pair.fail.code-burned'])
  assert.equal(pairFailureText(t, 'some-new-reason', ''), '配对失败，请重试', 'unknown reason → pair.fail.unknown')
  assert.equal(pairFailureText(t, '', ''), '配对失败，请重试')
  // every pair.fail.* dictionary key is a real reason key used by the mapping
  for (const key of Object.keys(dicts.pluribus.zh).filter(k => k.startsWith('pair.fail.'))) {
    assert.ok(typeof dicts.pluribus.en[key] === 'string' && dicts.pluribus.en[key].length > 0, `en ${key}`)
  }
})

test('pairCardView: open / expired / burned / none are distinct; stale code is never shown for expired or burned', () => {
  const { exports } = loadBundle()
  const { pairCardView } = exports.__test
  const base = { host: '192.168.50.174', port: 8788, code: '222222', expiresAt: Date.now() + 600000, endpoints: ['192.168.50.174:8788'], uri: 'http://192.168.50.174:8788/pair?host=192.168.50.174&port=8788&code=222222&deviceId=dev-self' }
  const open = pairCardView({ status: { lanPairState: 'open' }, pairInfo: { ...base, state: 'open' }, pinned: false })
  assert.equal(open.state, 'open')
  assert.equal(open.code, '222222')
  assert.equal(open.showCode, true)
  assert.equal(open.uri, base.uri)
  assert.equal(open.showExpired, false)
  assert.equal(open.showBurned, false)

  const expired = pairCardView({ status: { lanPairState: 'expired' }, pairInfo: { ...base, state: 'expired', code: '', uri: '' } })
  assert.equal(expired.state, 'expired')
  assert.equal(expired.showExpired, true)
  assert.equal(expired.showBurned, false)
  assert.equal(expired.code, '', 'stale code hidden')
  assert.equal(expired.showCode, false)
  assert.equal(expired.showGenerate, true)

  const burned = pairCardView({ status: { lanPairState: 'burned' }, pairInfo: { ...base, state: 'burned', code: '', uri: '' } })
  assert.equal(burned.state, 'burned')
  assert.equal(burned.showBurned, true)
  assert.equal(burned.showExpired, false, 'burned distinct from expired')
  assert.equal(burned.code, '')
  assert.equal(burned.showCode, false)

  const none = pairCardView({ status: { lanPairState: 'none' }, pairInfo: null })
  assert.equal(none.state, 'none')
  assert.equal(none.showNone, true)
  assert.equal(none.showGenerate, true)
  assert.equal(none.code, '')

  // clock: an open code past expiresAt is treated as expired
  const stale = pairCardView({ status: { lanPairState: 'open' }, pairInfo: { ...base, state: 'open', expiresAt: Date.now() - 10 } })
  assert.equal(stale.state, 'expired')
  assert.equal(stale.showCode, false)
  // pinned + hasIncoming flags surface
  const pin = pairCardView({ status: { lanPairState: 'open' }, pairInfo: { ...base, state: 'open' }, pinned: true, hasIncoming: true })
  assert.equal(pin.pinned, true)
  assert.equal(pin.hasIncoming, true)
  assert.equal(pin.canRotate, false)
})

test('createPairRefresher: unpinned start rotates ONCE then interval (10 min); pinned start does not; incoming invite skips auto rotation; manual refresh always forces', async () => {
  const { exports } = loadBundle()
  const { createPairRefresher, PAIR_REFRESH_MS } = exports.__test
  assert.equal(PAIR_REFRESH_MS, 10 * 60 * 1000)
  const make = (opts = {}) => {
    const calls = []
    const timers = []
    const state = { pendingInvites: [] }
    const pinned = { value: opts.pinned === true }
    const refresher = createPairRefresher({
      call: async (method, payload) => { calls.push({ method, payload }); return { code: '222222', state: 'open' } },
      getState: () => state,
      getPinned: () => pinned.value,
      setIntervalFn: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t },
      clearIntervalFn: (t) => { t.cleared = true },
    })
    return { refresher, calls, timers, state, pinned }
  }

  // (a) unpinned mount → exactly ONE lan.pairCode {} call, then a PAIR_REFRESH_MS interval
  const a = make()
  await a.refresher.start()
  assert.equal(a.calls.length, 1, 'one auto rotation on entry')
  assert.deepEqual(plain(a.calls[0]), { method: 'lan.pairCode', payload: {} })
  assert.equal(a.timers.length, 1)
  assert.equal(a.timers[0].ms, PAIR_REFRESH_MS)
  await a.refresher.tick()
  assert.equal(a.calls.length, 2, 'tick rotates again')
  a.refresher.stop()
  assert.equal(a.timers[0].cleared, true, 'unmount clears the interval')

  // (b) pinned mount → NO lan.pairCode call, interval still armed
  const b = make({ pinned: true })
  await b.refresher.start()
  assert.equal(b.calls.length, 0, 'pinned entry does not rotate')
  assert.equal(b.timers.length, 1, 'interval still armed while pinned')
  await b.refresher.tick()
  assert.equal(b.calls.length, 1, '10-min tick still rotates while pinned')
  b.refresher.stop()

  // (c) live incoming invite (pending or accepted) → auto rotation skipped; manual refresh forces
  for (const status of ['pending', 'accepted']) {
    const c = make()
    c.state.pendingInvites = [{ inviteId: 'in-1', status, expiresAt: Date.now() + 60000 }]
    await c.refresher.start()
    assert.equal(c.calls.length, 0, `no auto rotation while a ${status} incoming invite exists`)
    await c.refresher.tick()
    assert.equal(c.calls.length, 0, `tick skipped while a ${status} incoming invite exists`)
    await c.refresher.refresh()
    assert.equal(c.calls.length, 1, 'manual refresh still runs')
    assert.deepEqual(plain(c.calls[0]), { method: 'lan.pairCode', payload: { force: true } }, 'manual refresh forces')
    c.refresher.stop()
  }
  // expired incoming invite no longer blocks
  const d = make()
  d.state.pendingInvites = [{ inviteId: 'in-old', status: 'pending', expiresAt: Date.now() - 1000 }]
  await d.refresher.start()
  assert.equal(d.calls.length, 1, 'expired incoming invite does not block rotation')
  d.refresher.stop()
})

test('PluribusPanel: mount calls lan.pairCode once (unpinned); pinned → mount does not; 刷新 forces; 固定 toggles the global store', async () => {
  const mock = createMockHost()
  const rt = mountSlot('main', { rpc: mock.rpc })
  try {
    await rt.settle(30)
    const calls = mock.calls.filter(c => c.method === 'lan.pairCode')
    assert.equal(calls.length, 1, 'unpinned mount → one lan.pairCode')
    assert.deepEqual(plain(calls[0].payload), {})
    // pin toggle → store is global; button label flips to 已固定
    const pinBtn = findAll(rt.tree, n => n.type === 'button' && String(n.props.className).includes('pluribus-pair-pin'))[0]
    assert.ok(pinBtn, 'pin toggle button')
    assert.equal(pinBtn.props['aria-checked'], false)
    pinBtn.props.onClick()
    await rt.settle(20)
    assert.equal(rt.exports.__test.pairCardStore.isPinned(), true, 'global pin flag set')
    const pinBtn2 = findAll(rt.tree, n => n.type === 'button' && String(n.props.className).includes('pluribus-pair-pin'))[0]
    assert.equal(pinBtn2.props['aria-checked'], true)
    assert.ok(textOf(pinBtn2).includes('已固定'))
  } finally { rt.unmount(); rt.exports.__test.pairCardStore.reset() }

  // pinned mount: no lan.pairCode on entering (pin flag set on the same bundle BEFORE mount)
  const mock2 = createMockHost()
  const rt3 = mountSlot('main', { rpc: mock2.rpc, beforeMount: (exports) => exports.__test.pairCardStore.set(true) })
  try {
    await rt3.settle(30)
    assert.equal(mock2.calls.filter(c => c.method === 'lan.pairCode').length, 0, 'pinned mount does not call lan.pairCode')
    // manual 刷新 still forces in pinned mode
    findAll(rt3.tree, n => n.type === 'button' && String(n.props.className).includes('pluribus-pair-refresh'))[0].props.onClick()
    await rt3.settle(30)
    const forced = mock2.calls.filter(c => c.method === 'lan.pairCode')
    assert.equal(forced.length, 1)
    assert.deepEqual(plain(forced[0].payload), { force: true })
  } finally { rt3.unmount(); rt3.exports.__test.pairCardStore.reset() }
})

test('11.1 pinned code keeps rotating on OTHER pages: leaving a pinned page hands the 10-min interval to the module-level rotator; unpinning stops it', async () => {
  // --- pure rotator: calls lan.pairCode {} on its interval, publishes info via pairCardStore
  const mock = createMockHost()
  const rt = mountSlot('main', { rpc: mock.rpc })
  let rotator = null
  try {
    await rt.settle(30)
    rotator = rt.exports.__test.pairPinnedRotator
    const store = rt.exports.__test.pairCardStore
    assert.equal(store.isPinned(), false)
    assert.equal(rotator.running(), false, 'unpinned page: no page-less rotator')
    // pin it, then unmount (leave the page)
    findAll(rt.tree, n => n.type === 'button' && String(n.props.className).includes('pluribus-pair-pin'))[0].props.onClick()
    await rt.settle(10)
    assert.equal(store.isPinned(), true)
    rt.unmount()
    assert.equal(rotator.running(), true, 'pinned: unmount hands rotation to the module-level rotator')
    // The interval is real (PAIR_REFRESH_MS); drive one tick by calling the stored callback.
    const before = mock.calls.filter(c => c.method === 'lan.pairCode').length
    const timers = []
    // start() again would be a no-op while running; directly invoke through a fresh start on a fake timer.
    rotator.stop()
    let cb = null
    rotator.start(rt.ctx, { setIntervalFn: (fn) => { cb = fn; return { unref() {} } } })
    assert.ok(cb, 'rotator armed an interval')
    cb()
    await sleep(10)
    await sleep(10)
    const after = mock.calls.filter(c => c.method === 'lan.pairCode').length
    assert.equal(after, before + 1, 'page-less tick calls lan.pairCode without force')
    const lastCall = mock.calls.filter(c => c.method === 'lan.pairCode').at(-1)
    assert.deepEqual(plain(lastCall.payload), {}, 'page-less rotation is a normal (non-forced) call so a held invite code is kept')
    // store info published to subscribers
    let seen = null
    const off = store.subscribeInfo((info) => { seen = info })
    rotator.stop()
    let cb2 = null
    rotator.start(rt.ctx, { setIntervalFn: (fn) => { cb2 = fn; return { unref() {} } } })
    cb2()
    await sleep(10)
    await sleep(10)
    assert.ok(seen && typeof seen === 'object', 'pinned rotator publishes the new pairInfo to subscribers')
    off()
    // unpin → reset stops the rotator
    store.reset()
    assert.equal(rotator.running(), false, 'reset/unpin stops the page-less rotator')
  } finally {
    try { rt.unmount() } catch { /* ignore */ }
    rt.exports.__test.pairPinnedRotator.stop()
    rt.exports.__test.pairCardStore.reset()
  }
})

test('PluribusPanel: live incoming invite present → mount auto refresh does NOT call lan.pairCode; manual 刷新 still forces', async () => {
  for (const status of ['pending', 'accepted']) {
    const pendingInvites = [{ inviteId: 'in-9', from: { deviceId: 'peer-7', name: 'Old Linux', lanPort: 8788, lanAddrs: ['192.168.50.62'] }, expiresAt: Date.now() + 60000, status, ...(status === 'accepted' ? { code: '654321' } : {}) }]
    const mock = createMockHost({ pendingInvites })
    const rt = mountSlot('main', { rpc: mock.rpc })
    try {
      await rt.settle(30)
      assert.equal(mock.calls.filter(c => c.method === 'lan.pairCode').length, 0, `no auto rotation while incoming ${status}`)
      findAll(rt.tree, n => n.type === 'button' && String(n.props.className).includes('pluribus-pair-refresh'))[0].props.onClick()
      await rt.settle(30)
      const forced = mock.calls.filter(c => c.method === 'lan.pairCode')
      assert.equal(forced.length, 1, 'manual force still runs')
      assert.deepEqual(plain(forced[0].payload), { force: true })
    } finally { rt.unmount(); rt.exports.__test.pairCardStore.reset() }
  }
})

test('PluribusPanel: pairing card renders expired vs burned states distinctly (no stale code)', async () => {
  for (const [state, expected, other] of [['expired', '已过期', '已失效，请重新生成'], ['burned', '已失效，请重新生成', '已过期']]) {
    const mock = createMockHost({ pairCodeState: state })
    mock.db.status.lanPairState = state
    const rt = mountSlot('main', { rpc: mock.rpc })
    try {
      await rt.settle(30)
      const text = textOf(rt.tree)
      assert.ok(text.includes(expected), `${state}: "${expected}" shown`)
      assert.ok(!text.includes(other), `${state}: not confused with the other state`)
      assert.ok(!text.includes('222222'), `${state}: no stale code shown`)
      assert.ok(!text.includes('444444'), `${state}: no fresh code shown while ${state}`)
    } finally { rt.unmount(); rt.exports.__test.pairCardStore.reset() }
  }
  // none → 未生成
  const noneMock = createMockHost({ pairCodeState: 'none' })
  noneMock.db.status.lanPairState = 'none'
  const rt2 = mountSlot('main', { rpc: noneMock.rpc })
  try {
    await rt2.settle(30)
    assert.ok(textOf(rt2.tree).includes('未生成'), 'none state shows 未生成')
  } finally { rt2.unmount(); rt2.exports.__test.pairCardStore.reset() }
})

// ================================================================ parsePairUri (inlined)

test('parsePairUri (client inline): http(s) /pair links, pluribus:// links, bare query and rejects', () => {
  const { exports } = loadBundle()
  const { parsePairUri } = exports.__test
  assert.deepEqual(plain(parsePairUri('http://192.168.50.174:8788/pair?host=192.168.50.174&port=8788&code=123456&deviceId=dev-self')),
    { host: '192.168.50.174', port: 8788, code: '123456', deviceId: 'dev-self' })
  assert.deepEqual(plain(parsePairUri('https://example.test/pair/?host=10.0.0.2&port=9000&code=654321')),
    { host: '10.0.0.2', port: 9000, code: '654321', deviceId: '' })
  // query host/port override the URL authority
  assert.deepEqual(plain(parsePairUri('http://fallback:1/pair?host=192.168.1.9&port=8788')),
    { host: '192.168.1.9', port: 8788, code: '', deviceId: '' })
  // authority fallback when the query has no host/port
  assert.deepEqual(plain(parsePairUri('http://192.168.1.9:8788/pair')),
    { host: '192.168.1.9', port: 8788, code: '', deviceId: '' })
  assert.deepEqual(plain(parsePairUri('http://host/pair?port=8788')), { host: 'host', port: 8788, code: '', deviceId: '' })
  assert.deepEqual(plain(parsePairUri('pluribus://pair?host=192.168.50.174&port=8788&code=222222&deviceId=dev-self')),
    { host: '192.168.50.174', port: 8788, code: '222222', deviceId: 'dev-self' })
  assert.deepEqual(plain(parsePairUri('?host=10.0.0.5&port=8788&code=111111')),
    { host: '10.0.0.5', port: 8788, code: '111111', deviceId: '' })
  assert.deepEqual(plain(parsePairUri('pair?host=10.0.0.5&port=8788')), { host: '10.0.0.5', port: 8788, code: '', deviceId: '' })
  // encoded values
  assert.deepEqual(plain(parsePairUri('http://host:1/pair?host=my%20box&port=8788&code=1')), { host: 'my box', port: 8788, code: '1', deviceId: '' })
  // rejects
  for (const bad of ['', null, undefined, 'hello', 'ftp://host/pair?host=a&port=1', 'https://example.com/other?host=a&port=1',
    'http://host:99999/pair', 'pluribus://pair?host=a&port=0', 'pluribus://pair?port=8788', 'http://host:8788/pair?host=a&port=abc']) {
    assert.equal(parsePairUri(bad), null, `rejects ${JSON.stringify(bad)}`)
  }
})

// ================================================================ @ trigger source (chip + lexicon)

function makeTriggerCtx({ rpc, record } = {}) {
  const calls = record || []
  const effects = []
  const ctx = {
    effect(fn) { const out = fn(); effects.push(out); return () => {} },
    connection: rpc ? { rpc: { call: rpc } } : undefined,
    inject(names, cb) {
      // Fake cordis: only the inputTriggers service becomes available.
      if (Array.isArray(names) && names.includes('inputTriggers')) {
        cb({
          inputTriggers: { registerSource(src) { calls.push({ registerSource: src }); return () => {} } },
          effect(fn) { effects.push(fn()); return () => {} },
        })
      }
    },
    locale: {
      register() { return () => {} },
      bind() { return (key) => key },
    },
    slots: {
      inject(name, cb) { return cb() },
      register(options) { return () => {} },
    },
  }
  return { ctx, calls, effects }
}

test('@ trigger source: apply registers a source (trigger @, name pluribus, showGroupTitle false) via nested inject; exports.inject unchanged', () => {
  const { exports } = loadBundle()
  assert.deepEqual(plain(exports.inject), ['slots', 'connection', 'locale'], 'module-level inject stays minimal')
  const recorded = []
  const { ctx, effects } = makeTriggerCtx({ record: recorded })
  exports.apply(ctx)
  const src = recorded.find(r => r.registerSource)?.registerSource
  assert.ok(src, 'registerSource called')
  assert.equal(src.trigger, '@')
  assert.equal(src.name, 'pluribus')
  assert.equal(src.showGroupTitle, false)
  assert.equal(typeof src.candidates, 'function')
  assert.equal(typeof src.onPick, 'function')
  assert.equal(typeof src.lexicon, 'function')
  assert.equal(typeof src.subscribeLexicon, 'function')
  assert.equal(typeof src.warm, 'function')
  assert.equal(typeof src.codec.clipboardText, 'function')
  assert.equal(typeof src.codec.serialize, 'function')
  assert.equal(src.appearance, undefined)
  assert.ok(effects.length >= 1, 'registration wrapped in an effect')
  assert.equal(recorded[0].registerSource, exports.__test.mentionSource, 'the exported source is the registered one')
})

test('@ trigger source: missing inputTriggers / missing ctx.inject does not throw; slots still register', () => {
  const { exports } = loadBundle()
  const slots = []
  const ctxNoInject = {
    effect(fn) { fn(); return () => {} },
    locale: { register() { return () => {} }, bind() { return (k) => k } },
    slots: { inject(name, cb) { return cb() }, register(options) { slots.push(options.name); return () => {} } },
  }
  assert.doesNotThrow(() => exports.apply(ctxNoInject))
  assert.equal(slots.length, 8, 'all eight slots still registered without ctx.inject/inputTriggers')

  const slots2 = []
  const ctxNoService = {
    ...ctxNoInject,
    inject(names, cb) { cb({ get() { return undefined }, effect(fn) { fn(); return () => {} } }) },
    slots: { inject(name, cb) { return cb() }, register(options) { slots2.push(options.name); return () => {} } },
  }
  assert.doesNotThrow(() => exports.apply(ctxNoService))
  assert.equal(slots2.length, 8, 'all eight slots still registered when inputTriggers is missing')
})

test('@ trigger source: candidates filter by query, map fields/value, use cache without refetch, fallback once on empty cache, honour signal.aborted', async () => {
  const mock = createMockHost()
  const { exports } = loadBundle()
  const { mentionSource, __resetMentionCache, noteMentionCache } = exports.__test
  __resetMentionCache()
  // point the source's call() at the mock host connection
  const { ctx } = makeTriggerCtx({ rpc: mock.rpc })
  exports.apply(ctx)
  const session = { sessionId: 'sess-1' }

  // populated cache → no extra events.poll from candidates
  noteMentionCache({ status: mock.db.status, peers: mock.db.peers, groups: mock.db.groups })
  const before = mock.calls.filter(c => c.method === 'events.poll').length
  const rows = await mentionSource.candidates(session, { query: 'Win', signal: { aborted: false } })
  assert.equal(mock.calls.filter(c => c.method === 'events.poll').length, before, 'populated cache → no fetch')
  assert.equal(rows.length, 1)
  const row = rows[0]
  assert.equal(row.name, 'Windows')
  assert.equal(row.label, 'Windows')
  assert.equal(row.description, '192.168.50.200:8788')
  const val = JSON.parse(row.value)
  assert.equal(val.kind, 'device')
  assert.equal(val.token, 'Windows')
  assert.equal(val.deviceId, 'peer-1')
  // query for 全体成员
  const all = await mentionSource.candidates(session, { query: '全体', signal: { aborted: false } })
  assert.equal(all.length, 1)
  assert.equal(all[0].name, '全体成员')
  assert.equal(all[0].description, '全体成员')
  // group description is member count
  const grp = await mentionSource.candidates(session, { query: '前端', signal: { aborted: false } })
  assert.equal(grp.length, 1)
  assert.equal(grp[0].description, '2 台设备')
  // self device description 本机
  const selfRows = await mentionSource.candidates(session, { query: 'MacBook', signal: { aborted: false } })
  assert.equal(selfRows[0].description, '本机')

  // empty cache → one events.poll fallback, then cache is populated
  __resetMentionCache()
  const beforeFallback = mock.calls.filter(c => c.method === 'events.poll').length
  const fresh = await mentionSource.candidates(session, { query: 'Linux', signal: { aborted: false } })
  assert.equal(mock.calls.filter(c => c.method === 'events.poll').length, beforeFallback + 1, 'one fallback fetch on an empty cache')
  assert.equal(fresh.length, 1)
  assert.equal(fresh[0].name, 'Linux')
  // now populated: no fetch
  const beforeAgain = mock.calls.filter(c => c.method === 'events.poll').length
  await mentionSource.candidates(session, { query: 'Linux', signal: { aborted: false } })
  assert.equal(mock.calls.filter(c => c.method === 'events.poll').length, beforeAgain, 'no second fetch')

  // signal.aborted before the call → []
  assert.deepEqual(plain(await mentionSource.candidates(session, { query: 'Linux', signal: { aborted: true } })), [])
  // signal.aborted after the fallback fetch → []
  __resetMentionCache()
  const abortedAfter = { aborted: false }
  const p = mentionSource.candidates(session, { query: 'Linux', signal: abortedAfter })
  abortedAfter.aborted = true
  assert.deepEqual(plain(await p), [], 'aborted after the fetch returns []')
  __resetMentionCache()
})

test('@ trigger source: onPick returns a chip insert whose ref/clipboardText are the full @token; Chinese names work; appearance undefined', () => {
  const { exports } = loadBundle()
  const { mentionSource } = exports.__test
  const pick = (item) => mentionSource.onPick({ candidate: { name: item.token, value: JSON.stringify({ kind: item.kind || 'device', token: item.token, label: item.token, deviceId: item.deviceId || '', id: item.id || '' }) } })
  const win = pick({ token: 'Windows', kind: 'device', deviceId: 'peer-1' })
  assert.equal(win.insert.source, 'pluribus')
  assert.equal(win.insert.label, 'Windows')
  assert.equal(win.insert.ref, '@Windows')
  assert.equal(win.insert.clipboardText, '@Windows')
  assert.ok(win.insert.clipboardText.startsWith('@'))
  assert.equal(win.insert.appearance, undefined, 'no appearance → @ marker renders')
  const cn = pick({ token: 'GO之飞鱼', kind: 'device', deviceId: 'peer-2' })
  assert.equal(cn.insert.label, 'GO之飞鱼')
  assert.equal(cn.insert.clipboardText, '@GO之飞鱼')
  assert.equal(cn.insert.ref, '@GO之飞鱼')
  assert.equal(cn.insert.appearance, undefined)
  const grp = pick({ token: '前端组', kind: 'group', id: 'group-fe' })
  assert.equal(grp.insert.clipboardText, '@前端组')
  // malformed/empty candidate → undefined, never throws
  assert.equal(mentionSource.onPick({ candidate: { name: '' } }), undefined)
  assert.equal(mentionSource.onPick({ candidate: { name: 'X', value: '{bad json' } }).insert.clipboardText, '@X')
  // codec round-trips the ref
  assert.equal(mentionSource.codec.clipboardText('@Windows'), '@Windows')
  return mentionSource.codec.serialize('@Windows').then(v => assert.equal(v, '@Windows'))
})

test('@ trigger source lexicon: only pure-ASCII names/ids; malformed snapshots never clear a good cache; listener notified on change and unsubscribe stops it', () => {
  const { exports } = loadBundle()
  const { mentionLexicon, noteMentionCache, subscribeMentionLexicon, __resetMentionCache } = exports.__test
  __resetMentionCache()
  assert.deepEqual(plain(mentionLexicon()), [])
  const good = {
    status: { deviceId: 'dev-self', deviceName: 'MacBook' },
    peers: [{ deviceId: 'peer-1', name: 'Windows' }, { deviceId: 'peer-2', name: 'Linux' }, { deviceId: 'peer-3', name: 'GO之飞鱼' }],
    groups: [{ id: 'group-fe', name: '前端组', memberDeviceIds: ['dev-self'] }, { id: 'g-en', name: 'frontend', memberDeviceIds: [] }, { id: 'g-local', name: '本地', memberDeviceIds: [] }],
  }
  const events = []
  const off = subscribeMentionLexicon({}, () => events.push('changed'))
  assert.equal(noteMentionCache(good), true, 'valid snapshot updates cache')
  const lex = plain(mentionLexicon())
  for (const name of ['MacBook', 'dev-self', 'Windows', 'peer-1', 'Linux', 'peer-2', 'frontend']) assert.ok(lex.includes(name), `includes ${name}`)
  for (const bad of ['前端组', '本地', 'GO之飞鱼', '全体成员', 'Linux Box', '']) assert.equal(lex.includes(bad), false, `excludes ${JSON.stringify(bad)}`)
  assert.equal(events.length, 1, 'listener called when the cache changed')
  // same snapshot → no notification
  assert.equal(noteMentionCache(good), false, 'identical snapshot is a no-op')
  assert.equal(events.length, 1)
  // malformed snapshots must NEVER clear the good cache/lexicon
  const lexBefore = plain(mentionLexicon())
  for (const bad of [{ peers: 'x', groups: null, status: null }, { peers: null }, { groups: 'oops' }, null, undefined, 'nope', { peers: [{ deviceId: 5 }, null, 'x'], status: { deviceId: 7 } }]) {
    noteMentionCache(bad)
    assert.deepEqual(plain(mentionLexicon()), lexBefore, `malformed snapshot ${JSON.stringify(bad)} keeps the good lexicon`)
  }
  // a valid change notifies; unsubscribe stops further notifications
  noteMentionCache({ peers: [{ deviceId: 'peer-9', name: 'Windows' }] })
  assert.equal(events.length, 2, 'listener called on a real change')
  off()
  noteMentionCache({ peers: [{ deviceId: 'peer-9', name: 'Windows' }, { deviceId: 'peer-10', name: 'Box' }] })
  assert.equal(events.length, 2, 'unsubscribed listener is not called')
  // lexicon() is synchronous, side-effect free and returns a stable frozen array
  const lex1 = mentionLexicon()
  assert.equal(mentionLexicon(), lex1, 'same array reference between cache updates')
  assert.ok(Object.isFrozen(lex1))
  // warm(): fire-and-forget once, guarded
  __resetMentionCache()
  return (async () => {
    const mock = createMockHost()
    const { ctx } = makeTriggerCtx({ rpc: mock.rpc })
    exports.apply(ctx)
    const { mentionSource } = exports.__test
    mentionSource.warm({ sessionId: 'sess-1' })
    mentionSource.warm({ sessionId: 'sess-1' })
    await sleep(20)
    assert.equal(mock.calls.filter(c => c.method === 'events.poll').length, 1, 'warm fetches once (concurrency/done guard)')
    assert.ok(plain(mentionLexicon()).includes('Windows'), 'warm populated the lexicon')
    __resetMentionCache()
  })()
})

test('@ trigger source: noteMentionCache is fed by call(events.poll) (poll snapshot updates lexicon automatically)', async () => {
  const mock = createMockHost()
  const rt = mountSlot('main', { rpc: mock.rpc })
  try {
    await rt.settle(30)
    const { mentionLexicon, __resetMentionCache } = rt.exports.__test
    const lex = plain(mentionLexicon())
    assert.ok(lex.includes('Windows') && lex.includes('MacBook'), 'events.poll fed the mention cache')
    assert.ok(!lex.includes('前端组'), 'non-ASCII names excluded')
    __resetMentionCache()
  } finally { rt.unmount() }
})

// ================================================================ C2 devices page + two-step (probe → code)

test('C2 devices page: discovered rows carry IP + port + 「配对」 (pair.invite); paired rows show 已连接; footer 已发现 N 台', async () => {
  const mock = createMockHost()
  const rt = mountSlot('main', { rpc: mock.rpc })
  try {
    const tree = await rt.settle(30)
    const text = textOf(tree)
    assert.ok(text.includes('发现设备'), 'discovered subhead')
    assert.ok(text.includes('已配对设备'), 'paired subhead')
    // discovered row: Linux Box with IP 192.168.50.62 and port 8788, and a 配对 button
    const discRow = findAll(tree, n => n.type === 'div' && String(n.props.className).includes('pluribus-discovered-row') && textOf(n).includes('Linux Box'))[0]
    assert.ok(discRow, 'discovered device row in the devices section')
    const discText = textOf(discRow)
    assert.ok(discText.includes('192.168.50.62'), 'discovered row shows IP')
    assert.ok(discText.includes('8788'), 'discovered row shows port')
    const pairBtn = findAll(discRow, n => n.type === 'button' && textOf(n).trim() === '邀请配对')[0]
    assert.ok(pairBtn, '配对 button on the discovered row')
    pairBtn.props.onClick()
    await rt.settle(30)
    const inv = mock.calls.find(c => c.method === 'pair.invite')
    assert.ok(inv, 'pair.invite called from the devices page')
    assert.deepEqual(plain(inv.payload), { deviceId: 'peer-9' })
    // footer count
    assert.ok(textOf(rt.tree).includes('已发现 1 台'), 'footer 已发现 N 台')
    // paired row: Windows is online/lan → 已连接; Linux (relay, online) also connected
    const winRow = findAll(rt.tree, n => n.type === 'div' && String(n.props.className) === 'pluribus-global-device' && textOf(n).includes('Windows'))[0]
    assert.ok(winRow, 'paired Windows row')
    assert.ok(textOf(winRow).includes('已连接'), 'paired connected row shows 已连接')
    // unpair / block two-step controls are still there
    assert.ok(findAll(winRow, n => n.type === 'button' && textOf(n).trim() === '解除配对').length === 1, 'unpair kept')
    assert.ok(findAll(winRow, n => n.type === 'button' && textOf(n).trim() === '拉黑').length === 1, 'block kept')
  } finally { rt.unmount() }
})

test('C2 devices page: empty discovered shows the empty state and 已发现 0 台; offline paired device is not shown as 已连接', async () => {
  const mock = createMockHost({
    discovered: [],
    peers: [{ deviceId: 'peer-off', name: 'Offline Mac', transport: 'offline', online: false, lastSeen: 1 }],
  })
  const rt = mountSlot('main', { rpc: mock.rpc })
  try {
    const tree = await rt.settle(30)
    const text = textOf(tree)
    assert.ok(text.includes('还没有发现局域网内的同乐者设备'), 'discovered empty state')
    assert.ok(text.includes('已发现 0 台'), 'footer shows 0 discovered')
    const offRow = findAll(tree, n => n.type === 'div' && String(n.props.className) === 'pluribus-global-device' && textOf(n).includes('Offline Mac'))[0]
    assert.ok(offRow, 'offline paired row listed')
    assert.equal(textOf(offRow).includes('已连接'), false, 'offline device is not 已连接')
    assert.ok(textOf(offRow).includes('离线'), 'offline label shown')
  } finally { rt.unmount() }
})

test('C2 two-step: IP+port → 搜索 (pair.probe, no code) → 已发现设备 <name> + 点击配对 → code box only after click → lan.pair with the typed code', async () => {
  const mock = createMockHost()
  const rt = mountSlot('main', { rpc: mock.rpc })
  try {
    await rt.settle(30)
    const ip = findAll(rt.tree, n => n.type === 'input' && n.props['aria-label'] === '对方 IP')[0]
    ip.props.onChange({ target: { value: '192.168.50.62' } })
    const port = findAll(rt.tree, n => n.type === 'input' && n.props['aria-label'] === '端口')[0]
    port.props.onChange({ target: { value: '8788' } })
    await rt.settle()
    // step 1: search — no code needed, no lan.pair yet
    findAll(rt.tree, n => n.type === 'button' && String(n.props.className).includes('pluribus-probe-search'))[0].props.onClick()
    await rt.settle(40)
    const probe = mock.calls.find(c => c.method === 'pair.probe')
    assert.ok(probe, 'pair.probe called')
    assert.deepEqual(plain(probe.payload), { host: '192.168.50.62', port: 8788 })
    assert.equal(mock.calls.some(c => c.method === 'lan.pair'), false, 'no lan.pair during search')
    let text = textOf(rt.tree)
    assert.ok(text.includes('已发现设备'), 'found-device label')
    assert.ok(text.includes('Windows-22H2'), 'probed device name shown')
    assert.ok(text.includes('点击配对'), '点击配对 button shown')
    assert.equal(findAll(rt.tree, n => n.type === 'input' && String(n.props.className).includes('pluribus-probe-code-input')).length, 0, 'no code box before clicking 点击配对')
    // step 2: click to pair → code box appears (still no dial)
    findAll(rt.tree, n => n.type === 'button' && String(n.props.className).includes('pluribus-probe-pair'))[0].props.onClick()
    await rt.settle()
    const codeInput = findAll(rt.tree, n => n.type === 'input' && String(n.props.className).includes('pluribus-probe-code-input'))[0]
    assert.ok(codeInput, 'code box appears after 点击配对')
    assert.equal(mock.calls.some(c => c.method === 'lan.pair'), false, 'still no dial before a code is entered')
    // wrong code → specific reason, stays open
    codeInput.props.onChange({ target: { value: '000000' } })
    await rt.settle()
    findAll(rt.tree, n => n.type === 'button' && String(n.props.className).includes('pluribus-probe-dial'))[0].props.onClick()
    await rt.settle(40)
    let dial = mock.calls.find(c => c.method === 'lan.pair')
    assert.ok(dial, 'lan.pair called with the code')
    assert.deepEqual(plain(dial.payload), { host: '192.168.50.62', port: 8788, code: '000000' })
    const alerts = findAll(rt.tree, n => n.type === 'div' && n.props.role === 'alert')
    assert.ok(alerts.some(a => textOf(a).includes('配对码不正确')), `specific failure reason shown: ${textOf(rt.tree).slice(-300)}`)
    // right code → success, probe state cleared
    findAll(rt.tree, n => n.type === 'input' && String(n.props.className).includes('pluribus-probe-code-input'))[0].props.onChange({ target: { value: '111111' } })
    await rt.settle()
    findAll(rt.tree, n => n.type === 'button' && String(n.props.className).includes('pluribus-probe-dial'))[0].props.onClick()
    await rt.settle(40)
    dial = mock.calls.filter(c => c.method === 'lan.pair').pop()
    assert.deepEqual(plain(dial.payload), { host: '192.168.50.62', port: 8788, code: '111111' })
    assert.ok(textOf(rt.tree).includes('配对成功'), 'success notice')
    assert.equal(textOf(rt.tree).includes('点击配对'), false, 'probe result cleared after success')
  } finally { rt.unmount() }
})

test('C2 two-step: probe failure shows a specific reason and no code box; 点击配对 cancel works; short code is refused client-side', async () => {
  const mock = createMockHost()
  mock.db.probeResult = { ok: false, reason: 'timeout', error: '连接超时' }
  const rt = mountSlot('main', { rpc: mock.rpc })
  try {
    await rt.settle(30)
    const ip = findAll(rt.tree, n => n.type === 'input' && n.props['aria-label'] === '对方 IP')[0]
    ip.props.onChange({ target: { value: '192.168.50.62' } })
    const port = findAll(rt.tree, n => n.type === 'input' && n.props['aria-label'] === '端口')[0]
    port.props.onChange({ target: { value: '8788' } })
    await rt.settle()
    findAll(rt.tree, n => n.type === 'button' && String(n.props.className).includes('pluribus-probe-search'))[0].props.onClick()
    await rt.settle(40)
    assert.equal(mock.calls.some(c => c.method === 'lan.pair'), false, 'no dial on probe failure')
    const err = findAll(rt.tree, n => n.type === 'div' && String(n.props.className).includes('pluribus-probe-error'))[0]
    assert.ok(err, 'probe error shown')
    assert.ok(textOf(err).includes('连接超时'), 'specific probe failure reason')
    assert.equal(findAll(rt.tree, n => n.type === 'button' && String(n.props.className).includes('pluribus-probe-pair')).length, 0, 'no 点击配对 after failure')

    // success then cancel the code box
    mock.db.probeResult = null
    findAll(rt.tree, n => n.type === 'button' && String(n.props.className).includes('pluribus-probe-search'))[0].props.onClick()
    await rt.settle(40)
    findAll(rt.tree, n => n.type === 'button' && String(n.props.className).includes('pluribus-probe-pair'))[0].props.onClick()
    await rt.settle()
    // short code: refused client-side
    const before = mock.calls.filter(c => c.method === 'lan.pair').length
    findAll(rt.tree, n => n.type === 'input' && String(n.props.className).includes('pluribus-probe-code-input'))[0].props.onChange({ target: { value: '123' } })
    await rt.settle()
    findAll(rt.tree, n => n.type === 'button' && String(n.props.className).includes('pluribus-probe-dial'))[0].props.onClick()
    await rt.settle(20)
    assert.equal(mock.calls.filter(c => c.method === 'lan.pair').length, before, 'short code not sent')
    assert.ok(textOf(rt.tree).includes('请填写 6 位配对码'), 'short-code message')
    // cancel hides the code box, keeps the found-device row
    findAll(rt.tree, n => n.type === 'button' && String(n.props.className).includes('pluribus-probe-cancel'))[0].props.onClick()
    await rt.settle()
    assert.equal(findAll(rt.tree, n => n.type === 'input' && String(n.props.className).includes('pluribus-probe-code-input')).length, 0, 'code box hidden after cancel')
    assert.ok(textOf(rt.tree).includes('Windows-22H2'), 'found device still shown')
  } finally { rt.unmount() }
})

test('C2 two-step: probe with missing IP / bad port is refused before any RPC', async () => {
  const mock = createMockHost()
  const rt = mountSlot('main', { rpc: mock.rpc })
  try {
    await rt.settle(30)
    findAll(rt.tree, n => n.type === 'button' && String(n.props.className).includes('pluribus-probe-search'))[0].props.onClick()
    await rt.settle(20)
    assert.equal(mock.calls.some(c => c.method === 'pair.probe'), false, 'no probe without an IP')
    assert.ok(textOf(rt.tree).includes('请填写对方 IP'), 'missing-IP message')
    const ip = findAll(rt.tree, n => n.type === 'input' && n.props['aria-label'] === '对方 IP')[0]
    ip.props.onChange({ target: { value: '192.168.50.62' } })
    const port = findAll(rt.tree, n => n.type === 'input' && n.props['aria-label'] === '端口')[0]
    port.props.onChange({ target: { value: '0' } })
    await rt.settle()
    findAll(rt.tree, n => n.type === 'button' && String(n.props.className).includes('pluribus-probe-search'))[0].props.onClick()
    await rt.settle(20)
    assert.equal(mock.calls.some(c => c.method === 'pair.probe'), false, 'no probe with a bad port')
    assert.ok(textOf(rt.tree).includes('有效端口'), 'bad-port message')
  } finally { rt.unmount() }
})

// ================================================================ personal info card (local self-defined profile)

test('personal info: shows local profile userName + userId + initial avatar with stable colour from userId; 扫描添加 works', async () => {
  const mock = createMockHost({ profile: { userName: '小手机', userId: 'DSHO317', avatar: '' } })
  const rt = mountSlot('main', { rpc: mock.rpc })
  try {
    const tree = await rt.settle(30)
    const text = textOf(tree)
    assert.ok(text.includes('个人信息'), 'personal section')
    assert.ok(text.includes('小手机'), 'userName shown from profile.get')
    assert.ok(text.includes('DSHO317'), 'userId shown from profile.get')
    assert.equal(text.includes('账号不可用'), false, 'never the DeepSeek account card')
    // avatar = initial circle with a colour derived from userId (no <img> upload)
    assert.equal(findAll(tree, n => n.type === 'img').length, 0, 'no image avatar')
    const avatar = findAll(tree, n => n.type === 'span' && String(n.props.className).includes('pluribus-personal-avatar'))[0]
    assert.ok(avatar, 'initial avatar rendered')
    assert.equal(textOf(avatar).trim(), '小')
    const { profileAvatarColor, profileInitial } = rt.exports.__test
    assert.equal(avatar.props.style.background, profileAvatarColor('DSHO317'))
    assert.equal(avatar.props.style.background, profileAvatarColor('DSHO317'), 'stable for the same userId')
    // deterministic across calls; always one of the small palette colours (hash may collide,
    // so do not require two arbitrary ids to differ).
    assert.equal(profileAvatarColor('DSHO317'), profileAvatarColor('DSHO317'))
    const palette = new Set(['DSHO0', 'DSHO1', 'DSHO2', 'DSHO3', 'DSHO4', 'DSHO5', 'DSHO6', 'DSHO7', 'DSHO8', 'DSHO9', 'DSHO10', 'DSHO11'].map(id => profileAvatarColor(id)))
    assert.ok(palette.size >= 2, 'palette is actually used')
    assert.ok(palette.has(profileAvatarColor('DSHO317')))
    assert.equal(profileInitial(''), '?')
    assert.equal(profileInitial('abc'), 'A')
    // profile.get called once; no remote.account RPC/service involved
    assert.equal(mock.calls.filter(c => c.method === 'profile.get').length, 1)
    // 扫描添加 button is present and clickable without throwing
    const scan = buttonsByText(rt.tree, '扫描添加')[0]
    assert.ok(scan, 'scan-to-add button present')
    assert.doesNotThrow(() => scan.props.onClick())
  } finally { rt.unmount() }
})

test('personal info: unset shows placeholder; typing a name enables 保存 and calls profile.set; success updates the card', async () => {
  const mock = createMockHost() // default profile: userName '' userId DSHO317
  const rt = mountSlot('main', { rpc: mock.rpc })
  try {
    let tree = await rt.settle(30)
    assert.ok(textOf(tree).includes('未设置'), 'unset placeholder shown')
    const input = () => findAll(rt.tree, n => n.type === 'input' && String(n.props.className).includes('pluribus-profile-name-input'))[0]
    const saveBtn = () => findAll(rt.tree, n => n.type === 'button' && String(n.props.className).includes('pluribus-profile-save'))[0]
    assert.ok(input(), 'name input present')
    assert.equal(saveBtn().props.disabled, true, 'save disabled while empty')
    input().props.onChange({ target: { value: '我的Mac' } })
    tree = await rt.settle()
    assert.equal(saveBtn().props.disabled, false, 'save enabled once a name is typed')
    saveBtn().props.onClick()
    await rt.settle(40)
    const call = mock.calls.find(c => c.method === 'profile.set')
    assert.ok(call, 'profile.set called')
    assert.deepEqual(plain(call.payload), { userName: '我的Mac' })
    assert.equal(mock.db.profile.userName, '我的Mac')
    assert.ok(textOf(rt.tree).includes('我的Mac'), 'new name shown after save')
    assert.ok(textOf(rt.tree).includes('已保存个人资料'), 'saved notice')
    assert.equal(input().props.value, '我的Mac', 'draft equals the saved name')
  } finally { rt.unmount() }
})

test('personal info: 保存中 shows busy state; save failure shows error and keeps the draft across polls', async () => {
  const mock = createMockHost()
  let release = null
  mock.db.profileSetDeferred = () => new Promise((resolve) => { release = resolve })
  const rt = mountSlot('main', { rpc: mock.rpc })
  try {
    await rt.settle(30)
    const input = () => findAll(rt.tree, n => n.type === 'input' && String(n.props.className).includes('pluribus-profile-name-input'))[0]
    const saveBtn = () => findAll(rt.tree, n => n.type === 'button' && String(n.props.className).includes('pluribus-profile-save'))[0]
    input().props.onChange({ target: { value: '正在保存' } })
    await rt.settle()
    saveBtn().props.onClick()
    await rt.settle(10)
    // saving: button disabled, shows the busy glyph
    assert.equal(saveBtn().props.disabled, true, 'save disabled while saving')
    assert.equal(textOf(saveBtn()).trim(), '…', 'busy label while saving')
    release()
    await rt.settle(40)
    assert.equal(textOf(saveBtn()).trim(), '保存', 'back to normal label after save')
    assert.equal(mock.db.profile.userName, '正在保存')

    // now fail the save (a server-side failure, e.g. network/Host error): error shown,
    // draft kept, poll does not reset it. (Names with @ are rejected client-side before
    // any RPC — covered by the validation test.)
    mock.db.profileSetDeferred = null
    mock.db.profileSetError = 'profile service unavailable'
    input().props.onChange({ target: { value: '重试名字' } })
    await rt.settle()
    saveBtn().props.onClick()
    await rt.settle(40)
    const alerts = findAll(rt.tree, n => n.type === 'div' && n.props.role === 'alert')
    assert.ok(alerts.some(a => textOf(a).includes('保存失败')), `save failure shown: ${textOf(rt.tree).slice(-400)}`)
    assert.equal(input().props.value, '重试名字', 'draft kept after a failed save')
    assert.equal(mock.db.profile.userName, '正在保存', 'saved name on the Host unchanged by the failed save')
    // poll refresh must not reset the draft
    findByTypeAndText(rt.tree, 'button', '刷新').props.onClick()
    await rt.settle(30)
    assert.equal(input().props.value, '重试名字', 'draft survives a poll')
    assert.ok(textOf(rt.tree).includes('正在保存'), 'card still shows the previously saved name')
  } finally { rt.unmount() }
})

test('personal info: profile.get failure shows load-failed text and the rest of the page still renders', async () => {
  const mock = createMockHost()
  mock.db.profileGetError = 'boom'
  const rt = mountSlot('main', { rpc: mock.rpc })
  try {
    const tree = await rt.settle(30)
    const text = textOf(tree)
    assert.ok(text.includes('个人信息'), 'personal section present')
    assert.ok(text.includes('读取个人资料失败'), 'load failure shown')
    assert.ok(text.includes('发布计划'), 'other sections still render')
    assert.ok(text.includes('账号不可用') === false, 'no account wording')
  } finally { rt.unmount() }
})

test('personal info: client-side validation rejects empty / @ / too long before calling profile.set', async () => {
  const mock = createMockHost()
  const rt = mountSlot('main', { rpc: mock.rpc })
  try {
    await rt.settle(30)
    const input = () => findAll(rt.tree, n => n.type === 'input' && String(n.props.className).includes('pluribus-profile-name-input'))[0]
    const saveBtn = () => findAll(rt.tree, n => n.type === 'button' && String(n.props.className).includes('pluribus-profile-save'))[0]
    input().props.onChange({ target: { value: 'a@b' } })
    await rt.settle()
    saveBtn().props.onClick()
    await rt.settle(20)
    assert.equal(mock.calls.some(c => c.method === 'profile.set'), false, '@ rejected client-side')
    assert.ok(textOf(rt.tree).includes('昵称不能包含 @'), 'validation message shown')
    const { profileNameError } = rt.exports.__test
    assert.equal(profileNameError(''), 'pair.personal.err.empty')
    assert.equal(profileNameError('   '), 'pair.personal.err.empty')
    assert.equal(profileNameError('a@b'), 'pair.personal.err.at')
    assert.equal(profileNameError('x'.repeat(33)), 'pair.personal.err.long')
    assert.equal(profileNameError('ok'), '')
  } finally { rt.unmount() }
})


test('pairCardState / incomingInviteOf / outgoingInviteOf: pure two-mode view model helpers', () => {
  const { pairCardState, incomingInviteOf, outgoingInviteOf } = loadBundle().exports.__test
  const incomingPending = { inviteId: 'i1', status: 'pending', from: { name: 'Linux Box', deviceId: 'p1' }, expiresAt: Date.now() + 60000 }
  const incomingAccepted = { ...incomingPending, inviteId: 'i2', status: 'accepted', code: '333333' }
  const ip = pairCardState(incomingPending, { kind: 'incoming' })
  assert.equal(ip.kind, 'incoming')
  assert.equal(ip.showCode, false, 'invitee shows no code before accept')
  assert.equal(ip.canTypeCode, false, 'invitee never types a code')
  assert.equal(ip.name, 'Linux Box')
  const ia = pairCardState(incomingAccepted, { kind: 'incoming' })
  assert.equal(ia.showCode, true)
  assert.equal(ia.code, '333333')
  assert.equal(ia.canTypeCode, false)

  const outgoingPending = { inviteId: 'o1', status: 'pending', to: { name: 'Windows', deviceId: 'p2' }, expiresAt: Date.now() + 60000 }
  const op = pairCardState(outgoingPending, { kind: 'outgoing', code: '111111' })
  assert.equal(op.showCode, false, 'inviter never shows a code')
  assert.equal(op.canTypeCode, false, 'cannot type before accept')
  assert.equal(op.canSubmit, false, 'cannot submit before accept')
  const oa = pairCardState({ ...outgoingPending, status: 'accepted' }, { kind: 'outgoing', code: '111111' })
  assert.equal(oa.canTypeCode, true)
  assert.equal(oa.canSubmit, true)
  assert.equal(oa.showCode, false)
  assert.equal(pairCardState({ ...outgoingPending, status: 'accepted' }, { kind: 'outgoing', code: '  ' }).canSubmit, false, 'empty code cannot submit')
  assert.equal(pairCardState({ ...outgoingPending, status: 'accepted' }, { kind: 'outgoing', code: '111111', nowMs: Date.now() + 120000 }).expired, true)

  // picking the first non-dismissed invite; outgoing helper mirrors it
  const state = { pendingInvites: [incomingPending, incomingAccepted], outgoingInvites: [outgoingPending] }
  assert.equal(incomingInviteOf(state, []).inviteId, 'i1')
  assert.equal(incomingInviteOf(state, ['i1']).inviteId, 'i2', 'dismissed invite skipped')
  assert.equal(incomingInviteOf({ pendingInvites: [incomingPending] }, ['i1']), null)
  assert.equal(outgoingInviteOf(state, []).inviteId, 'o1')
  assert.equal(outgoingInviteOf(state, ['o1']), null)
  assert.equal(incomingInviteOf(null, null), null)
  assert.equal(outgoingInviteOf({}, null), null)
})
