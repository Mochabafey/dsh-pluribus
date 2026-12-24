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
  validatePairAccept, validatePairReject,
  defaultBroadcastAddresses, BEACON_TYPE, PAIR_INVITE_TYPE, PAIR_ACCEPT_TYPE, PAIR_REJECT_TYPE, DISCOVERY_PORT,
  DEFAULT_INTERVAL_MS, DEFAULT_TTL_MS, DEFAULT_INVITE_TTL_MS,
} from '../src/host/discovery.js'

function makeCore(id, name, port, addrs = ['127.0.0.1']) {
  const hooks = { beacons: [], invites: [], accepts: [], rejects: [], changes: [] }
  const core = {
    deviceId: id,
    deviceName: name,
    lanPort: port,
    lanAddrs: addrs.map(address => ({ name: 'lo0', address, virtual: false })),
    log: { warn() {} },
    onDiscoveryBeacon(beacon) { hooks.beacons.push(beacon) },
    onPairInvite(invite, meta) { hooks.invites.push({ invite, meta }) },
    onPairAccept(invite, meta) { hooks.accepts.push({ invite, meta }) },
    onPairReject(invite, meta) { hooks.rejects.push({ invite, meta }) },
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
  // §11.1 (pairing rework, supersedes the old 5-minute invite): pair-invite TTL = 10 minutes.
  assert.ok(invite.expiresAt >= before + 9 * 60 * 1000 && invite.expiresAt <= Date.now() + 11 * 60 * 1000, '10 minute expiry')
  assert.equal(DEFAULT_INVITE_TTL_MS, 10 * 60 * 1000)
  // invite() samples Date.now() itself, so allow the same-millisecond tolerance.
  assert.ok(invite.expiresAt - before >= DEFAULT_INVITE_TTL_MS && invite.expiresAt - before <= DEFAULT_INVITE_TTL_MS + 1000, 'expiresAt ≈ now + DEFAULT_INVITE_TTL_MS')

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

test('pair.accept / pair.reject 常量', () => {
  assert.equal(PAIR_ACCEPT_TYPE, 'pair.accept')
  assert.equal(PAIR_REJECT_TYPE, 'pair.reject')
})

test('validatePairAccept：校验接受方 LAN 端点，过期/自身/伪造被拒', () => {
  const now = Date.now()
  const good = {
    type: PAIR_ACCEPT_TYPE, inviteId: 'inv-acc-1',
    from: { deviceId: 'dev-acc', name: 'Acc', platform: 'darwin', lanPort: 8790, lanAddrs: ['192.168.1.20'] },
    expiresAt: now + 60_000,
  }
  assert.deepEqual(validatePairAccept(good, { selfId: 'dev-inv', now }), good)
  // Optional name/platform default to '', fields are trimmed.
  const trimmed = validatePairAccept({
    ...good, inviteId: '  inv-acc-trim  ',
    from: { deviceId: '  dev-acc  ', lanPort: 8790, lanAddrs: [' 192.168.1.20 '] },
  }, { selfId: 'dev-inv', now })
  assert.deepEqual(trimmed, {
    type: PAIR_ACCEPT_TYPE, inviteId: 'inv-acc-trim',
    from: { deviceId: 'dev-acc', name: '', platform: '', lanPort: 8790, lanAddrs: ['192.168.1.20'] },
    expiresAt: good.expiresAt,
  })
  // Identity / expiry / structure.
  assert.equal(validatePairAccept(good, { selfId: 'dev-acc', now }), null, 'self accept rejected')
  assert.equal(validatePairAccept({ ...good, expiresAt: now }, { now }), null, 'expiresAt === now rejected')
  assert.equal(validatePairAccept({ ...good, expiresAt: now - 1 }, { now }), null, 'expired accept rejected')
  assert.equal(validatePairAccept({ ...good, expiresAt: 'later' }, { now }), null)
  assert.equal(validatePairAccept({ ...good, expiresAt: NaN }, { now }), null)
  assert.equal(validatePairAccept({ ...good, expiresAt: Infinity }, { now }), null)
  assert.equal(validatePairAccept(null, { now }), null)
  assert.equal(validatePairAccept('pair.accept', { now }), null)
  assert.equal(validatePairAccept([good], { now }), null)
  // Type and invite id.
  assert.equal(validatePairAccept({ ...good, type: PAIR_REJECT_TYPE }, { now }), null)
  assert.equal(validatePairAccept({ ...good, type: 'pair.accepted' }, { now }), null)
  assert.equal(validatePairAccept({ ...good, inviteId: '' }, { now }), null)
  assert.equal(validatePairAccept({ ...good, inviteId: '   ' }, { now }), null)
  assert.equal(validatePairAccept({ ...good, inviteId: 'a\nb' }, { now }), null)
  assert.equal(validatePairAccept({ ...good, inviteId: 123 }, { now }), null)
  assert.equal(validatePairAccept({ ...good, inviteId: 'x'.repeat(129) }, { now }), null)
  // from: required object with a valid identity, and a DIALABLE LAN endpoint.
  const { from: _omitFrom, ...withoutFrom } = good
  assert.equal(validatePairAccept(withoutFrom, { now }), null)
  assert.equal(validatePairAccept({ ...good, from: null }, { now }), null)
  assert.equal(validatePairAccept({ ...good, from: [] }, { now }), null)
  assert.equal(validatePairAccept({ ...good, from: { ...good.from, deviceId: '' } }, { now }), null)
  assert.equal(validatePairAccept({ ...good, from: { ...good.from, deviceId: 'a\tb' } }, { now }), null)
  assert.equal(validatePairAccept({ ...good, from: { ...good.from, name: 123 } }, { now }), null)
  assert.equal(validatePairAccept({ ...good, from: { ...good.from, platform: 123 } }, { now }), null)
  assert.equal(validatePairAccept({ ...good, from: { ...good.from, lanPort: 0 } }, { now }), null)
  assert.equal(validatePairAccept({ ...good, from: { ...good.from, lanPort: 65536 } }, { now }), null)
  assert.equal(validatePairAccept({ ...good, from: { ...good.from, lanPort: 8790.5 } }, { now }), null)
  assert.equal(validatePairAccept({ ...good, from: { ...good.from, lanPort: '8790' } }, { now }), null)
  const { lanPort: _omitPort, ...fromNoPort } = good.from
  assert.equal(validatePairAccept({ ...good, from: fromNoPort }, { now }), null, 'accept without lanPort rejected')
  assert.equal(validatePairAccept({ ...good, from: { ...good.from, lanAddrs: undefined } }, { now }), null, 'accept without lanAddrs rejected')
  assert.equal(validatePairAccept({ ...good, from: { ...good.from, lanAddrs: 'x' } }, { now }), null)
  assert.equal(validatePairAccept({ ...good, from: { ...good.from, lanAddrs: [123] } }, { now }), null)
  assert.equal(validatePairAccept({ ...good, from: { ...good.from, lanAddrs: new Array(17).fill('10.0.0.1') } }, { now }), null)
  assert.equal(validatePairAccept({ ...good, from: { ...good.from, lanAddrs: [] } }, { now }).from.lanAddrs.length, 0, 'empty lanAddrs list allowed')
})

test('validatePairReject：只保留 deviceId/name，忽略端点信息，过期/自身/伪造被拒', () => {
  const now = Date.now()
  const good = {
    type: PAIR_REJECT_TYPE, inviteId: 'inv-rej-1',
    from: { deviceId: 'dev-rej', name: 'Rej' },
    expiresAt: now + 60_000,
  }
  assert.deepEqual(validatePairReject(good, { selfId: 'dev-inv', now }), good)
  // Endpoint fields are tolerated on a reject and dropped from the normalized shape.
  assert.deepEqual(validatePairReject({
    ...good, from: { ...good.from, platform: 'linux', lanPort: 8788, lanAddrs: ['10.0.0.3'] },
  }, { selfId: 'dev-inv', now }), good)
  // name is optional (defaults to ''), other fields trim.
  assert.deepEqual(validatePairReject({ ...good, from: { deviceId: ' dev-rej ' } }, { now }), {
    type: PAIR_REJECT_TYPE, inviteId: 'inv-rej-1', from: { deviceId: 'dev-rej', name: '' }, expiresAt: good.expiresAt,
  })
  // Identity / expiry / structure.
  assert.equal(validatePairReject(good, { selfId: 'dev-rej', now }), null, 'self reject rejected')
  assert.equal(validatePairReject({ ...good, expiresAt: now }, { now }), null, 'expiresAt === now rejected')
  assert.equal(validatePairReject({ ...good, expiresAt: now - 1 }, { now }), null, 'expired reject rejected')
  assert.equal(validatePairReject({ ...good, expiresAt: 'later' }, { now }), null)
  assert.equal(validatePairReject({ ...good, expiresAt: NaN }, { now }), null)
  assert.equal(validatePairReject(null, { now }), null)
  assert.equal(validatePairReject('pair.reject', { now }), null)
  assert.equal(validatePairReject([good], { now }), null)
  // Type and invite id.
  assert.equal(validatePairReject({ ...good, type: PAIR_ACCEPT_TYPE }, { now }), null)
  assert.equal(validatePairReject({ ...good, type: 'pair.rejected' }, { now }), null)
  assert.equal(validatePairReject({ ...good, inviteId: '' }, { now }), null)
  assert.equal(validatePairReject({ ...good, inviteId: '   ' }, { now }), null)
  assert.equal(validatePairReject({ ...good, inviteId: 'a\nb' }, { now }), null)
  assert.equal(validatePairReject({ ...good, inviteId: 123 }, { now }), null)
  // from: required object with a valid identity.
  assert.equal(validatePairReject({ ...good, from: null }, { now }), null)
  assert.equal(validatePairReject({ ...good, from: 'dev-rej' }, { now }), null)
  assert.equal(validatePairReject({ ...good, from: { ...good.from, deviceId: '' } }, { now }), null)
  assert.equal(validatePairReject({ ...good, from: { ...good.from, deviceId: 123 } }, { now }), null)
  assert.equal(validatePairReject({ ...good, from: { ...good.from, name: 123 } }, { now }), null)
})

test('UDP：respond 单播 pair.accept / pair.reject，钩子收到规范化报文与来源 meta', async (t) => {
  const { core: coreA } = makeCore('dev-resp-a', 'Responder', 8788, ['10.1.1.2'])
  const { core: coreB, hooks: hooksB } = makeCore('dev-resp-b', 'Inviter', 8790)
  const b = new DiscoveryService(coreB, { port: 0, host: '127.0.0.1', intervalMs: 60_000, sendAddresses: [] })
  t.after(() => b.stop())
  const bPort = await b.start()
  const a = new DiscoveryService(coreA, { port: 0, host: '127.0.0.1', intervalMs: 60_000, sendAddresses: [] })
  t.after(() => a.stop())
  const aPort = await a.start()
  const now = Date.now()

  const accept = {
    type: PAIR_ACCEPT_TYPE, inviteId: 'inv-resp-1',
    from: { deviceId: 'dev-resp-a', name: 'Responder', platform: process.platform, lanPort: 8788, lanAddrs: ['10.1.1.2'] },
    expiresAt: now + 60_000,
  }
  assert.equal(a.respond({ host: '127.0.0.1', port: bPort }, accept), true)
  await waitFor(() => hooksB.accepts.length === 1, { label: 'B got pair.accept' })
  const gotAccept = hooksB.accepts[0]
  assert.deepEqual(gotAccept.invite, accept, 'normalized accept matches the sent payload')
  assert.deepEqual(gotAccept.meta, { host: '127.0.0.1', port: aPort }, 'meta is the UDP source endpoint')

  const reject = {
    type: PAIR_REJECT_TYPE, inviteId: 'inv-resp-2',
    from: { deviceId: 'dev-resp-a', name: 'Responder' },
    expiresAt: now + 60_000,
  }
  assert.equal(a.respond({ host: '127.0.0.1', port: bPort }, reject), true)
  await waitFor(() => hooksB.rejects.length === 1, { label: 'B got pair.reject' })
  const gotReject = hooksB.rejects[0]
  assert.deepEqual(gotReject.invite, reject, 'normalized reject matches the sent payload')
  assert.deepEqual(gotReject.meta, { host: '127.0.0.1', port: aPort }, 'meta is the UDP source endpoint')
  assert.equal(hooksB.invites.length, 0, 'accept/reject never trigger onPairInvite')
})

test('UDP：伪造/过期/自身的 pair.accept / pair.reject 不触发钩子，随后合法报文送达', async (t) => {
  const { core, hooks } = makeCore('self-acc', 'Self', 8788)
  const svc = new DiscoveryService(core, { port: 0, host: '127.0.0.1', intervalMs: 60_000, sendAddresses: [] })
  t.after(() => svc.stop())
  const port = await svc.start()
  const raw = await rawSocket(t)
  const now = Date.now()
  const accept = {
    type: PAIR_ACCEPT_TYPE, inviteId: 'ia1',
    from: { deviceId: 'dev-other', name: 'Other', platform: 'linux', lanPort: 8788, lanAddrs: ['192.168.9.9'] },
    expiresAt: now + 60_000,
  }
  const reject = {
    type: PAIR_REJECT_TYPE, inviteId: 'ir1',
    from: { deviceId: 'dev-other', name: 'Other' },
    expiresAt: now + 60_000,
  }
  const { from: _omitAcceptFrom, ...acceptNoFrom } = accept
  const { from: _omitRejectFrom, ...rejectNoFrom } = reject
  await sendRaw(raw, { ...accept, expiresAt: now - 1000 }, port)
  await sendRaw(raw, { ...accept, from: { ...accept.from, deviceId: 'self-acc' } }, port)
  await sendRaw(raw, { ...accept, inviteId: '' }, port)
  await sendRaw(raw, acceptNoFrom, port)
  await sendRaw(raw, { ...accept, from: { ...accept.from, lanPort: 0 } }, port)
  await sendRaw(raw, { ...accept, from: { ...accept.from, lanAddrs: 'not-an-array' } }, port)
  await sendRaw(raw, { ...accept, type: 'pair.accepted' }, port)
  await sendRaw(raw, { ...reject, expiresAt: now - 1000 }, port)
  await sendRaw(raw, { ...reject, from: { ...reject.from, deviceId: 'self-acc' } }, port)
  await sendRaw(raw, rejectNoFrom, port)
  await sendRaw(raw, { ...reject, inviteId: '   ' }, port)
  await sendRaw(raw, { ...reject, type: 'pair.rejected' }, port)
  await sendRaw(raw, [accept], port)
  await sendRaw(raw, 'garbage', port)
  await delay(120)
  assert.equal(hooks.accepts.length, 0, 'no invalid accept delivered')
  assert.equal(hooks.rejects.length, 0, 'no invalid reject delivered')
  assert.equal(hooks.invites.length, 0, 'invalid accept/reject never leak into onPairInvite')

  await sendRaw(raw, accept, port)
  await sendRaw(raw, reject, port)
  await waitFor(() => hooks.accepts.length === 1 && hooks.rejects.length === 1, { label: 'valid accept/reject delivered' })
  assert.equal(hooks.accepts[0].invite.inviteId, 'ia1')
  assert.equal(hooks.accepts[0].meta.host, '127.0.0.1')
  assert.equal(hooks.accepts[0].meta.port, raw.address().port)
  assert.equal(hooks.rejects[0].invite.inviteId, 'ir1')
  assert.equal(hooks.rejects[0].meta.port, raw.address().port)
})

test('respond()：非法 target 或服务停止返回 false，合法发送不修改 payload', async (t) => {
  const { core: coreA } = makeCore('dev-rsvp-a', 'Sender', 8788, ['127.0.0.1'])
  const { core: coreB, hooks: hooksB } = makeCore('dev-rsvp-b', 'Receiver', 8790)
  const b = new DiscoveryService(coreB, { port: 0, host: '127.0.0.1', intervalMs: 60_000, sendAddresses: [] })
  t.after(() => b.stop())
  const bPort = await b.start()
  const a = new DiscoveryService(coreA, { port: 0, host: '127.0.0.1', intervalMs: 60_000, sendAddresses: [] })
  t.after(() => a.stop())
  await a.start()

  const payload = {
    type: PAIR_ACCEPT_TYPE, inviteId: 'inv-rsvp-1',
    from: { deviceId: 'dev-rsvp-a', name: 'Sender', platform: process.platform, lanPort: 8788, lanAddrs: ['127.0.0.1'] },
    expiresAt: Date.now() + 60_000,
  }
  const snapshot = JSON.stringify(payload)
  // Not started yet → false.
  const idle = new DiscoveryService(coreA, { port: 0, host: '127.0.0.1', sendAddresses: [] })
  assert.equal(idle.respond({ host: '127.0.0.1', port: bPort }, payload), false, 'not started')
  // Invalid targets → false, nothing sent.
  assert.equal(a.respond({ host: '', port: 0 }, payload), false)
  assert.equal(a.respond({ host: '   ', port: bPort }, payload), false)
  assert.equal(a.respond({ host: 123, port: bPort }, payload), false)
  assert.equal(a.respond({ host: '127.0.0.1', port: 0 }, payload), false)
  assert.equal(a.respond({ host: '127.0.0.1', port: 65536 }, payload), false)
  assert.equal(a.respond({ host: '127.0.0.1', port: 1234.5 }, payload), false)
  assert.equal(a.respond({ host: '127.0.0.1', port: '1234' }, payload), false)
  assert.equal(a.respond(null, payload), false)
  assert.equal(a.respond('127.0.0.1:1234', payload), false)
  await delay(80)
  assert.equal(hooksB.accepts.length, 0, 'invalid targets send nothing')

  // Valid target: delivered intact, payload not mutated.
  const frozen = Object.freeze({ ...payload, from: Object.freeze({ ...payload.from, lanAddrs: Object.freeze([...payload.from.lanAddrs]) }) })
  assert.equal(a.respond({ host: '127.0.0.1', port: bPort }, frozen), true)
  await waitFor(() => hooksB.accepts.length === 1, { label: 'valid respond delivered' })
  assert.deepEqual(hooksB.accepts[0].invite, payload)
  assert.equal(JSON.stringify(payload), snapshot, 'payload unchanged')
  assert.equal(JSON.stringify(frozen), snapshot, 'frozen payload unchanged')

  // After stop() → false, and nothing else arrives.
  a.stop()
  assert.equal(a.respond({ host: '127.0.0.1', port: bPort }, payload), false, 'stopped')
  await delay(80)
  assert.equal(hooksB.accepts.length, 1, 'no datagram after stop')
})

