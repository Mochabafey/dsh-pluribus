/**
 * LAN transport integration test: two PluribusCore instances behind one relay
 * should discover each other's LAN endpoints, connect directly, and keep
 * delivering frames when the relay is killed.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer as createNetServer } from 'node:net'
import { PluribusCore } from '../src/host/core.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const relayPath = path.join(here, '..', 'relay', 'server.js')

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createNetServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

async function waitFor(fn, timeoutMs = 12000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return true
    await new Promise(r => setTimeout(r, 100))
  }
  return false
}

function makeCore(name, port, relayPort) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `pluribus-lan-test-${name}-`))
  process.env.DSH_HOME = tmp
  return new PluribusCore({
    get: () => undefined,
    effect: (fn) => { fn(); return () => {} },
    on: () => () => {},
    agents: { get: () => undefined },
    sessions: { get: () => undefined },
    logger: { warn: (...a) => console.log('[warn]', ...a) },
  }, { deviceName: name, relayUrl: `ws://127.0.0.1:${relayPort}/pluribus`, lanPort: port }, console)
}

test('LAN direct path works and survives relay outage', async (t) => {
  const relayPort = await freePort()
  const base = await freePort()
  const relay = spawn(process.execPath, [relayPath], {
    env: { ...process.env, PLURIBUS_RELAY_PORT: String(relayPort) }, stdio: 'ignore',
  })
  t.after(() => { try { relay.kill() } catch { /* ignore */ } })
  await new Promise(r => setTimeout(r, 500))

  const a = makeCore('Mac-Test', base, relayPort)
  await a.start()
  const b = makeCore('Win-Test', base + 1, relayPort)
  await b.start()
  t.after(() => { a.stop(); b.stop() })

  assert.equal(await waitFor(() => a.lan?.isConnected(b.deviceId) && b.lan?.isConnected(a.deviceId)), true, 'LAN sockets should connect both ways')
  assert.equal(a.peers()[0].transport, 'lan')

  const room = a.createRoom({ title: 'LAN room', members: [b.deviceId] })
  await waitFor(() => b.room(room.id))
  a.sendMessage({ roomId: room.id, text: 'over lan' })
  assert.equal(await waitFor(() => b.roomMessages(room.id).length >= 1), true)
  assert.equal(b.roomMessages(room.id)[0].transport, 'lan')

  // Kill the relay: LAN delivery must still work.
  relay.kill()
  await waitFor(() => !a.relayReady && !b.relayReady, 8000)
  const before = b.roomMessages(room.id).length
  a.sendMessage({ roomId: room.id, text: 'still over lan' })
  assert.equal(await waitFor(() => b.roomMessages(room.id).length > before), true)
  assert.equal(b.roomMessages(room.id).slice(-1)[0].text, 'still over lan')
  assert.equal(a.peers()[0].transport, 'lan')
})

test('a LAN hello from an unknown device is refused', async () => {
  const c = makeCore('Solo-Test', await freePort(), 1)
  await c.start()
  try {
    assert.equal(c.acceptLanHello('stranger', { name: 'Mallory' }), false)
    assert.equal(c.state.peers.stranger, undefined)
  } finally {
    c.stop()
  }
})

test('LAN hello 需要签名：已知设备伪造 deviceId 无签名会被拒；真实设备签名可过', async (t) => {
  const { PluribusCore } = await import('../src/host/core.js')
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pluribus-lan-sig-'))
  process.env.DSH_HOME = tmp
  const ctx = { get: () => undefined, effect: fn => fn(), on: () => () => {}, agents: { get: () => undefined }, sessions: { get: () => undefined }, logger: { warn() {} } }
  const core = new PluribusCore(ctx, { deviceName: 'Owner', lan: false }, console)
  await core.start()
  const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'pluribus-lan-sig2-'))
  process.env.DSH_HOME = tmp2
  const peer = new PluribusCore(ctx, { deviceName: 'Peer', lan: false }, console)
  await peer.start()
  t.after(() => { core.stop(); peer.stop(); try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {} try { fs.rmSync(tmp2, { recursive: true, force: true }) } catch {} })
  const pub = peer.card().publicKey
  core.state.peers[peer.deviceId] = { deviceId: peer.deviceId, name: 'Peer', publicKey: pub, transport: 'relay' }
  // forged / missing proof rejected
  assert.equal(core.acceptLanHello(peer.deviceId, { ts: Date.now(), sig: 'forged', card: { name: 'Peer', publicKey: pub } }), false)
  assert.equal(core.acceptLanHello(peer.deviceId, { card: { name: 'Peer', publicKey: pub } }), false, 'no proof rejected')
  // real signature from the peer's own key accepted
  const proof = peer.lanHelloProof()
  assert.equal(core.acceptLanHello(peer.deviceId, { ...proof, card: { name: 'Peer', publicKey: pub } }), true)
  // an unknown device is still rejected outright
  assert.equal(core.acceptLanHello('stranger', { ...proof }), false)
})

