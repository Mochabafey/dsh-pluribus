/**
 * DSH Go native panel registration (v3 P3):
 *  - ONE composer.actions entry, no composer.strip; on(id) registered for it
 *  - panel view: 配对 / 设备 / 分组 / 房间, no keyValue status wall
 *  - static fallback views/pluribus.json is v1, binding-free and within budget
 *  - manifest budget: slots, ids, label code points, effect kinds, sizes
 *  - data snapshot + actions wired to core (real core where possible, fake core
 *    for the methods that need a LAN/discovery bridge)
 *
 * The real dsh-go bridge is not installed here: `dshGo.on(id)` and the panel
 * contract are asserted against the shape documented by the bridge source
 * (on(id, (scope,event) => effect)), but remain 待验证 on a real device.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, existsSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PluribusCore } from '../src/host/core.js'
import { registerDshGo, pairUri, parsePairUri, scannerAvailable, DSHGO_ACTION_ID } from '../src/host/dshgo.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
const staticViewText = readFileSync(path.join(root, 'views', 'pluribus.json'), 'utf8')
const staticView = JSON.parse(staticViewText)

// ── tiny local validators (stand-ins for the official plugin-kit check) ──────

const STATIC_EFFECTS = new Set(['insert', 'command', 'open', 'link', 'copy', 'toast'])
const V1_COMPONENTS = new Set(['stack', 'row', 'text', 'metric', 'chart', 'compare', 'steps', 'callout', 'options', 'confirm', 'list', 'keyValue', 'progress', 'table', 'actions', 'image'])
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/
const codepoints = (s) => [...String(s)].length

/** Same node/depth counting as the bridge's viewStats. */
function viewStats(view) {
  let nodes = 0
  let depth = 0
  const walk = (v, d) => {
    if (Array.isArray(v)) { for (const x of v) walk(x, d); return }
    if (v === null || typeof v !== 'object') return
    let next = d
    if (typeof v.type === 'string') { nodes++; next = d + 1; if (next > depth) depth = next }
    for (const x of Object.values(v)) walk(x, next)
  }
  walk(view, 0)
  return { nodes, depth }
}

/** Every `$` binding path inside a view. */
function bindings(view) {
  const out = []
  const walk = (v) => {
    if (Array.isArray(v)) { v.forEach(walk); return }
    if (!v || typeof v !== 'object') return
    if (typeof v.$ === 'string') out.push(v.$)
    for (const x of Object.values(v)) walk(x)
  }
  walk(view)
  return out
}

/** Every component `type` used by a view. */
function componentTypes(view) {
  const out = new Set()
  const walk = (v) => {
    if (Array.isArray(v)) { v.forEach(walk); return }
    if (!v || typeof v !== 'object') return
    if (typeof v.type === 'string') out.add(v.type)
    for (const x of Object.values(v)) walk(x)
  }
  walk(view)
  return out
}

// ── fixtures ─────────────────────────────────────────────────────────────────

async function setup(t, { withBridge = true, withOn = true } = {}) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'pluribus-dshgo-'))
  process.env.DSH_HOME = home
  const ctx = {
    get: () => undefined, effect: fn => fn(), on: () => () => {},
    agents: { get: () => undefined }, sessions: { get: () => undefined }, logger: { warn() {} },
  }
  const core = new PluribusCore(ctx, { deviceName: 'GoPhone', lan: false }, { warn() {} })
  await core.start()
  t.after(() => { core.stop(); try { rmSync(home, { recursive: true, force: true }) } catch {} })
  const calls = []
  const onCalls = []
  const bridge = { panel(id, def) { calls.push({ id, def }) } }
  if (withOn) bridge.on = (id, handler) => { onCalls.push({ id, handler }) }
  const fakeCtx = {
    inject(names, cb) { if (withBridge && names.includes('dshGo')) cb({ dshGo: bridge }) },
    logger: console,
  }
  registerDshGo(fakeCtx, core)
  return { core, calls, onCalls }
}

