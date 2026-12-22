/**
 * UDP discovery tests (node:dgram, loopback only — no external network, no port 8789).
 *
 * Everything binds to an OS-assigned ephemeral port (`port: 0`) and sends only
 * to explicit 127.0.0.1 targets, so these tests never touch the real discovery
 * port and never hang on a broadcast socket.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createSocket } from 'node:dgram'
import { setTimeout as delay } from 'node:timers/promises'
import {
  DiscoveryService, createDiscoveryService, validateBeacon, validatePairInvite,
  defaultBroadcastAddresses, BEACON_TYPE, PAIR_INVITE_TYPE, DISCOVERY_PORT,
  DEFAULT_INTERVAL_MS, DEFAULT_TTL_MS,
} from '../src/host/discovery.js'

function makeCore(id, name, port, addrs = ['127.0.0.1']) {
  const hooks = { beacons: [], invites: [], changes: [] }
  const core = {
    deviceId: id,
    deviceName: name,
    lanPort: port,
    lanAddrs: addrs.map(address => ({ name: 'lo0', address, virtual: false })),
    log: { warn() {} },
    onDiscoveryBeacon(beacon) { hooks.beacons.push(beacon) },
    onPairInvite(invite, meta) { hooks.invites.push({ invite, meta }) },
    onDiscoveryChange(list) { hooks.changes.push(list) },
  }
  return { core, hooks }
}

async function waitFor(fn, { timeoutMs = 2000, intervalMs = 10, label = 'condition' } = {}) {
  const started = Date.now()
  for (;;) {
    if (fn()) return true
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await delay(intervalMs)
  }
}

/** Raw UDP sender for forged / invalid beacons. */
function rawSocket(t) {
  const socket = createSocket('udp4')
  t.after(() => { try { socket.close() } catch { /* already closed */ } })
  return new Promise((resolve, reject) => {
    socket.once('error', reject)
    socket.bind(0, '127.0.0.1', () => resolve(socket))
  })
}

function sendRaw(socket, obj, port) {
  const text = typeof obj === 'string' ? obj : JSON.stringify(obj)
  return new Promise((resolve) => socket.send(Buffer.from(text, 'utf8'), port, '127.0.0.1', () => resolve()))
}

test('discovery 常量与默认值：端口 8789、5s 信标、15s 过期', () => {
  assert.equal(DISCOVERY_PORT, 8789)
  assert.equal(DEFAULT_INTERVAL_MS, 5000)
  assert.equal(DEFAULT_TTL_MS, 15000)
  assert.equal(BEACON_TYPE, 'pluribus.beacon')
  assert.equal(PAIR_INVITE_TYPE, 'pair.invite')
})

test('validateBeacon：接受 §10.5 形状，拒绝类型/长度/v/ts 不合法的信标与自身', () => {
  const now = Date.now()
  const good = { v: 1, type: BEACON_TYPE, deviceId: 'dev-b', name: 'B', platform: 'linux', lanPort: 8788, lanAddrs: ['192.168.1.5'], ts: now }
  assert.deepEqual(validateBeacon(good, { selfId: 'dev-a', now }), good)
  // wrong version / type
  assert.equal(validateBeacon({ ...good, v: 2 }, { now }), null)
  assert.equal(validateBeacon({ ...good, type: 'other' }, { now }), null)
  // bad fields
  assert.equal(validateBeacon({ ...good, deviceId: '' }, { now }), null)
  assert.equal(validateBeacon({ ...good, deviceId: 123 }, { now }), null)
  assert.equal(validateBeacon({ ...good, name: 'x'.repeat(65) }, { now }), null)
  assert.equal(validateBeacon({ ...good, name: 'has\nnewline' }, { now }), null)
  assert.equal(validateBeacon({ ...good, lanPort: 0 }, { now }), null)
  assert.equal(validateBeacon({ ...good, lanPort: 70000 }, { now }), null)
  assert.equal(validateBeacon({ ...good, lanPort: '8788' }, { now }), null)
  assert.equal(validateBeacon({ ...good, lanAddrs: 'not-an-array' }, { now }), null)
  assert.equal(validateBeacon({ ...good, lanAddrs: [123] }, { now }), null)
  assert.equal(validateBeacon({ ...good, ts: 'now' }, { now }), null)
  // stale or far-future timestamps
  assert.equal(validateBeacon({ ...good, ts: now - DEFAULT_TTL_MS - 1000 }, { now }), null)
  assert.equal(validateBeacon({ ...good, ts: now + DEFAULT_TTL_MS + 1000 }, { now }), null)
  // own beacon is rejected
  assert.equal(validateBeacon(good, { selfId: 'dev-b', now }), null)
  assert.equal(validateBeacon(null, { now }), null)
})

