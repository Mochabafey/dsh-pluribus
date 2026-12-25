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
import { registerDshGo, pairUri, parsePairUri, scannerAvailable, openPanelEffect, cardContainer, cardContainerType, DSHGO_ACTION_ID } from '../src/host/dshgo.js'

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
  const listeners = new Set()
  const fire = () => { for (const l of [...listeners]) { try { l() } catch { /* ignore */ } } }
  const core = {
    deviceId: 'self-id',
    state: { lanPairCode: '123456', settings: {} },
    status: () => ({
      deviceId: 'self-id', deviceName: 'GoPhone', relayReady: false, lanReady: true, lanPort: 8788,
      lanAddrs: ['192.168.1.5'], discoveryReady: true, discovered: 1, pendingInvites: core.invites.length,
      outgoingInvites: core.outgoing.length, lanPairOpen: core.state.lanPairState !== 'expired' && core.state.lanPairState !== 'burned',
      lanPairState: core.state.lanPairState || 'open',
    }),
    onEvent: (cb) => { listeners.add(cb); return () => listeners.delete(cb) },
    listDiscovered: () => [{ deviceId: 'p1', name: 'Peer', platform: 'linux', lanPort: 8788, lanAddrs: ['192.168.1.9'], lastSeen: Date.now() }],
    invites: [],
    outgoing: [],
    listPairInvites: () => core.invites,
    listOutgoingPairInvites: () => core.outgoing,
    pairInfo: () => {
      const code = core.state.lanPairState === 'open' || !core.state.lanPairState ? String(core.state.lanPairCode || '') : ''
      return {
        code, host: '192.168.1.5', port: 8788, deviceId: 'self-id',
        state: core.state.lanPairState || 'open', expiresAt: 0,
        endpoints: ['192.168.1.5:8788'],
        uri: code ? `http://192.168.1.5:8788/pair?host=192.168.1.5&port=8788&code=${code}&deviceId=self-id` : '',
        pluribusUri: code ? `pluribus://pair?host=192.168.1.5&port=8788&code=${code}&deviceId=self-id` : '',
      }
    },
    listDevices: () => [{ deviceId: 'self-id', name: 'GoPhone', self: true, online: true, transport: 'self' }],
    listGroups: () => [{ id: 'g1', name: 'Team', memberDeviceIds: ['p1'] }],
    rooms: () => [{ id: 'r1', title: 'Room', members: [{ deviceId: 'self-id' }], lastSeq: 2 }],
    newLanPairCode: () => { core.state.lanPairCode = '654321'; core.state.lanPairState = 'open'; return '654321' },
    invitePair: () => ({ inviteId: 'inv-1', delivered: true, legacy: false }),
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
    respondPairInvite: async ({ inviteId, accept }) => {
      if (accept) {
        return {
          ok: true, code: '654321',
          uri: 'http://192.168.1.5:8788/pair?host=192.168.1.5&port=8788&code=654321&deviceId=self-id',
          endpoints: ['192.168.1.5:8788'], expiresAt: Date.now() + 600000,
        }
      }
      return { ok: true, delivered: true }
    },
    pairWithInvite: async () => ({ ok: true, deviceId: 'p1' }),
    cancelOutgoingInvite: () => ({ ok: true }),
    pairViaLan: async () => true,
    profileData: { userName: '小手机', userId: 'DSHO317', avatar: '' },
    profile: () => ({ ...core.profileData }),
    setProfile: ({ userName, avatar } = {}) => {
      const name = String(userName ?? '').trim()
      if (!name) throw new Error('profile name must not be empty')
      if (name.includes('@')) throw new Error('profile name must not contain "@"')
      if (name.length > 32) throw new Error('profile name must be at most 32 characters')
      core.profileData = { ...core.profileData, userName: name, ...(typeof avatar === 'string' ? { avatar } : {}) }
      return { ...core.profileData }
    },
  }
  for (const name of ['newLanPairCode', 'invitePair', 'removePeer', 'blockDevice', 'unblockPeer', 'createGroup', 'deleteGroup', 'createRoom', 'deleteRoom', 'kickMember', 'respondPairInvite', 'pairWithInvite', 'cancelOutgoingInvite', 'pairViaLan', 'setProfile']) {
    const fn = core[name]
    core[name] = (...args) => { calls.push({ name, args }); return fn(...args) }
  }
  core.calls = calls
  core.emitEvent = fire
  return core
}

function setupFake(t, bridgeExtra = {}) {
  const core = fakeCore()
  const calls = []
  const onCalls = []
  const opened = []
  const refreshed = []
  const emitted = []
  const bridge = {
    panel(id, def) { calls.push({ id, def }) },
    on(id, handler) { onCalls.push({ id, handler }) },
    open(effect) { opened.push(effect) },
    refresh(id) { refreshed.push(id) },
    emit(id, effect) { emitted.push({ id, effect }) },
    ...bridgeExtra,
  }
  registerDshGo({ inject(names, cb) { cb({ dshGo: bridge }) }, logger: { warn() {} } }, core)
  return { core, calls, onCalls, def: calls[0].def, opened, refreshed, emitted, bridge }
}

const V2_CAPS = { locale: 'zh', components: ['tabs', 'form', 'textField', 'select', 'text', 'list', 'actions'] }
const V1_CAPS = { locale: 'zh' }
const waitTick = () => new Promise(r => setTimeout(r, 30))
/** Poll for an async condition (the arrival path has two coalesced 0ms timer hops). */
async function waitUntil(fn, { timeoutMs = 1500, intervalMs = 3 } = {}) {
  const started = Date.now()
  for (;;) {
    if (fn()) return true
    if (Date.now() - started > timeoutMs) return false
    await new Promise(r => setTimeout(r, intervalMs))
  }
}

/** Grab the snapshot the panel's data function emits right now. */
function snapOf(def) {
  let snap
  const cancel = def.data({}, (d) => { snap = d })
  cancel()
  return snap
}

const INCOMING_PENDING = { inviteId: 'i1', from: { deviceId: 'p1', name: 'Peer Phone' }, expiresAt: 9_999_999_999_999, status: 'pending', flow: 'inviter-codes' }
const INCOMING_ACCEPTED = { inviteId: 'i1', from: { deviceId: 'p1', name: 'Peer Phone' }, expiresAt: 9_999_999_999_999, status: 'accepted', flow: 'inviter-codes', code: '654321' }
const OUTGOING_PENDING = { inviteId: 'o1', to: { deviceId: 'p1', name: 'Peer Phone', host: '192.168.1.9', port: 8788 }, status: 'pending', legacy: false, expiresAt: 9_999_999_999_999, createdAt: 2 }
const OUTGOING_PENDING_LEGACY = { ...OUTGOING_PENDING, legacy: true }
const OUTGOING_ACCEPTED = { ...OUTGOING_PENDING, status: 'accepted', acceptedAt: 3 }
const OUTGOING_ACCEPTED_LEGACY = { ...OUTGOING_PENDING_LEGACY, status: 'accepted' }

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

test('dshGo view (v2 caps): tabs 配对/设备/分组/房间/我的 with form inputs, budget ok', async (t) => {
  const { calls } = await setup(t)
  const def = calls[0].def
  const view = def.view({ sessionId: 's1' }, V2_CAPS)
  assert.equal(view.v, 2)
  assert.equal(view.type, 'tabs')
  assert.deepEqual(view.items.map(i => i.label), ['配对', '设备', '分组', '房间', '我的'])
  assert.equal(componentTypes(view).has('keyValue'), false)
  const text = JSON.stringify(view)
  assert.ok(text.includes('data.form.host'), 'IP input is a data.form draft')
  assert.ok(text.includes('data.form.port'), 'port input is a data.form draft')
  assert.ok(text.includes('data.form.code'), 'pairing code input is a data.form draft')
  assert.ok(text.includes('data.form.pairUrl'), 'pairing URI input is a data.form draft')
  assert.ok(text.includes('"submit":"pairConnect"'), 'one shared connect action')
  // The old separate forms were replaced by the unified input card.
  assert.equal(text.includes('pairManual'), false, 'old manual form action is gone from the view')
  assert.equal(text.includes('pairPastedUrl'), false, 'old paste-URL form action is gone from the view')
  assert.equal(text.includes('用地址和配对码连接'), false)
  const stats = viewStats(view)
  assert.ok(stats.nodes <= 120, `nodes ${stats.nodes}`)
  assert.ok(stats.depth <= 8, `depth ${stats.depth}`)
  assert.ok(Buffer.byteLength(text) <= 32768)
  // English labels too
  const en = def.view({}, { ...V2_CAPS, locale: 'en' })
  assert.deepEqual(en.items.map(i => i.label), ['Pairing', 'Devices', 'Groups', 'Rooms', 'Me'])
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
  assert.ok(emitted2[0].pairing.uri.startsWith('http://192.168.1.5:8788/pair?'), 'URI is the http form rendered as QR')
  assert.ok(emitted2[0].pairing.uri.includes(`code=${code}`))
  assert.equal(emitted2[0].pairing.state, 'open')
  assert.equal(emitted2[0].pairing.card, null, 'no invites → no pairing card')
  for (const key of ['pairUrl', 'dialCode', 'host', 'port', 'code', 'inviteId', 'inviteCode', 'groupName', 'roomTitle']) {
    assert.equal(typeof emitted2[0].form[key], 'string', `form.${key} exists`)
  }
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
  // explicit refresh must force a new code (force:true); the passive path keeps an invite's code
  assert.deepEqual(core.calls.find(c => c.name === 'newLanPairCode').args, [{ force: true }])
  const copy = def.actions.copyPairInfo()
  assert.ok(copy.copy.includes('http://192.168.1.5:8788/pair?'), 'copies the http pairing URI')
  assert.ok(copy.copy.includes('654321'), 'and the code')
  // expired / burned: no uri, no empty copy
  core.state.lanPairState = 'burned'
  const copyBurned = def.actions.copyPairInfo()
  assert.ok(copyBurned.copy.length > 0, 'burned code still copies something usable')
  core.state.lanPairState = 'open'
})