/** Minimal fake core for actions that need a LAN/discovery bridge. */
function fakeCore() {
  const calls = []
  const core = {
    deviceId: 'self-id',
    state: { lanPairCode: '123456', settings: {} },
    status: () => ({
      deviceId: 'self-id', deviceName: 'GoPhone', relayReady: false, lanReady: true, lanPort: 8788,
      lanAddrs: ['192.168.1.5'], discoveryReady: true, discovered: 1, pendingInvites: 0, lanPairOpen: true,
    }),
    onEvent: () => () => {},
    listDiscovered: () => [{ deviceId: 'p1', name: 'Peer', platform: 'linux', lanPort: 8788, lanAddrs: ['192.168.1.9'], lastSeen: Date.now() }],
    listPairInvites: () => [],
    listDevices: () => [{ deviceId: 'self-id', name: 'GoPhone', self: true, online: true, transport: 'self' }],
    listGroups: () => [{ id: 'g1', name: 'Team', memberDeviceIds: ['p1'] }],
    rooms: () => [{ id: 'r1', title: 'Room', members: [{ deviceId: 'self-id' }], lastSeq: 2 }],
    newLanPairCode: () => { core.state.lanPairCode = '654321'; return '654321' },
    invitePair: () => ({ inviteId: 'inv-1' }),
    removePeer: () => ({ ok: true }),
    blockDevice: ({ deviceId }) => {
      core.state.blocked = [...(core.state.blocked || []), deviceId]
      return { ok: true, blocked: true }
    },
    unblockPeer: ({ deviceId }) => {
      core.state.blocked = (core.state.blocked || []).filter(id => id !== deviceId)
      return { ok: true, unblocked: true }
    },
    createGroup: ({ name, memberDeviceIds }) => ({ id: 'g2', name, memberDeviceIds }),
    deleteGroup: () => ({ ok: true }),
    createRoom: ({ title }) => ({ id: 'r2', title }),
    deleteRoom: () => ({ ok: true }),
    kickMember: () => ({}),
    respondPairInvite: async () => ({ ok: true }),
    pairViaLan: async () => true,
  }
  for (const name of ['newLanPairCode', 'invitePair', 'removePeer', 'blockDevice', 'unblockPeer', 'createGroup', 'deleteGroup', 'createRoom', 'deleteRoom', 'kickMember', 'respondPairInvite', 'pairViaLan']) {
    const fn = core[name]
    core[name] = (...args) => { calls.push({ name, args }); return fn(...args) }
  }
  core.calls = calls
  return core
}

function setupFake(t) {
  const core = fakeCore()
  const calls = []
  const onCalls = []
  const bridge = {
    panel(id, def) { calls.push({ id, def }) },
    on(id, handler) { onCalls.push({ id, handler }) },
  }
  registerDshGo({ inject(names, cb) { cb({ dshGo: bridge }) }, logger: { warn() {} } }, core)
  return { core, calls, onCalls, def: calls[0].def }
}

const V2_CAPS = { locale: 'zh', components: ['tabs', 'form', 'textField', 'select', 'text', 'list', 'actions'] }

// ── manifest (v3 P3: one entry, no strip, budgets) ──────────────────────────

test('dshGo manifest: single composer.actions entry, no composer.strip', () => {
  const contributes = pkg.dshGo.contributes
  assert.equal(contributes['composer.strip'], undefined, 'composer.strip must be removed')
  assert.ok(Array.isArray(contributes['composer.actions']))
  assert.equal(contributes['composer.actions'].length, 1, 'exactly one composer action')
  const action = contributes['composer.actions'][0]
  assert.equal(action.id, DSHGO_ACTION_ID)
  assert.equal(action.id, 'pluribus-open')
  assert.equal(action.effect.type, 'open')
  assert.equal(action.effect.page, 'panel:pluribus')
  assert.equal(action.label.zh, '同乐者')
  assert.equal(action.label.en, 'Pluribus')
  assert.equal(pkg.dshGo.title.zh, '同乐者')
  assert.equal(pkg.dshGo.title.en, 'Pluribus')
  assert.equal(pkg.dshGo.icon, 'team')
  assert.equal(contributes.panels.length, 1)
  assert.equal(contributes.panels[0].id, 'pluribus')
  assert.equal(contributes.panels[0].view, './views/pluribus.json')
  assert.equal(pkg.version, '0.3.0', 'v3 rework release version')
})