test('validatePairInvite：校验 inviteId/from/expiresAt，过期或自身被拒', () => {
  const now = Date.now()
  const good = { type: PAIR_INVITE_TYPE, inviteId: 'inv-1', from: { deviceId: 'dev-a', name: 'A', platform: 'darwin', lanPort: 8788, lanAddrs: ['10.0.0.2'] }, expiresAt: now + 60_000 }
  const ok = validatePairInvite(good, { selfId: 'dev-b', now })
  assert.equal(ok.inviteId, 'inv-1')
  assert.equal(ok.from.deviceId, 'dev-a')
  assert.equal(validatePairInvite(good, { selfId: 'dev-a', now }), null, 'self invite rejected')
  assert.equal(validatePairInvite({ ...good, expiresAt: now - 1 }, { now }), null, 'expired invite rejected')
  assert.equal(validatePairInvite({ ...good, inviteId: '' }, { now }), null)
  assert.equal(validatePairInvite({ ...good, from: null }, { now }), null)
  assert.equal(validatePairInvite({ ...good, from: { ...good.from, deviceId: '' } }, { now }), null)
  assert.equal(validatePairInvite({ ...good, from: { ...good.from, lanAddrs: 'x' } }, { now }), null)
})

test('UDP：两个实例在回环随机端口上互相发现（信标形状与 core 钩子）', async (t) => {
  const { core: coreA, hooks: hooksA } = makeCore('dev-a', 'Alpha', 8788)
  const { core: coreB, hooks: hooksB } = makeCore('dev-b', 'Beta', 8789, ['127.0.0.1', '10.0.0.9'])

  // B binds first (ephemeral port); A is told B's port explicitly. B's send
  // targets are filled in once A's port is known (no broadcast in tests).
  const b = new DiscoveryService(coreB, { port: 0, host: '127.0.0.1', intervalMs: 60_000, sendAddresses: [] })
  t.after(() => b.stop())
  const bPort = await b.start()
  assert.ok(bPort > 0 && bPort !== 8789, 'ephemeral port, not the real discovery port')
  assert.equal(b.list().length, 0)

  const a = new DiscoveryService(coreA, { port: 0, host: '127.0.0.1', intervalMs: 60_000, sendAddresses: [{ host: '127.0.0.1', port: bPort }] })
  t.after(() => a.stop())
  const aPort = await a.start()
  assert.ok(aPort > 0 && aPort !== bPort)

  // A's immediate start beacon reaches B.
  await waitFor(() => b.list().some(d => d.deviceId === 'dev-a'), { label: 'B discovers A' })
  const seenByB = b.list().find(d => d.deviceId === 'dev-a')
  assert.equal(seenByB.name, 'Alpha')
  assert.equal(seenByB.platform, process.platform)
  assert.equal(seenByB.lanPort, 8788)
  assert.deepEqual(seenByB.lanAddrs, ['127.0.0.1'])
  assert.ok(seenByB.lastSeen > 0)
  assert.equal(hooksB.beacons.length >= 1, true, 'core.onDiscoveryBeacon called')
  assert.ok(hooksB.changes.length >= 1, 'core.onDiscoveryChange called')

  // Now B beacons back at A's port → A discovers B (address list order preserved).
  b.sendTargets = [{ host: '127.0.0.1', port: aPort }]
  assert.equal(b.sendBeacon() >= 1, true)
  await waitFor(() => a.list().some(d => d.deviceId === 'dev-b'), { label: 'A discovers B' })
  const seenByA = a.list().find(d => d.deviceId === 'dev-b')
  assert.equal(seenByA.name, 'Beta')
  assert.deepEqual(seenByA.lanAddrs, ['127.0.0.1', '10.0.0.9'])
  assert.equal(hooksA.beacons.at(-1).deviceId, 'dev-b')
})

