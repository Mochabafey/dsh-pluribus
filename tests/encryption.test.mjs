/**
 * End-to-end payload encryption: frames between devices with known X25519 keys
 * are sealed (AES-256-GCM) and opened by the peer; card frames stay plaintext.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PluribusCore } from '../src/host/core.js'
import { FRAME } from '../src/shared/protocol.js'

async function mk(t, name) {
  process.env.DSH_HOME = mkdtempSync(path.join(os.tmpdir(), `pluribus-enc-${name}-`))
  const c = new PluribusCore({ get: () => undefined, effect: fn => fn(), on: () => () => {}, agents: { get: () => undefined }, sessions: { get: () => undefined }, logger: { warn() {} } }, { deviceName: name, lan: false }, console)
  await c.start()
  t.after(() => { c.stop(); try { rmSync(process.env.DSH_HOME, { recursive: true, force: true }) } catch {} })
  return c
}

test('sealFrame/openFrame roundtrip with X25519 keys; tampering fails', async (t) => {
  const a = await mk(t, 'A')
  const b = await mk(t, 'B')
  // A learns B's card (box key)
  a.state.peers[b.deviceId] = { deviceId: b.deviceId, name: 'B', boxPublicKey: b.boxPublicKeyPem(), publicKey: b.publicKeyPem() }
  b.state.peers[a.deviceId] = { deviceId: a.deviceId, name: 'A', boxPublicKey: a.boxPublicKeyPem(), publicKey: a.publicKeyPem() }
  const frame = { type: FRAME.roomMessage, roomId: 'r1', message: { id: 'm1', text: 'secret text' } }
  const sealed = a.sealFrame(b.deviceId, frame)
  assert.ok(sealed, 'sealed frame produced')
  assert.equal(sealed.type, FRAME.sealed)
  assert.equal(JSON.stringify(sealed).includes('secret text'), false, 'plaintext must not be visible in sealed payload')
  const opened = b.openFrame(a.deviceId, sealed)
  assert.deepEqual(opened, frame)
  // tamper the ciphertext → decryption fails (returns null)
  const bad = { ...sealed, ct: Buffer.from('tampered').toString('base64') }
  assert.equal(b.openFrame(a.deviceId, bad), null)
})

test('onPeerFrame accepts a sealed frame and decrypts it before dispatch', async (t) => {
  const a = await mk(t, 'A')
  const b = await mk(t, 'B')
  a.state.peers[b.deviceId] = { deviceId: b.deviceId, name: 'B', boxPublicKey: b.boxPublicKeyPem(), publicKey: b.publicKeyPem() }
  b.state.peers[a.deviceId] = { deviceId: a.deviceId, name: 'A', boxPublicKey: a.boxPublicKeyPem(), publicKey: a.publicKeyPem() }
  const room = b.createRoom({ title: 'Enc', members: [a.deviceId] })
  const message = { id: 'sealed-1', seq: 1, sender: { deviceId: a.deviceId, name: 'A', kind: 'human' }, text: 'over the wire', mentions: [], roomId: room.id, time: Date.now() }
  a.signMessage(message)
  const frame = { type: FRAME.roomMessage, roomId: room.id, message }
  const sealed = a.sealFrame(b.deviceId, frame)
  await b.onPeerFrame(a.deviceId, sealed, 'relay')
  assert.equal(b.roomMessages(room.id).some(m => m.text === 'over the wire'), true)
})

test('a sealed frame from a peer without a box key is dropped (cannot decrypt)', async (t) => {
  const a = await mk(t, 'A')
  const b = await mk(t, 'B')
  const sealed = { type: FRAME.sealed, v: 1, iv: 'AAAA', tag: 'AAAA', ct: 'AAAA' }
  await b.onPeerFrame(a.deviceId, sealed, 'relay')
  // nothing crashed; no peers were created implicitly
  assert.equal(b.state.peers[a.deviceId], undefined)
})