test('dshGo manifest budgets: slots, ids, code points, effects, block size', () => {
  const contributes = pkg.dshGo.contributes
  const limits = { 'composer.actions': 2, 'composer.strip': 1, panels: 4 }
  for (const [slot, limit] of Object.entries(limits)) {
    const list = contributes[slot]
    if (list !== undefined) assert.ok(list.length <= limit, `${slot} <= ${limit}`)
  }
  // ids unique across slots and valid
  const seen = new Map()
  for (const [slot, list] of Object.entries(contributes)) {
    for (const item of list) {
      assert.match(item.id, ID_RE, `${slot}/${item.id} id shape`)
      assert.equal(seen.has(item.id), false, `duplicate id ${item.id} (${slot} vs ${seen.get(item.id)})`)
      seen.set(item.id, slot)
    }
  }
  // label code points, per language, separately
  assert.ok(codepoints(pkg.dshGo.title.zh) <= 24 && codepoints(pkg.dshGo.title.en) <= 24)
  for (const panel of contributes.panels) {
    assert.ok(codepoints(panel.title.zh) <= 16, 'panelTitle zh <= 16')
    assert.ok(codepoints(panel.title.en) <= 16, 'panelTitle en <= 16')
  }
  for (const action of contributes['composer.actions']) {
    assert.ok(codepoints(action.label.zh) <= 10, 'composerAction zh <= 10')
    assert.ok(codepoints(action.label.en) <= 10, 'composerAction en <= 10')
  }
  // static effects only the six allowed kinds
  for (const slot of Object.keys(contributes)) {
    for (const item of contributes[slot]) {
      if (item.effect === undefined) continue
      const list = Array.isArray(item.effect) ? item.effect : [item.effect]
      assert.ok(list.length <= 4)
      for (const e of list) {
        assert.ok(STATIC_EFFECTS.has(e.type), `static effect type ${e.type}`)
        assert.equal(e.type, 'open')
        assert.match(e.page, /^panel:/)
      }
    }
  }
  assert.ok(Buffer.byteLength(JSON.stringify(pkg.dshGo)) <= 16 * 1024, 'dshGo block <= 16 KiB')
  const panel = contributes.panels[0]
  const file = path.join(root, panel.view)
  assert.equal(existsSync(file), true)
  assert.ok(statSync(file).size <= 32768)
})

// ── static fallback view ─────────────────────────────────────────────────────

test('views/pluribus.json: v1 fallback, no $ bindings, within view budget', () => {
  assert.equal(staticView.v, 1)
  assert.equal(staticView.type, 'stack')
  assert.deepEqual(bindings(staticView), [], 'static fallback must not use $ bindings')
  const types = componentTypes(staticView)
  for (const type of types) assert.ok(V1_COMPONENTS.has(type), `static view uses v1 component ${type}`)
  assert.equal(types.has('keyValue'), false, 'no keyValue status wall')
  const stats = viewStats(staticView)
  assert.ok(stats.nodes <= 120, `nodes ${stats.nodes} <= 120`)
  assert.ok(stats.depth <= 8, `depth ${stats.depth} <= 8`)
  assert.ok(Buffer.byteLength(staticViewText) <= 32768)
  const text = JSON.stringify(staticView)
  for (const label of ['配对', '设备', '分组', '房间']) assert.ok(text.includes(label), `static view mentions ${label}`)
  assert.equal(text.includes('keyValue'), false)
})

// ── registration: panel + on(id) ─────────────────────────────────────────────

test('dshGo: registers pluribus panel AND an on(id) handler for the action id', async (t) => {
  const { calls, onCalls } = await setup(t)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].id, 'pluribus')
  const def = calls[0].def
  assert.equal(typeof def.view, 'function')
  assert.equal(typeof def.data, 'function')
  assert.equal(typeof def.actions, 'object')
  // v3 P3: every non-static contribution id has an on(id) handler
  assert.equal(onCalls.length, 1)
  assert.equal(onCalls[0].id, 'pluribus-open')
  assert.equal(typeof onCalls[0].handler, 'function')
  const effect = await onCalls[0].handler({ sessionId: 's1' }, { surface: 'composer.actions', id: 'pluribus-open', locale: 'zh' })
  assert.deepEqual(effect, { type: 'open', page: 'panel:pluribus' })
})

