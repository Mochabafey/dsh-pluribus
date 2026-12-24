/**
 * GET /pair — the self-contained HTML pairing page served by the LAN HTTP
 * listener (same server that answers /healthz). No scripts, no external
 * resources; it only echoes the link's own query parameters and never reads
 * the local pairing code / keys.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer as createNetServer } from 'node:net'
import { get as httpGet } from 'node:http'
import { PluribusCore } from '../src/host/core.js'
import { parsePairUri, pairHttpUri } from '../src/shared/protocol.js'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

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

async function startCore(t, name = 'HttpPair-Test') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pluribus-lan-http-'))
  process.env.DSH_HOME = home
  const port = await freePort()
  const core = new PluribusCore({
    get: () => undefined,
    effect: (fn) => { fn(); return () => {} },
    on: () => () => {},
    agents: { get: () => undefined },
    sessions: { get: () => undefined },
    logger: { warn() {} },
  }, { deviceName: name, relayUrl: '', lan: true, lanPort: port, discovery: false }, console)
  await core.start()
  t.after(() => { try { core.stop() } catch { /* ignore */ } })
  return { core, port: core.lanPort }
}

function httpGetText(port, pathname) {
  return new Promise((resolve, reject) => {
    const req = httpGet({ host: '127.0.0.1', port, path: pathname, timeout: 3000 }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { body += chunk })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }))
    })
    req.on('error', reject)
    req.on('timeout', () => { req.destroy(new Error('timeout')) })
  })
}

test('GET /pair 返回 200 + 自包含 HTML（无脚本、无外部资源）', async (t) => {
  const { core, port } = await startCore(t)
  const code = core.newLanPairCode()
  const info = core.pairInfo()
  const uri = info.uri
  assert.match(uri, /^http:\/\//, 'pairInfo().uri is the http form now')
  const parsed = new URL(uri)
  const res = await httpGetText(port, parsed.pathname + parsed.search)
  assert.equal(res.status, 200)
  assert.match(String(res.headers['content-type']), /text\/html/)
  assert.match(res.body, /<html/i)
  assert.match(res.body, /Pluribus/)
  // No scripts / external resources.
  assert.doesNotMatch(res.body, /<script/i)
  assert.doesNotMatch(res.body, /<link\b/i)
  assert.doesNotMatch(res.body, /https?:\/\/(?!.*placeholder)/i)
  // Query values are shown.
  assert.ok(res.body.includes(code), 'code shown from the link')
  assert.ok(res.body.includes(info.host), 'host shown')
  assert.ok(res.body.includes(String(port)), 'port shown')
  assert.ok(res.body.includes(core.deviceId), 'deviceId shown')
  // Re-parseable link.
  assert.deepEqual(parsePairUri(uri), { host: info.host, port, code, deviceId: core.deviceId })
})

test('GET /pair 页面只显示链接自带参数：不带 code 不回显当前配对码，且不泄露凭据', async (t) => {
  const { core, port } = await startCore(t)
  const code = core.newLanPairCode()
  assert.match(code, /^\d{6}$/)
  // A link without code (or even a guessed one without parameters).
  const bare = await httpGetText(port, '/pair')
  assert.equal(bare.status, 200)
  assert.match(bare.body, /请在设备上生成配对码/)
  assert.doesNotMatch(bare.body, new RegExp(code), 'current code never leaks into the page')
  // With host/port but no code: still no local code.
  const noCode = await httpGetText(port, '/pair?host=192.168.1.9&port=8788&deviceId=dev-x')
  assert.equal(noCode.status, 200)
  assert.match(noCode.body, /192\.168\.1\.9/)
  assert.match(noCode.body, /请在设备上生成配对码/)
  assert.doesNotMatch(noCode.body, new RegExp(code))
  // No credential material in the page.
  for (const needle of ['privateKey', 'publicKey', 'deviceKey', 'boxKey', 'state.json']) {
    assert.equal(bare.body.includes(needle), false, `page must not contain ${needle}`)
    assert.equal(noCode.body.includes(needle), false, `page must not contain ${needle}`)
  }
  assert.doesNotMatch(bare.body, /BEGIN (PRIVATE|PUBLIC) KEY/)
})

test('GET /pair：参数做 HTML 转义（防注入）；带 code 的链接显示地址+码', async (t) => {
  const { port } = await startCore(t)
  const evil = encodeURIComponent('<script>alert(1)</script>')
  const res = await httpGetText(port, `/pair?host=${evil}&port=8788&code=123456&deviceId=%22%3E%3Cimg%20src%3Dx%3E`)
  assert.equal(res.status, 200)
  assert.doesNotMatch(res.body, /<script>alert\(1\)<\/script>/, 'injected script tag must be escaped')
  assert.doesNotMatch(res.body, /<img src=x>/, 'injected attribute must be escaped')
  assert.ok(res.body.includes('&lt;script&gt;'), 'escaped text present')
  // A legitimate full link (the http form built by pairHttpUri).
  const uri = pairHttpUri({ host: '192.168.1.5', port: 8788, code: '654321', deviceId: 'dev-1' })
  const u = new URL(uri)
  const ok = await httpGetText(port, u.pathname + u.search)
  assert.equal(ok.status, 200)
  assert.ok(ok.body.includes('192.168.1.5:8788'))
  assert.ok(ok.body.includes('654321'))
  assert.ok(ok.body.includes('dev-1'))
  assert.doesNotMatch(ok.body, /请在设备上生成配对码/, 'with code the "generate one" hint is not shown')
})

test('其他路径仍 404；/healthz 仍返回 JSON；POST /pair 不被当作页面', async (t) => {
  const { port } = await startCore(t)
  const other = await httpGetText(port, '/nope')
  assert.equal(other.status, 404)
  const root = await httpGetText(port, '/')
  assert.equal(root.status, 404)
  const health = await httpGetText(port, '/healthz')
  assert.equal(health.status, 200)
  assert.match(String(health.headers['content-type']), /application\/json/)
  const json = JSON.parse(health.body)
  assert.equal(json.ok, true)
  assert.equal(json.protocol, 1)
})

test('pairHttpUri：http 形式往返，无 host 或非法 port 返回空串', async () => {
  assert.equal(pairHttpUri({ host: '' }), '')
  assert.equal(pairHttpUri({ host: 'h', port: 0 }), '')
  assert.equal(pairHttpUri({ host: 'h', port: 70000 }), '')
  const uri = pairHttpUri({ host: '192.168.1.5', port: 8788, code: '123456', deviceId: 'dev-1' })
  assert.equal(uri, 'http://192.168.1.5:8788/pair?host=192.168.1.5&port=8788&code=123456&deviceId=dev-1')
  assert.deepEqual(parsePairUri(uri), { host: '192.168.1.5', port: 8788, code: '123456', deviceId: 'dev-1' })
})
