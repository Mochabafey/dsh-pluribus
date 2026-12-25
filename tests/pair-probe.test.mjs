/**
 * No-code probe ("搜索" step of manual pairing): pair.probe({host, port}).
 *
 * Security constraints under test:
 *   1. a probe never establishes trust (no conn in `lan.conns`, no acceptLanHello,
 *      no peer card in state.peers on either side);
 *   2. a probe never consumes or burns the peer's pairing code (lanPairCode /
 *      lanPairFails / lanPairBurned untouched, even after many probes);
 *   3. a probe never bypasses the code — after probing you still need the code
 *      to actually pair;
 *   4. the probe reply carries no code, private key or other credential.
 *
 * Loopback + ephemeral ports only (never 8788 / 8789).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { PluribusCore } from '../src/host/core.js'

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

/** A raw TCP listener that accepts and never answers (probe timeout). */
async function silentServer() {
  const sockets = new Set()
  const srv = net.createServer((sock) => { sockets.add(sock); sock.on('close', () => sockets.delete(sock)) })
  await new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(0, '127.0.0.1', resolve) })
  return { port: srv.address().port, close: () => { for (const s of sockets) s.destroy(); srv.close() } }
}

/** Start a real core on loopback with an ephemeral LAN port (no discovery). */
async function startCore(t, name, { lan = true } = {}) {
  const home = mkdtempSync(path.join(os.tmpdir(), `pluribus-probe-${name}-`))
  process.env.DSH_HOME = home
  const ctx = {
    get: () => undefined,
    effect(fn) { fn(); return () => {} },
    on: () => () => {},
    agents: { get: () => undefined },
    sessions: { get: () => undefined },
  }
  const core = new PluribusCore(ctx, {
    deviceName: name,
    dispatchPolicy: 'auto',
    lan,
    lanPort: 0,
    discovery: false,
    dialIntervalMs: 60_000,
  }, { warn() {} })
  await core.start()
  t.after(() => {
    try { core.stop() } catch { /* ignore */ }
    try { rmSync(home, { recursive: true, force: true }) } catch { /* ignore */ }
  })
  return core
}

test('probe success: returns the peer deviceId/name/endpoints; neither side stores a peer or a connection', async (t) => {
  const a = await startCore(t, 'Probe-A')
  const b = await startCore(t, 'Probe-B')
  const code = b.newLanPairCode({ force: true })
  const failsBefore = Number(b.state.lanPairFails) || 0

  const res = await a.probePair({ host: '127.0.0.1', port: b.lanPort })
  assert.equal(res.ok, true, `probe ok: ${JSON.stringify(res)}`)
  assert.equal(res.deviceId, b.deviceId)
  assert.equal(res.name, 'Probe-B')
  assert.equal(res.lanPort, b.lanPort)
  assert.ok(Array.isArray(res.lanAddrs) && res.lanAddrs.length > 0, 'peer LAN addrs reported')
  // endpoints are lanAddrs × the peer's lanPort (the machine's real LAN address, not loopback).
  assert.ok(res.endpoints.includes(`${res.lanAddrs[0]}:${b.lanPort}`), 'endpoints built from lanAddrs × lanPort')
  assert.deepEqual(res.endpoints, res.lanAddrs.map(a => `${a}:${b.lanPort}`))

  // No trust established on either side.
  assert.equal(b.state.peers[a.deviceId], undefined, 'probed device is NOT a peer of B')
  assert.equal(a.state.peers[b.deviceId], undefined, 'prober did NOT adopt B as a peer')
  assert.equal(a.lan.isConnected(b.deviceId), false)
  assert.equal(b.lan.isConnected(a.deviceId), false)
  // Give the server a moment to run its close path.
  await waitFor(() => b.lan.conns.size === 0 && b.lan.pending.size === 0, { label: 'server conns/pending empty after probe' })
  assert.equal(a.lan.conns.size, 0)
  assert.equal(a.lan.pending.size, 0)
  // The pairing code is untouched.
  assert.equal(b.state.lanPairCode, code, 'probe does not consume the code')
  assert.equal(Number(b.state.lanPairFails) || 0, failsBefore, 'probe does not count as a wrong guess')
  assert.equal(b.state.lanPairBurned, false)
  assert.equal(b.pairInfo().state, 'open')
})

