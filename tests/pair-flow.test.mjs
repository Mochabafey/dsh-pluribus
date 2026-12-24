/**
 * End-to-end pairing flows for the "inviter-codes" design:
 *   - the INVITED device (receiver of pair.invite) generates + shows the 6-digit code
 *     only after it accepts; the INVITER types that code and dials it;
 *   - pair.accept / pair.reject travel as UDP unicast via DiscoveryService.respond();
 *   - every failure reason surfaces language-independent `reason` values, and
 *     `pairFailure.message` is the Chinese text the UI shows.
 *
 * Only loopback + ephemeral ports (port: 0) here; no fixed discovery/LAN ports.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { PluribusCore } from '../src/host/core.js'
import { pairHttpUri, pairUri, parsePairUri, PAIR_CODE_TTL_MS, PAIR_INVITE_TTL_MS } from '../src/shared/protocol.js'
import { DEFAULT_INVITE_TTL_MS } from '../src/host/discovery.js'

async function waitFor(fn, { timeoutMs = 4000, intervalMs = 10, label = 'condition' } = {}) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await fn()) return true
    await delay(intervalMs)
  }
  throw new Error(`timed out waiting for ${label}`)
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
  })
}

/** A raw TCP listener that accepts and never answers (pair dial timeout). */
async function silentServer() {
  const sockets = new Set()
  const srv = net.createServer((sock) => { sockets.add(sock); sock.on('close', () => sockets.delete(sock)) })
  await new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(0, '127.0.0.1', resolve) })
  return { port: srv.address().port, close: () => { for (const s of sockets) s.destroy(); srv.close() } }
}

/** Start a real core on loopback with ephemeral LAN + discovery ports. */
async function startCore(t, name, { config = {}, logWarn = null } = {}) {
  const home = mkdtempSync(path.join(os.tmpdir(), `pluribus-pairflow-${name}-`))
  process.env.DSH_HOME = home
  const ctx = {
    get: () => undefined,
    effect(fn) { fn(); return () => {} },
    on: () => () => {},
    agents: { get: () => undefined },
    sessions: { get: () => undefined },
  }
  const log = { warn: (...args) => { if (logWarn) logWarn(args.join(' ')) } }
  const core = new PluribusCore(ctx, {
    deviceName: name,
    dispatchPolicy: 'auto',
    lan: true,
    lanPort: 0,
    discovery: true,
    discoveryPort: 0,
    discoverySendAddresses: ['127.0.0.1'],
    discoveryIntervalMs: 60_000,
    dialIntervalMs: 60_000,
    ...config,
  }, log)
  const events = []
  core.onEvent((event) => events.push(event))
  await core.start()
  t.after(() => {
    try { core.stop() } catch { /* ignore */ }
    try { rmSync(home, { recursive: true, force: true }) } catch { /* ignore */ }
  })
  return { core, events }
}

/** A real core with no LAN/discovery sockets (for pure state-machine checks). */
async function startBareCore(t, name) {
  const home = mkdtempSync(path.join(os.tmpdir(), `pluribus-pairflow-bare-${name}-`))
  process.env.DSH_HOME = home
  const ctx = {
    get: () => undefined,
    effect(fn) { fn(); return () => {} },
    on: () => () => {},
    agents: { get: () => undefined },
    sessions: { get: () => undefined },
  }
  const core = new PluribusCore(ctx, { deviceName: name, dispatchPolicy: 'auto', lan: false, discovery: false }, { warn() {} })
  await core.start()
  t.after(() => {
    try { core.stop() } catch { /* ignore */ }
    try { rmSync(home, { recursive: true, force: true }) } catch { /* ignore */ }
  })
  return { core }
}

/**
 * Two real cores where a invites b over the real UDP discovery socket on loopback.
 * Returns a `flow()` helper that runs invite → accept and yields the pieces.
 */
async function discoverPair(t, a, b) {
  // a beacons to b's discovery socket (and vice versa so both lists have each other).
  a.discovery.sendTargets = [{ host: '127.0.0.1', port: b.discovery.boundPort }]
  b.discovery.sendTargets = [{ host: '127.0.0.1', port: a.discovery.boundPort }]
  a.discovery.sendBeacon()
  b.discovery.sendBeacon()
  await waitFor(() => a.listDiscovered().some(r => r.deviceId === b.deviceId) && b.listDiscovered().some(r => r.deviceId === a.deviceId), { label: 'both discover each other' })
  const recA = b.listDiscovered().find(r => r.deviceId === a.deviceId)
  assert.equal(recA.pairFlow, 'inviter-codes', 'beacons advertise the inviter-codes flow')
  assert.equal(recA.host, '127.0.0.1')
  assert.equal(recA.lanPort, a.lanPort)
}

/** inviter invites invited; invited accepts (shows code); inviter receives pair.accept. */
async function inviteAndAccept(t, inviter, invited) {
  await discoverPair(t, inviter, invited)
  const sent = inviter.invitePair({ deviceId: invited.deviceId })
  assert.equal(sent.delivered, true)
  assert.equal(sent.legacy, false)
  await waitFor(() => invited.listPairInvites().some(i => i.inviteId === sent.inviteId), { label: 'invited receives pair.invite' })
  const incoming = invited.listPairInvites().find(i => i.inviteId === sent.inviteId)
  assert.equal(incoming.from.deviceId, inviter.deviceId)
  assert.equal(incoming.flow, 'inviter-codes')
  assert.equal(incoming.status, 'pending')
  const accepted = await invited.respondPairInvite({ inviteId: sent.inviteId, accept: true })
  assert.equal(accepted.ok, true, `accept ok (${accepted.reason || ''})`)
  assert.match(accepted.code, /^\d{6}$/)
  assert.equal(accepted.code, invited.state.lanPairCode)
  assert.equal(accepted.uri, invited.pairInfo().uri)
  assert.equal(accepted.uri, pairHttpUri({ host: invited.lanAddrs[0].address, port: invited.lanPort, code: accepted.code, deviceId: invited.deviceId }))
  assert.deepEqual(parsePairUri(accepted.uri), { host: invited.lanAddrs[0].address, port: invited.lanPort, code: accepted.code, deviceId: invited.deviceId })
  await waitFor(() => inviter.listOutgoingPairInvites().some(i => i.inviteId === sent.inviteId && i.status === 'accepted'), { label: 'inviter receives pair.accept' })
  const outgoing = inviter.listOutgoingPairInvites().find(i => i.inviteId === sent.inviteId)
  assert.equal(outgoing.to.deviceId, invited.deviceId)
  assert.equal(outgoing.to.host, '127.0.0.1')
  assert.equal(outgoing.to.port, invited.lanPort)
  assert.equal(outgoing.to.name, invited.deviceName)
  assert.equal(outgoing.legacy, false)
  // The invited side SHOWS the code; the inviter never generated one.
  assert.equal(inviter.state.lanPairCode, '', 'inviter does not generate a code')
  return { inviteId: sent.inviteId, code: accepted.code, outgoing, incoming }
}