test('UDP：收到非法信标不会进入 discovered；合法信标随后能进入', async (t) => {
  const { core } = makeCore('self-dev', 'Self', 8788)
  const svc = new DiscoveryService(core, { port: 0, host: '127.0.0.1', intervalMs: 60_000, sendAddresses: [] })
  t.after(() => svc.stop())
  const port = await svc.start()
  const raw = await rawSocket(t)
  const now = Date.now()
  const valid = { v: 1, type: BEACON_TYPE, deviceId: 'dev-x', name: 'X', platform: 'linux', lanPort: 8788, lanAddrs: ['192.168.9.9'], ts: now }

  await sendRaw(raw, 'not json at all', port)
  await sendRaw(raw, { ...valid, v: 2 }, port)
  await sendRaw(raw, { ...valid, type: 'pluribus.other' }, port)
  await sendRaw(raw, { ...valid, deviceId: 'self-dev' }, port) // self
  await sendRaw(raw, { ...valid, deviceId: 'dev-y', lanPort: 0 }, port)
  await sendRaw(raw, { ...valid, deviceId: 'dev-z', ts: now - 120_000 }, port) // stale
  await sendRaw(raw, { ...valid, deviceId: 'dev-w', name: 'n'.repeat(200) }, port)
  await sendRaw(raw, { ...valid, deviceId: 'dev-v', lanAddrs: 'bad' }, port)
  await delay(120)
  assert.deepEqual(svc.list(), [], 'no invalid beacon should be discovered')

  await sendRaw(raw, valid, port)
  await waitFor(() => svc.list().some(d => d.deviceId === 'dev-x'), { label: 'valid beacon discovered' })
  const rec = svc.list().find(d => d.deviceId === 'dev-x')
  assert.equal(rec.host, '127.0.0.1', 'source address recorded for unicast replies')
  assert.equal(rec.lanPort, 8788)
})

test('UDP：15s 过期（注入短 ttl）后 list() 为空，再收到信标恢复', async (t) => {
  const { core, hooks } = makeCore('self-ttl', 'Self', 8788)
  const svc = new DiscoveryService(core, { port: 0, host: '127.0.0.1', intervalMs: 60_000, ttlMs: 150, sendAddresses: [] })
  t.after(() => svc.stop())
  const port = await svc.start()
  const raw = await rawSocket(t)
  const beacon = { v: 1, type: BEACON_TYPE, deviceId: 'dev-ttl', name: 'TTL', platform: 'linux', lanPort: 8788, lanAddrs: [], ts: Date.now() }
  await sendRaw(raw, beacon, port)
  await waitFor(() => svc.list().length === 1, { label: 'beacon received' })
  await delay(300)
  assert.deepEqual(svc.list(), [], 'expired after ttl')
  assert.equal(svc.discovered.size, 0, 'expired entry removed from map')
  assert.equal(hooks.beacons.length, 1)

  // A fresh beacon (with a fresh ts) is accepted again.
  await sendRaw(raw, { ...beacon, ts: Date.now() }, port)
  await waitFor(() => svc.list().length === 1, { label: 'fresh beacon accepted' })
  assert.equal(svc.list()[0].deviceId, 'dev-ttl')
})