test('probe does not burn the code: 20 probes later the same code still pairs', async (t) => {
  const a = await startCore(t, 'Probe20-A')
  const b = await startCore(t, 'Probe20-B')
  const code = b.newLanPairCode({ force: true })
  const failsBefore = Number(b.state.lanPairFails) || 0
  for (let i = 0; i < 20; i += 1) {
    const r = await a.probePair({ host: '127.0.0.1', port: b.lanPort })
    assert.equal(r.ok, true, `probe #${i + 1} ok`)
  }
  assert.equal(b.state.lanPairCode, code, 'code still open after 20 probes')
  assert.equal(Number(b.state.lanPairFails) || 0, failsBefore, 'lanPairFails unchanged after 20 probes')
  assert.equal(b.state.lanPairBurned, false)
  assert.equal(b.pairInfo().state, 'open')
  assert.equal(b.state.peers[a.deviceId], undefined)

  // And the real pairing still works with that very code.
  const ok = await a.lan.connect('127.0.0.1', b.lanPort, null, code)
  assert.equal(ok, true, 'pairing with the original code still succeeds after 20 probes')
  await waitFor(() => b.state.peers[a.deviceId] !== undefined && a.state.peers[b.deviceId] !== undefined, { label: 'paired after probes' })
})

test('probe does not bypass pairing: a probe never authenticates; a wrong code is still rejected', async (t) => {
  const a = await startCore(t, 'ProbeBypass-A')
  const b = await startCore(t, 'ProbeBypass-B')
  const code = b.newLanPairCode({ force: true })
  const r = await a.probePair({ host: '127.0.0.1', port: b.lanPort })
  assert.equal(r.ok, true)
  assert.equal(b.state.peers[a.deviceId], undefined)
  assert.equal(a.lan.isConnected(b.deviceId), false)
  // Wrong code still fails, and it counts as a wrong guess (normal hello path).
  const wrong = await a.lan.connect('127.0.0.1', b.lanPort, null, '000000')
  assert.equal(wrong, false, 'wrong code after a probe is still rejected')
  assert.equal(b.state.peers[a.deviceId], undefined)
  assert.equal(b.state.lanPairCode, code, 'wrong code does not consume the code')
  assert.equal(Number(b.state.lanPairFails), 1, 'the wrong pairing attempt is counted as usual')
  // Right code then pairs.
  const ok = await a.lan.connect('127.0.0.1', b.lanPort, null, code)
  assert.equal(ok, true)
  await waitFor(() => b.state.peers[a.deviceId] !== undefined, { label: 'peer stored after real pairing' })
})

test('probe failure reasons: invalid input, lan-off, closed port, timeout', async (t) => {
  const a = await startCore(t, 'ProbeFail-A')
  const noLan = await startCore(t, 'ProbeFail-NoLan', { lan: false })

  // invalid host/port — never throws, concrete reason + Chinese message
  for (const bad of [{ host: '', port: 8788 }, { host: '127.0.0.1', port: 0 }, { host: '127.0.0.1', port: 70000 }, { host: '   ', port: 8788 }]) {
    const r = await a.probePair(bad)
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'invalid-host-port')
    assert.match(r.error, /IP/)
  }
  // LAN listener not running on this side
  const off = await noLan.probePair({ host: '127.0.0.1', port: 8788 })
  assert.equal(off.ok, false)
  assert.equal(off.reason, 'lan-off')
  assert.ok(typeof off.error === 'string' && off.error.length > 0)

  // Nothing listening on that port → unreachable or refused (both are concrete).
  const closedPort = await freePort()
  const closed = await a.probePair({ host: '127.0.0.1', port: closedPort })
  assert.equal(closed.ok, false)
  assert.ok(['unreachable', 'refused'].includes(closed.reason), `closed port reason is concrete: ${closed.reason}`)
  assert.ok(typeof closed.error === 'string' && closed.error.length > 0)

  // A TCP server that accepts but never speaks WebSocket → our own timeout.
  const silent = await silentServer()
  t.after(() => silent.close())
  const started = Date.now()
  const timedOut = await a.probePair({ host: '127.0.0.1', port: silent.port, timeoutMs: 150 })
  const took = Date.now() - started
  assert.equal(timedOut.ok, false)
  assert.equal(timedOut.reason, 'timeout')
  assert.ok(took < 2500, `timeout honoured quickly (${took}ms)`)
  assert.match(timedOut.error, /超时/)
})