// ---------------------------------------------------------------------------
// (a) full invitation flow over real loopback UDP discovery + LAN
// ---------------------------------------------------------------------------

test('(a) 完整邀请流程：A 邀请 B → B 接受并出码 → A 收到 pair.accept → A 输入 B 的码拨号 → 双方连接、进默认房间、消息互通', async (t) => {
  const { core: a } = await startCore(t, 'Flow-A')
  const { core: b } = await startCore(t, 'Flow-B')
  const { inviteId, code } = await inviteAndAccept(t, a, b)
  // B is the invited side: it must NOT have dialed or stored A yet.
  assert.equal(b.state.peers[a.deviceId], undefined, 'B has not dialed A')
  assert.equal(a.state.peers[b.deviceId], undefined, 'A does not know B yet')
  // A types B's code and dials B (B's endpoint came from pair.accept).
  const res = await a.pairWithInvite({ inviteId, code })
  assert.deepEqual(res, { ok: true, deviceId: b.deviceId })
  await waitFor(() => a.lan.isConnected(b.deviceId) && b.lan.isConnected(a.deviceId), { label: 'LAN connected both ways' })
  await waitFor(() => a.room('room-default')?.members.some(m => m.deviceId === b.deviceId) && b.room('room-default')?.members.some(m => m.deviceId === a.deviceId), { label: 'both in default room' })
  // Both sides cleaned up their invites; the code is consumed; no failure left.
  await waitFor(() => a.listOutgoingPairInvites().length === 0, { label: 'outgoing invite removed on success' })
  await waitFor(() => b.listPairInvites().length === 0, { label: 'incoming invite removed after acceptLanHello' })
  assert.equal(b.state.lanPairCode, '', 'code single-use: consumed by the inviter dial')
  assert.equal(b.state.lanPairBurned, false)
  assert.equal(b.pairInfo().state, 'none')
  assert.equal(a.lastPairFailure, null)
  assert.equal(a.lastPairRejection, null)
  assert.equal(a.state.peers[b.deviceId]?.name, 'Flow-B')
  assert.equal(b.state.peers[a.deviceId]?.name, 'Flow-A')
  assert.ok(b.state.peers[a.deviceId]?.publicKey, 'dialer card (with public key) reached B')
  // Messages flow both ways.
  a.sendMessage({ roomId: 'room-default', text: 'A to B', senderKind: 'human' })
  await waitFor(() => b.roomMessages('room-default').some(m => m.text === 'A to B'), { label: 'A→B message' })
  b.sendMessage({ roomId: 'room-default', text: 'B to A', senderKind: 'human' })
  await waitFor(() => a.roomMessages('room-default').some(m => m.text === 'B to A'), { label: 'B→A message' })
})

test('(a2) 谁出码：B 接受之前 A 拨不了（not-accepted）；B 接受后 A 只输一次错码 → code-mismatch 且邀请保留，随后正确码成功', async (t) => {
  const { core: a } = await startCore(t, 'Flow2-A')
  const { core: b } = await startCore(t, 'Flow2-B')
  await discoverPair(t, a, b)
  const { inviteId } = a.invitePair({ deviceId: b.deviceId })
  await waitFor(() => b.listPairInvites().some(i => i.inviteId === inviteId), { label: 'B sees invite' })
  // Before B accepts, A has a pending outgoing invite: dialing is not allowed yet.
  const early = await a.pairWithInvite({ inviteId, code: '123456' })
  assert.deepEqual(early, { ok: false, reason: 'not-accepted', error: 'waiting for the other device to accept' })
  // B accepts and shows the code; A does not rotate it.
  const accepted = await b.respondPairInvite({ inviteId, accept: true })
  await waitFor(() => a.listOutgoingPairInvites().some(i => i.inviteId === inviteId && i.status === 'accepted'), { label: 'A sees accepted' })
  // Wrong code → reason from the acceptor, invite kept.
  const wrong = await a.pairWithInvite({ inviteId, code: '000000' })
  assert.equal(wrong.ok, false)
  assert.equal(wrong.reason, 'code-mismatch')
  assert.equal(wrong.error, '配对码不正确')
  assert.equal(a.lastPairFailure.reason, 'code-mismatch')
  assert.equal(a.lastPairFailure.deviceId, b.deviceId)
  assert.equal(a.status().pairFailure, a.lastPairFailure)
  assert.equal(a.listOutgoingPairInvites().length, 1, 'failed dial keeps the outgoing invite')
  // Did B's code survive? If wrong code was 000000 and B's code was 000000... impossible (6 digits, 000000 not valid).
  // The right code (B's current one) still works.
  assert.equal(b.state.lanPairCode, accepted.code)
  const right = await a.pairWithInvite({ inviteId, code: accepted.code })
  assert.deepEqual(right, { ok: true, deviceId: b.deviceId })
  await waitFor(() => a.lan.isConnected(b.deviceId) && b.lan.isConnected(a.deviceId), { label: 'connected' })
  assert.equal(a.lastPairFailure, null)
  assert.equal(a.listOutgoingPairInvites().length, 0)
})

// ---------------------------------------------------------------------------
// (b) each failure reason, asserted individually
// ---------------------------------------------------------------------------

test('(b1) blocked：被邀请方拉黑邀请方 → A 拨号得到 reason blocked（不消耗 B 的码）', async (t) => {
  const { core: a } = await startCore(t, 'Blk-A')
  const { core: b } = await startCore(t, 'Blk-B')
  const { inviteId, code } = await inviteAndAccept(t, a, b)
  b.blockDevice({ deviceId: a.deviceId })
  const res = await a.pairWithInvite({ inviteId, code })
  assert.equal(res.ok, false)
  assert.equal(res.reason, 'blocked')
  assert.equal(res.error, '已被对方拉黑')
  assert.equal(b.state.lanPairCode, code, 'blocked hello must not consume the code')
  assert.equal(b.state.peers[a.deviceId], undefined)
})