test('dshGo: bridge without on() still registers the panel (forward compatible)', async (t) => {
  const { calls } = await setup(t, { withOn: false })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].id, 'pluribus')
})

test('dshGo: no bridge → silently skipped without throwing', async (t) => {
  const { calls } = await setup(t, { withBridge: false })
  assert.equal(calls.length, 0)
})

// ── dynamic view IA: 配对 / 设备 / 分组 / 房间 ─────────────────────────────────

test('dshGo view (v1 caps): sections present, no keyValue status wall, budget ok', async (t) => {
  const { calls } = await setup(t)
  const def = calls[0].def
  for (const [locale, labels] of [['zh', ['配对', '设备', '分组', '房间']], ['en', ['Pairing', 'Devices', 'Groups', 'Rooms']]]) {
    const view = def.view({ sessionId: 's1' }, { locale })
    assert.equal(view.type, 'stack')
    assert.equal(view.v, 1)
    const types = componentTypes(view)
    assert.equal(types.has('keyValue'), false, 'no keyValue status wall')
    const text = JSON.stringify(view)
    for (const label of labels) assert.ok(text.includes(label), `v1 view mentions ${label}`)
    const stats = viewStats(view)
    assert.ok(stats.nodes <= 120, `nodes ${stats.nodes}`)
    assert.ok(stats.depth <= 8, `depth ${stats.depth}`)
    assert.ok(Buffer.byteLength(JSON.stringify(view)) <= 32768)
  }
})

test('dshGo view (v2 caps): tabs 配对/设备/分组/房间 with form inputs, budget ok', async (t) => {
  const { calls } = await setup(t)
  const def = calls[0].def
  const view = def.view({ sessionId: 's1' }, V2_CAPS)
  assert.equal(view.v, 2)
  assert.equal(view.type, 'tabs')
  assert.deepEqual(view.items.map(i => i.label), ['配对', '设备', '分组', '房间'])
  assert.equal(componentTypes(view).has('keyValue'), false)
  const text = JSON.stringify(view)
  assert.ok(text.includes('data.form.host'), 'manual address input is a data.form draft')
  assert.ok(text.includes('data.form.code'), 'pairing code input is a data.form draft')
  assert.ok(text.includes('pairManual'))
  const stats = viewStats(view)
  assert.ok(stats.nodes <= 120, `nodes ${stats.nodes}`)
  assert.ok(stats.depth <= 8, `depth ${stats.depth}`)
  assert.ok(Buffer.byteLength(text) <= 32768)
  // English labels too
  const en = def.view({}, { ...V2_CAPS, locale: 'en' })
  assert.deepEqual(en.items.map(i => i.label), ['Pairing', 'Devices', 'Groups', 'Rooms'])
})

test('dshGo view: scan action only when a camera/scan capability exists', async (t) => {
  const { calls } = await setup(t)
  const def = calls[0].def
  assert.equal(scannerAvailable({ features: ['files'] }, undefined), false)
  assert.equal(scannerAvailable({}, undefined), false)
  assert.equal(scannerAvailable({ features: ['camera'] }, undefined), true)
  assert.equal(scannerAvailable({}, { scan: async () => '' }), true)
  const plain = JSON.stringify(def.view({}, { locale: 'zh', features: ['files'] }))
  assert.equal(plain.includes('scanPair'), false, 'no scan button without a camera capability')
  const withCam = JSON.stringify(def.view({}, { locale: 'zh', features: ['camera'] }))
  assert.ok(withCam.includes('scanPair'), 'scan button when the capability is advertised')
})

// ── data snapshot ────────────────────────────────────────────────────────────

