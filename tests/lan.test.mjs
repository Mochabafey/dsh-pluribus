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

// ---------------------------------------------------------------------------
// Transport-level tests with stub cores (deterministic, no relay, ephemeral ports)
// ---------------------------------------------------------------------------
const { LanTransport } = await import('../src/host/lan.js')
const { setTimeout: sleep } = await import('node:timers/promises')

function stubCore(id, { accept = true } = {}) {
  const calls = { frames: [], states: [], welcomes: [], hellos: [] }
  const core = {
    deviceId: id,
    deviceName: `Name-${id}`,
    log: { warn() {} },
    card: () => ({ deviceId: id, name: `Name-${id}`, publicKey: `pk-${id}` }),
    lanHelloProof: () => ({ ts: Date.now(), sig: 'stub' }),
    acceptLanHello(peerId, msg) { calls.hellos.push({ peerId, msg }); return accept },
    acceptLanWelcome(peerId, card) { calls.welcomes.push({ peerId, card }) },
    onLanState(peerId, connected, card) { calls.states.push({ peerId, connected, card }) },
    async onPeerFrame(from, frame, via) { calls.frames.push({ from, frame, via }) },
  }
  return { core, calls }
}

async function waitUntil(fn, timeoutMs = 2000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await fn()) return true
    await sleep(10)
  }
  return false
}

async function listenTransport(core, extra = {}) {
  const transport = new LanTransport(core, { port: 0, host: '127.0.0.1', ...extra })
  const port = await transport.start()
  assert.ok(port > 0, 'transport should bind an ephemeral port')
  return { transport, port }
}

test('0.5 拨号方 expectDeviceId=null：welcome 后绑定真实 deviceId，双向 frame 都按真实 id 路由', async (t) => {
  const serverStub = stubCore('srv-real-id')
  const clientStub = stubCore('client-id')
  const { transport: server, port } = await listenTransport(serverStub.core)
  t.after(() => server.stop())
  const { transport: client } = await listenTransport(clientStub.core)
  t.after(() => client.stop())

  const promise = client.connect('127.0.0.1', port, null, '')
  assert.ok(promise && typeof promise.then === 'function', 'connect returns a Promise')
  assert.equal(await promise, true, 'connect resolves true after welcome')
  assert.equal(client.isConnected('srv-real-id'), true, 'dialer conn is bound to the welcome deviceId')
  assert.equal(client.isConnected(null), false)
  assert.equal(client.isConnected(''), false)
  assert.equal(server.isConnected('client-id'), true, 'server knows the dialer by its hello deviceId')
  assert.equal(clientStub.calls.welcomes.length, 1)
  assert.equal(clientStub.calls.welcomes[0].peerId, 'srv-real-id', 'acceptLanWelcome gets the real deviceId')
  assert.deepEqual(clientStub.calls.welcomes[0].card, serverStub.core.card())
  assert.equal(clientStub.calls.states.some(s => s.peerId === 'srv-real-id' && s.connected === true), true)

  // server → dialer: frame must arrive with the server's real deviceId as sender.
  assert.equal(server.send('client-id', { type: 'card', probe: 'to-dialer' }), true)
  assert.equal(await waitUntil(() => clientStub.calls.frames.length === 1), true, 'dialer received frame')
  assert.equal(clientStub.calls.frames[0].from, 'srv-real-id', 'frame routed with real deviceId, not null')
  assert.equal(clientStub.calls.frames[0].via, 'lan')
  assert.equal(clientStub.calls.frames[0].frame.probe, 'to-dialer')

  // dialer → server: the acceptor receives the dialer's frames.
  assert.equal(client.send('srv-real-id', { type: 'card', probe: 'to-server' }), true)
  assert.equal(await waitUntil(() => serverStub.calls.frames.length === 1), true, 'server received frame')
  assert.equal(serverStub.calls.frames[0].from, 'client-id')
  assert.equal(serverStub.calls.frames[0].frame.probe, 'to-server')
})