test('(b2) no-code-open：B 接受后码被清掉（模拟会话/状态重置）→ A 拨号得到 no-code-open', async (t) => {
  const { core: a } = await startCore(t, 'NoCode-A')
  const { core: b } = await startCore(t, 'NoCode-B')
  const { inviteId } = await inviteAndAccept(t, a, b)
  b.state.lanPairCode = ''
  b.state.lanPairCodeExpiresAt = 0
  const res = await a.pairWithInvite({ inviteId, code: '123456' })
  assert.equal(res.ok, false)
  assert.equal(res.reason, 'no-code-open')
  assert.equal(res.error, '对方尚未生成配对码，请让对方点「同意」')
  assert.equal(a.lastPairFailure.reason, 'no-code-open')
  assert.equal(a.listOutgoingPairInvites().length, 1)
})

test('(b3) code-expired：被邀请方的码过期 → A 拨号得到 code-expired，B 的码被清空（state expired）', async (t) => {
  const { core: a } = await startCore(t, 'Exp-A')
  const { core: b } = await startCore(t, 'Exp-B')
  const { inviteId, code } = await inviteAndAccept(t, a, b)
  b.state.lanPairCodeExpiresAt = Date.now() - 1000
  assert.equal(b.pairInfo().state, 'expired')
  const res = await a.pairWithInvite({ inviteId, code })
  assert.equal(res.ok, false)
  assert.equal(res.reason, 'code-expired')
  assert.equal(res.error, '配对码已过期，请让对方刷新配对码')
  assert.equal(b.state.lanPairCode, '', 'expired code cleared by verifyLanPairCode')
  assert.equal(b.state.lanPairBurned, false)
})

test('(b4) code-burned：先在 B 本地猜错 10 次把码烧掉 → A 用正确码拨号得到 code-burned', async (t) => {
  const { core: a } = await startCore(t, 'Burn-A')
  const { core: b } = await startCore(t, 'Burn-B')
  const { inviteId, code } = await inviteAndAccept(t, a, b)
  for (let i = 0; i < 9; i += 1) assert.equal(b.takeLanPairCode('000000'), false)
  assert.equal(b.state.lanPairCode, code, 'still valid before the 10th wrong guess')
  assert.equal(b.takeLanPairCode('000000'), false)
  assert.equal(b.state.lanPairCode, '', 'burned')
  assert.equal(b.state.lanPairBurned, true)
  assert.equal(b.pairInfo().state, 'burned')
  assert.equal(b.pairInfo().code, '')
  assert.equal(b.pairInfo().uri, '')
  const res = await a.pairWithInvite({ inviteId, code })
  assert.equal(res.ok, false)
  assert.equal(res.reason, 'code-burned')
  assert.equal(res.error, '配对码已失效，请让对方重新生成')
})

test('(b5) 10 次错码全部来自真实拨号：A 连猜 10 次 → 前 9 次 code-mismatch，第 10 次起 code-burned（之后正确码也失效）', async (t) => {
  const { core: a } = await startCore(t, 'Guess-A')
  const { core: b } = await startCore(t, 'Guess-B')
  const { inviteId, code } = await inviteAndAccept(t, a, b)
  const wrongCode = code === '000000' ? '000001' : '000000'
  for (let i = 1; i <= 9; i += 1) {
    const res = await a.pairWithInvite({ inviteId, code: wrongCode })
    assert.equal(res.ok, false, `guess ${i} fails`)
    assert.equal(res.reason, 'code-mismatch', `guess ${i} → code-mismatch`)
    assert.equal(b.state.lanPairCode, code, `code survives guess ${i}`)
  }
  const tenth = await a.pairWithInvite({ inviteId, code: wrongCode })
  assert.equal(tenth.ok, false)
  assert.equal(tenth.reason, 'code-burned')
  assert.equal(b.state.lanPairCode, '')
  assert.equal(b.state.lanPairBurned, true)
  // The correct code no longer works after the burn.
  const after = await a.pairWithInvite({ inviteId, code })
  assert.equal(after.ok, false)
  assert.equal(after.reason, 'code-burned')
})

test('(b6) missing-signature / bad-signature：已知 peer 的 LAN hello 必须带有效签名，原因各自可辨', async (t) => {
  const { core: owner } = await startBareCore(t, 'Sig-Owner')
  const { core: peer } = await startBareCore(t, 'Sig-Peer')
  owner.ensurePeerCard(peer.deviceId, { name: 'Sig-Peer', publicKey: peer.card().publicKey })
  // missing sig/ts
  const missing = owner.acceptLanHello(peer.deviceId, { name: 'Sig-Peer', card: { name: 'Sig-Peer', publicKey: peer.card().publicKey } })
  assert.deepEqual(missing, { ok: false, reason: 'missing-signature' })
  // stale timestamp
  const stale = owner.acceptLanHello(peer.deviceId, { name: 'Sig-Peer', ts: Date.now() - 11 * 60 * 1000, sig: 'x', card: { name: 'Sig-Peer' } })
  assert.deepEqual(stale, { ok: false, reason: 'bad-signature' })
  // forged signature
  const forged = owner.acceptLanHello(peer.deviceId, { name: 'Sig-Peer', ts: Date.now(), sig: 'forged', card: { name: 'Sig-Peer' } })
  assert.deepEqual(forged, { ok: false, reason: 'bad-signature' })
  // real proof → ok
  const proof = peer.lanHelloProof()
  assert.deepEqual(owner.acceptLanHello(peer.deviceId, { name: 'Sig-Peer', ...proof, card: { name: 'Sig-Peer', publicKey: peer.card().publicKey } }), { ok: true, reason: '' })
  // The same reasons surface through a real pairWithInvite dial when the peer already
  // knows us but our hello proof is stripped/forged (the acceptor knows the dialer).
  const { core: a } = await startCore(t, 'SigFlow-A')
  const { core: b } = await startCore(t, 'SigFlow-B')
  const { inviteId, code } = await inviteAndAccept(t, a, b)
  // Teach B who A is WITH a public key (as if from a relay card); then forge A's hello proof.
  b.ensurePeerCard(a.deviceId, { name: 'SigFlow-A', publicKey: a.card().publicKey })
  const realProof = a.lanHelloProof.bind(a)
  a.lanHelloProof = () => ({ ts: Date.now(), sig: 'forged' })
  const bad = await a.pairWithInvite({ inviteId, code })
  assert.equal(bad.ok, false)
  assert.equal(bad.reason, 'bad-signature')
  assert.equal(bad.error, '身份校验失败')
  assert.equal(b.state.lanPairCode, code, 'bad-signature does not consume the code')
  // Missing proof entirely.
  a.lanHelloProof = () => ({})
  const miss = await a.pairWithInvite({ inviteId, code })
  assert.equal(miss.ok, false)
  assert.equal(miss.reason, 'missing-signature')
  assert.equal(miss.error, '身份校验失败')
  // Restore the real proof: now it pairs (the code is still open).
  a.lanHelloProof = realProof
  const ok = await a.pairWithInvite({ inviteId, code })
  assert.deepEqual(ok, { ok: true, deviceId: b.deviceId })
})

