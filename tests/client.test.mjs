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
          groups: db.groups, discovered: db.discovered, pendingInvites: db.pendingInvites, blocked: db.blocked, reads: db.reads,
        }
      case 'discovery.list': return db.discovered
      case 'pair.invites': return db.pendingInvites
      case 'pair.invite': {
        const id = 'inv-' + (calls.filter(c => c.method === 'pair.invite').length + 1)
        return { inviteId: id }
      }
      case 'pair.respond': {
        if (payload.accept && payload.code !== '111111') return { ok: false, error: 'pairing failed: wrong code' }
        db.pendingInvites = db.pendingInvites.filter(i => i.inviteId !== payload.inviteId)
        return { ok: true }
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
        db.blocked = [...db.blocked, payload.deviceId]
        return { ok: true }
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
      case 'lan.pairCode': return { code: '222222' }
      case 'lan.pair': return payload.code === '111111'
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
function mountSlot(slotName, { rpc, sessionId = 'sess-1', extraProps = {}, service, registered: given } = {}) {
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
  const { selectPluribusSource, selectPlaceholder } = exports.__test
  const src = { kind: 'pluribus', senderName: 'Windows', senderDeviceId: 'peer-1', roomName: '发布计划', seq: 4 }
  assert.equal(selectPluribusSource({ source: src, kind: 'user' }), src, 'pluribus source selected')
  assert.equal(selectPluribusSource({ source: { kind: 'user' }, kind: 'user' }), null)
  assert.equal(selectPluribusSource({ source: { kind: 'runtime-context' }, kind: 'user' }), null)
  assert.equal(selectPluribusSource({ source: undefined, kind: 'user' }), null)
  assert.equal(selectPluribusSource(undefined), null)
  // legacy xdev rows from pre-rename sessions still render
  const legacy = { kind: 'xdev', senderName: 'old' }
  assert.equal(selectPluribusSource({ source: legacy, kind: 'user' }), legacy)
  // placeholder chain: any sessionId gets the static hint object, else null
  const hint = selectPlaceholder({ sessionId: 'sess-1' })
  assert.ok(hint && typeof hint === 'object')
  assert.equal(hint.hint, 'placeholder.hint')
  assert.equal(selectPlaceholder({}), null)
  assert.equal(selectPlaceholder(null), null)
  assert.equal(selectPlaceholder({ sessionId: 'sess-2' }), hint, 'stable static object')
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
  const { exports } = loadBundle()
  const hint = exports.__test.selectPlaceholder({ sessionId: 'sess-1' })
  const rt = mountSlot('conversation.input.placeholder', { rpc: mock.rpc, sessionId: 'sess-1', extraProps: { matched: hint } })
  try {
    const tree = await rt.settle(20)
    const text = textOf(tree)
    assert.ok(text.includes('@ 派发'), 'dispatch hint')
    assert.ok(text.includes('指令写在 @ 之后'), 'command ordering hint')
    assert.ok(text.includes('已加入房间「发布计划」'), 'bound room title resolved in the component from events.poll')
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

// ================================================================ pairing request overlay (0.7)

test('PairRequestOverlay: shows inviter info + local code + other-code input; success auto-dismisses', async () => {
  const pendingInvites = [{
    inviteId: 'inv-1', from: { deviceId: 'peer-9', name: 'Linux Box', platform: 'linux', lanPort: 8788, lanAddrs: ['192.168.50.62'] },
    expiresAt: Date.now() + 60000,
  }]
  const mock = createMockHost({ pendingInvites })
  const rt = mountSlot('shell.overlay', { rpc: mock.rpc })
  try {
    let tree = await rt.settle(30)
    const text = textOf(tree)
    assert.ok(text.includes('同乐者配对请求'), 'dialog title')
    assert.ok(text.includes('Linux Box'), 'inviter name')
    assert.ok(text.includes('linux'), 'platform')
    assert.ok(text.includes('192.168.50.62:8788'), 'inviter endpoint')
    assert.ok(text.includes('我的配对码'), 'local pairing code label')
    assert.ok(text.includes('222222'), 'local code generated via lan.pairCode')
    assert.ok(text.includes('对方配对码'), 'other-code input label')
    assert.ok(mock.calls.some(c => c.method === 'lan.pairCode'), 'local code requested from Host')
    const input = findAll(tree, n => n.type === 'input' && String(n.props.className).includes('pluribus-pair-code-input'))[0]
    assert.ok(input, 'other-code input')
    input.props.onChange({ target: { value: '111111' } })
    tree = await rt.settle()
    const accept = buttonsByText(tree, '确认配对')[0]
    assert.ok(accept, 'confirm button')
    assert.equal(accept.props.disabled, false)
    accept.props.onClick()
    await rt.settle(40)
    const call = mock.calls.find(c => c.method === 'pair.respond')
    assert.ok(call, 'pair.respond called')
    assert.deepEqual(plain(call.payload), { inviteId: 'inv-1', code: '111111', accept: true }, 'UI sends the OTHER device\'s code')
    assert.equal(rt.tree, null, 'dialog auto-dismissed on success')
    assert.ok(textOf(rt.tree || { props: { children: [] } }) === '' || rt.tree === null)
  } finally { rt.unmount() }
})

test('PairRequestOverlay: wrong code keeps the dialog open and retryable, then succeeds', async () => {
  const pendingInvites = [{ inviteId: 'inv-1', from: { deviceId: 'peer-9', name: 'Linux Box', lanPort: 8788, lanAddrs: ['192.168.50.62'] }, expiresAt: Date.now() + 60000 }]
  const mock = createMockHost({ pendingInvites })
  const rt = mountSlot('shell.overlay', { rpc: mock.rpc })
  try {
    let tree = await rt.settle(30)
    let input = findAll(tree, n => n.type === 'input' && String(n.props.className).includes('pluribus-pair-code-input'))[0]
    input.props.onChange({ target: { value: '000000' } })
    tree = await rt.settle()
    buttonsByText(tree, '确认配对')[0].props.onClick()
    await rt.settle(30)
    assert.ok(rt.tree !== null, 'dialog stays open after a failed pairing')
    const text = textOf(rt.tree)
    assert.ok(text.includes('pairing failed'), `server error surfaced: ${text.slice(0, 300)}`)
    assert.equal(rt.exports.__test.atMenu.isOpen('sess-1'), false)
    // retry with the right code
    input = findAll(rt.tree, n => n.type === 'input' && String(n.props.className).includes('pluribus-pair-code-input'))[0]
    input.props.onChange({ target: { value: '111111' } })
    tree = await rt.settle()
    const accept = buttonsByText(tree, '确认配对')[0]
    assert.equal(accept.props.disabled, false, 'still retryable')
    accept.props.onClick()
    await rt.settle(40)
    assert.equal(rt.tree, null, 'dismissed after the successful retry')
    assert.equal(mock.calls.filter(c => c.method === 'pair.respond').length, 2, 'two attempts made')
  } finally { rt.unmount() }
})

test('PairRequestOverlay: empty other code is rejected client-side; 拒绝 calls pair.respond accept:false', async () => {
  const pendingInvites = [{ inviteId: 'inv-2', from: { deviceId: 'peer-9', name: 'Linux Box' }, expiresAt: Date.now() + 60000 }]
  const mock = createMockHost({ pendingInvites })
  const rt = mountSlot('shell.overlay', { rpc: mock.rpc })
  try {
    let tree = await rt.settle(30)
    let accept = buttonsByText(tree, '确认配对')[0]
    assert.equal(accept.props.disabled, true, 'confirm disabled without the other code')
    const reject = buttonsByText(tree, '拒绝')[0]
    assert.ok(reject, 'reject button')
    reject.props.onClick()
    await rt.settle(30)
    const call = mock.calls.find(c => c.method === 'pair.respond')
    assert.ok(call, 'pair.respond called for reject')
    assert.deepEqual(plain(call.payload), { inviteId: 'inv-2', code: '', accept: false })
    assert.equal(rt.tree, null, 'dialog dismissed after rejecting')
  } finally { rt.unmount() }
})

test('PairRequestOverlay renders nothing without a pending invite (and never calls pair.respond)', async () => {
  const mock = createMockHost({ pendingInvites: [] })
  const rt = mountSlot('shell.overlay', { rpc: mock.rpc })
  try {
    const tree = await rt.settle(20)
    assert.equal(tree, null)
    assert.equal(mock.calls.some(c => c.method === 'pair.respond'), false)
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
    assert.ok(text.includes('生成配对码'), 'generate pairing code button')
    assert.ok(text.includes('对方配对码'), 'manual other-code input')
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

test('PluribusPanel: pairing — invite discovered, generate code, manual address+code, respond to pending invite', async () => {
  const pendingInvites = [{ inviteId: 'inv-7', from: { deviceId: 'peer-7', name: 'Old Linux', lanPort: 8788, lanAddrs: ['192.168.50.62'] }, expiresAt: Date.now() + 60000 }]
  const mock = createMockHost({ pendingInvites })
  const rt = mountSlot('main', { rpc: mock.rpc })
  try {
    let tree = await rt.settle(30)
    // 邀请配对 → pair.invite {deviceId}
    buttonsByText(tree, '邀请配对')[0].props.onClick()
    await rt.settle(30)
    let call = mock.calls.find(c => c.method === 'pair.invite')
    assert.ok(call, 'pair.invite called')
    assert.deepEqual(plain(call.payload), { deviceId: 'peer-9' })
    // 生成配对码 → lan.pairCode, code shown
    buttonsByText(rt.tree, '生成配对码')[0].props.onClick()
    await rt.settle(30)
    assert.ok(mock.calls.some(c => c.method === 'lan.pairCode'))
    assert.ok(textOf(rt.tree).includes('222222'), 'generated code displayed')
    // manual pair: address + other code → lan.pair {host, port, code}
    const addr = findAll(rt.tree, n => n.type === 'input' && n.props['aria-label'] === '对方地址（ip:端口）')[0]
    assert.ok(addr, 'manual address input')
    addr.props.onChange({ target: { value: '192.168.50.62:8788' } })
    const codeInputs = findAll(rt.tree, n => n.type === 'input' && n.props['aria-label'] === '对方配对码')
    assert.ok(codeInputs.length >= 1, 'manual other-code input')
    codeInputs[0].props.onChange({ target: { value: '111111' } })
    tree = await rt.settle()
    buttonsByText(tree, '连接')[0].props.onClick()
    await rt.settle(30)
    call = mock.calls.find(c => c.method === 'lan.pair')
    assert.ok(call, 'lan.pair called')
    assert.deepEqual(plain(call.payload), { host: '192.168.50.62', port: 8788, code: '111111' })
    // pending invite: accept with the OTHER code
    tree = await rt.settle(30)
    assert.ok(textOf(tree).includes('Old Linux'), 'pending invite listed')
    const pending = findAll(tree, n => n.type === 'input' && n.props['aria-label'] === '对方配对码' && String(n.props.placeholder).includes('对方配对码'))[0]
    const acceptBtns = buttonsByText(tree, '接受')
    assert.ok(acceptBtns.length >= 1, 'accept button for the pending invite')
    acceptBtns[0].props.onClick()
    await rt.settle(20)
    assert.equal(mock.calls.some(c => c.method === 'pair.respond'), false, 'empty code is not sent')
    // fill the pending invite's own input (it is the last 对方配对码 input)
    const allCode = findAll(rt.tree, n => n.type === 'input' && n.props['aria-label'] === '对方配对码')
    allCode[allCode.length - 1].props.onChange({ target: { value: '111111' } })
    tree = await rt.settle()
    buttonsByText(tree, '接受')[0].props.onClick()
    await rt.settle(30)
    call = mock.calls.find(c => c.method === 'pair.respond')
    assert.ok(call, 'pair.respond called')
    assert.deepEqual(plain(call.payload), { inviteId: 'inv-7', code: '111111', accept: true })
  } finally { rt.unmount() }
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
    const saves = buttonsByText(rt.tree, '保存')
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
    assert.ok(mock.db.blocked.includes('peer-2'))
    // cancel path: arming then 取消 must not call
    const unpair2 = buttonsByText(rt.tree, '解除配对')
    if (unpair2.length) {
      unpair2[0].props.onClick()
      await rt.settle()
      buttonsByText(rt.tree, '取消')[0].props.onClick()
      await rt.settle()
      assert.equal(mock.calls.filter(c => c.method === 'peer.remove').length, 1, 'cancel disarms without calling')
    }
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