test('0.5 配对 hello 携带 pairCode；connect 返回 Promise<boolean>，失败为 false 且不挂起', async (t) => {
  const serverStub = stubCore('pair-srv')
  const clientStub = stubCore('pair-cli')
  const { transport: server, port } = await listenTransport(serverStub.core)
  t.after(() => server.stop())
  const { transport: client } = await listenTransport(clientStub.core)
  t.after(() => client.stop())

  assert.equal(await client.connect('127.0.0.1', port, null, '123456'), true)
  assert.equal(serverStub.calls.hellos.length, 1)
  assert.equal(serverStub.calls.hellos[0].msg.pairCode, '123456', 'pairCode is carried in lan.hello')
  assert.equal(typeof serverStub.calls.hellos[0].msg.sig, 'string')
  assert.equal(serverStub.calls.hellos[0].msg.protocol, 1)

  // wrong code → acceptor refuses → dialer resolves false.
  const strict = stubCore('strict-srv', { accept: false })
  const { transport: strictServer, port: strictPort } = await listenTransport(strict.core)
  t.after(() => strictServer.stop())
  const { transport: client2 } = await listenTransport(stubCore('cli2').core)
  t.after(() => client2.stop())
  const started = Date.now()
  assert.equal(await client2.connect('127.0.0.1', strictPort, null, '000000'), false, 'rejected hello → false')
  assert.ok(Date.now() - started < 3000, 'rejection resolves promptly, not at the 4s timeout')
  assert.equal(client2.isConnected('strict-srv'), false)

  // nothing listening → false (use a port that was just released).
  assert.equal(await client.connect('127.0.0.1', await freePort(), 'ghost'), false)
})

test('0.4 心跳：双方定时发 lan.ping 并回 lan.pong，活连接不会被误杀', async (t) => {
  const serverStub = stubCore('hb-srv')
  const clientStub = stubCore('hb-cli')
  const opts = { heartbeatIntervalMs: 40, heartbeatTimeoutMs: 400, connectTimeoutMs: 2000 }
  const { transport: server, port } = await listenTransport(serverStub.core, opts)
  t.after(() => server.stop())
  const { transport: client } = await listenTransport(clientStub.core, opts)
  t.after(() => client.stop())

  assert.equal(await client.connect('127.0.0.1', port, 'hb-srv'), true)

  // Spy on both directions of the heartbeat JSON.
  const sentByClient = []
  const sentByServer = []
  const clientConn = client.conns.get('hb-srv')
  const serverConn = server.conns.get('hb-cli')
  const origClientSend = clientConn.send.bind(clientConn)
  const origServerSend = serverConn.send.bind(serverConn)
  clientConn.send = (text) => { try { sentByClient.push(JSON.parse(text)) } catch {} return origClientSend(text) }
  serverConn.send = (text) => { try { sentByServer.push(JSON.parse(text)) } catch {} return origServerSend(text) }

  await sleep(260)
  assert.ok(sentByClient.some(m => m.type === 'lan.ping' && typeof m.time === 'number'), 'dialer sends lan.ping with time')
  assert.ok(sentByServer.some(m => m.type === 'lan.pong' && typeof m.time === 'number'), 'server replies lan.pong with time')
  assert.ok(sentByServer.some(m => m.type === 'lan.ping' && typeof m.time === 'number'), 'server also sends lan.ping')
  assert.ok(sentByClient.some(m => m.type === 'lan.pong' && typeof m.time === 'number'), 'dialer replies lan.pong')
  assert.equal(client.isConnected('hb-srv'), true, 'responsive peer stays connected past the timeout')
  assert.equal(server.isConnected('hb-cli'), true)
  assert.equal(clientStub.calls.states.some(s => s.connected === false), false, 'no false state while alive')
  assert.ok(clientConn.lastPong > 0 && Date.now() - clientConn.lastPong <= 400)
})