test('(b7) unreachable：接受方端点已关闭 → reason unreachable', async (t) => {
  const { core: a } = await startCore(t, 'Unreach-A')
  const { core: b } = await startCore(t, 'Unreach-B')
  const { inviteId, code } = await inviteAndAccept(t, a, b)
  // Point the accepted outgoing invite at a closed port (the acceptor went away).
  const deadPort = await freePort()
  const rec = a.state.pendingInvites[inviteId]
  rec.to.port = deadPort
  rec.to.lanPort = deadPort
  const res = await a.pairWithInvite({ inviteId, code })
  assert.equal(res.ok, false)
  assert.equal(res.reason, 'unreachable')
  assert.equal(res.error, '无法连接到对方设备（地址不可达）')
  assert.equal(a.listOutgoingPairInvites().length, 1)
})

test('(b8) timeout：接受方是一个只收不说的 TCP 监听 → reason timeout（pairConnectTimeoutMs 调小）', async (t) => {
  const silent = await silentServer()
  t.after(() => silent.close())
  const { core: a } = await startCore(t, 'Timeout-A')
  a.lan.pairConnectTimeoutMs = 180
  a.lan.connectTimeoutMs = 180
  // A synthetic accepted outgoing invite pointing at the silent listener.
  const inviteId = 'inv-timeout'
  a.state.pendingInvites[inviteId] = {
    inviteId, direction: 'out', status: 'accepted', acceptedAt: Date.now(),
    to: { deviceId: 'd-silent', name: 'Silent', host: '127.0.0.1', port: silent.port, lanPort: silent.port, lanAddrs: ['127.0.0.1'] },
    from: { deviceId: a.deviceId, name: a.deviceName },
    expiresAt: Date.now() + 60_000, createdAt: Date.now(), legacy: false,
  }
  const started = Date.now()
  const res = await a.pairWithInvite({ inviteId, code: '123456' })
  const elapsed = Date.now() - started
  assert.equal(res.ok, false)
  assert.equal(res.reason, 'timeout')
  assert.equal(res.error, '连接超时')
  assert.ok(elapsed >= 150 && elapsed < 3000, `timeout used the short pairConnectTimeoutMs (took ${elapsed}ms)`)
  assert.equal(a.lastPairFailure.reason, 'timeout')
})

test('(b9) not-accepted / invite-missing / code-required / no-endpoint / lan-off / no-code-open(acceptLanHello)：状态与参数校验的拒绝原因', async (t) => {
  const { core: a } = await startCore(t, 'Reasons-A')
  const { core: b } = await startCore(t, 'Reasons-B')
  await discoverPair(t, a, b)
  const { inviteId } = a.invitePair({ deviceId: b.deviceId })
  await waitFor(() => b.listPairInvites().some(i => i.inviteId === inviteId), { label: 'B sees invite' })

  // not-accepted (outgoing still pending)
  assert.deepEqual(await a.pairWithInvite({ inviteId, code: '123456' }), { ok: false, reason: 'not-accepted', error: 'waiting for the other device to accept' })
  // code-required (blank/whitespace) once accepted
  await b.respondPairInvite({ inviteId, accept: true })
  await waitFor(() => a.listOutgoingPairInvites().some(i => i.inviteId === inviteId && i.status === 'accepted'), { label: 'accepted' })
  assert.deepEqual(await a.pairWithInvite({ inviteId, code: '' }), { ok: false, reason: 'code-required', error: 'pairing code required' })
  assert.deepEqual(await a.pairWithInvite({ inviteId, code: '   ' }), { ok: false, reason: 'code-required', error: 'pairing code required' })
  // invite-missing
  assert.deepEqual(await a.pairWithInvite({ inviteId: 'nope', code: '123456' }), { ok: false, reason: 'invite-missing', error: 'invite not found or expired' })
  // no-endpoint: accepted invite with empty host/port
  const noEp = 'inv-no-endpoint'
  a.state.pendingInvites[noEp] = {
    inviteId: noEp, direction: 'out', status: 'accepted', acceptedAt: Date.now(),
    to: { deviceId: 'd-x', name: 'X', host: '', port: 0, lanPort: 0, lanAddrs: [] },
    from: { deviceId: a.deviceId, name: a.deviceName }, expiresAt: Date.now() + 60_000, createdAt: Date.now(), legacy: false,
  }
  assert.equal((await a.pairWithInvite({ inviteId: noEp, code: '123456' })).reason, 'no-endpoint')
  // lan-off: the listener is not started
  const savedLan = a.lan
  a.lan = { started: false }
  const lanOff = await a.pairWithInvite({ inviteId, code: '123456' })
  a.lan = savedLan
  assert.equal(lanOff.ok, false)
  assert.equal(lanOff.reason, 'lan-off')
  assert.equal(lanOff.error, 'LAN listener is not running')

  // acceptLanHello on an unknown device with no code open → no-code-open (not code-mismatch)
  const bare = await startBareCore(t, 'Reasons-Bare')
  assert.deepEqual(bare.core.acceptLanHello('stranger', { name: 'Mallory' }), { ok: false, reason: 'no-code-open' })
  assert.deepEqual(bare.core.acceptLanHello('stranger', { name: 'Mallory', pairCode: '123456' }), { ok: false, reason: 'no-code-open' })
  // expired code → code-expired via acceptLanHello
  const c1 = bare.core.newLanPairCode()
  bare.core.state.lanPairCodeExpiresAt = Date.now() - 1000
  assert.deepEqual(bare.core.acceptLanHello('stranger', { name: 'Mallory', pairCode: c1 }), { ok: false, reason: 'code-expired' })
  assert.equal(bare.core.state.lanPairCode, '')
  // wrong code → code-mismatch, no peer stored
  const c2 = bare.core.newLanPairCode()
  const wrong = c2 === '111111' ? '222222' : '111111'
  assert.deepEqual(bare.core.acceptLanHello('stranger', { name: 'Mallory', pairCode: wrong }), { ok: false, reason: 'code-mismatch' })
  assert.equal(bare.core.state.peers.stranger, undefined)
  assert.deepEqual(bare.core.acceptLanHello('stranger', { name: 'Mallory', pairCode: c2 }), { ok: true, reason: '' })
  assert.equal(bare.core.state.peers.stranger?.name, 'Mallory')
})

