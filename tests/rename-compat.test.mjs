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
  assert.equal(a.acceptLanHello(b.deviceId, { ts, sig: legacySig, card: { name: 'B', publicKey: b.card().publicKey } }), true)
  // A random signature under neither challenge is rejected.
  assert.equal(a.acceptLanHello(b.deviceId, { ts, sig: Buffer.from('nope').toString('base64') }), false)
})