test('room 消息签名：自己发的消息带 sig；有公钥的 peer 伪造/无签名被丢弃，真签名通过', async (t) => {
  const { PluribusCore } = await import('../src/host/core.js')
  const mk = async (name) => {
    process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), `pluribus-msgsig-${name}-`))
    const c = new PluribusCore({ get: () => undefined, effect: fn => fn(), on: () => () => {}, agents: { get: () => undefined }, sessions: { get: () => undefined }, logger: { warn() {} } }, { deviceName: name, lan: false }, console)
    await c.start()
    return c
  }
  const a = await mk('A'); const b = await mk('B')
  t.after(() => { a.stop(); b.stop() })
  // A knows B's public key (as it would after B's relay card).
  a.state.peers[b.deviceId] = { deviceId: b.deviceId, name: 'B', publicKey: b.card().publicKey, transport: 'relay' }
  const room = a.createRoom({ title: 'sig', members: [b.deviceId] })
  // own message is signed
  const own = a.sendMessage({ roomId: room.id, text: 'own' })
  assert.ok(own.sig, 'own message must carry a signature')
  // forged message from B's id (bad signature) is dropped
  await a.handleIncomingRoomMessage(room.id, {
    id: 'forged-1', seq: 2, sender: { deviceId: b.deviceId, name: 'B', kind: 'human' }, text: 'evil', mentions: [], sig: 'AAAA', time: Date.now(),
  })
  assert.equal(a.roomMessages(room.id).some(m => m.id === 'forged-1'), false)
  // unsigned message from B is dropped too
  await a.handleIncomingRoomMessage(room.id, {
    id: 'unsigned-1', seq: 3, sender: { deviceId: b.deviceId, name: 'B', kind: 'human' }, text: 'evil2', mentions: [], time: Date.now(),
  })
  assert.equal(a.roomMessages(room.id).some(m => m.id === 'unsigned-1'), false)
  // a correctly signed message from B is accepted
  const good = { id: 'good-1', seq: 4, sender: { deviceId: b.deviceId, name: 'B', kind: 'human' }, text: 'hello', mentions: [], time: Date.now(), roomId: room.id }
  b.signMessage(good)
  await a.handleIncomingRoomMessage(room.id, good)
  assert.equal(a.roomMessages(room.id).some(m => m.id === 'good-1'), true)
  // message from an unknown device (no key on file) is not rejected by signature check
  const noKey = { id: 'nokey-1', seq: 5, sender: { deviceId: 'stranger', name: 'S', kind: 'human' }, text: 'hi', mentions: [], time: Date.now() }
  await a.handleIncomingRoomMessage(room.id, noKey)
  assert.equal(a.roomMessages(room.id).some(m => m.id === 'nokey-1'), true)
})

test('LAN 配对码：生成后可用一次；错码被拒；用码 hello 可让未知设备加入', async (t) => {
  const { PluribusCore } = await import('../src/host/core.js')
  const mk = async (name) => {
    process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), `pluribus-pair-${name}-`))
    const c = new PluribusCore({ get: () => undefined, effect: fn => fn(), on: () => () => {}, agents: { get: () => undefined }, sessions: { get: () => undefined }, logger: { warn() {} } }, { deviceName: name, lan: false }, console)
    await c.start()
    return c
  }
  const a = await mk('A'); const b = await mk('B')
  t.after(() => { a.stop(); b.stop() })
  const code = a.newLanPairCode()
  assert.match(code, /^\d{6}$/)
  assert.equal(a.status().lanPairOpen, true)
  assert.equal(a.takeLanPairCode('000000'), false, 'wrong code rejected')
  assert.equal(a.takeLanPairCode(code), true, 'code accepted once')
  assert.equal(a.takeLanPairCode(code), false, 'code is single use')
  assert.equal(a.status().lanPairOpen, false)
  // unknown device can join with a fresh code
  const code2 = a.newLanPairCode()
  assert.equal(a.acceptLanHello(b.deviceId, { name: 'B', card: { name: 'B' }, pairCode: code2 }), true)
  assert.ok(a.state.peers[b.deviceId], 'peer known after pairing')
  // an unknown device with a wrong code is rejected
  assert.equal(a.acceptLanHello('stranger', { name: 'S', card: { name: 'S' }, pairCode: '111111' }), false)
})

test('LAN 配对码 10 分钟后过期（lanPairExpiresIn=0，takeLanPairCode 返回 false）', async (t) => {
  const { PluribusCore } = await import('../src/host/core.js')
  process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'pluribus-pair-exp-'))
  const c = new PluribusCore({ get: () => undefined, effect: fn => fn(), on: () => () => {}, agents: { get: () => undefined }, sessions: { get: () => undefined }, logger: { warn() {} } }, { deviceName: 'Exp', lan: false }, console)
  await c.start()
  t.after(() => c.stop())
  const code = c.newLanPairCode()
  assert.equal(c.status().lanPairOpen, true)
  assert.ok(c.status().lanPairExpiresIn > 0)
  c.state.lanPairCodeExpiresAt = Date.now() - 1000
  assert.equal(c.takeLanPairCode(code), false, 'expired code rejected')
  assert.equal(c.status().lanPairOpen, false)
  assert.equal(c.state.lanPairCode, '', 'expired code cleared')
})