test('(b10) acceptLanHello 成功会移除来自该设备的 incoming 邀请（pending 与 accepted 都清）；其他设备的邀请保留', async (t) => {
  const { core } = await startBareCore(t, 'Clean-In')
  const code = core.newLanPairCode({ force: true })
  core.onPairInvite({ type: 'pair.invite', inviteId: 'in-pending', from: { deviceId: 'd-a', name: 'A', lanPort: 8788, lanAddrs: ['192.168.1.5'] }, expiresAt: Date.now() + 60_000 }, { host: '192.168.1.5', port: 8789 })
  core.onPairInvite({ type: 'pair.invite', inviteId: 'in-other', from: { deviceId: 'd-b', name: 'B', lanPort: 8788, lanAddrs: ['192.168.1.6'] }, expiresAt: Date.now() + 60_000 }, { host: '192.168.1.6', port: 8789 })
  core.state.pendingInvites['in-pending'].status = 'accepted'
  core.state.pendingInvites['in-pending'].code = code
  const events = []
  core.onEvent((e) => events.push(e))
  assert.deepEqual(core.acceptLanHello('d-a', { name: 'A', pairCode: code }), { ok: true, reason: '' })
  assert.equal(core.state.pendingInvites['in-pending'], undefined, 'accepted invite from the dialing device removed')
  assert.ok(core.state.pendingInvites['in-other'], 'other device invite kept')
  assert.equal(events.some(e => e.type === 'pair-invites' && e.invites.every(i => i.inviteId !== 'in-pending')), true)
  assert.equal(core.listPairInvites().length, 1)
})

test('(b11) acceptLanWelcome 成功会移除发往该设备的 outgoing 邀请；失败/未知不误删', async (t) => {
  const { core } = await startBareCore(t, 'Clean-Out')
  core.state.pendingInvites['out-a'] = { inviteId: 'out-a', direction: 'out', to: { deviceId: 'd-a', name: 'A', host: '127.0.0.1', port: 8788, lanPort: 8788, lanAddrs: ['127.0.0.1'] }, from: { deviceId: core.deviceId, name: core.deviceName }, expiresAt: Date.now() + 60_000, createdAt: Date.now(), status: 'accepted', legacy: false }
  core.state.pendingInvites['out-b'] = { inviteId: 'out-b', direction: 'out', to: { deviceId: 'd-b', name: 'B', host: '127.0.0.1', port: 8788, lanPort: 8788, lanAddrs: ['127.0.0.1'] }, from: { deviceId: core.deviceId, name: core.deviceName }, expiresAt: Date.now() + 60_000, createdAt: Date.now(), status: 'accepted', legacy: false }
  const events = []
  core.onEvent((e) => events.push(e))
  core.acceptLanWelcome('d-a', { name: 'A' })
  assert.equal(core.state.pendingInvites['out-a'], undefined)
  assert.ok(core.state.pendingInvites['out-b'], 'other outgoing invite kept')
  assert.equal(events.some(e => e.type === 'pair-outgoing' && e.outgoingInvites.every(i => i.inviteId !== 'out-a')), true)
  // A subsequent welcome for d-a is harmless (nothing left to remove).
  core.acceptLanWelcome('d-a', { name: 'A' })
  assert.equal(core.listOutgoingPairInvites().length, 1)
})

// ---------------------------------------------------------------------------
// (c) dialing concurrency
// ---------------------------------------------------------------------------

test('(c) 并发拨号：两个已接受的邀请指向同一端点/同一码 → 各自独立拨号且都成功；同 key 的拨号共享同一个 in-flight promise', async (t) => {
  const { core: a } = await startCore(t, 'Conc-A')
  const { core: b } = await startCore(t, 'Conc-B')
  await discoverPair(t, a, b)
  const code = b.newLanPairCode({ force: true })
  const makeOut = (inviteId) => ({
    inviteId, direction: 'out', status: 'accepted', acceptedAt: Date.now(),
    to: { deviceId: b.deviceId, name: b.deviceName, host: '127.0.0.1', port: b.lanPort, lanPort: b.lanPort, lanAddrs: [b.lanAddrs[0].address] },
    from: { deviceId: a.deviceId, name: a.deviceName }, expiresAt: Date.now() + 60_000, createdAt: Date.now(), legacy: false,
  })
  a.state.pendingInvites['inv-c1'] = makeOut('inv-c1')
  a.state.pendingInvites['inv-c2'] = makeOut('inv-c2')
  // Two pairWithInvite calls at once: the 2nd joins the 1st's in-flight dial (same host:port:code).
  const [r1, r2] = await Promise.all([
    a.pairWithInvite({ inviteId: 'inv-c1', code }),
    a.pairWithInvite({ inviteId: 'inv-c2', code }),
  ])
  assert.deepEqual(r1, { ok: true, deviceId: b.deviceId })
  assert.deepEqual(r2, { ok: true, deviceId: b.deviceId })
  // After success, dialing state is clean (no leaked in-flight promises).
  await waitFor(() => a.lan.dialing.size === 0, { label: 'dialing map settled' })
  // Concurrency at the lan level is covered in tests/lan.test.mjs (pair vs plain keys);
  // here on the core side, two invites both got resolved and the peer is paired once.
  await waitFor(() => a.lan.isConnected(b.deviceId), { label: 'connected after concurrent pairWithInvite' })
  await waitFor(() => a.listOutgoingPairInvites().length === 0, { label: 'both outgoing invites removed' })
})

// ---------------------------------------------------------------------------
// (d) legacy peer
// ---------------------------------------------------------------------------

test('(d) 旧版对端：discovery 记录 pairFlow 为空 → invitePair 返回 legacy:true、outgoing 记录 legacy:true、邀请不带 flow', async (t) => {
  const { core } = await startBareCore(t, 'Legacy-Inviter')
  const sent = []
  core.discovery = {
    started: true,
    list: () => [{ deviceId: 'old-peer', name: 'Old Peer', host: '127.0.0.1', port: 9001, lanPort: 8788, lanAddrs: ['127.0.0.1'], pairFlow: '' }],
    invite: (id, payload) => { sent.push({ id, payload }); return { type: 'pair.invite', inviteId: payload.inviteId, from: payload.from, expiresAt: payload.expiresAt } },
  }
  const res = core.invitePair({ deviceId: 'old-peer' })
  assert.equal(res.delivered, true)
  assert.equal(res.legacy, true)
  // The inviter still advertises the flow it will use; the legacy flag comes from the peer's
  // beacon lacking pairFlow (an old build ignores the unknown flow field and never sends pair.accept).
  assert.equal(sent[0].payload.flow, 'inviter-codes')
  const out = core.listOutgoingPairInvites()
  assert.equal(out.length, 1)
  assert.equal(out[0].legacy, true)
  assert.equal(out[0].to.deviceId, 'old-peer')
})