test('dshGo actions: invitePair / removeDevice / group CRUD / room CRUD', (t) => {
  const { core, def } = setupFake(t)
  const invited = def.actions.invitePair({}, { value: { deviceId: 'p1' } })
  assert.ok(invited.refresh)
  assert.ok(invited.toast.includes('已发送'), 'delivered invite says it was sent')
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

test('dshGo actions: rejectInvite calls respondPairInvite(accept:false) with no code', async (t) => {
  const { core, def } = setupFake(t)
  const out = def.actions.rejectInvite({}, { value: { inviteId: 'i1' } })
  assert.ok(out.pending, 'rejectInvite is deferred (async)')
  const effects = await out.result()
  assert.deepEqual(core.calls.at(-1), { name: 'respondPairInvite', args: [{ inviteId: 'i1', accept: false }] })
  assert.ok([].concat(effects).some(e => e.toast && e.toast.includes('已拒绝')))
})

test('dshGo actions: acceptInvite accepts WITHOUT any code, then shows the local code', async (t) => {
  const { core, def } = setupFake(t)
  // no inviteCode / inviteId form field at all: the invite id comes from event.value
  const out = def.actions.acceptInvite({}, { value: { inviteId: 'i1' } })
  assert.ok(out.pending, 'acceptInvite returns a deferred result')
  const effects = [].concat(await out.result())
  assert.deepEqual(core.calls.at(-1), { name: 'respondPairInvite', args: [{ inviteId: 'i1', accept: true }] }, 'no code is sent when accepting')
  assert.ok(effects.some(e => e.toast && e.toast.includes('已同意')), 'success toast asks the other device to type the code')
  assert.ok(effects[0].toast.length <= 40, 'toast is clipped to 40 chars')
  // deferred effects must not carry refresh (bridge rejects it in a deferred result)
  assert.equal(effects.some(e => e.refresh), false)
  // idempotent: a second tap also succeeds and never sends a code
  const out2 = def.actions.acceptInvite({}, { value: { inviteId: 'i1' } })
  await out2.result()
  assert.equal(core.calls.filter(c => c.name === 'respondPairInvite').length, 2)
  assert.deepEqual(core.calls.at(-1), { name: 'respondPairInvite', args: [{ inviteId: 'i1', accept: true }] })
})

test('dshGo actions: acceptInvite failure (undelivered) → toast, no success claim', async (t) => {
  const { core, def } = setupFake(t)
  core.respondPairInvite = async () => ({ ok: false, reason: 'undelivered', error: 'pair accept not delivered' })
  const out = def.actions.acceptInvite({}, { value: { inviteId: 'i1' } })
  const effects = [].concat(await out.result())
  const t1 = effects.find(e => e.toast)
  assert.ok(t1 && !t1.toast.includes('已同意'), 'must not say accepted when the accept was undelivered')
  // no invite at all → toast, no core call
  const before = core.calls.length
  assert.ok(def.actions.acceptInvite({}, {}).toast)
  assert.equal(core.calls.length, before)
})

test('dshGo actions: acceptCard / rejectCard resolve the active incoming card invite', async (t) => {
  const { core, def } = setupFake(t)
  core.invites = [INCOMING_PENDING]
  const accepted = def.actions.acceptCard({}, {})
  assert.ok(accepted.pending)
  await accepted.result()
  assert.deepEqual(core.calls.at(-1), { name: 'respondPairInvite', args: [{ inviteId: 'i1', accept: true }] })
  const rejected = def.actions.rejectCard({}, {})
  assert.ok(rejected.pending)
  await rejected.result()
  assert.deepEqual(core.calls.at(-1), { name: 'respondPairInvite', args: [{ inviteId: 'i1', accept: false }] })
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

// ── pairConnect: the unified input info card action ──────────────────────────

test('dshGo actions: pairConnect with IP + port + code calls pairViaLan and clears the drafts', async (t) => {
  const { core, def } = setupFake(t)
  const out = def.actions.pairConnect({}, { value: { values: {
    'data.form.host': ' 192.168.1.9 ', 'data.form.port': '8788', 'data.form.code': '111111', 'data.form.pairUrl': '',
  } } })
  assert.ok(out.pending, 'pairConnect is deferred')
  const effects = [].concat(await out.result())
  assert.deepEqual(core.calls.at(-1), { name: 'pairViaLan', args: [{ host: '192.168.1.9', port: 8788, code: '111111' }] })
  assert.ok(effects.some(e => e.toast === '配对成功'))
  assert.ok(effects.some(e => e.patch && e.patch.form && e.patch.form.host === '' && e.patch.form.port === '' && e.patch.form.code === '' && e.patch.form.pairUrl === ''), 'clears all four drafts after success')
  assert.equal(effects.some(e => e.refresh), false, 'deferred effects never carry refresh')
  // the snapshot also carries the new drafts as empty strings
  const snap = snapOf(def)
  for (const key of ['host', 'port', 'code', 'pairUrl', 'profileName']) assert.equal(typeof snap.form[key], 'string', `form.${key} exists`)

  // default port 8788 when the port field is left empty
  const defPort = def.actions.pairConnect({}, { value: { values: { 'data.form.host': '192.168.1.9', 'data.form.code': '222222' } } })
  await defPort.result()
  assert.deepEqual(core.calls.at(-1), { name: 'pairViaLan', args: [{ host: '192.168.1.9', port: 8788, code: '222222' }] })
})

test('dshGo actions: pairConnect with a pasted URI parses http and pluribus links and dials pairViaLan', async (t) => {
  const { core, def } = setupFake(t)
  const form = (values) => ({ value: { values } })
  const httpUrl = 'http://192.168.1.5:8788/pair?host=192.168.1.9&port=8788&code=123456&deviceId=p1'
  // URI wins over whatever is in the IP/port/code fields
  const out = def.actions.pairConnect({}, form({
    'data.form.pairUrl': `  ${httpUrl}  `, 'data.form.host': '10.0.0.1', 'data.form.port': '9999', 'data.form.code': '000000',
  }))
  assert.ok(out.pending)
  const effects = [].concat(await out.result())
  assert.deepEqual(core.calls.at(-1), { name: 'pairViaLan', args: [{ host: '192.168.1.9', port: 8788, code: '123456' }] })
  assert.ok(effects.some(e => e.toast === '配对成功'))
  assert.ok(effects.some(e => e.patch && e.patch.form && e.patch.form.pairUrl === ''), 'clears the URI draft')

  const legacy = def.actions.pairConnect({}, form({ 'data.form.pairUrl': 'pluribus://pair?host=192.168.1.9&port=8788&code=222222' }))
  await legacy.result()
  assert.deepEqual(core.calls.at(-1), { name: 'pairViaLan', args: [{ host: '192.168.1.9', port: 8788, code: '222222' }] })

  // URI without a code → toast explaining how to get a fresh QR, no dial
  const before = core.calls.length
  const noCode = def.actions.pairConnect({}, form({ 'data.form.pairUrl': 'http://192.168.1.9:8788/pair?host=192.168.1.9&port=8788' }))
  assert.ok(noCode.toast && noCode.toast.includes('没有配对码'))
  assert.equal(noCode.pending, undefined)
  assert.equal(core.calls.length, before)

  // invalid URI → toast, no dial
  const bad = def.actions.pairConnect({}, form({ 'data.form.pairUrl': 'https://example.com/not-pair' }))
  assert.ok(bad.toast && bad.toast.includes('不是有效的配对链接'))
  assert.equal(core.calls.length, before)
})

test('dshGo actions: pairConnect validates the IP / port / code fields', (t) => {
  const { core, def } = setupFake(t)
  const before = core.calls.length
  const form = (values) => ({ value: { values } })
  const missingHost = def.actions.pairConnect({}, form({ 'data.form.code': '123456' }))
  assert.ok(missingHost.toast && missingHost.toast.includes('请填写 IP 地址'))
  assert.equal(missingHost.pending, undefined)
  const missingCode = def.actions.pairConnect({}, form({ 'data.form.host': '192.168.1.9', 'data.form.port': '8788' }))
  assert.ok(missingCode.toast && missingCode.toast.includes('6 位配对码'))
  const badPort = def.actions.pairConnect({}, form({ 'data.form.host': '192.168.1.9', 'data.form.port': 'abc', 'data.form.code': '123456' }))
  assert.ok(badPort.toast && badPort.toast.includes('请填写端口'))
  const rangePort = def.actions.pairConnect({}, form({ 'data.form.host': '192.168.1.9', 'data.form.port': '70000', 'data.form.code': '123456' }))
  assert.ok(rangePort.toast && rangePort.toast.includes('请填写端口'))
  assert.equal(core.calls.length, before, 'no core call on validation errors')
})

test('dshGo actions: pairConnect maps core.lastPairFailure to a specific toast (and keeps the drafts)', async (t) => {
  const { core, def } = setupFake(t)
  const form = (values) => ({ value: { values } })
  const cases = [
    ['code-mismatch', '不正确'],
    ['code-burned', '已失效'],
    ['code-expired', '已过期'],
    ['timeout', '超时'],
    ['unreachable', '无法连接'],
    ['blocked', '拉黑'],
  ]
  for (const [reason, needle] of cases) {
    core.pairViaLan = async () => { core.lastPairFailure = { reason, message: 'x' }; return false }
    const out = def.actions.pairConnect({}, form({ 'data.form.host': '192.168.1.9', 'data.form.port': '8788', 'data.form.code': '000000' }))
    const effects = [].concat(await out.result())
    const toast = effects.find(e => e.toast)
    assert.ok(toast && toast.toast.includes(needle), `${reason}: toast "${toast && toast.toast}" includes "${needle}"`)
    assert.ok(toast.toast.length <= 40, `${reason}: toast clipped`)
    assert.equal(effects.some(e => e.patch), false, `${reason}: drafts kept for retry`)
  }
  // no lastPairFailure → generic failure text mentioning 失败
  core.lastPairFailure = null
  core.pairViaLan = async () => false
  const generic = [].concat(await def.actions.pairConnect({}, form({ 'data.form.host': '192.168.1.9', 'data.form.port': '8788', 'data.form.code': '000000' })).result())
  assert.ok(generic.some(e => e.toast && e.toast.includes('失败')))
  // thrown error → failure toast, not a throw
  core.pairViaLan = async () => { throw new Error('boom') }
  const thrown = [].concat(await def.actions.pairConnect({}, form({ 'data.form.host': '192.168.1.9', 'data.form.port': '8788', 'data.form.code': '000000' })).result())
  assert.ok(thrown.some(e => e.toast && e.toast.includes('失败')))
})

// ── personal info card: core.profile() / setProfile (profileSave) ────────────

test('dshGo snapshot: profile comes from core.profile() with a configured flag and a profile line', (t) => {
  const { core, def } = setupFake(t)
  let snap = snapOf(def)
  assert.deepEqual(snap.profile, { userName: '小手机', userId: 'DSHO317', avatar: '' })
  assert.equal(snap.profileConfigured, true)
  assert.ok(snap.profileLine.includes('小手机') && snap.profileLine.includes('DSHO317'))

  core.profileData = { userName: '', userId: 'DSHO317', avatar: '' }
  snap = snapOf(def)
  assert.equal(snap.profile.userName, '')
  assert.equal(snap.profileConfigured, false)
  assert.ok(snap.profileLine.includes('未设置'), 'empty name shows the not-set placeholder')
  assert.ok(snap.profileLine.includes('not set'))

  // old core without profile(): defensive fallback, no throw
  core.profile = undefined
  snap = snapOf(def)
  assert.deepEqual(snap.profile, { userName: '', userId: '', avatar: '' })
  assert.equal(snap.profileConfigured, false)
})

test('dshGo view: personal info card shows userName/userId (or 未设置), v2 has profileSave form, v1 has no form', (t) => {
  const { core, def } = setupFake(t)
  for (const caps of [V2_CAPS, { ...V2_CAPS, locale: 'en' }]) {
    const view = def.view({}, caps)
    const text = JSON.stringify(view)
    assert.ok(text.includes('data.profileLine'), 'profile line bound to the snapshot')
    assert.ok(text.includes('data.form.profileName'), 'v2 edit form field')
    assert.ok(text.includes('"submit":"profileSave"'), 'v2 profileSave submit')
    const forms = formsWithSubmit(view, 'profileSave')
    assert.equal(forms.length, 1)
    const fields = forms[0].children.filter(c => c.type === 'textField')
    assert.equal(fields.length, 1)
    assert.equal(fields[0].bind, 'data.form.profileName')
    assert.equal(forms[0].submitLabel, caps.locale === 'en' ? 'Save' : '保存')
    assert.ok(viewStats(view).nodes <= 120)
  }
  const zh = JSON.stringify(def.view({}, V2_CAPS))
  assert.ok(zh.includes('个人信息'))
  const en = JSON.stringify(def.view({}, { ...V2_CAPS, locale: 'en' }))
  assert.ok(en.includes('Personal info'))
  assert.ok(en.includes('Edit name'))
  // v1: one read-only profile line, no form
  const v1 = JSON.stringify(def.view({}, V1_CAPS))
  assert.ok(v1.includes('data.profileLine'), 'v1 includes the profile line')
  assert.equal(v1.includes('profileSave'), false)
  assert.equal(v1.includes('data.form.'), false)
  // the snapshot's profileLine values reflect the real profile
  assert.ok(snapOf(def).profileLine.includes('小手机'))
  core.profileData = { userName: '', userId: 'DSHO317', avatar: '' }
  assert.ok(snapOf(def).profileLine.includes('未设置'))
})

test('dshGo actions: profileSave calls core.setProfile({userName}) and validates empty/@/too long', (t) => {
  const { core, def } = setupFake(t)
  const form = (name) => ({ value: { values: { 'data.form.profileName': name } } })
  const before = core.calls.length
  const empty = def.actions.profileSave({}, form('   '))
  assert.ok(empty.toast && empty.toast.includes('请填写昵称'))
  const at = def.actions.profileSave({}, form('a@b'))
  assert.ok(at.toast && at.toast.includes('@'))
  const long = def.actions.profileSave({}, form('x'.repeat(33)))
  assert.ok(long.toast && long.toast.includes('32'))
  assert.equal(core.calls.length, before, 'no core call on validation errors')

  const ok = def.actions.profileSave({}, form('  新昵称  '))
  assert.deepEqual(core.calls.at(-1), { name: 'setProfile', args: [{ userName: '新昵称' }] })
  const okEffects = [].concat(ok)
  assert.ok(okEffects.some(e => e.toast === '已保存个人资料'))
  assert.ok(okEffects.some(e => e.refresh === true))
  assert.ok(okEffects.some(e => e.patch && e.patch.form && e.patch.form.profileName === ''), 'clears the name draft')
  assert.equal(core.profileData.userName, '新昵称')
  const snap = snapOf(def)
  assert.equal(snap.profile.userName, '新昵称')
  assert.equal(snap.profileConfigured, true)
  assert.ok(snap.profileLine.includes('新昵称'))

  // old core without setProfile → toast, no throw, profile untouched
  const saved = core.setProfile
  core.setProfile = undefined
  const unsupported = def.actions.profileSave({}, form('another'))
  assert.ok(unsupported.toast && unsupported.toast.includes('不支持'))
  assert.equal(snapOf(def).profile.userName, '新昵称')
  core.setProfile = saved
})

test('dshGo actions: scanPair without a scanner degrades to a toast (no throw)', (t) => {
  const { def } = setupFake(t)
  const out = def.actions.scanPair({}, {})
  assert.ok(out.toast)
  assert.equal(out.pending, undefined)
})

test('dshGo actions: scanPair without a scanner mentions the paste-URL path', (t) => {
  const { def } = setupFake(t)
  const out = def.actions.scanPair({}, {})
  assert.ok(out.toast.includes('不支持扫码'))
  assert.ok(out.toast.includes('粘贴配对 URL') || out.toast.includes('地址+配对码'))
})

// ── pairing card: snapshot shape ─────────────────────────────────────────────

test('dshGo snapshot: pairing.card is null without invites and carries state/counts', (t) => {
  const { core, def } = setupFake(t)
  const snap = snapOf(def)
  assert.equal(snap.pairing.card, null)
  assert.equal(snap.pairing.state, 'open')
  assert.equal(snap.pairing.outgoingCount, 0)
  assert.equal(snap.pairing.pendingCount, 0)
  assert.equal(snap.pairing.expired, false)
  assert.equal(snap.pairing.burned, false)
  assert.equal(snap.form.pairUrl, '')
  assert.equal(snap.form.dialCode, '')
  assert.deepEqual(snap.outgoingInvites, [])

  core.state.lanPairState = 'expired'
  const expired = snapOf(def)
  assert.equal(expired.pairing.state, 'expired')
  assert.equal(expired.pairing.expired, true)
  assert.equal(expired.pairing.code, '', 'expired code is not shown')
  assert.equal(expired.pairing.uri, '')
  core.state.lanPairState = 'burned'
  assert.equal(snapOf(def).pairing.burned, true)
})

test('dshGo snapshot: incoming invites → card (pending without code, then accepted with code)', (t) => {
  const { core, def } = setupFake(t)
  core.invites = [INCOMING_PENDING]
  let snap = snapOf(def)
  assert.equal(snap.pairing.card.kind, 'incoming')
  assert.equal(snap.pairing.card.status, 'pending')
  assert.equal(snap.pairing.card.inviteId, 'i1')
  assert.equal(snap.pairing.card.name, 'Peer Phone')
  assert.equal(snap.pairing.card.code, '', 'pending invite has no code yet')
  assert.equal(snap.pairing.pendingCount, 1)
  assert.equal(snap.pairing.outgoingCount, 0)
  // list item tap ACCEPTS (never rejects); subtitle no longer asks to type their code
  const item = snap.pendingInvites[0]
  assert.equal(item.action.id, 'acceptInvite')
  assert.deepEqual(item.action.args, { inviteId: 'i1' })
  assert.notEqual(item.action.id, 'rejectInvite')
  assert.ok(item.subtitle.includes('同意后显示本机配对码'))
  assert.equal(item.subtitle.includes('需输入对方配对码'), false)
  assert.equal(JSON.stringify(snap).includes('"action":{"id":"rejectInvite"'), false, 'no list item rejects on tap')

  // accepted: code appears on this device, invite stays listed
  core.invites = [INCOMING_ACCEPTED]
  snap = snapOf(def)
  assert.equal(snap.pairing.card.kind, 'incoming')
  assert.equal(snap.pairing.card.status, 'accepted')
  assert.equal(snap.pairing.card.code, '654321')
  assert.ok(snap.pairing.card.expiresAt > 0)
  assert.ok(snap.pairing.card.text.includes('已同意'))
  assert.equal(snap.pairing.pendingCount, 0)
  assert.equal(snap.pendingInvites[0].action.id, 'openInvite')
  assert.ok(snap.pendingInvites[0].subtitle.includes('已同意'))
  assert.ok(snap.pendingInvites[0].trailing.includes('654321'))
  // small + JSON-serializable
  assert.deepEqual(JSON.parse(JSON.stringify(snap.pairing.card)), snap.pairing.card)
  assert.ok(Buffer.byteLength(JSON.stringify(snap)) <= 32 * 1024)
})

test('dshGo snapshot: incoming accepted wins over a newer pending invite', (t) => {
  const { core, def } = setupFake(t)
  core.invites = [
    { ...INCOMING_PENDING, inviteId: 'i2', from: { deviceId: 'p2', name: 'Newer' }, expiresAt: 9_999_999_999_999 },
    INCOMING_ACCEPTED,
  ]
  const snap = snapOf(def)
  assert.equal(snap.pairing.card.inviteId, 'i1')
  assert.equal(snap.pairing.card.status, 'accepted')
  assert.equal(snap.pairing.card.code, '654321')
  assert.equal(snap.pairing.pendingCount, 1)
})

test('dshGo snapshot: outgoing invites → card (pending, accepted, legacy) + list items', (t) => {
  const { core, def } = setupFake(t)
  core.outgoing = [OUTGOING_PENDING]
  let snap = snapOf(def)
  assert.equal(snap.pairing.card.kind, 'outgoing')
  assert.equal(snap.pairing.card.status, 'pending')
  assert.equal(snap.pairing.card.inviteId, 'o1')
  assert.equal(snap.pairing.card.name, 'Peer Phone')
  assert.equal(snap.pairing.card.legacy, false)
  assert.ok(snap.pairing.card.text.includes('等待对方同意'))
  assert.equal(snap.pairing.outgoingCount, 1)
  assert.equal(snap.outgoingInvites.length, 1)
  assert.equal(snap.outgoingInvites[0].title, 'Peer Phone')
  assert.equal(snap.outgoingInvites[0].subtitle, '等待对方同意…')
  assert.deepEqual(snap.outgoingInvites[0].action, { id: 'cancelInvite', args: { inviteId: 'o1' } })

  core.outgoing = [OUTGOING_ACCEPTED]
  snap = snapOf(def)
  assert.equal(snap.pairing.card.status, 'accepted')
  assert.ok(snap.pairing.card.text.includes('对方已同意，请输入配对码'))
  assert.equal(snap.outgoingInvites[0].subtitle, '对方已同意，请输入配对码')
  assert.deepEqual(snap.outgoingInvites[0].action, { id: 'openInvite', args: { inviteId: 'o1' } })

  core.outgoing = [OUTGOING_PENDING_LEGACY]
  snap = snapOf(def)
  assert.equal(snap.pairing.card.legacy, true)
  assert.ok(snap.pairing.card.text.includes('较旧'))
  assert.ok(snap.outgoingInvites[0].subtitle.includes('对方版本较旧'))
  assert.deepEqual(snap.outgoingInvites[0].action, { id: 'cancelInvite', args: { inviteId: 'o1' } })

  // outgoing accepted wins over a newer pending one
  core.outgoing = [{ ...OUTGOING_PENDING, inviteId: 'o2', createdAt: 99 }, OUTGOING_ACCEPTED]
  snap = snapOf(def)
  assert.equal(snap.pairing.card.inviteId, 'o1')
  assert.equal(snap.pairing.card.status, 'accepted')
  // incoming always wins over outgoing
  core.invites = [INCOMING_PENDING]
  snap = snapOf(def)
  assert.equal(snap.pairing.card.kind, 'incoming')
})

// ── pairing card: rendered view across states, locales, caps ─────────────────

const CARD_STATES = [
  ['none', { invites: [], outgoing: [] }],
  ['incoming-pending', { invites: [INCOMING_PENDING], outgoing: [] }],
  ['incoming-accepted', { invites: [INCOMING_ACCEPTED], outgoing: [] }],
  ['outgoing-pending', { invites: [], outgoing: [OUTGOING_PENDING] }],
  ['outgoing-pending-legacy', { invites: [], outgoing: [OUTGOING_PENDING_LEGACY] }],
  ['outgoing-accepted', { invites: [], outgoing: [OUTGOING_ACCEPTED] }],
  ['outgoing-accepted-legacy', { invites: [], outgoing: [OUTGOING_ACCEPTED_LEGACY] }],
]
const ALL_CAPS = [
  ['v2-zh', V2_CAPS],
  ['v2-en', { ...V2_CAPS, locale: 'en' }],
  ['v1-zh', V1_CAPS],
  ['v1-en', { locale: 'en' }],
  ['v2-dialog', { ...V2_CAPS, components: [...V2_CAPS.components, 'dialog'] }],
  ['v2-sheet', { ...V2_CAPS, components: [...V2_CAPS.components, 'sheet'] }],
  ['v2-modal-en', { ...V2_CAPS, locale: 'en', components: [...V2_CAPS.components, 'modal'] }],
]
const KNOWN_V2 = new Set(['stack', 'row', 'text', 'metric', 'chart', 'compare', 'steps', 'callout', 'options', 'confirm', 'list', 'keyValue', 'progress', 'table', 'actions', 'image', 'tabs', 'form', 'textField', 'select'])

test('dshGo view: every pairing-card state stays within node/depth/size budgets and known components', (t) => {
  const { core, def } = setupFake(t)
  for (const [stateName, state] of CARD_STATES) {
    core.invites = state.invites
    core.outgoing = state.outgoing
    for (const [capsName, caps] of ALL_CAPS) {
      const view = def.view({}, caps)
      const stats = viewStats(view)
      const label = `${stateName}/${capsName}`
      assert.ok(stats.nodes <= 120, `${label}: nodes ${stats.nodes} <= 120`)
      assert.ok(stats.depth <= 8, `${label}: depth ${stats.depth} <= 8`)
      assert.ok(Buffer.byteLength(JSON.stringify(view)) <= 32 * 1024, `${label}: bytes <= 32 KiB`)
      const allowed = new Set(KNOWN_V2)
      if ((caps.components || []).includes('dialog')) allowed.add('dialog')
      if ((caps.components || []).includes('sheet')) allowed.add('sheet')
      if ((caps.components || []).includes('modal')) allowed.add('modal')
      for (const type of componentTypes(view)) assert.ok(allowed.has(type), `${label}: unknown component ${type}`)
      // snapshot for this state stays within the data budget too
      assert.ok(Buffer.byteLength(JSON.stringify(snapOf(def))) <= 32 * 1024, `${label}: snapshot <= 32 KiB`)
    }
  }
})

test('dshGo view: pending invite card asks to accept — no code shown, no code input', (t) => {
  const { core, def } = setupFake(t)
  core.invites = [INCOMING_PENDING]
  for (const caps of [V2_CAPS, V1_CAPS, { ...V2_CAPS, locale: 'en' }]) {
    const view = def.view({}, caps)
    const text = JSON.stringify(view)
    assert.ok(text.includes('acceptCard'), 'has an 同意 action')
    assert.ok(text.includes('rejectCard'), 'has a 拒绝 action')
    assert.equal(text.includes('dialInvite'), false, 'pending invite must not ask to type a code')
    // the card label "本机配对码" (a text node) must not appear before accepting; the
    // hint sentence may mention "本机配对码" generically, so check the node shape.
    const cardTexts = []
    const collect = (v) => { if (Array.isArray(v)) return v.forEach(collect); if (!v || typeof v !== 'object') return; if (v.type === 'text' && typeof v.text === 'string' && (v.text === '本机配对码' || v.text === 'Your pairing code')) cardTexts.push(v.text); for (const x of Object.values(v)) collect(x) }
    collect(view)
    assert.deepEqual(cardTexts, [], 'no local-code label before accepting')
    assert.equal(text.includes('待处理邀请（点条目拒绝'), false, 'old reject-on-tap hint is gone')
    assert.equal(text.includes('接受邀请'), false, 'old accept form is gone')
    assert.equal(text.includes('data.form.inviteCode'), false, 'old type-their-code input is gone')
  }
  const zh = JSON.stringify(def.view({}, V2_CAPS))
  assert.ok(zh.includes('同意'), 'zh mentions 同意')
  assert.ok(zh.includes('6 位配对码'))
  const en = JSON.stringify(def.view({}, { ...V2_CAPS, locale: 'en' }))
  assert.ok(en.includes('Accept'))
  // no ordering card rendered when there is no invite
  core.invites = []
  const none = JSON.stringify(def.view({}, V2_CAPS))
  assert.equal(none.includes('acceptCard'), false)
  assert.equal(none.includes('rejectCard'), false)
})

test('dshGo view: accepted incoming invite shows this device\'s code + waiting text, no input', (t) => {
  const { core, def } = setupFake(t)
  core.invites = [INCOMING_ACCEPTED]
  for (const caps of [V2_CAPS, V1_CAPS]) {
    const view = def.view({}, caps)
    const text = JSON.stringify(view)
    assert.ok(text.includes('data.pairing.card.code'), 'code is bound to the snapshot card (pairing.card.code)')
    assert.equal(snapOf(def).pairing.card.code, '654321', 'snapshot carries the generated code')
    assert.ok(text.includes('本机配对码'))
    assert.ok(text.includes('已同意，等待对方输入配对码'))
    assert.ok(text.includes('rejectCard'), 'has a reject button')
    assert.equal(text.includes('acceptCard'), false, 'accept is not offered again on an accepted card')
    assert.equal(text.includes('dialInvite'), false, 'the invited side never types a code')
  }
  const en = JSON.stringify(def.view({}, { ...V2_CAPS, locale: 'en' }))
  assert.ok(en.includes('Your pairing code'))
  assert.ok(en.includes('Accepted — waiting for them to enter your code'))
})

test('dshGo view: outgoing accepted invite renders the single-code form bound to data.form.dialCode', (t) => {
  const { core, def } = setupFake(t)
  core.outgoing = [OUTGOING_ACCEPTED]
  for (const caps of [V2_CAPS, { ...V2_CAPS, locale: 'en' }]) {
    const view = def.view({}, caps)
    const text = JSON.stringify(view)
    if (caps.locale === 'zh') assert.ok(text.includes('对方已同意，请输入配对码'), 'card says accepted and asks for the code')
    else assert.ok(text.includes('Accepted — enter the pairing code shown on their screen'))
    assert.ok(text.includes('data.form.dialCode'), 'input is bound to form.dialCode')
    assert.ok(text.includes('"submit":"dialInvite"'), 'form submits dialInvite')
    assert.ok(text.includes('cancelInvite'), 'can still cancel')
    // locate the form node and make sure it has exactly one input field
    const forms = []
    const walk = (v) => {
      if (Array.isArray(v)) { v.forEach(walk); return }
      if (!v || typeof v !== 'object') return
      if (v.type === 'form' && v.submit === 'dialInvite') forms.push(v)
      for (const x of Object.values(v)) walk(x)
    }
    walk(view)
    assert.equal(forms.length, 1, 'exactly one dialInvite form')
    const inputs = forms[0].children.filter(c => c.type === 'textField')
    assert.equal(inputs.length, 1)
    assert.equal(inputs[0].bind, 'data.form.dialCode')
    assert.equal(typeof inputs[0].placeholder, 'string')
  }
  const en = JSON.stringify(def.view({}, { ...V2_CAPS, locale: 'en' }))
  assert.ok(en.includes('Accepted — enter the pairing code shown on their screen'))
  // v1 has no inputs: text only, still says accepted + how to pair
  const v1 = JSON.stringify(def.view({}, V1_CAPS))
  assert.ok(v1.includes('对方已同意，请输入配对码'))
  assert.equal(v1.includes('"type":"form"'), false, 'v1 view has no form')
  assert.equal(v1.includes('dialInvite'), false, 'v1 view never uses a form')
  assert.ok(v1.includes('cancelInvite'))
})

test('dshGo view: outgoing pending invite waits; no code form until accepted; legacy peer gets a hint', (t) => {
  const { core, def } = setupFake(t)
  core.outgoing = [OUTGOING_PENDING]
  for (const caps of [V2_CAPS, V1_CAPS, { ...V2_CAPS, locale: 'en' }]) {
    const text = JSON.stringify(def.view({}, caps))
    assert.ok(text.includes('等待对方同意') || text.includes('Waiting for them to accept'), 'waiting text')
    assert.equal(text.includes('dialInvite'), false, 'no code input while pending')
    assert.equal(text.includes('data.form.dialCode'), false)
    assert.ok(text.includes('cancelInvite'))
    assert.equal(text.includes('较旧') || text.includes('Peer version is older'), false, 'no legacy hint for a current peer')
  }
  core.outgoing = [OUTGOING_PENDING_LEGACY]
  for (const caps of [V2_CAPS, V1_CAPS, { ...V2_CAPS, locale: 'en' }]) {
    const text = JSON.stringify(def.view({}, caps))
    assert.ok(text.includes('较旧') || text.includes('Peer version is older'), 'legacy hint')
    assert.equal(text.includes('dialInvite'), false, 'legacy pending peer: no code wait')
  }
  core.outgoing = [OUTGOING_ACCEPTED_LEGACY]
  const text = JSON.stringify(def.view({}, V2_CAPS))
  assert.ok(text.includes('较旧'), 'accepted legacy peer shows the old-version hint')
})

test('dshGo view: dialog/sheet/modal wrapper only when the app advertises it', (t) => {
  const { core, def } = setupFake(t)
  core.invites = [INCOMING_ACCEPTED]
  // default (real) case: no dialog/sheet/modal in caps → card is an inline stack
  const plain = def.view({}, V2_CAPS)
  const plainText = JSON.stringify(plain)
  assert.equal(plainText.includes('"type":"dialog"'), false)
  assert.equal(plainText.includes('"type":"sheet"'), false)
  assert.equal(plainText.includes('"type":"modal"'), false)
  assert.ok(plainText.includes('"type":"stack"') && plainText.includes('data.pairing.card.code'))
  for (const kind of ['dialog', 'sheet', 'modal']) {
    const caps = { ...V2_CAPS, components: [...V2_CAPS.components, kind] }
    const view = def.view({}, caps)
    const text = JSON.stringify(view)
    assert.ok(text.includes(`"type":"${kind}"`), `${kind} wrapper is used when advertised`)
    assert.ok(text.includes('data.pairing.card.code'), 'card content stays inside the wrapper')
    assert.equal(snapOf(def).pairing.card.code, '654321')
  }
  // v1 caps never get a dialog (not a v1 component) — caps without v2 tabs/forms
  const v1 = def.view({}, { locale: 'zh', components: ['dialog', 'sheet', 'modal'] })
  assert.equal(v1.v, 1)
  assert.equal(v1.type, 'stack')
  assert.equal(componentTypes(v1).has('dialog'), false, 'v1 view stays a stack')
  assert.equal(JSON.stringify(v1).includes('data.pairing.card.code'), true, 'v1 still shows the code as text')
})

test('dshGo view: expired / burned code states show distinct notices', (t) => {
  const { core, def } = setupFake(t)
  core.state.lanPairState = 'expired'
  const expired = JSON.stringify(def.view({}, V2_CAPS))
  assert.ok(expired.includes('配对码已过期，请刷新'))
  assert.equal(expired.includes('配对码已失效，请让对方重新生成'), false)
  core.state.lanPairState = 'burned'
  const burned = JSON.stringify(def.view({}, V2_CAPS))
  assert.ok(burned.includes('配对码已失效，请让对方重新生成'))
  assert.equal(burned.includes('配对码已过期，请刷新'), false)
  const burnedEn = JSON.stringify(def.view({}, { ...V2_CAPS, locale: 'en' }))
  assert.ok(burnedEn.includes('code invalidated'))
  core.state.lanPairState = 'open'
  const open = JSON.stringify(def.view({}, V2_CAPS))
  assert.equal(open.includes('配对码已过期'), false)
  assert.equal(open.includes('配对码已失效'), false)
})

// ── unified input info card (IP + port + code + URI → one 连接) ───────────────

/** All form nodes of a view whose submit action matches. */
function formsWithSubmit(view, submit) {
  const out = []
  const walk = (v) => {
    if (Array.isArray(v)) { v.forEach(walk); return }
    if (!v || typeof v !== 'object') return
    if (v.type === 'form' && v.submit === submit) out.push(v)
    for (const x of Object.values(v)) walk(x)
  }
  walk(view)
  return out
}

test('dshGo view: v2 has ONE input card with IP/port/code/URI fields and a shared pairConnect submit', (t) => {
  const { def } = setupFake(t)
  for (const caps of [V2_CAPS, { ...V2_CAPS, locale: 'en' }]) {
    const view = def.view({}, caps)
    const text = JSON.stringify(view)
    assert.ok(text.includes('"submit":"pairConnect"'), 'unified connect action')
    assert.equal(text.includes('pairManual'), false, 'old manual form removed from the view')
    assert.equal(text.includes('pairPastedUrl'), false, 'old paste-URL form removed from the view')
    const forms = formsWithSubmit(view, 'pairConnect')
    assert.equal(forms.length, 1, 'exactly one input info form')
    const fields = forms[0].children.filter(c => c.type === 'textField')
    assert.deepEqual(fields.map(f => f.bind), [
      'data.form.host', 'data.form.port', 'data.form.code', 'data.form.pairUrl',
    ], 'four fields inside ONE form node, in IP / port / code / URI order')
    assert.equal(forms[0].submitLabel, caps.locale === 'en' ? 'Connect' : '连接')
    for (const f of fields) {
      assert.ok(f.label && typeof f.label === 'string', 'every field has a label')
      assert.ok(typeof f.placeholder === 'string' && f.placeholder.length > 0, 'every field has a placeholder')
    }
    // only the single unified form (plus the dialInvite/profile forms are absent in the no-invite state)
    const allForms = []
    const walk = (v) => { if (Array.isArray(v)) return v.forEach(walk); if (!v || typeof v !== 'object') return; if (v.type === 'form') allForms.push(v); for (const x of Object.values(v)) walk(x) }
    walk(view)
    assert.equal(allForms.filter(f => f.submit !== 'groupCreate' && f.submit !== 'roomCreate' && f.submit !== 'profileSave').length, 1, 'no duplicate manual/paste form remains')
  }
  const zh = JSON.stringify(def.view({}, V2_CAPS))
  assert.ok(zh.includes('手机相机扫二维码后复制链接粘贴到这里'), 'QR paste hint stays near the URI field')
  assert.ok(zh.includes('输入信息'), 'input card label')
  assert.ok(zh.includes('6 位配对码'))
  assert.ok(zh.includes('"placeholder":"192.168.1.114"'), 'IP placeholder')
  assert.ok(zh.includes('"placeholder":"8080"'), 'port placeholder')
  const en = JSON.stringify(def.view({}, { ...V2_CAPS, locale: 'en' }))
  assert.ok(en.includes('After scanning the QR with the phone camera, copy the link and paste it here.'))
  assert.ok(en.includes('Enter pairing info'))
  const v1 = JSON.stringify(def.view({}, V1_CAPS))
  assert.equal(v1.includes('pairConnect'), false)
  assert.equal(v1.includes('pairPastedUrl'), false)
  assert.equal(v1.includes('data.form.'), false, 'v1 has no bindings to form drafts')
})

test('dshGo view: input card keeps node/depth budget for every pairing state and locale', (t) => {
  const { core, def } = setupFake(t)
  for (const [stateName, state] of CARD_STATES) {
    core.invites = state.invites
    core.outgoing = state.outgoing
    for (const [capsName, caps] of ALL_CAPS) {
      const view = def.view({}, caps)
      const stats = viewStats(view)
      assert.ok(stats.nodes <= 120, `${stateName}/${capsName}: nodes ${stats.nodes}`)
      assert.ok(stats.depth <= 8, `${stateName}/${capsName}: depth ${stats.depth}`)
      assert.ok(Buffer.byteLength(JSON.stringify(view)) <= 32 * 1024, `${stateName}/${capsName}: bytes`)
    }
  }
})

// ── pairing info card: 「配对链接」 row (pair.card.uri) ───────────────────────

test('dshGo view: pairing info card shows a 「配对链接」 row bound to data.pairing.uri only while a code is open', (t) => {
  const { core, def } = setupFake(t)
  for (const caps of [V2_CAPS, { ...V2_CAPS, locale: 'en' }, V1_CAPS, { locale: 'en' }]) {
    const text = JSON.stringify(def.view({}, caps))
    assert.ok(text.includes('data.pairing.uri'), 'URI row is bound to the snapshot pairing.uri')
    assert.ok(caps.locale === 'en' ? text.includes('Pairing link') : text.includes('配对链接'), 'row label')
  }
  // code open → uri is the http link
  const snap = snapOf(def)
  assert.equal(snap.pairing.state, 'open')
  assert.ok(snap.pairing.uri.startsWith('http://192.168.1.5:8788/pair?'), 'open code exposes the http pairing link')
  // expired: no URI in the snapshot and no URI row in either view (no stale link)
  core.state.lanPairState = 'expired'
  assert.equal(snapOf(def).pairing.uri, '', 'expired code has no URI')
  for (const caps of [V2_CAPS, V1_CAPS, { ...V2_CAPS, locale: 'en' }]) {
    const text = JSON.stringify(def.view({}, caps))
    assert.equal(text.includes('data.pairing.uri'), false, 'no URI row when the code is expired')
    assert.equal(text.includes('配对链接'), false, 'no 配对链接 label when the code is expired')
    assert.equal(text.includes('Pairing link'), false, 'no Pairing link label when the code is expired')
  }
  // burned: same
  core.state.lanPairState = 'burned'
  assert.equal(snapOf(def).pairing.uri, '')
  assert.equal(JSON.stringify(def.view({}, V2_CAPS)).includes('data.pairing.uri'), false)
  core.state.lanPairState = 'open'
})

// ── devices page: discovered list + connected paired devices + footer ────────

test('dshGo snapshot: discovered rows carry IP/port + invitePair; footer says 已发现 N 台', (t) => {
  const { core, def } = setupFake(t)
  let snap = snapOf(def)
  assert.equal(snap.discoveredCount, 1)
  assert.equal(snap.counts.discovered, 1)
  assert.ok(snap.discoveredFooter.includes('已发现 1 台'), 'footer carries the count')
  const item = snap.discovered[0]
  assert.equal(item.title, 'Peer')
  assert.equal(item.ip, '192.168.1.9')
  assert.equal(item.port, 8788)
  assert.ok(item.subtitle.includes('192.168.1.9:8788'), 'row subtitle shows IP:port')
  assert.ok(item.subtitle.includes('linux'), 'row subtitle shows the platform')
  assert.deepEqual(item.action, { id: 'invitePair', args: { deviceId: 'p1' } })

  core.listDiscovered = () => [
    { deviceId: 'p1', name: 'Peer', platform: 'linux', lanPort: 8788, lanAddrs: ['192.168.1.9'], lastSeen: 1 },
    { deviceId: 'p2', name: 'Peer 2', platform: 'darwin', lanPort: 9000, lanAddrs: ['192.168.1.10'], lastSeen: 2 },
  ]
  snap = snapOf(def)
  assert.equal(snap.discoveredCount, 2)
  assert.equal(snap.counts.discovered, 2)
  assert.ok(snap.discoveredFooter.includes('已发现 2 台'), 'footer count follows the list')
  assert.ok(snap.discoveredFooter.includes('2 discovered'))
  assert.equal(snap.discovered[1].ip, '192.168.1.10')
  assert.equal(snap.discovered[1].port, 9000)

  core.listDiscovered = () => []
  snap = snapOf(def)
  assert.equal(snap.discoveredCount, 0)
  assert.equal(snap.discovered.length, 0)
  assert.ok(snap.discoveredFooter.length > 0, 'empty state still has a footer text')
})

test('dshGo snapshot: paired devices carry ip/port/connected (已连接) and self is 本机', (t) => {
  const { core, def } = setupFake(t)
  core.listDevices = () => [
    { deviceId: 'self-id', name: 'GoPhone', self: true, online: true, transport: 'self' },
    { deviceId: 'p1', name: 'Peer LAN', online: true, transport: 'lan', lanEndpoints: [{ host: '192.168.1.9', port: 8788 }] },
    { deviceId: 'p2', name: 'Peer Relay', online: true, transport: 'relay' },
    { deviceId: 'p3', name: 'Peer Offline', online: false, transport: 'offline' },
  ]
  const snap = snapOf(def)
  const [self, lan, relay, offline] = snap.devices
  assert.equal(self.connected, true, 'self is always connected')
  assert.ok(self.subtitle.includes('本机'), 'self row says 本机')
  assert.equal(self.ip, '192.168.1.5', 'self IP comes from status.lanAddrs')
  assert.equal(self.port, 8788)
  assert.equal(self.action, undefined, 'self has no unpair action')
  assert.equal(lan.connected, true)
  assert.equal(lan.ip, '192.168.1.9')
  assert.equal(lan.port, 8788)
  assert.ok(lan.subtitle.includes('已连接'), 'connected LAN peer shows 已连接')
  assert.ok(lan.subtitle.includes('192.168.1.9:8788'), 'row shows IP:port')
  assert.deepEqual(lan.action, { id: 'removeDevice', args: { deviceId: 'p1' } })
  assert.equal(relay.connected, true, 'online relay peer counts as connected')
  assert.ok(relay.subtitle.includes('已连接'))
  assert.equal(offline.connected, false, 'offline peer is not connected')
  assert.ok(offline.subtitle.includes('离线'), 'offline peer says 离线')
  assert.equal(offline.subtitle.includes('已连接'), false)
  assert.equal(offline.ip, '')
  assert.equal(offline.port, 0)
})

test('dshGo view: Devices tab lists discovered devices first (tap = 配对), paired devices, and the footer', (t) => {
  const { core, def } = setupFake(t)
  core.listDevices = () => [
    { deviceId: 'self-id', name: 'GoPhone', self: true, online: true, transport: 'self' },
    { deviceId: 'p1', name: 'Peer LAN', online: true, transport: 'lan', lanEndpoints: [{ host: '192.168.1.9', port: 8788 }] },
  ]
  for (const caps of [V2_CAPS, { ...V2_CAPS, locale: 'en' }]) {
    const view = def.view({}, caps)
    const devicesTab = view.items.find(i => i.label === (caps.locale === 'en' ? 'Devices' : '设备'))
    assert.ok(devicesTab, 'devices tab exists')
    const text = JSON.stringify(devicesTab)
    assert.ok(text.includes('data.discovered'), 'discovered list on the devices page')
    assert.ok(text.includes('data.discoveredFooter'), 'footer bound to discoveredFooter')
    assert.ok(text.includes('data.devices'), 'paired devices list')
    assert.ok(text.includes(caps.locale === 'en' ? 'Discovered devices' : '发现设备'))
    assert.ok(text.includes(caps.locale === 'en' ? 'Paired devices' : '已配对设备'))
    assert.ok(text.includes(caps.locale === 'en' ? 'connected = paired device' : '已连接 = 已配对设备'), 'hint explains 已连接')
    // discovered section comes before the paired devices list
    assert.ok(text.indexOf('data.discovered') < text.indexOf('data.devices'), 'discovered section precedes paired devices')
    assert.ok(text.indexOf('data.discoveredFooter') < text.indexOf('data.devices'), 'footer sits under the discovered list')
    assert.ok(viewStats(view).nodes <= 120)
  }
  const en = JSON.stringify(def.view({}, { ...V2_CAPS, locale: 'en' }))
  assert.ok(en.includes('Nearby devices (tap 配对 to invite)'))
  // v1 also carries the footer under the nearby list
  const v1 = JSON.stringify(def.view({}, V1_CAPS))
  assert.ok(v1.includes('data.discoveredFooter'), 'v1 nearby list has the footer too')
  assert.ok(v1.includes('已配对设备'), 'v1 paired list heading')
  assert.equal(v1.includes('data.form.'), false)
})

test('cardContainer / cardContainerType: inline stack by default, known wrapper only when advertised', () => {
  const children = [{ type: 'text', text: 'x' }]
  assert.equal(cardContainerType({}), '')
  assert.equal(cardContainerType({ components: ['tabs', 'form', 'textField'] }), '')
  assert.equal(cardContainerType({ components: ['sheet'] }), 'sheet')
  assert.equal(cardContainerType({ components: ['dialog', 'sheet', 'modal'] }), 'dialog')
  assert.deepEqual(cardContainer({ components: ['tabs'] }, 'T', children), { type: 'stack', children })
  assert.deepEqual(cardContainer({ components: ['modal'] }, 'T', children), { type: 'modal', title: 'T', children })
  // no invented component types
  for (const kind of ['dialog', 'sheet', 'modal']) {
    assert.equal(cardContainer({ components: [kind] }, 'T', children).type, kind)
  }
})

test('dshGo view: pairing card is the first thing in the 配对 tab when an invite is active', (t) => {
  const { core, def } = setupFake(t)
  core.invites = [INCOMING_PENDING]
  for (const caps of [V2_CAPS, V1_CAPS]) {
    const view = def.view({}, caps)
    const children = view.type === 'tabs' ? view.items[0].children : view.children
    const text = JSON.stringify(view)
    // the card's invite text and accept/reject buttons come before the address text
    assert.ok(text.indexOf('acceptCard') < text.indexOf('data.addrText'), 'card precedes the address text')
    assert.ok(text.indexOf('6 位配对码') < text.indexOf('data.addrText'), 'card prompt precedes the address text')
    if (caps === V2_CAPS) assert.ok(JSON.stringify(children[0]).includes('acceptCard'), 'v2 pairing tab starts with the card stack')
    else assert.ok(JSON.stringify(children[1]).includes('配对邀请'), 'v1 pairing tab starts with the invite card')
  }
})

test('dshGo actions: pairPastedUrl parses http and pluribus URLs and dials pairViaLan', async (t) => {
  const { core, def } = setupFake(t)
  const form = (url) => ({ value: { values: { 'data.form.pairUrl': url } } })
  const httpUrl = 'http://192.168.1.5:8788/pair?host=192.168.1.9&port=8788&code=123456&deviceId=p1'
  const out = def.actions.pairPastedUrl({}, form(`  ${httpUrl}  `))
  assert.ok(out.pending, 'pairPastedUrl is deferred')
  const effects = [].concat(await out.result())
  assert.deepEqual(core.calls.at(-1), { name: 'pairViaLan', args: [{ host: '192.168.1.9', port: 8788, code: '123456' }] })
  assert.ok(effects.some(e => e.toast && e.toast === '配对成功'))
  assert.ok(effects.some(e => e.patch && e.patch.form && e.patch.form.pairUrl === ''), 'clears the pasted draft')
  assert.equal(effects.some(e => e.refresh), false)

  // legacy pluribus:// form also works
  const legacy = def.actions.pairPastedUrl({}, form('pluribus://pair?host=192.168.1.9&port=8788&code=222222'))
  await legacy.result()
  assert.deepEqual(core.calls.at(-1), { name: 'pairViaLan', args: [{ host: '192.168.1.9', port: 8788, code: '222222' }] })

  // invalid URL → toast, no dial
  const before = core.calls.length
  const bad = def.actions.pairPastedUrl({}, form('https://example.com/not-pair'))
  assert.ok(bad.toast && bad.toast.includes('不是有效的配对链接'))
  assert.equal(bad.pending, undefined)
  assert.equal(core.calls.length, before)

  // URL without a code → toast explaining how to get a fresh QR
  const noCode = def.actions.pairPastedUrl({}, form('http://192.168.1.9:8788/pair?host=192.168.1.9&port=8788'))
  assert.ok(noCode.toast && noCode.toast.includes('没有配对码'))
  assert.equal(core.calls.length, before)

  // empty → toast
  assert.ok(def.actions.pairPastedUrl({}, form('')).toast)
  assert.equal(core.calls.length, before)
})

test('dshGo actions: pairPastedUrl / pairManual report the specific core.lastPairFailure reason', async (t) => {
  const { core, def } = setupFake(t)
  core.pairViaLan = async () => { core.lastPairFailure = { reason: 'code-burned', message: '配对码已失效，请让对方重新生成' }; return false }
  const out = def.actions.pairPastedUrl({}, { value: { values: { 'data.form.pairUrl': 'http://192.168.1.9:8788/pair?host=192.168.1.9&port=8788&code=111111' } } })
  const effects = [].concat(await out.result())
  assert.ok(effects.some(e => e.toast && e.toast.includes('已失效')))
  core.pairViaLan = async () => { core.lastPairFailure = { reason: 'code-mismatch', message: '配对码不正确' }; return false }
  const manual = def.actions.pairManual({}, { value: { values: { 'data.form.host': '192.168.1.9', 'data.form.port': '8788', 'data.form.code': '000000' } } })
  const eff2 = [].concat(await manual.result())
  assert.ok(eff2.some(e => e.toast && e.toast.includes('不正确')))
  // no lastPairFailure → generic failure text
  core.lastPairFailure = null
  core.pairViaLan = async () => false
  const manual2 = def.actions.pairManual({}, { value: { values: { 'data.form.host': '192.168.1.9', 'data.form.port': '8788', 'data.form.code': '000000' } } })
  const eff3 = [].concat(await manual2.result())
  assert.ok(eff3.some(e => e.toast && e.toast.includes('失败')))
})

// ── dialInvite (inviter types the code the accepted device shows) ────────────

test('dshGo actions: dialInvite sends the typed code to pairWithInvite', async (t) => {
  const { core, def } = setupFake(t)
  core.outgoing = [OUTGOING_ACCEPTED]
  const out = def.actions.dialInvite({}, { value: { values: { 'data.form.dialCode': ' 123456 ' } } })
  assert.ok(out.pending, 'dialInvite is deferred')
  const effects = [].concat(await out.result())
  assert.deepEqual(core.calls.at(-1), { name: 'pairWithInvite', args: [{ inviteId: 'o1', code: '123456' }] })
  assert.ok(effects.some(e => e.toast === '配对成功'))
  assert.ok(effects.some(e => e.patch && e.patch.form && e.patch.form.dialCode === ''), 'clears the code draft after success')
  assert.equal(effects.some(e => e.refresh), false, 'deferred effects never carry refresh')

  // the invite id can also be passed explicitly (e.g. via an action arg)
  const explicit = def.actions.dialInvite({}, { value: { inviteId: 'o9', values: { 'data.form.dialCode': '123456' } } })
  await explicit.result()
  assert.deepEqual(core.calls.at(-1), { name: 'pairWithInvite', args: [{ inviteId: 'o9', code: '123456' }] })

  // empty code → toast, no core call
  const before = core.calls.length
  const empty = def.actions.dialInvite({}, { value: { values: { 'data.form.dialCode': '   ' } } })
  assert.ok(empty.toast && empty.toast.includes('请填写'))
  assert.equal(core.calls.length, before)
  // accepted invite missing → toast, no core call
  core.outgoing = [OUTGOING_PENDING]
  const noInvite = def.actions.dialInvite({}, { value: { values: { 'data.form.dialCode': '123456' } } })
  assert.ok(noInvite.toast)
  assert.equal(core.calls.length, before)
})

test('dshGo actions: dialInvite maps every pairWithInvite failure reason to a specific toast', async (t) => {
  const { core, def } = setupFake(t)
  core.outgoing = [OUTGOING_ACCEPTED]
  const cases = [
    ['code-burned', '已失效'],
    ['code-expired', '已过期'],
    ['code-mismatch', '不正确'],
    ['no-code-open', '尚未生成配对码'],
    ['timeout', '超时'],
    ['unreachable', '无法连接'],
    ['blocked', '拉黑'],
    ['not-accepted', '尚未同意'],
  ]
  for (const [reason, needle] of cases) {
    core.pairWithInvite = async () => ({ ok: false, reason, error: `core says ${reason}` })
    const out = def.actions.dialInvite({}, { value: { values: { 'data.form.dialCode': '123456' } } })
    const effects = [].concat(await out.result())
    const toast = effects.find(e => e.toast)
    assert.ok(toast, `${reason}: toast returned`)
    assert.ok(toast.toast.includes(needle), `${reason}: "${toast.toast}" should include "${needle}"`)
    assert.ok(toast.toast.length <= 40, `${reason}: toast clipped`)
    assert.equal(effects.some(e => e.patch), false, `${reason}: draft is kept so the user can retry`)
  }
  // error text (Chinese) from core is preferred when there is no mapped reason
  core.pairWithInvite = async () => ({ ok: false, reason: 'weird-new-reason', error: '对方设备忙' })
  const effects = [].concat(await def.actions.dialInvite({}, { value: { values: { 'data.form.dialCode': '123456' } } }).result())
  assert.ok(effects.some(e => e.toast && e.toast.includes('对方设备忙')))
  // thrown core error → generic failure toast, not a throw
  core.pairWithInvite = async () => { throw new Error('boom') }
  const thrown = [].concat(await def.actions.dialInvite({}, { value: { values: { 'data.form.dialCode': '123456' } } }).result())
  assert.ok(thrown.some(e => e.toast && e.toast.includes('失败')))
})

test('dshGo actions: cancelInvite calls cancelOutgoingInvite and refuses without an id', (t) => {
  const { core, def } = setupFake(t)
  const out = def.actions.cancelInvite({}, { value: { inviteId: 'o1' } })
  assert.equal(out.refresh, true)
  assert.deepEqual(core.calls.at(-1), { name: 'cancelOutgoingInvite', args: [{ inviteId: 'o1' }] })
  // no event arg → resolves the active outgoing card
  core.outgoing = [OUTGOING_PENDING]
  const card = def.actions.cancelInvite({}, {})
  assert.equal(card.refresh, true)
  assert.deepEqual(core.calls.at(-1), { name: 'cancelOutgoingInvite', args: [{ inviteId: 'o1' }] })
  // nothing to cancel → toast, no call
  core.outgoing = []
  const before = core.calls.length
  assert.ok(def.actions.cancelInvite({}, {}).toast)
  assert.equal(core.calls.length, before)
})

test('dshGo actions: invitePair handles legacy peers, null results and thrown errors', (t) => {
  const { core, def } = setupFake(t)
  core.invitePair = () => ({ inviteId: 'inv-1', delivered: true, legacy: true })
  const legacy = def.actions.invitePair({}, { value: { deviceId: 'p1' } })
  assert.ok(legacy.toast.includes('较旧'), 'legacy peer gets the old-version hint instead of waiting')
  assert.equal(legacy.refresh, true)

  core.invitePair = () => null
  const nulled = def.actions.invitePair({}, { value: { deviceId: 'p1' } })
  assert.ok(nulled.toast.includes('未送达'), 'a null result is not reported as sent')
  assert.equal(nulled.toast.includes('已发送'), false)

  core.invitePair = () => ({ inviteId: 'inv-2', delivered: false, legacy: false })
  const undelivered = def.actions.invitePair({}, { value: { deviceId: 'p1' } })
  assert.ok(undelivered.toast.includes('未送达'))

  core.invitePair = () => { throw new Error('invite not delivered') }
  const thrown = def.actions.invitePair({}, { value: { deviceId: 'p1' } })
  assert.ok(thrown.toast.includes('未送达'))
  assert.equal(thrown.toast.includes('已发送'), false)

  // missing device id → toast, no call
  const before = core.calls.length
  assert.ok(def.actions.invitePair({}, {}).toast)
  assert.equal(core.calls.length, before)
})

// ── arrival: open the panel when an invite first needs attention ─────────────

test('dshGo: openPanelEffect is the manifest-shaped open effect', async (t) => {
  const { onCalls } = setupFake(t)
  assert.deepEqual(openPanelEffect(), { type: 'open', page: 'panel:pluribus' })
  assert.equal(onCalls.length, 1)
  assert.equal(onCalls[0].id, 'pluribus-open')
  assert.deepEqual(await onCalls[0].handler({}, { surface: 'composer.actions', id: 'pluribus-open' }), { type: 'open', page: 'panel:pluribus' })
})

test('dshGo: an incoming invite triggers the open effect (via bridge.open when available)', async (t) => {
  const { core, def, opened } = setupFake(t)
  assert.equal(opened.length, 0)
  core.invites = [INCOMING_PENDING]
  core.emitEvent()
  await waitTick()
  assert.equal(opened.length, 1, 'arrival attempts the open effect once')
  assert.deepEqual(opened[0], { type: 'open', page: 'panel:pluribus' })
  // repeated events for the same pending invite do not re-open on every tick
  core.emitEvent()
  core.emitEvent()
  await waitTick()
  assert.equal(opened.length, 1, 'no duplicate open for the same invite state')
  // accept transition (pending → accepted) is a new state that raises the panel once
  core.invites = [INCOMING_ACCEPTED]
  core.emitEvent()
  await waitTick()
  assert.equal(opened.length, 2)
  // the card prefers accepted invites, so a new pending invite stays quiet until
  // it is accepted; once accepted it is the newest accepted → open again
  core.invites = [INCOMING_ACCEPTED, { ...INCOMING_PENDING, inviteId: 'i2', from: { deviceId: 'p2', name: 'Second' } }]
  core.emitEvent()
  await waitTick()
  assert.equal(opened.length, 2, 'accepted card still active → no repeat open for a queued pending invite')
  core.invites = [INCOMING_ACCEPTED, { ...INCOMING_ACCEPTED, inviteId: 'i2', from: { deviceId: 'p2', name: 'Second' } }]
  core.emitEvent()
  await waitTick()
  assert.equal(opened.length, 3, 'newly accepted second invite raises the panel once')
})

test('dshGo: an outgoing invite being accepted also raises the panel', async (t) => {
  const { core, opened } = setupFake(t)
  core.outgoing = [OUTGOING_PENDING]
  core.emitEvent()
  await waitTick()
  assert.equal(opened.length, 0, 'merely waiting for accept does not steal focus')
  core.outgoing = [OUTGOING_ACCEPTED]
  core.emitEvent()
  await waitTick()
  assert.equal(opened.length, 1, 'accepted outgoing invite asks for attention')
  assert.deepEqual(opened[0], { type: 'open', page: 'panel:pluribus' })
  core.outgoing = []
  core.emitEvent()
  await waitTick()
  core.outgoing = [OUTGOING_ACCEPTED]
  core.emitEvent()
  await waitTick()
  assert.equal(opened.length, 2, 'a new accepted invite later on raises again')
})

test('dshGo: an already-live invite at registration is treated as an arrival', async (t) => {
  const core = fakeCore()
  core.invites = [INCOMING_PENDING]
  const opened = []
  const calls = []
  const bridge = { panel(id, def) { calls.push({ id, def }) }, on() {}, open(effect) { opened.push(effect) } }
  registerDshGo({ inject(names, cb) { cb({ dshGo: bridge }) }, logger: { warn() {} } }, core)
  assert.deepEqual(opened, [{ type: 'open', page: 'panel:pluribus' }])
})

test('dshGo: without an open API the arrival falls back to refresh(id) (best effort, no throw)', async (t) => {
  const { core, refreshed } = setupFake(t, { open: undefined })
  // remove the fake bridge.open so only refresh exists, like today's documented bridge
  const core2 = fakeCore()
  const refreshed2 = []
  const calls = []
  const bridge = { panel(id, def) { calls.push({ id, def }) }, on() {}, refresh(id) { refreshed2.push(id) } }
  registerDshGo({ inject(names, cb) { cb({ dshGo: bridge }) }, logger: { warn() {} } }, core2)
  core2.invites = [INCOMING_PENDING]
  core2.emitEvent()
  // Arrival falls back to refresh through the coalesced refreshView timer (two 0ms hops).
  assert.equal(await waitUntil(() => refreshed2.length > 0), true, 'refresh is the documented fallback when a bridge has no open API')
  assert.deepEqual(refreshed2, ['pluribus'])
  assert.equal(refreshed.length, 0, 'the first fake bridge (with open()) is unrelated to this core')
  assert.equal(core.invites.length, 0)
})

test('dshGo: arrival uses bridge.emit(ACTION_ID, effect) if a bridge exposes emit instead of open', async (t) => {
  const { core, emitted, opened } = setupFake(t, { open: undefined })
  core.invites = [INCOMING_PENDING]
  core.emitEvent()
  await waitTick()
  assert.equal(opened.length, 0)
  assert.deepEqual(emitted, [{ id: 'pluribus-open', effect: { type: 'open', page: 'panel:pluribus' } }])
})

test('dshGo: an invite arriving via the data() path also triggers the open effect (no core event)', async (t) => {
  const { core, def, opened } = setupFake(t)
  core.invites = [INCOMING_PENDING]
  const cancel = def.data({}, () => {})
  assert.equal(opened.length, 1, 'data() sees the invite and opens the panel')
  cancel()
})

test('dshGo: a throwing bridge.open does not break pushes and falls back to refresh', async (t) => {
  const { core, def, refreshed } = setupFake(t, { open() { throw new Error('nope') } })
  core.invites = [INCOMING_PENDING]
  core.emitEvent()
  assert.equal(await waitUntil(() => refreshed.includes('pluribus')), true, 'throwing open() falls back to refresh')
  // and the snapshot still flows (no exception escapes)
  const snap = snapOf(def)
  assert.equal(snap.pairing.card.kind, 'incoming')
})

test('dshGo: a state change from a core event asks the bridge to re-fetch the view (refresh) once', async (t) => {
  const { core, def, refreshed } = setupFake(t)
  // initial data() primes the shape key (no refresh needed: the app just fetched the view)
  const cancel = def.data({}, () => {})
  assert.deepEqual(refreshed, [], 'priming data() does not trigger a refresh')

  // UDP pair.accept arrives: outgoing pending → accepted changes the view TREE (form appears)
  core.outgoing = [OUTGOING_PENDING]
  core.emitEvent()
  assert.equal(await waitUntil(() => refreshed.length >= 1), true, 'pending outgoing card requires a view re-fetch')
  await waitTick()
  assert.deepEqual(refreshed, ['pluribus'], 'exactly one refresh for the pending outgoing card')
  core.emitEvent()
  await waitTick()
  assert.deepEqual(refreshed, ['pluribus'], 'same shape → no duplicate refresh')

  core.outgoing = [OUTGOING_ACCEPTED]
  core.emitEvent()
  assert.equal(await waitUntil(() => refreshed.length >= 2), true, 'accepted card (code form) triggers one more re-fetch')
  await waitTick()
  assert.deepEqual(refreshed, ['pluribus', 'pluribus'], 'exactly two refreshes after accepted card')

  // incoming invite arrives → pending card appears → re-fetch again
  core.outgoing = []
  core.invites = [INCOMING_PENDING]
  core.emitEvent()
  assert.equal(await waitUntil(() => refreshed.length >= 3), true, 'incoming pending card re-fetches the view')
  await waitTick()
  assert.equal(refreshed.length, 3)
  // accept tap from the card already refreshes too (and push() from a tap is harmless)
  await def.actions.acceptCard({}, {}).result()
  assert.equal(await waitUntil(() => refreshed.length >= 4), true, 'accept tap refreshes the view')
  await waitTick()
  assert.equal(refreshed.length, 4)

  // no state change → data emits (draft typing etc.) do not spam refresh
  core.emitEvent()
  await waitTick()
  assert.equal(refreshed.length, 5 - 1, 'no extra refresh for an unchanged shape')
  cancel()
})

test('dshGo: expired/burned code state also refreshes the view when it changes', async (t) => {
  const { core, def, refreshed } = setupFake(t)
  const cancel = def.data({}, () => {})
  core.state.lanPairState = 'expired'
  core.emitEvent()
  assert.equal(await waitUntil(() => refreshed.includes('pluribus')), true)
  await waitTick()
  assert.deepEqual(refreshed, ['pluribus'])
  cancel()
})