test('0.4 心跳超时：对端不回 pong → 关闭 conn、触发 onLanState(id,false)、可重拨', async (t) => {
  const serverStub = stubCore('dead-srv')
  const clientStub = stubCore('live-cli')
  const { transport: server, port } = await listenTransport(serverStub.core, { heartbeatIntervalMs: 30, heartbeatTimeoutMs: 150, connectTimeoutMs: 2000 })
  t.after(() => server.stop())
  const { transport: client } = await listenTransport(clientStub.core, { heartbeatIntervalMs: 30, heartbeatTimeoutMs: 150, connectTimeoutMs: 2000 })
  t.after(() => client.stop())

  assert.equal(await client.connect('127.0.0.1', port, 'dead-srv'), true)
  // Silence the acceptor's pong replies only (keep its ping going).
  const serverConn = server.conns.get('live-cli')
  const orig = serverConn.send.bind(serverConn)
  serverConn.send = (text) => {
    try { if (JSON.parse(text).type === 'lan.pong') return false } catch {}
    return orig(text)
  }

  assert.equal(await waitUntil(() => client.isConnected('dead-srv') === false, 3000), true, 'timed-out conn is dropped')
  assert.equal(await waitUntil(() => clientStub.calls.states.some(s => s.peerId === 'dead-srv' && s.connected === false), 1000), true, 'onLanState(false) fired')
  assert.equal(client.conns.has('dead-srv'), false, 'conn removed from map')
  assert.equal(client.send('dead-srv', { type: 'card' }), false, 'send after timeout returns false')

  // Re-dial works once the peer answers again (restore its send).
  serverConn.send = orig
  assert.equal(await client.connect('127.0.0.1', port, 'dead-srv'), true, 'reconnect after heartbeat timeout succeeds')
  assert.equal(client.isConnected('dead-srv'), true)
})

test('send：未连接 / 已断开 / 序列化失败都返回 false；stop 后返回 false', async (t) => {
  const serverStub = stubCore('send-srv')
  const clientStub = stubCore('send-cli')
  const { transport: server, port } = await listenTransport(serverStub.core)
  t.after(() => server.stop())
  const { transport: client } = await listenTransport(clientStub.core)
  t.after(() => client.stop())

  assert.equal(client.send('nobody', { type: 'card' }), false, 'unknown device')
  assert.equal(await client.connect('127.0.0.1', port, 'send-srv'), true)
  const cyclic = {}
  cyclic.self = cyclic
  assert.equal(client.send('send-srv', cyclic), false, 'unserializable frame → false, no throw')
  assert.equal(client.send('send-srv', { type: 'card' }), true)

  client.stop()
  assert.equal(client.send('send-srv', { type: 'card' }), false, 'after stop')
  assert.equal(client.isConnected('send-srv'), false)
})

test('stop 清理：heartbeat 定时器清空、conns/pending/dialing 清空、不再回调 onLanState(false)', async (t) => {
  const serverStub = stubCore('stop-srv')
  const clientStub = stubCore('stop-cli')
  const { transport: server, port } = await listenTransport(serverStub.core, { heartbeatIntervalMs: 50, heartbeatTimeoutMs: 1000 })
  t.after(() => server.stop())
  const { transport: client } = await listenTransport(clientStub.core, { heartbeatIntervalMs: 50, heartbeatTimeoutMs: 1000 })
  assert.equal(await client.connect('127.0.0.1', port, 'stop-srv'), true)
  assert.ok(client.heartbeatTimer, 'heartbeat timer exists while started')
  assert.equal(client.conns.size, 1)

  client.stop()
  assert.equal(client.started, false)
  assert.equal(client.heartbeatTimer, null, 'timer cleared in stop()')
  assert.equal(client.conns.size, 0)
  assert.equal(client.pending.size, 0)
  assert.equal(client.dialing.size, 0)
  assert.equal(client.send('stop-srv', { type: 'card' }), false)
  assert.equal(await client.connect('127.0.0.1', port, 'stop-srv'), false, 'connect after stop → false')
  await sleep(150)
  assert.equal(clientStub.calls.states.some(s => s.connected === false), false, 'stop() does not emit onLanState(false)')
  client.stop() // idempotent
})