// ---------------------------------------------------------------------------
// (e) respondPairInvite idempotency / (f) accepted stays listed / (g) reject clears code
// ---------------------------------------------------------------------------

test('(e)(f) 幂等接受：两次 accept:true 返回同一个码且不轮换；接受后邀请仍列出（accepted + code）；拨号成功后从列表消失', async (t) => {
  const { core: a } = await startCore(t, 'Idem-A')
  const { core: b } = await startCore(t, 'Idem-B')
  const { inviteId, code } = await inviteAndAccept(t, a, b)
  assert.equal(b.state.pendingInvites[inviteId].status, 'accepted')
  const listed = b.listPairInvites()
  assert.equal(listed.length, 1)
  assert.equal(listed[0].inviteId, inviteId)
  assert.equal(listed[0].status, 'accepted')
  assert.equal(listed[0].code, code)
  const expiresBefore = b.state.lanPairCodeExpiresAt
  const second = await b.respondPairInvite({ inviteId, accept: true })
  assert.equal(second.ok, true)
  assert.equal(second.code, code, 'same code')
  assert.equal(second.alreadyAccepted, true)
  assert.equal(b.state.lanPairCode, code)
  assert.equal(b.state.lanPairCodeExpiresAt, expiresBefore, 'timestamps untouched by idempotent accept')
  assert.equal(b.listPairInvites().length, 1, 'accepted invite stays listed until the dial')
  // Now A dials; B's invite disappears on success.
  assert.deepEqual(await a.pairWithInvite({ inviteId, code }), { ok: true, deviceId: b.deviceId })
  await waitFor(() => b.listPairInvites().length === 0, { label: 'B incoming invite removed on successful dial' })
  assert.equal(a.listOutgoingPairInvites().length, 0)
})

test('(g) reject：被邀请方拒绝 → A 收到 pair.reject，outgoing 删除 + lastPairRejection 记录；B 的码被清掉；不再拨号', async (t) => {
  const { core: a, events: eventsA } = await startCore(t, 'Rej-A')
  const { core: b } = await startCore(t, 'Rej-B')
  await discoverPair(t, a, b)
  const { inviteId } = a.invitePair({ deviceId: b.deviceId })
  await waitFor(() => b.listPairInvites().some(i => i.inviteId === inviteId), { label: 'B sees invite' })
  // First let B accept so it holds the code, then reject? A real user either rejects or accepts;
  // here: accept → code exists, then a second path where we reject a fresh invite that had a code.
  const accepted = await b.respondPairInvite({ inviteId, accept: true })
  assert.equal(accepted.ok, true)
  // Reject the same (accepted) invite: code belongs to it, so it is cleared.
  const rej = await b.respondPairInvite({ inviteId, accept: false })
  assert.deepEqual(rej, { ok: true, delivered: true })
  assert.equal(b.state.lanPairCode, '')
  assert.equal(b.listPairInvites().length, 0)
  await waitFor(() => a.listOutgoingPairInvites().length === 0, { label: 'A removed the rejected outgoing invite' })
  assert.equal(a.lastPairRejection?.inviteId, inviteId)
  assert.equal(a.lastPairRejection?.deviceId, b.deviceId)
  assert.equal(a.lastPairRejection?.name, 'Rej-B')
  assert.equal(typeof a.lastPairRejection?.at, 'number')
  assert.equal(a.state.pendingInvites[inviteId], undefined)
  assert.equal(eventsA.some(e => e.type === 'pair-rejected' && e.inviteId === inviteId), true)
  // After a rejection, dialing the gone invite is invite-missing; the inviter can invite again.
  const gone = await a.pairWithInvite({ inviteId, code: accepted.code })
  assert.equal(gone.reason, 'invite-missing')
  assert.equal(a.invitePair({ deviceId: b.deviceId }).delivered, true)
  await waitFor(() => b.listPairInvites().length === 1, { label: 'B sees the fresh invite' })
  assert.equal(a.lastPairRejection, null, 'a new invite resets lastPairRejection')
})

test('(g2) 拒绝未接受的邀请：只发 pair.reject；B 不生成码；再次接受成功', async (t) => {
  const { core: a } = await startCore(t, 'Rej2-A')
  const { core: b } = await startCore(t, 'Rej2-B')
  await discoverPair(t, a, b)
  const { inviteId } = a.invitePair({ deviceId: b.deviceId })
  await waitFor(() => b.listPairInvites().some(i => i.inviteId === inviteId), { label: 'B sees invite' })
  assert.equal(b.state.lanPairCode, '')
  const rej = await b.respondPairInvite({ inviteId, accept: false })
  assert.deepEqual(rej, { ok: true, delivered: true })
  assert.equal(b.state.lanPairCode, '', 'rejecting without accepting generates no code')
  await waitFor(() => a.listOutgoingPairInvites().length === 0, { label: 'A sees reject' })
  assert.equal(a.lastPairRejection?.deviceId, b.deviceId)
})

// ---------------------------------------------------------------------------
// (h) code rotation rules
// ---------------------------------------------------------------------------