test('UDP：invite 单播 pair.invite 到发现源地址；未知设备返回 null', async (t) => {
  const { core: coreA } = makeCore('dev-inv-a', 'Inviter', 8788, ['10.1.1.2'])
  const { core: coreB, hooks: hooksB } = makeCore('dev-inv-b', 'Invitee', 8790)
  const b = new DiscoveryService(coreB, { port: 0, host: '127.0.0.1', intervalMs: 60_000, sendAddresses: [] })
  t.after(() => b.stop())
  const bPort = await b.start()
  const a = new DiscoveryService(coreA, { port: 0, host: '127.0.0.1', intervalMs: 60_000, sendAddresses: [{ host: '127.0.0.1', port: bPort }] })
  t.after(() => a.stop())
  await a.start()

  assert.equal(a.invite('nobody'), null, 'unknown device cannot be invited')
  await waitFor(() => b.list().some(d => d.deviceId === 'dev-inv-a'), { label: 'B sees A' })
  // A does not know B yet (A's send targets were one-way) → inject B via beacon.
  b.sendTargets = [{ host: '127.0.0.1', port: a.boundPort }]
  b.sendBeacon()
  await waitFor(() => a.list().some(d => d.deviceId === 'dev-inv-b'), { label: 'A sees B' })

  const before = Date.now()
  const invite = a.invite('dev-inv-b', { inviteId: 'inv-fixed-1' })
  assert.ok(invite, 'invite sent')
  assert.equal(invite.type, 'pair.invite')
  assert.equal(invite.inviteId, 'inv-fixed-1')
  assert.equal(invite.from.deviceId, 'dev-inv-a')
  assert.equal(invite.from.name, 'Inviter')
  assert.equal(invite.from.platform, process.platform)
  assert.equal(invite.from.lanPort, 8788)
  assert.deepEqual(invite.from.lanAddrs, ['10.1.1.2'])
  assert.ok(invite.expiresAt >= before + 4 * 60 * 1000 && invite.expiresAt <= Date.now() + 6 * 60 * 1000, '5 minute expiry')

  await waitFor(() => hooksB.invites.length === 1, { label: 'B got pair.invite' })
  const got = hooksB.invites[0]
  assert.deepEqual(got.invite, invite)
  assert.equal(got.meta.host, '127.0.0.1')
  assert.equal(got.meta.port, a.boundPort)

  // invitePair({ deviceId }) is the core-facing alias; auto-generates an inviteId.
  const auto = a.invitePair({ deviceId: 'dev-inv-b' })
  assert.ok(auto && typeof auto.inviteId === 'string' && auto.inviteId.length > 0)
  await waitFor(() => hooksB.invites.length === 2, { label: 'B got second invite' })
  assert.equal(hooksB.invites[1].invite.inviteId, auto.inviteId)
})

test('UDP：过期/自身/伪造的 pair.invite 不触发 onPairInvite', async (t) => {
  const { core, hooks } = makeCore('self-inv', 'Self', 8788)
  const svc = new DiscoveryService(core, { port: 0, host: '127.0.0.1', intervalMs: 60_000, sendAddresses: [] })
  t.after(() => svc.stop())
  const port = await svc.start()
  const raw = await rawSocket(t)
  const now = Date.now()
  const invite = { type: PAIR_INVITE_TYPE, inviteId: 'i1', from: { deviceId: 'dev-other', name: 'O', platform: 'linux', lanPort: 8788, lanAddrs: [] }, expiresAt: now + 60_000 }
  await sendRaw(raw, { ...invite, expiresAt: now - 1000 }, port)
  await sendRaw(raw, { ...invite, from: { ...invite.from, deviceId: 'self-inv' } }, port)
  await sendRaw(raw, { ...invite, inviteId: '' }, port)
  await sendRaw(raw, 'garbage', port)
  await delay(120)
  assert.equal(hooks.invites.length, 0)
  await sendRaw(raw, invite, port)
  await waitFor(() => hooks.invites.length === 1, { label: 'valid invite delivered' })
})

test('stop()：关闭 socket、清定时器与 discovered；之后 sendBeacon 无效且不抛错', async (t) => {
  const { core } = makeCore('self-stop', 'Self', 8788)
  const svc = createDiscoveryService(core, { port: 0, host: '127.0.0.1', intervalMs: 60_000, sendAddresses: [] })
  assert.ok(svc instanceof DiscoveryService)
  const port = await svc.start()
  assert.ok(port > 0)
  assert.equal(svc.started, true)
  assert.ok(svc.timer && svc.pruneTimer)
  const raw = await rawSocket(t)
  await sendRaw(raw, { v: 1, type: BEACON_TYPE, deviceId: 'dev-stop', name: 'S', platform: 'linux', lanPort: 8788, lanAddrs: [], ts: Date.now() }, port)
  await waitFor(() => svc.list().length === 1, { label: 'beacon before stop' })

  svc.stop()
  assert.equal(svc.started, false)
  assert.equal(svc.socket, null)
  assert.equal(svc.timer, null)
  assert.equal(svc.pruneTimer, null)
  assert.deepEqual(svc.list(), [])
  assert.equal(svc.sendBeacon(), 0, 'no sends after stop')
  assert.equal(svc.invite('dev-stop'), null)
  // Idempotent.
  svc.stop()
  // The UDP port is free again: a new service can bind the same port.
  const again = new DiscoveryService(core, { port, host: '127.0.0.1', intervalMs: 60_000, sendAddresses: [] })
  t.after(() => again.stop())
  assert.equal(await again.start(), port, 'port released by stop()')
})