test('lan.probe reply carries no code / key / credential and is not a welcome or frame', async (t) => {
  const b = await startCore(t, 'ProbeSecrets-B')
  const code = b.newLanPairCode({ force: true })
  // Raw WebSocket client so we see exactly what the server sends the prober.
  const ws = new WebSocket(`ws://127.0.0.1:${b.lanPort}/pluribus`)
  const messages = []
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({ type: 'lan.hello', protocol: 1, probe: true, deviceId: 'probe-x', name: 'X' }))
      resolve()
    })
    ws.addEventListener('error', () => reject(new Error('ws error')))
    ws.addEventListener('message', (ev) => { try { messages.push(JSON.parse(String(ev.data))) } catch { /* ignore */ } })
  })
  await waitFor(() => messages.length >= 1, { label: 'probe reply received' })
  // Wait for the server to finish closing.
  await waitFor(() => b.lan.pending.size === 0 && b.lan.conns.size === 0, { label: 'probe conn closed' })
  await delay(50)

  assert.equal(messages.length, 1, 'exactly one reply (no welcome/frame follows)')
  const reply = messages[0]
  assert.equal(reply.type, 'lan.probe')
  assert.equal(reply.protocol, 1)
  assert.equal(reply.deviceId, b.deviceId)
  assert.equal(reply.name, 'ProbeSecrets-B')
  assert.equal(reply.lanPort, b.lanPort)
  assert.ok(Array.isArray(reply.lanAddrs))
  // Only the public LAN identity fields.
  assert.deepEqual(Object.keys(reply).sort(), ['deviceId', 'lanAddrs', 'lanPort', 'name', 'protocol', 'type'])
  const text = JSON.stringify(reply)
  for (const secret of [code, 'pairCode', 'privateKey', 'publicKey', 'boxKey', 'card', 'settings', 'deviceKey', 'sig']) {
    assert.equal(text.includes(secret), false, `probe reply must not leak ${secret}`)
  }
  // The probing client never became a peer.
  assert.equal(b.state.peers['probe-x'], undefined)
  assert.equal(b.state.lanPairCode, code, 'raw probe did not consume the code')
  try { ws.close() } catch { /* ignore */ }
})

test('pair.probe RPC routes to core.probePair (payload passthrough) via index.js', async (t) => {
  const { apply } = await import('../index.js')
  const home = mkdtempSync(path.join(os.tmpdir(), 'pluribus-probe-rpc-'))
  process.env.DSH_HOME = home
  const disposers = []
  let route = null
  let core = null
  const ctx = {
    get(name) {
      if (name === 'connection') return { fetch: { register(r) { route = r; return () => {} } } }
      return undefined
    },
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); return () => {} },
    on() { return () => {} },
    tools: { register() { return () => {} } },
    provide(name, value) { if (name === 'pluribus') core = value },
    inject(deps, cb) { cb({ get: () => undefined }) },
    logger: { warn() {} },
    agents: { get: () => undefined },
    sessions: { get: () => undefined },
  }
  apply(ctx, { deviceName: 'ProbeRpc-Test', lan: false, discovery: false })
  await waitFor(() => route && core && core.statePath && core.timeoutTimer, { label: 'rpc host started' })
  t.after(() => {
    for (const d of [...disposers].reverse()) { try { d() } catch { /* ignore */ } }
    try { core?.stop() } catch { /* ignore */ }
    try { rmSync(home, { recursive: true, force: true }) } catch { /* ignore */ }
  })
  const seen = []
  core.probePair = async (payload) => { seen.push(payload); return { ok: true, deviceId: 'peer-x', name: 'Peer X', endpoints: ['10.0.0.9:8788'] } }
  const response = await route.fetch(new Request('http://localhost/api/pluribus', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      type: 'client-request', rpcId: 'rpc-1', method: 'pluribus',
      payload: { method: 'pair.probe', payload: { host: '10.0.0.9', port: 8788 } },
    }),
  }))
  const body = await response.json()
  assert.equal(body.result.ok, true)
  assert.deepEqual(body.result.value, { ok: true, deviceId: 'peer-x', name: 'Peer X', endpoints: ['10.0.0.9:8788'] })
  assert.deepEqual(seen, [{ host: '10.0.0.9', port: 8788, timeoutMs: undefined }])
})