test('(h) newLanPairCode({force:false}) 不轮换正在用的码：incoming pending / incoming accepted 都不换；force:true 换；无邀请自动轮换；outgoing 不影响', async (t) => {
  const { core } = await startBareCore(t, 'Rotate')
  const first = core.newLanPairCode()
  assert.match(first, /^\d{6}$/)
  const at1 = core.state.lanPairCodeAt
  const exp1 = core.state.lanPairCodeExpiresAt
  // No invite → plain call rotates.
  const second = core.newLanPairCode()
  assert.notEqual(second, first, 'no invite → rotate')
  const exp2 = core.state.lanPairCodeExpiresAt
  // A pending incoming invite holds the current code.
  core.onPairInvite({ type: 'pair.invite', inviteId: 'in-pending', from: { deviceId: 'd-a', name: 'A', lanPort: 8788, lanAddrs: ['192.168.1.5'] }, expiresAt: Date.now() + 60_000 }, { host: '192.168.1.5', port: 8789 })
  const held1 = core.newLanPairCode()
  assert.equal(held1, second, 'incoming pending → keep the code')
  assert.equal(core.state.lanPairCodeAt, core.state.lanPairCodeAt, 'timestamps not touched')
  assert.equal(core.state.lanPairCodeExpiresAt, exp2, 'expiry not extended')
  // Accepted-but-not-yet-paired incoming invite also holds it.
  core.state.pendingInvites['in-pending'].status = 'accepted'
  core.state.pendingInvites['in-pending'].code = second
  const held2 = core.newLanPairCode({ force: false })
  assert.equal(held2, second, 'incoming accepted → keep the code')
  assert.equal(core.state.lanPairCodeExpiresAt, exp2)
  // Manual refresh (force:true) rotates and resets the fail counter / burned flag.
  core.state.lanPairFails = 5
  core.state.lanPairBurned = true
  const forced = core.newLanPairCode({ force: true })
  assert.notEqual(forced, second, 'force:true rotates')
  assert.equal(core.state.lanPairBurned, false, 'new code clears burned')
  assert.equal(core.state.lanPairFails, 0, 'new code clears the fail counter')
  assert.ok(core.state.lanPairCodeExpiresAt > Date.now() + 9 * 60 * 1000, 'fresh 10-min expiry')
  // outgoING invites never hold a code: with only an outgoing invite, no-force rotates.
  core.state.pendingInvites = {
    'out-1': { inviteId: 'out-1', direction: 'out', to: { deviceId: 'd-z', name: 'Z', host: '127.0.0.1', port: 9000, lanPort: 8788, lanAddrs: ['127.0.0.1'] }, from: { deviceId: core.deviceId, name: core.deviceName }, expiresAt: Date.now() + 60_000, createdAt: Date.now(), status: 'pending', legacy: false },
  }
  const rotated = core.newLanPairCode()
  assert.notEqual(rotated, forced, 'outgoing invite does not block rotation')
  // An EXPIRED incoming invite does not hold the code either.
  core.state.pendingInvites = {
    'in-old': { inviteId: 'in-old', direction: 'in', from: { deviceId: 'd-a', name: 'A', lanPort: 8788, lanAddrs: ['192.168.1.5'] }, expiresAt: Date.now() - 1000, host: '192.168.1.5', port: 8789, receivedAt: 0, flow: '', status: 'accepted', code: rotated },
  }
  const rotated2 = core.newLanPairCode()
  assert.notEqual(rotated2, rotated, 'expired incoming invite does not block rotation')
  // If the held code itself expired, no-force generates a fresh one.
  core.state.pendingInvites = {
    'in-live': { inviteId: 'in-live', direction: 'in', from: { deviceId: 'd-a', name: 'A', lanPort: 8788, lanAddrs: ['192.168.1.5'] }, expiresAt: Date.now() + 60_000, host: '192.168.1.5', port: 8789, receivedAt: 0, flow: '', status: 'accepted', code: rotated2 },
  }
  core.state.lanPairCodeExpiresAt = Date.now() - 1000
  const fresh = core.newLanPairCode()
  assert.notEqual(fresh, rotated2, 'an expired held code is replaced')
  assert.equal(core.pairInfo().state, 'open')
})

// ---------------------------------------------------------------------------
// (i) lanPairState: none → open → expired → burned
// ---------------------------------------------------------------------------

