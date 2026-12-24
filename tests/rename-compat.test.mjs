/**
 * Pluribus rename compatibility:
 *  - first run under the new name migrates the legacy xdev state (rooms, messages,
 *    bindings, device identity) instead of starting empty;
 *  - an existing Pluribus state is never overwritten by the legacy one;
 *  - signatures made with the legacy `xdev-*` challenges still verify, while
 *    forgeries are still rejected;
 *  - merged room rows carry the new source kind.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { PluribusCore } from '../src/host/core.js'

const ctx = { get: () => undefined, effect: fn => fn(), on: () => () => {}, agents: { get: () => undefined }, sessions: { get: () => undefined }, logger: { warn() {} } }

async function mk(t, name) {
  process.env.DSH_HOME = mkdtempSync(path.join(os.tmpdir(), `pluribus-compat-${name}-`))
  const core = new PluribusCore(ctx, { deviceName: name, lan: false }, { warn() {} })
  await core.start()
  t.after(() => core.stop())
  return core
}

test('legacy xdev state is migrated on first Pluribus start (rooms, messages, bindings, identity)', async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'pluribus-migrate-'))
  process.env.DSH_HOME = home
  const pair = generateKeyPairSync('ed25519')
  const legacy = {
    version: 1, deviceId: 'legacy-device', deviceName: '旧设备',
    deviceKey: { privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }), publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }) },
    rooms: { 'room-old': { id: 'room-old', title: '老房间', members: [{ deviceId: 'legacy-device', name: '旧设备' }], lastSeq: 1, bindings: [] } },
    messages: { 'room-old': [{ id: 'msg-old', roomId: 'room-old', seq: 1, text: '老消息', sender: { deviceId: 'legacy-device', name: '旧设备', kind: 'human' } }] },
    bindings: { 'session-old': { roomId: 'room-old', mergeCursor: 1 } },
    tasks: {}, reads: {}, peers: {}, outbox: [],
  }
  mkdirSync(path.join(home, 'storages', 'xdev'), { recursive: true })
  writeFileSync(path.join(home, 'storages', 'xdev', 'state.json'), JSON.stringify(legacy))
  const core = new PluribusCore(ctx, { deviceName: 'New', lan: false }, { warn() {} })
  await core.start()
  t.after(() => core.stop())
  assert.equal(core.deviceId, 'legacy-device', 'device identity kept')
  assert.equal(core.state.deviceName, '旧设备')
  assert.equal(core.room('room-old').title, '老房间')
  assert.equal(core.roomMessages('room-old')[0].text, '老消息')
  assert.equal(core.state.bindings['session-old'].roomId, 'room-old')
  assert.equal(core.card().publicKey, pair.publicKey.export({ type: 'spki', format: 'pem' }), 'signing key kept')
  // a new key (boxKey) is generated for the migrated state
  assert.ok(core.state.boxKey?.publicKey)
  // saving writes the new location and leaves the legacy file untouched
  await core.saveState()
  assert.equal(existsSync(path.join(home, 'storages', 'pluribus', 'state.json')), true)
  assert.equal(JSON.parse(readFileSync(path.join(home, 'storages', 'xdev', 'state.json'), 'utf8')).deviceId, 'legacy-device')
})

test('existing Pluribus state wins over a legacy xdev state', async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'pluribus-prefer-new-'))
  process.env.DSH_HOME = home
  mkdirSync(path.join(home, 'storages', 'pluribus'), { recursive: true })
  mkdirSync(path.join(home, 'storages', 'xdev'), { recursive: true })
  writeFileSync(path.join(home, 'storages', 'pluribus', 'state.json'), JSON.stringify({ deviceId: 'new-device', rooms: {}, messages: {}, bindings: {}, peers: {} }))
  writeFileSync(path.join(home, 'storages', 'xdev', 'state.json'), JSON.stringify({ deviceId: 'old-device', rooms: {}, messages: {}, bindings: {}, peers: {} }))
  const core = new PluribusCore(ctx, { deviceName: 'P', lan: false }, { warn() {} })
  await core.start()
  t.after(() => core.stop())
  assert.equal(core.deviceId, 'new-device')
})

test('legacy xdev-* signatures still verify (message + LAN hello), forgeries still rejected', async (t) => {
  const a = await mk(t, 'A'); const b = await mk(t, 'B')
  a.state.peers[b.deviceId] = { deviceId: b.deviceId, name: 'B', publicKey: b.card().publicKey, transport: 'relay' }
  b.state.peers[a.deviceId] = { deviceId: a.deviceId, name: 'A', publicKey: a.card().publicKey, transport: 'relay' }
  const room = a.createRoom({ title: 'compat', members: [b.deviceId] })
  // B signs a room message the old (xdev) way.
  const good = { id: 'legacy-1', seq: 2, roomId: room.id, sender: { deviceId: b.deviceId, name: 'B', kind: 'human' }, text: 'from before the rename', mentions: [], time: Date.now() }
  good.sig = cryptoSign(null, Buffer.from(PluribusCore.messageChallenges(good)[1]), b.state.deviceKey.privateKey).toString('base64')
  assert.equal(PluribusCore.messageChallenges(good)[1].startsWith('xdev-msg:'), true)
  assert.equal(a.verifyMessage(good), true, 'legacy signature accepted')
  await a.handleIncomingRoomMessage(room.id, good)
  assert.equal(a.roomMessages(room.id).some(m => m.id === 'legacy-1'), true)
  // Same challenge with tampered text fails.
  const tampered = { ...good, text: 'tampered' }
  assert.equal(a.verifyMessage(tampered), false, 'tampered legacy message rejected')
  // Legacy LAN hello signature is accepted too.
  const ts = Date.now()
  const legacySig = cryptoSign(null, Buffer.from(PluribusCore.lanHelloChallenges(b.deviceId, ts)[1]), b.state.deviceKey.privateKey).toString('base64')
  assert.deepEqual(a.acceptLanHello(b.deviceId, { ts, sig: legacySig, card: { name: 'B', publicKey: b.card().publicKey } }), { ok: true, reason: '' })
  // A random signature under neither challenge is rejected.
  assert.deepEqual(a.acceptLanHello(b.deviceId, { ts, sig: Buffer.from('nope').toString('base64') }), { ok: false, reason: 'bad-signature' })
})

// ---------------------------------------------------------------------------
// W2 迁移：DSH Device → hostname；dispatchPolicy confirm → auto；旧 state 无房间 → 默认房间
// ---------------------------------------------------------------------------

test("旧 state deviceName 'DSH Device' 启动时迁移为 os.hostname()（写回 state，重启后仍是 hostname）", async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'pluribus-name-migrate-'))
  process.env.DSH_HOME = home
  mkdirSync(path.join(home, 'storages', 'pluribus'), { recursive: true })
  writeFileSync(path.join(home, 'storages', 'pluribus', 'state.json'), JSON.stringify({
    deviceId: 'old-device', deviceName: 'DSH Device', rooms: {}, messages: {}, bindings: {}, peers: {},
  }))
  const core = new PluribusCore(ctx, { lan: false }, { warn() {} })
  t.after(() => core.stop())
  await core.start()
  assert.equal(core.deviceName, os.hostname())
  assert.equal(core.state.deviceName, os.hostname())
  await core.saveState()
  const saved = JSON.parse(readFileSync(path.join(home, 'storages', 'pluribus', 'state.json'), 'utf8'))
  assert.equal(saved.deviceName, os.hostname())
  // restart: the migrated name is kept (not re-migrated to the literal).
  const again = new PluribusCore(ctx, { lan: false }, { warn() {} })
  t.after(() => again.stop())
  await again.start()
  assert.equal(again.deviceName, os.hostname())
})

test("显式 config.deviceName 仍覆盖旧 'DSH Device' 迁移；用户自定义的名字不会被迁移覆盖", async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'pluribus-name-migrate2-'))
  process.env.DSH_HOME = home
  mkdirSync(path.join(home, 'storages', 'pluribus'), { recursive: true })
  writeFileSync(path.join(home, 'storages', 'pluribus', 'state.json'), JSON.stringify({
    deviceId: 'd1', deviceName: 'DSH Device', rooms: {}, messages: {}, bindings: {}, peers: {},
  }))
  const configured = new PluribusCore(ctx, { lan: false, deviceName: '自定义名' }, { warn() {} })
  t.after(() => configured.stop())
  await configured.start()
  assert.equal(configured.deviceName, '自定义名')
  const custom = new PluribusCore(ctx, { lan: false }, { warn() {} })
  t.after(() => custom.stop())
  await custom.start()
  assert.equal(custom.deviceName, '自定义名', 'existing custom state name is not overwritten by the default')
})

test("旧 state dispatchPolicy 'confirm' 迁移为 'auto'；显式 config 仍生效；旧 state 无房间 → 默认全局房间", async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'pluribus-policy-migrate-'))
  process.env.DSH_HOME = home
  mkdirSync(path.join(home, 'storages', 'pluribus'), { recursive: true })
  writeFileSync(path.join(home, 'storages', 'pluribus', 'state.json'), JSON.stringify({
    deviceId: 'd2', deviceName: 'P', rooms: {}, messages: {}, bindings: {}, peers: {},
    settings: { dispatchPolicy: 'confirm', passiveMerge: true, mergeLimit: 20 },
  }))
  const core = new PluribusCore(ctx, { lan: false }, { warn() {} })
  t.after(() => core.stop())
  await core.start()
  assert.equal(core.state.settings.dispatchPolicy, 'auto')
  // new settings keys get their defaults from DEFAULT_STATE
  assert.equal(core.state.settings.remoteCommandMode, 'silent')
  assert.equal(core.state.settings.syncAgentReplies, true)
  assert.deepEqual(core.state.settings.commandWhitelist, ['goal', 'plan'])
  // old state with no room gets the default global room lazily (ensureDefaultRoom).
  assert.equal(core.rooms().length, 0, 'start does not force an empty room onto existing installs')
  const rooms = [core.ensureDefaultRoom()]
  assert.equal(rooms.length, 1)
  assert.equal(rooms[0].title, '同乐者')
  assert.equal(rooms[0].default, true)
  assert.equal(core.rooms().length, 1)
  // explicit config wins over the migration
  const configured = new PluribusCore(ctx, { lan: false, dispatchPolicy: 'confirm' }, { warn() {} })
  t.after(() => configured.stop())
  await configured.start()
  assert.equal(configured.state.settings.dispatchPolicy, 'confirm')
})

test('新 state 默认 dispatchPolicy=auto、新设置键有默认值、groups/blocked/pendingInvites 字段存在', async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'pluribus-policy-default-'))
  process.env.DSH_HOME = home
  const core = new PluribusCore(ctx, { deviceName: 'D', lan: false }, { warn() {} })
  t.after(() => core.stop())
  await core.start()
  assert.equal(core.state.settings.dispatchPolicy, 'auto')
  assert.equal(core.state.settings.remoteCommandMode, 'silent')
  assert.equal(core.state.settings.syncAgentReplies, true)
  assert.deepEqual(core.state.settings.commandWhitelist, ['goal', 'plan'])
  assert.deepEqual(core.state.groups, {})
  assert.deepEqual(core.state.blocked, [])
  assert.deepEqual(core.state.pendingInvites, {})
  // fresh install: no room until join/pairing (ensureDefaultRoom creates it lazily)
  assert.equal(core.rooms().length, 0)
})

test('config 的 remoteCommandMode/syncAgentReplies/commandWhitelist 应用到 settings；setSettings 校验新键', async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'pluribus-policy-config-'))
  process.env.DSH_HOME = home
  const core = new PluribusCore(ctx, {
    deviceName: 'Cfg', lan: false, remoteCommandMode: 'logged', syncAgentReplies: false,
    commandWhitelist: ['Goal', 'plan', 'goal', 'bad name', 'ok_2'],
  }, { warn() {} })
  t.after(() => core.stop())
  await core.start()
  assert.equal(core.state.settings.remoteCommandMode, 'logged')
  assert.equal(core.state.settings.syncAgentReplies, false)
  assert.deepEqual(core.state.settings.commandWhitelist, ['goal', 'plan', 'ok_2'])
  // setSettings: valid values applied
  const s = core.setSettings({ remoteCommandMode: 'silent', syncAgentReplies: true, commandWhitelist: ['Goal', 'goal', 'X-Y'] })
  assert.equal(s.remoteCommandMode, 'silent')
  assert.equal(s.syncAgentReplies, true)
  assert.deepEqual(s.commandWhitelist, ['goal', 'x-y'])
  // invalid values ignored (old behavior for dispatchPolicy/passiveMerge/mergeLimit preserved)
  const s2 = core.setSettings({ remoteCommandMode: 'bogus', syncAgentReplies: 'yes', commandWhitelist: 'goal', dispatchPolicy: 'confirm', passiveMerge: false, mergeLimit: 7 })
  assert.equal(s2.remoteCommandMode, 'silent')
  assert.equal(s2.syncAgentReplies, true)
  assert.deepEqual(s2.commandWhitelist, ['goal', 'x-y'])
  assert.equal(s2.dispatchPolicy, 'confirm')
  assert.equal(s2.passiveMerge, false)
  assert.equal(s2.mergeLimit, 7)
  assert.equal(core.setSettings({ mergeLimit: 9999 }).mergeLimit, 200)
})