test('dshGo data: snapshot has discovered/pendingInvites/groups/rooms/devices + pairing info', async (t) => {
  const { core, calls } = await setup(t)
  const def = calls[0].def
  const emitted = []
  const cancel = def.data({}, (data) => emitted.push(data))
  assert.equal(typeof cancel, 'function')
  assert.ok(emitted.length >= 1)
  const snap = emitted[0]
  assert.equal(snap.deviceName, 'GoPhone')
  for (const key of ['discovered', 'pendingInvites', 'groups', 'rooms', 'devices']) {
    assert.ok(Array.isArray(snap[key]), `snapshot.${key} is an array`)
  }
  assert.ok(snap.pairing && typeof snap.pairing === 'object')
  assert.equal(typeof snap.pairing.code, 'string')
  assert.equal(typeof snap.pairing.addrText, 'string')
  assert.ok(snap.counts && typeof snap.counts.rooms === 'number')
  assert.ok(snap.form && 'host' in snap.form && 'code' in snap.form)

  // local code + LAN address show up in the snapshot (pair URI is built from both)
  core.lanAddrs = [{ address: '192.168.1.5' }]
  core.lanPort = 8788
  const code = core.newLanPairCode()
  const emitted2 = []
  const cancel2 = def.data({}, (data) => emitted2.push(data))
  assert.equal(emitted2[0].pairing.code, code)
  assert.ok(emitted2[0].pairing.uri.startsWith('pluribus://pair?'))
  cancel2()

  // live core state: group/room/device lists flow into the snapshot
  core.createGroup({ name: 'G', memberDeviceIds: [] })
  core.createRoom({ title: 'R' })
  core.ensurePeerCard('p1', { name: 'Peer' })
  const emitted3 = []
  const cancel3 = def.data({}, (data) => emitted3.push(data))
  assert.equal(emitted3[0].groups.length, 1)
  assert.equal(emitted3[0].groups[0].title, 'G')
  assert.equal(emitted3[0].rooms.length, 1)
  assert.equal(emitted3[0].rooms[0].title, 'R')
  assert.ok(emitted3[0].devices.some(d => d.title === 'Peer'))
  cancel3()
  cancel()
})

test('dshGo data: snapshot stays within the 32 KiB data budget', async (t) => {
  const { calls } = await setup(t)
  const def = calls[0].def
  let snap
  const cancel = def.data({}, (d) => { snap = d })
  assert.ok(Buffer.byteLength(JSON.stringify(snap)) <= 32 * 1024)
  cancel()
})

// ── pairing URI helpers ──────────────────────────────────────────────────────

test('pairUri: pluribus://pair?host&port&code&deviceId round-trips', () => {
  const uri = pairUri({ host: '192.168.1.5', port: 8788, code: '123456', deviceId: 'dev-1' })
  assert.equal(uri, 'pluribus://pair?host=192.168.1.5&port=8788&code=123456&deviceId=dev-1')
  assert.deepEqual(parsePairUri(uri), { host: '192.168.1.5', port: 8788, code: '123456', deviceId: 'dev-1' })
  assert.equal(pairUri({ host: '' }), '')
  assert.equal(parsePairUri('not-a-pair-uri'), null)
  assert.equal(parsePairUri('pluribus://pair?host=&port=8788'), null)
  assert.equal(parsePairUri('pluribus://pair?host=h&port=0'), null)
})

// ── actions wired to core (fake core with LAN/discovery) ────────────────────

test('dshGo actions: refresh/newCode/copyPairInfo', (t) => {
  const { core, def } = setupFake(t)
  assert.deepEqual(def.actions.refresh(), { refresh: true })
  const out = def.actions.newCode()
  assert.equal(out.refresh, true)
  assert.equal(core.state.lanPairCode, '654321')
  assert.ok(core.calls.some(c => c.name === 'newLanPairCode'))
  const copy = def.actions.copyPairInfo()
  assert.ok(copy.copy.includes('pluribus://pair?') || copy.copy.length > 0)
})

