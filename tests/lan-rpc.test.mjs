/**
 * LAN pairing RPC routes through index.js: lan.pairCode / lan.pair.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { apply } from '../index.js'

async function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
  })
}

test('lan.pairCode / lan.pair RPC routes work and validate input', async (t) => {
  const port = await freePort()
  const home = mkdtempSync(path.join(os.tmpdir(), 'pluribus-lanrpc-'))
  process.env.DSH_HOME = home
  let route
  let core
  const ctx = {
    get(n) { return n === 'connection' ? { fetch: { register(r) { route = r; return () => {} } } } : undefined },
    effect(fn) { fn(); return () => {} }, on: () => () => {},
    provide(n, v) { if (n === 'pluribus') core = v },
    tools: { register: () => () => {} }, logger: { warn() {} },
  }
  apply(ctx, { deviceName: 'LanRpcTest', lan: true, lanPort: port })
  t.after(() => { try { core?.stop() } catch {} try { rmSync(home, { recursive: true, force: true }) } catch {} })
  for (let i = 0; i < 50 && !core?.lanReady; i++) await new Promise(r => setTimeout(r, 20))
  const call = async (method, payload) => {
    const req = new Request('http://x/api/pluribus', { method: 'POST', body: JSON.stringify({ type: 'client-request', rpcId: 'r', method: 'pluribus', payload: { method, payload } }) })
    const res = await route.fetch(req)
    return res.json()
  }
  const code = await call('lan.pairCode', {})
  assert.equal(code.result.ok, true)
  assert.match(String(code.result.value.code), /^\d{6}$/)
  // The same call hands back what the UI needs to render the pairing QR code.
  const info = code.result.value
  assert.equal(info.port, port)
  assert.equal(info.deviceId, core.deviceId)
  assert.ok(Array.isArray(info.endpoints) && info.endpoints.length > 0, 'LAN endpoints listed')
  assert.ok(info.expiresAt > Date.now(), 'expiry is in the future')
  assert.match(info.uri, /^pluribus:\/\/pair\?/)
  const q = new URLSearchParams(info.uri.slice('pluribus://pair?'.length))
  assert.equal(q.get('code'), info.code)
  assert.equal(q.get('port'), String(port))
  assert.equal(q.get('deviceId'), core.deviceId)
  assert.ok(info.endpoints.includes(`${q.get('host')}:${port}`), 'QR host is one of our LAN addresses')
  const ok = await call('lan.pair', { host: '127.0.0.1', port: port + 100, code: code.result.value.code })
  assert.equal(ok.result.ok, true)
  // pairViaLan now resolves to a Promise<boolean> (0.5): the dial fails when nobody is listening there.
  assert.equal(typeof ok.result.value, 'boolean')
  const bad = await call('lan.pair', { host: '', port: 0 })
  assert.equal(bad.result.ok, false)
  assert.match(bad.result.error.message, /invalid host or port/)
  const bad2 = await call('lan.pair', { host: '127.0.0.1', port: 99999 })
  assert.equal(bad2.result.ok, false)
})