test('enabled:false 或 core 尚无 lanPort 时不发信标、不占端口', async (t) => {
  const { core } = makeCore('self-off', 'Self', 8788)
  const off = new DiscoveryService(core, { port: 0, enabled: false })
  assert.equal(await off.start(), null)
  assert.equal(off.started, false)
  assert.equal(off.socket, null)
  off.stop()

  const { core: noLan } = makeCore('self-nolan', 'NoLan', null)
  const svc = new DiscoveryService(noLan, { port: 0, host: '127.0.0.1', intervalMs: 60_000, sendAddresses: [] })
  t.after(() => svc.stop())
  const port = await svc.start()
  assert.ok(port > 0, 'socket still listens for peers')
  assert.equal(svc.sendBeacon(), 0, 'nothing to advertise without a LAN port')
  assert.equal(svc.lastBeacon, null)

  // options-only construction is accepted too.
  const { core: c2 } = makeCore('self-opts', 'Opts', 8791)
  const viaOptions = new DiscoveryService({ core: c2, port: 0, host: '127.0.0.1', intervalMs: 60_000, sendAddresses: [] })
  t.after(() => viaOptions.stop())
  assert.equal(viaOptions.core, c2)
  assert.ok(await viaOptions.start() > 0)
})

test('sendAddresses 字符串形式使用绑定端口；getBeacon 可覆盖信标内容；默认广播地址形状正确', async (t) => {
  const addrs = defaultBroadcastAddresses()
  assert.ok(Array.isArray(addrs) && addrs.length >= 1)
  assert.ok(addrs.includes('255.255.255.255'), 'limited broadcast is always included')
  for (const a of addrs) assert.match(a, /^\d{1,3}(\.\d{1,3}){3}$/)

  const { core } = makeCore('self-str', 'Str', 8788)
  const custom = { v: 1, type: BEACON_TYPE, deviceId: 'self-str', name: 'Str', platform: process.platform, lanPort: 8788, lanAddrs: ['127.0.0.1'], ts: Date.now() }
  const svc = new DiscoveryService(core, {
    port: 0, host: '127.0.0.1', intervalMs: 60_000, sendAddresses: ['127.0.0.1'], getBeacon: () => ({ ...custom, ts: Date.now() }),
  })
  t.after(() => svc.stop())
  const port = await svc.start()
  assert.equal(svc.lastBeacon.deviceId, 'self-str', 'custom beacon used')
  assert.equal(svc.lastBeacon.lanPort, 8788)
  // String targets send to the bound port (not 8789) — verified through _targets().
  assert.deepEqual(svc._targets(), [{ host: '127.0.0.1', port }])
  assert.equal(svc.sendBeacon(), 1)
})

test('send failure warnings are throttled per target (no log spam on unreachable broadcast)', async (t) => {
  const calls = []
  const { core } = makeCore('d-throttle', 'Throttle', 8788)
  core.log = { warn: (...a) => calls.push(a.join(' ')) }
  const svc = new DiscoveryService(core, { port: 0, host: '127.0.0.1', intervalMs: 60_000, sendAddresses: [] })
  const p = await svc.start()
  t.after(() => { try { svc.stop() } catch {} })
  // 198.51.100.255 (TEST-NET-2 broadcast) is unroutable here; use an invalid port to force a sync send error too.
  svc._sendError('198.51.100.255', p, new Error('EHOSTUNREACH'))
  svc._sendError('198.51.100.255', p, new Error('EHOSTUNREACH'))
  svc._sendError('198.51.100.255', p, new Error('EHOSTUNREACH'))
  svc._sendError('198.51.100.255', 1, new Error('EHOSTUNREACH'))
  assert.equal(calls.filter(c => c.includes('198.51.100.255')).length, 2, 'one warning per target per minute')
})