test('dshGo actions: invitePair / removeDevice / group CRUD / room CRUD', (t) => {
  const { core, def } = setupFake(t)
  assert.ok(def.actions.invitePair({}, { value: { deviceId: 'p1' } }).refresh)
  assert.deepEqual(core.calls.at(-1), { name: 'invitePair', args: [{ deviceId: 'p1' }] })

  def.actions.removeDevice({}, { value: { deviceId: 'p1' } })
  assert.deepEqual(core.calls.at(-1), { name: 'removePeer', args: [{ deviceId: 'p1' }] })

  const form = (values) => ({ value: { values } })
  def.actions.groupCreate({}, form({ 'data.form.groupName': 'Team' }))
  assert.deepEqual(core.calls.at(-1), { name: 'createGroup', args: [{ name: 'Team', memberDeviceIds: [] }] })

  def.actions.deleteGroup({}, { value: { groupId: 'g1' } })
  assert.deepEqual(core.calls.at(-1), { name: 'deleteGroup', args: [{ groupId: 'g1' }] })

  def.actions.roomCreate({}, form({ 'data.form.roomTitle': 'Room 2' }))
  assert.deepEqual(core.calls.at(-1), { name: 'createRoom', args: [{ title: 'Room 2', goal: '', members: [] }] })

  def.actions.deleteRoom({}, { value: { roomId: 'r1' } })
  assert.deepEqual(core.calls.at(-1), { name: 'deleteRoom', args: [{ roomId: 'r1' }] })

  def.actions.kickMember({}, { value: { roomId: 'r1', deviceId: 'p1' } })
  assert.deepEqual(core.calls.at(-1), { name: 'kickMember', args: [{ roomId: 'r1', deviceId: 'p1' }] })
})

test('dshGo: blocked devices are listed with an unblock action (the only way back on a phone)', (t) => {
  const { core, def } = setupFake(t)
  // Nothing blocked → no blocked list in either view.
  assert.equal(JSON.stringify(def.view({}, V2_CAPS)).includes('data.blocked'), false)
  assert.equal(JSON.stringify(def.view({}, { locale: 'zh' })).includes('data.blocked'), false)

  core.state.blocked = ['p9']
  for (const caps of [V2_CAPS, { locale: 'zh' }, { locale: 'en' }]) {
    const view = def.view({}, caps)
    assert.ok(JSON.stringify(view).includes('data.blocked'), 'blocked list appears once something is blocked')
    assert.ok(viewStats(view).nodes <= 120, 'still within the node budget')
  }

  let snap
  const cancel = def.data({}, (d) => { snap = d })
  assert.deepEqual(JSON.parse(JSON.stringify(snap.blocked)), [{ title: 'p9', subtitle: '已拉黑/blocked', action: { id: 'unblockDevice', args: { deviceId: 'p9' } } }])
  assert.equal(snap.counts.blocked, 1)
  cancel()

  const out = def.actions.unblockDevice({}, { value: { deviceId: 'p9' } })
  assert.deepEqual(core.calls.at(-1), { name: 'unblockPeer', args: [{ deviceId: 'p9' }] })
  assert.equal(out.refresh, true)
  assert.deepEqual(core.state.blocked, [], 'the device is no longer blocked')
  // missing args → toast only
  const before = core.calls.length
  assert.ok(def.actions.unblockDevice({}, {}).toast)
  assert.equal(core.calls.length, before)
})