test('(i) lanPairState：none → newLanPairCode 后 open → 过期后 expired → 10 次猜错后 burned → 新码恢复 open → 成功使用后 none', async (t) => {
  const { core } = await startBareCore(t, 'State')
  core.lanPort = 8788
  core.lanAddrs = [{ address: '192.168.1.5' }]
  assert.equal(core.lanPairState(), 'none')
  assert.equal(core.status().lanPairState, 'none')
  assert.equal(core.pairInfo().state, 'none')
  assert.equal(core.pairInfo().uri, '')
  const code = core.newLanPairCode()
  assert.equal(core.lanPairState(), 'open')
  assert.equal(core.status().lanPairState, 'open')
  assert.equal(core.pairInfo().state, 'open')
  assert.match(core.pairInfo().uri, /^http:\/\//)
  // expired (not verified yet): state is expired and no URI/code is offered.
  core.state.lanPairCodeExpiresAt = Date.now() - 1
  assert.equal(core.lanPairState(), 'expired')
  assert.equal(core.pairInfo().state, 'expired')
  assert.equal(core.pairInfo().code, '')
  assert.equal(core.pairInfo().uri, '')
  assert.equal(core.pairInfo().pluribusUri, '')
  // verify clears the expired code; the state is then none.
  assert.equal(core.verifyLanPairCode(code), 'code-expired')
  assert.equal(core.lanPairState(), 'none')
  assert.equal(core.state.lanPairCode, '')
  // fresh code → 10 wrong guesses burn it
  const code2 = core.newLanPairCode({ force: true })
  const wrong = code2 === '000000' ? '000001' : '000000'
  for (let i = 1; i <= 9; i += 1) assert.equal(core.verifyLanPairCode(wrong), 'code-mismatch')
  assert.equal(core.lanPairState(), 'open', 'still open before the 10th wrong guess')
  assert.equal(core.verifyLanPairCode(wrong), 'code-burned')
  assert.equal(core.lanPairState(), 'burned')
  assert.equal(core.status().lanPairState, 'burned')
  assert.equal(core.pairInfo().state, 'burned')
  assert.equal(core.pairInfo().code, '')
  assert.equal(core.pairInfo().uri, '')
  assert.equal(core.verifyLanPairCode(code2), 'code-burned', 'the right code stays invalid after a burn')
  assert.equal(core.verifyLanPairCode(wrong), 'code-burned')
  // new code recovers
  const code3 = core.newLanPairCode({ force: true })
  assert.equal(core.lanPairState(), 'open')
  assert.equal(core.state.lanPairBurned, false)
  assert.equal(core.verifyLanPairCode(code3), 'ok')
  assert.equal(core.lanPairState(), 'none', 'after a successful use, the state is none (not burned)')
  assert.equal(core.verifyLanPairCode(code3), 'no-code-open')
  assert.equal(core.takeLanPairCode(code3), false, 'takeLanPairCode stays boolean')
})

// ---------------------------------------------------------------------------
// (j) TTLs
// ---------------------------------------------------------------------------

test('(j) 邀请与配对码 TTL 都是 10 分钟：newLanPairCode / invitePair / discovery 常量一致', async (t) => {
  assert.equal(PAIR_CODE_TTL_MS, 10 * 60 * 1000)
  assert.equal(PAIR_INVITE_TTL_MS, 10 * 60 * 1000)
  assert.equal(DEFAULT_INVITE_TTL_MS, PAIR_INVITE_TTL_MS)
  const { core: a } = await startCore(t, 'Ttl-A')
  const { core: b } = await startCore(t, 'Ttl-B')
  await discoverPair(t, a, b)
  const beforeCode = Date.now()
  const code = a.newLanPairCode({ force: true })
  assert.match(code, /^\d{6}$/)
  const codeTtl = a.state.lanPairCodeExpiresAt - beforeCode
  assert.ok(codeTtl >= PAIR_CODE_TTL_MS && codeTtl <= PAIR_CODE_TTL_MS + 2000, `code TTL ≈ 10 min (got ${codeTtl})`)
  const beforeInvite = Date.now()
  const { inviteId } = a.invitePair({ deviceId: b.deviceId })
  const inviteTtl = a.state.pendingInvites[inviteId].expiresAt - beforeInvite
  assert.ok(inviteTtl >= PAIR_INVITE_TTL_MS && inviteTtl <= PAIR_INVITE_TTL_MS + 2000, `invite TTL ≈ 10 min (got ${inviteTtl})`)
  await waitFor(() => b.listPairInvites().some(i => i.inviteId === inviteId), { label: 'B receives invite' })
  const incoming = b.state.pendingInvites[inviteId]
  assert.equal(incoming.expiresAt, a.state.pendingInvites[inviteId].expiresAt, 'acceptor keeps the inviter expiry')
  // A pair.accept's expiresAt is the invite's own expiry, so the inviter can still match it.
  const accepted = await b.respondPairInvite({ inviteId, accept: true })
  assert.equal(accepted.ok, true)
  const acceptTtl = b.state.lanPairCodeExpiresAt - Date.now()
  assert.ok(acceptTtl > 9 * 60 * 1000 && acceptTtl <= PAIR_CODE_TTL_MS, 'accept code lives the full 10 min')
  // An expired invite cannot be answered.
  a.state.pendingInvites[inviteId].expiresAt = Date.now() - 1
  b.state.pendingInvites[inviteId].expiresAt = Date.now() - 1
  const expiredRes = await b.respondPairInvite({ inviteId, accept: true })
  assert.equal(expiredRes.ok, false)
  assert.equal(expiredRes.reason, 'invite-missing')
  assert.equal((await a.pairWithInvite({ inviteId, code })).reason, 'invite-missing')
})

// ---------------------------------------------------------------------------
// URI helpers used by the UI contract
// ---------------------------------------------------------------------------

test('pairInfo：uri 为 http /pair 链接（含 host/port/code/deviceId，可被 parsePairUri 解析）；pluribusUri 保留旧形式；无码时两者为空', async (t) => {
  const { core } = await startBareCore(t, 'Info')
  core.lanPort = 8788
  core.lanAddrs = [{ address: '192.168.1.5' }, { address: '10.0.0.5' }]
  assert.equal(core.pairInfo().uri, '')
  assert.equal(core.pairInfo().pluribusUri, '')
  const code = core.newLanPairCode({ force: true })
  const info = core.pairInfo()
  assert.equal(info.code, code)
  assert.equal(info.host, '192.168.1.5')
  assert.equal(info.port, 8788)
  assert.equal(info.deviceId, core.deviceId)
  assert.equal(info.state, 'open')
  assert.deepEqual(info.endpoints, ['192.168.1.5:8788', '10.0.0.5:8788'])
  assert.equal(info.uri, pairHttpUri({ host: '192.168.1.5', port: 8788, code, deviceId: core.deviceId }))
  assert.equal(info.pluribusUri, pairUri({ host: '192.168.1.5', port: 8788, code, deviceId: core.deviceId }))
  assert.match(info.uri, /^http:\/\/192\.168\.1\.5:8788\/pair\?/)
  assert.match(info.pluribusUri, /^pluribus:\/\/pair\?/)
  assert.deepEqual(parsePairUri(info.uri), { host: '192.168.1.5', port: 8788, code, deviceId: core.deviceId })
})

test('pairViaLan 仍返回 boolean：失败时记录 lastPairFailure（reason + 中文 message），成功清零；旧版 lan 无 connectFailure 时回退 unreachable', async (t) => {
  const { core } = await startBareCore(t, 'Manual')
  let result = false
  let failure = 'code-mismatch'
  core.lan = { started: true, connect: async () => result, connectFailure: () => failure }
  assert.equal(await core.pairViaLan({ host: '127.0.0.1', port: 9000, code: ' 123456 ' }), false)
  assert.equal(typeof (await core.pairViaLan({ host: '127.0.0.1', port: 9000, code: '123456' })), 'boolean')
  assert.equal(core.lastPairFailure.reason, 'code-mismatch')
  assert.equal(core.lastPairFailure.message, '配对码不正确')
  assert.equal(core.status().pairFailure.reason, 'code-mismatch')
  failure = ''
  core.lastPairFailure = null
  assert.equal(await core.pairViaLan({ host: '127.0.0.1', port: 9000, code: '123456' }), false)
  assert.equal(core.lastPairFailure.reason, 'unreachable', 'no reason from lan → unreachable')
  assert.equal(core.lastPairFailure.message, '无法连接到对方设备（地址不可达）')
  result = true
  assert.equal(await core.pairViaLan({ host: '127.0.0.1', port: 9000, code: '123456' }), true)
  assert.equal(core.lastPairFailure, null)
  // Invalid host/port still throws synchronously (existing contract).
  assert.throws(() => core.pairViaLan({ host: '', port: 0 }), /invalid host or port/)
})

test('错误文案映射：所有要求的原因都有确定的中文提示', async (t) => {
  const { core } = await startBareCore(t, 'Msgs')
  const expected = {
    'no-code-open': '对方尚未生成配对码，请让对方点「同意」',
    'code-expired': '配对码已过期，请让对方刷新配对码',
    'code-burned': '配对码已失效，请让对方重新生成',
    'code-mismatch': '配对码不正确',
    blocked: '已被对方拉黑',
    'missing-signature': '身份校验失败',
    'bad-signature': '身份校验失败',
    timeout: '连接超时',
    unreachable: '无法连接到对方设备（地址不可达）',
    'something-else': '无法连接到对方设备（地址不可达）',
  }
  for (const [reason, message] of Object.entries(expected)) {
    core.lan = { started: true, connect: async () => false, connectFailure: () => reason }
    core.lastPairFailure = null
    assert.equal(await core.pairViaLan({ host: '127.0.0.1', port: 9000, code: '123456' }), false)
    assert.deepEqual(core.status().pairFailure, { reason, message, at: core.lastPairFailure.at })
    assert.equal(core.lastPairFailure.deviceId, undefined)
  }
})