test('重复 conn：新连接接管旧连接，旧连接关闭不会把新连接标成 false', async (t) => {
  const serverStub = stubCore('dup-srv')
  const firstStub = stubCore('dup-cli')
  const secondStub = stubCore('dup-cli')
  const { transport: server, port } = await listenTransport(serverStub.core)
  t.after(() => server.stop())
  const { transport: first } = await listenTransport(firstStub.core)
  t.after(() => first.stop())
  const { transport: second } = await listenTransport(secondStub.core)
  t.after(() => second.stop())

  assert.equal(await first.connect('127.0.0.1', port, 'dup-srv'), true)
  const oldConn = server.conns.get('dup-cli')
  assert.ok(oldConn)
  assert.equal(await second.connect('127.0.0.1', port, 'dup-srv'), true)
  const newConn = server.conns.get('dup-cli')
  assert.notEqual(newConn, oldConn, 'new conn replaced the old one')
  await sleep(80)
  assert.equal(oldConn.open, false, 'old conn closed on takeover')
  assert.equal(server.isConnected('dup-cli'), true, 'new conn still registered')
  const trues = serverStub.calls.states.filter(s => s.peerId === 'dup-cli' && s.connected === true).length
  assert.equal(trues, 2)
  assert.equal(serverStub.calls.states.some(s => s.peerId === 'dup-cli' && s.connected === false), false,
    'closing the replaced conn must not flip the peer to false')
  // Frames still go to the new connection.
  assert.equal(server.send('dup-cli', { type: 'card', probe: 'after-takeover' }), true)
  assert.equal(await waitUntil(() => secondStub.calls.frames.length === 1), true)
  assert.equal(firstStub.calls.frames.length, 0, 'old connection receives nothing')
})

test('0.5 真实 core：pairCode 拨号（expectDeviceId=null）成功后，双方可按真实 deviceId 收发 frame', async (t) => {
  const mk = async (name, port) => {
    process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), `pluribus-nullpair-${name}-`))
    const c = new PluribusCore({ get: () => undefined, effect: fn => fn(), on: () => () => {}, agents: { get: () => undefined }, sessions: { get: () => undefined }, logger: { warn() {} } }, { deviceName: name, lan: true, lanPort: port }, console)
    await c.start()
    return c
  }
  const a = await mk('NullPairA', await freePort())
  const b = await mk('NullPairB', await freePort())
  t.after(() => { a.stop(); b.stop() })
  const code = a.newLanPairCode()
  assert.equal(await b.lan.connect('127.0.0.1', a.lanPort, null, code), true, 'pairing dial resolves true')
  assert.equal(b.lan.isConnected(a.deviceId), true, 'dialer bound to acceptor deviceId after welcome')
  assert.equal(a.lan.isConnected(b.deviceId), true, 'acceptor sees dialer')
  assert.ok(b.state.peers[a.deviceId], 'dialer knows acceptor as a peer after welcome')
  assert.equal(b.state.peers[a.deviceId].name, 'NullPairA')

  // Acceptor → dialer frame must be routed with the real deviceId (old bug: id=null → dropped).
  assert.equal(a.lan.send(b.deviceId, { type: 'card', card: { ...a.card(), name: 'NullPairA-renamed' } }), true)
  assert.equal(await waitUntil(() => b.state.peers[a.deviceId]?.name === 'NullPairA-renamed'), true,
    'dialer routes inbound frames from the acceptor to its real deviceId')
  // Dialer → acceptor frame.
  assert.equal(b.lan.send(a.deviceId, { type: 'card', card: { ...b.card(), name: 'NullPairB-renamed' } }), true)
  assert.equal(await waitUntil(() => a.state.peers[b.deviceId]?.name === 'NullPairB-renamed'), true,
    'acceptor receives dialer frames')
})