test('dshGo: 解除配对 and 拉黑 are separate actions on a phone', (t) => {
  const { core, def } = setupFake(t)
  core.listDevices = () => [
    { deviceId: 'self-id', name: 'GoPhone', self: true, online: true, transport: 'self' },
    { deviceId: 'p1', name: 'Peer', online: false, transport: 'offline' },
  ]
  // 解除配对 on the device row → core.removePeer, nothing blocked.
  const unpaired = def.actions.removeDevice({}, { value: { deviceId: 'p1' } })
  assert.deepEqual(core.calls.at(-1), { name: 'removePeer', args: [{ deviceId: 'p1' }] })
  assert.equal(unpaired.refresh, true)
  assert.deepEqual(core.state.blocked || [], [], '解除配对不拉黑')

  // 拉黑 has its own row and calls core.blockDevice.
  let snap
  const cancel = def.data({}, (d) => { snap = d })
  assert.deepEqual(JSON.parse(JSON.stringify(snap.blockables)), [{
    title: '拉黑 Peer', subtitle: '拉黑后对方无法再配对/Block: it cannot pair again',
    action: { id: 'blockDevice', args: { deviceId: 'p1' } },
  }])
  cancel()
  const blocked = def.actions.blockDevice({}, { value: { deviceId: 'p1' } })
  assert.deepEqual(core.calls.at(-1), { name: 'blockDevice', args: [{ deviceId: 'p1' }] })
  assert.equal(blocked.refresh, true)
  assert.deepEqual(core.state.blocked, ['p1'])
  const before = core.calls.length
  assert.ok(def.actions.blockDevice({}, {}).toast)
  assert.equal(core.calls.length, before)

  // The block list shows up in both views and stays inside the node budget.
  for (const caps of [V2_CAPS, { locale: 'zh' }, { locale: 'en' }]) {
    const view = def.view({}, caps)
    assert.ok(JSON.stringify(view).includes('data.blockables'))
    assert.ok(JSON.stringify(view).includes('data.blocked'))
    assert.ok(viewStats(view).nodes <= 120, 'still within the node budget')
  }
})

test('dshGo actions: missing args → toast, no core call', (t) => {
  const { core, def } = setupFake(t)
  const before = core.calls.length
  const out = def.actions.removeDevice({}, {})
  assert.ok(out.toast)
  assert.equal(core.calls.length, before)
  assert.ok(def.actions.groupCreate({}, { value: { values: {} } }).toast)
  assert.ok(def.actions.pairManual({}, { value: { values: {} } }).toast)
})

test('dshGo actions: rejectInvite calls respondPairInvite(accept:false)', async (t) => {
  const { core, def } = setupFake(t)
  const out = def.actions.rejectInvite({}, { value: { inviteId: 'i1' } })
  assert.ok(out.refresh)
  await new Promise(r => setTimeout(r, 0))
  assert.deepEqual(core.calls.at(-1), { name: 'respondPairInvite', args: [{ inviteId: 'i1', accept: false }] })
})

test('dshGo actions: acceptInvite is a deferred handler that calls respondPairInvite with the code', async (t) => {
  const { core, def } = setupFake(t)
  const out = def.actions.acceptInvite({}, { value: { values: { 'data.form.inviteId': 'i1', 'data.form.inviteCode': '123456' } } })
  assert.ok(out.pending, 'acceptInvite returns a deferred result')
  const effects = await out.result()
  assert.deepEqual(core.calls.at(-1), { name: 'respondPairInvite', args: [{ inviteId: 'i1', code: '123456', accept: true }] })
  assert.ok(Array.isArray(effects))
  assert.ok(effects.some(e => e.toast), 'success toast')
  assert.ok(effects.some(e => e.patch), 'clears the draft fields')
  // deferred effects must not carry refresh (bridge rejects it in a deferred result)
  assert.equal(effects.some(e => e.refresh), false)
})

test('dshGo actions: pairManual deferred result calls core.pairViaLan and reports failure', async (t) => {
  const { core, def } = setupFake(t)
  const out = def.actions.pairManual({}, { value: { values: { 'data.form.host': '192.168.1.9', 'data.form.port': '8788', 'data.form.code': '111111' } } })
  assert.ok(out.pending)
  const effects = await out.result()
  assert.deepEqual(core.calls.at(-1), { name: 'pairViaLan', args: [{ host: '192.168.1.9', port: 8788, code: '111111' }] })
  assert.ok(effects.some(e => e.toast && e.toast.includes('成功')))

  core.pairViaLan = async () => false
  const out2 = def.actions.pairManual({}, { value: { values: { 'data.form.host': '192.168.1.9', 'data.form.port': '8788', 'data.form.code': '000000' } } })
  const effects2 = [].concat(await out2.result())
  assert.ok(effects2.some(e => e.toast && /失败/.test(e.toast)))
})

test('dshGo actions: scanPair without a scanner degrades to a toast (no throw)', (t) => {
  const { def } = setupFake(t)
  const out = def.actions.scanPair({}, {})
  assert.ok(out.toast)
  assert.equal(out.pending, undefined)
})