test('配对后拨号方也认识对方：lan.welcome 带 card → 拨号方 peers 有对方（名字/公钥）', async (t) => {
  const { PluribusCore } = await import('../src/host/core.js')
  const free = await new Promise((resolve) => {
    import('node:net').then(({ createServer }) => {
      const srv = createServer(); srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)) })
    })
  })
  const mk = async (name, port) => {
    process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), `pluribus-pair2-${name}-`))
    const c = new PluribusCore({ get: () => undefined, effect: fn => fn(), on: () => () => {}, agents: { get: () => undefined }, sessions: { get: () => undefined }, logger: { warn() {} } }, { deviceName: name, lan: true, lanPort: port }, console)
    await c.start()
    return c
  }
  const a = await mk('Acceptor2', free)
  const b = await mk('Dialer2', free + 1)
  t.after(() => { a.stop(); b.stop() })
  const code = a.newLanPairCode()
  b.pairViaLan({ host: '127.0.0.1', port: a.lanPort, code })
  for (let i = 0; i < 60 && !(b.lan.isConnected(a.deviceId) && b.state.peers[a.deviceId]); i++) await new Promise(r => setTimeout(r, 100))
  assert.ok(b.lan.isConnected(a.deviceId), 'dialer connected')
  const peer = b.state.peers[a.deviceId]
  assert.ok(peer, 'dialer knows the acceptor as a peer after pairing')
  assert.equal(peer.name, 'Acceptor2')
  assert.ok(peer.publicKey, 'peer card carries publicKey')
})

test('配对码连续猜错 10 次后被作废（防暴力猜 6 位码）', async (t) => {
  const { PluribusCore } = await import('../src/host/core.js')
  process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'pluribus-pair-bf-'))
  const c = new PluribusCore({ get: () => undefined, effect: fn => fn(), on: () => () => {}, agents: { get: () => undefined }, sessions: { get: () => undefined }, logger: { warn() {} } }, { deviceName: 'BF', lan: false }, console)
  await c.start()
  t.after(() => c.stop())
  const code = c.newLanPairCode()
  for (let i = 0; i < 9; i++) assert.equal(c.takeLanPairCode('000000'), false)
  assert.equal(c.state.lanPairCode, code, 'code still valid before the 10th wrong guess')
  assert.equal(c.takeLanPairCode('000000'), false)
  assert.equal(c.state.lanPairCode, '', 'code burned after 10 wrong guesses')
  assert.equal(c.takeLanPairCode(code), false, 'correct code no longer works after burn')
})

test('LAN hello 的 card 不能替换已信任的公钥（防密钥替换攻击）', async (t) => {
  const { PluribusCore } = await import('../src/host/core.js')
  const mk = async (name) => {
    process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), `pluribus-keysub-${name}-`))
    const c = new PluribusCore({ get: () => undefined, effect: fn => fn(), on: () => () => {}, agents: { get: () => undefined }, sessions: { get: () => undefined }, logger: { warn() {} } }, { deviceName: name, lan: false }, console)
    await c.start(); return c
  }
  const a = await mk('A'); const b = await mk('B'); const evil = await mk('Evil')
  t.after(() => { a.stop(); b.stop(); evil.stop() })
  a.state.peers[b.deviceId] = { deviceId: b.deviceId, name: 'B', publicKey: b.card().publicKey, transport: 'relay' }
  const proof = b.lanHelloProof()
  // B's hello tries to substitute evil's public key in its card
  const ok = a.acceptLanHello(b.deviceId, { ...proof, card: { name: 'B', publicKey: evil.card().publicKey } })
  assert.equal(ok, true, 'signature by the known key still verifies')
  assert.equal(a.state.peers[b.deviceId].publicKey, b.card().publicKey, 'trusted public key must not be replaced by the card')
})

test('onLanState：一条 LAN 连接关闭但仍有活的 LAN 连接时，transport 保持 lan（防双向拨号竞态）', async (t) => {
  const { PluribusCore } = await import('../src/host/core.js')
  process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'pluribus-lanstate-'))
  const c = new PluribusCore({ get: () => undefined, effect: fn => fn(), on: () => () => {}, agents: { get: () => undefined }, sessions: { get: () => undefined }, logger: { warn() {} } }, { deviceName: 'LS', lan: false }, console)
  await c.start()
  t.after(() => c.stop())
  c.state.peers['p1'] = { deviceId: 'p1', name: 'P1', transport: 'lan', lan: true }
  c.lan = { isConnected: (id) => id === 'p1' }
  c.onLanState('p1', false)
  assert.equal(c.state.peers.p1.transport, 'lan', 'live socket keeps LAN transport')
  c.lan = { isConnected: () => false }
  c.relayReady = true
  c.onLanState('p1', false)
  assert.equal(c.state.peers.p1.transport, 'relay', 'no live socket → relay fallback')
})
