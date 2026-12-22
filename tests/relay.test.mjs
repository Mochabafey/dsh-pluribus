/**
 * Relay integration tests: spawn relay/server.js on an ephemeral port and talk
 * to it with Node's global WebSocket client (no dependencies).
 *
 * Each test gets its own relay process (so token / limits can differ) and
 * cleans up sockets + child in t.after(). Total runtime is well under 20s.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer as createNetServer } from 'node:net'
import { get as httpGet } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { RELAY, PROTOCOL } from '../src/shared/protocol.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const relayPath = path.join(here, '..', 'relay', 'server.js')

/**
 * Race `promise` against a cleared timer (plain Promise.race would leave the
 * losing timer pending and keep the test process alive for its full duration).
 */
async function withTimeout(promise, ms, timeoutValue) {
  let timer
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(timeoutValue), ms) })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    clearTimeout(timer)
  }
}

async function waitFor(fn, { timeoutMs = 3000, intervalMs = 15, label = 'condition' } = {}) {
  const started = Date.now()
  for (;;) {
    if (await fn()) return
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await delay(intervalMs)
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createNetServer()
    srv.unref()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

/** Tiny HTTP GET helper (connection: close so keep-alive sockets never hold the test process). */
function httpRequest(url, { timeoutMs = 1500 } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpGet(url, { headers: { connection: 'close' }, timeout: timeoutMs }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { body += chunk })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: body }))
    })
    req.on('timeout', () => req.destroy(new Error(`http timeout: ${url}`)))
    req.on('error', reject)
  })
}

class RelayClient {
  constructor(ws) {
    this.ws = ws
    this.inbox = []
    this.consumed = new Set()
    this.closedInfo = null
    this.closed = new Promise((resolve) => {
      ws.addEventListener('close', (ev) => {
        this.closedInfo = { code: ev.code, reason: ev.reason }
        resolve(this.closedInfo)
      })
    })
    ws.addEventListener('message', (ev) => {
      try { this.inbox.push(JSON.parse(String(ev.data))) } catch { this.inbox.push({ type: '__unparseable__', raw: String(ev.data) }) }
    })
    // Rejected handshakes / server-side destroy can fire an error before close.
    ws.addEventListener('error', () => {})
  }

  send(obj) { this.ws.send(JSON.stringify(obj)) }

  hello(fields = {}) {
    this.send({ type: RELAY.hello, protocol: PROTOCOL, ...fields })
  }

  /** Wait for the next (unconsumed) message matching predicate. */
  async next(predicate = () => true, { label = 'message', timeoutMs = 3000 } = {}) {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const index = this.inbox.findIndex((m, i) => !this.consumed.has(i) && predicate(m))
      if (index >= 0) {
        this.consumed.add(index)
        return this.inbox[index]
      }
      if (Date.now() > deadline) {
        throw new Error(`timed out waiting for ${label}; closed=${JSON.stringify(this.closedInfo)}; inbox=${JSON.stringify(this.inbox).slice(0, 800)}`)
      }
      await delay(10)
    }
  }

  async waitClosed(timeoutMs = 3000) {
    const timeout = Symbol('timeout')
    const result = await withTimeout(this.closed, timeoutMs, timeout)
    if (result === timeout) throw new Error(`timed out waiting for socket close; inbox=${JSON.stringify(this.inbox).slice(0, 500)}`)
    return result
  }

  async close() {
    const state = this.ws.readyState
    if (state !== WebSocket.CLOSED && state !== WebSocket.CLOSING) {
      try { this.ws.close() } catch { /* ignore */ }
    }
    await withTimeout(this.closed, 500, null)
  }
}

async function openClient(port, { deviceId, name = deviceId, token, card, hello = true } = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/pluribus`)
  const client = new RelayClient(ws)
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true })
    ws.addEventListener('error', () => reject(new Error(`websocket failed to open on port ${port}`)), { once: true })
  })
  if (hello) {
    client.hello({
      deviceId, name, token,
      card: card || { name, deviceId, kind: 'desktop', lanEndpoints: [] },
    })
  }
  return client
}

async function startRelay(t, env = {}) {
  const port = await freePort()
  const child = spawn(process.execPath, [relayPath], {
    env: {
      ...process.env,
      PLURIBUS_RELAY_HOST: '127.0.0.1',
      PLURIBUS_RELAY_PORT: String(port),
      PLURIBUS_RELAY_TOKEN: '',
      PLURIBUS_MAX_FRAME: '',
      PLURIBUS_OFFLINE_TTL_MS: '',
      PLURIBUS_OFFLINE_MAX: '',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.on('data', chunk => { output += String(chunk) })
  child.stderr.on('data', chunk => { output += String(chunk) })

  const relay = {
    port,
    child,
    wsUrl: `ws://127.0.0.1:${port}/pluribus`,
    httpUrl: `http://127.0.0.1:${port}`,
    clients: new Set(),
    async health() {
      const res = await httpRequest(`${relay.httpUrl}/healthz`)
      return { status: res.status, headers: res.headers, body: JSON.parse(res.text) }
    },
    async connect(opts = {}) {
      const client = await openClient(port, opts)
      relay.clients.add(client)
      return client
    },
  }

  t.after(async () => {
    await Promise.allSettled([...relay.clients].map(c => c.close()))
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit').catch(() => {})
      child.kill('SIGTERM')
      await withTimeout(exited, 800, null)
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL')
        await withTimeout(exited, 500, null)
      }
    }
  })

  // Wait until /healthz answers, failing fast with the relay's output if it died.
  await waitFor(async () => {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`relay exited before becoming healthy (code=${child.exitCode}, signal=${child.signalCode}): ${output}`)
    }
    try {
      const res = await httpRequest(`${relay.httpUrl}/healthz`, { timeoutMs: 500 })
      return res.status === 200
    } catch {
      return false
    }
  }, { timeoutMs: 5000, label: `relay on port ${port} to become healthy (output: ${output})` })

  return relay
}

test('relay：两个设备 hello 后收到 welcome/peers，devices 广播可见，send 帧双向转发', async (t) => {
  const relay = await startRelay(t)

  const a = await relay.connect({ deviceId: 'dev-a', name: 'Mac-A' })
  const welcomeA = await a.next(m => m.type === RELAY.welcome, { label: 'A welcome' })
  assert.equal(welcomeA.protocol, PROTOCOL)
  assert.equal(welcomeA.peers['dev-a'].name, 'Mac-A')
  assert.equal(welcomeA.peers['dev-a'].deviceId, 'dev-a')

  const b = await relay.connect({ deviceId: 'dev-b', name: 'Win-B' })
  const welcomeB = await b.next(m => m.type === RELAY.welcome, { label: 'B welcome' })
  assert.equal(welcomeB.protocol, PROTOCOL)
  assert.deepEqual(Object.keys(welcomeB.peers).sort(), ['dev-a', 'dev-b'])
  assert.equal(welcomeB.peers['dev-a'].name, 'Mac-A')
  assert.equal(welcomeB.peers['dev-b'].name, 'Win-B')
  assert.equal(welcomeB.peers['dev-a'].online, true)

  // A 随后收到 devices 广播，里面出现 B
  const devicesA = await a.next(m => m.type === RELAY.devices && m.peers?.['dev-b'], { label: 'A devices broadcast with B' })
  assert.equal(devicesA.peers['dev-b'].name, 'Win-B')
  assert.deepEqual(Object.keys(devicesA.peers).sort(), ['dev-a', 'dev-b'])

  // A -> B
  const frameAB = { type: 'room.message', roomId: 'room-1', message: { id: 'm1', text: 'hello B' } }
  a.send({ type: RELAY.send, to: 'dev-b', frame: frameAB })
  const gotAB = await b.next(m => m.type === RELAY.frame, { label: 'B receives frame from A' })
  assert.equal(gotAB.from, 'dev-a')
  assert.deepEqual(gotAB.frame, frameAB)

  // B -> A
  const frameBA = { type: 'card', card: { deviceId: 'dev-b', name: 'Win-B' } }
  b.send({ type: RELAY.send, to: 'dev-a', frame: frameBA })
  const gotBA = await a.next(m => m.type === RELAY.frame, { label: 'A receives frame from B' })
  assert.equal(gotBA.from, 'dev-b')
  assert.deepEqual(gotBA.frame, frameBA)

  // 设备下线后，另一侧收到不含它的 devices 广播
  await b.close()
  const devicesAfterB = await a.next(
    m => m.type === RELAY.devices && !m.peers?.['dev-b'] && m.peers?.['dev-a'],
    { label: 'A devices broadcast after B left' },
  )
  assert.deepEqual(Object.keys(devicesAfterB.peers), ['dev-a'])
})

test('relay：设置 PLURIBUS_RELAY_TOKEN 后，错误/缺失 token 被拒绝并断开；正确 token 可用；未 hello 的 send 被拒', async (t) => {
  const relay = await startRelay(t, { PLURIBUS_RELAY_TOKEN: 'top-secret-token' })

  // 1) 错误 token
  const bad = await relay.connect({ hello: false })
  bad.hello({ deviceId: 'dev-bad', name: 'Bad', token: 'wrong-token' })
  const badErr = await bad.next(m => m.type === RELAY.error, { label: 'bad token error' })
  assert.equal(badErr.code, 'auth/forbidden')
  await bad.waitClosed()

  // 2) 没有 token
  const missing = await relay.connect({ hello: false })
  missing.hello({ deviceId: 'dev-missing', name: 'Missing' })
  const missingErr = await missing.next(m => m.type === RELAY.error, { label: 'missing token error' })
  assert.equal(missingErr.code, 'auth/forbidden')
  await missing.waitClosed()
  await waitFor(async () => (await relay.health()).body.online === 0, { label: 'relay online count back to 0' })

  // 3) 正确 token 可以连接；此前被拒的设备没有出现在 peers 里
  const ok = await relay.connect({ deviceId: 'dev-ok', name: 'Ok', token: 'top-secret-token' })
  const welcome = await ok.next(m => m.type === RELAY.welcome, { label: 'welcome for valid token' })
  assert.deepEqual(Object.keys(welcome.peers), ['dev-ok'])
  assert.equal(welcome.peers['dev-bad'], undefined)

  // 4) 未 hello 就发 send → auth/required；同一连接随后用正确 token hello 仍可用
  const anon = await relay.connect({ hello: false })
  anon.send({ type: RELAY.send, to: 'dev-ok', frame: { type: 'card', card: { deviceId: 'dev-anon' } } })
  const noAuth = await anon.next(m => m.type === RELAY.error, { label: 'auth/required error' })
  assert.equal(noAuth.code, 'auth/required')
  anon.hello({ deviceId: 'dev-anon', name: 'Anon', token: 'top-secret-token' })
  const anonWelcome = await anon.next(m => m.type === RELAY.welcome, { label: 'welcome after late hello' })
  assert.deepEqual(Object.keys(anonWelcome.peers).sort(), ['dev-anon', 'dev-ok'])
  await waitFor(async () => (await relay.health()).body.online === 2, { label: 'online count 2' })

  // 被拒的帧没有转发给 ok
  await delay(100)
  assert.equal(ok.inbox.some(m => m.type === RELAY.frame), false)
})

test('relay：目标离线时帧入队，上线后按顺序排空（offline drain），且不重复投递', async (t) => {
  const relay = await startRelay(t)
  const a = await relay.connect({ deviceId: 'dev-a', name: 'Mac-A' })
  await a.next(m => m.type === RELAY.welcome, { label: 'A welcome' })

  // dev-c 尚未上线
  const frame1 = { type: 'task.create', taskId: 'task-1', instruction: 'do one' }
  const frame2 = { type: 'task.update', task: { id: 'task-1', status: 'done' } }
  a.send({ type: RELAY.send, to: 'dev-c', frame: frame1 })
  a.send({ type: RELAY.send, to: 'dev-c', frame: frame2 })
  await delay(80) // 给 relay 时间先处理这两条 send

  const c = await relay.connect({ deviceId: 'dev-c', name: 'Win-C' })
  const welcome = await c.next(m => m.type === RELAY.welcome, { label: 'C welcome' })
  assert.ok(welcome.peers['dev-a'])
  const got1 = await c.next(m => m.type === RELAY.frame, { label: 'drained offline frame #1' })
  const got2 = await c.next(m => m.type === RELAY.frame, { label: 'drained offline frame #2' })
  assert.equal(got1.from, 'dev-a')
  assert.deepEqual(got1.frame, frame1)
  assert.equal(got2.from, 'dev-a')
  assert.deepEqual(got2.frame, frame2)

  // 排空后队列已删除：重新上线不会再次收到这两帧
  await c.close()
  await waitFor(async () => (await relay.health()).body.online === 1, { label: 'online count back to 1' })
  const c2 = await relay.connect({ deviceId: 'dev-c', name: 'Win-C' })
  const welcome2 = await c2.next(m => m.type === RELAY.welcome, { label: 'C welcome (second session)' })
  assert.ok(welcome2.peers['dev-a'])
  await delay(150)
  assert.deepEqual(c2.inbox.filter(m => m.type === RELAY.frame), [], 'offline queue must be drained exactly once')
})

test('relay：离线队列受 PLURIBUS_OFFLINE_TTL_MS 与 PLURIBUS_OFFLINE_MAX 约束', async (t) => {
  // ---- TTL ----
  {
    const relay = await startRelay(t, { PLURIBUS_OFFLINE_TTL_MS: '60' })
    const a = await relay.connect({ deviceId: 'dev-a', name: 'Mac-A' })
    await a.next(m => m.type === RELAY.welcome, { label: 'A welcome' })
    a.send({ type: RELAY.send, to: 'dev-d', frame: { type: 'card', card: { name: 'expired' } } })
    await delay(200) // > 60ms TTL
    const d = await relay.connect({ deviceId: 'dev-d', name: 'Win-D' })
    await d.next(m => m.type === RELAY.welcome, { label: 'D welcome' })
    await delay(120)
    assert.deepEqual(d.inbox.filter(m => m.type === RELAY.frame), [], 'expired offline frames must not be delivered')
  }

  // ---- MAX ----
  {
    const relay = await startRelay(t, { PLURIBUS_OFFLINE_MAX: '2' })
    const a = await relay.connect({ deviceId: 'dev-a', name: 'Mac-A' })
    await a.next(m => m.type === RELAY.welcome, { label: 'A welcome' })
    for (const n of [1, 2, 3]) {
      a.send({ type: RELAY.send, to: 'dev-e', frame: { type: 'card', card: { n } } })
    }
    await delay(80)
    const e = await relay.connect({ deviceId: 'dev-e', name: 'Win-E' })
    await e.next(m => m.type === RELAY.welcome, { label: 'E welcome' })
    const got = []
    await e.next(m => m.type === RELAY.frame, { label: 'first queued frame' })
    await e.next(m => m.type === RELAY.frame, { label: 'second queued frame' })
    for (const m of e.inbox) if (m.type === RELAY.frame) got.push(m.frame.card.n)
    assert.deepEqual(got, [2, 3], 'PLURIBUS_OFFLINE_MAX keeps only the newest frames')
  }
})

test('relay：/healthz 返回 ok 与在线设备数，未知路径返回 404', async (t) => {
  const relay = await startRelay(t)

  const empty = await relay.health()
  assert.equal(empty.status, 200)
  assert.match(String(empty.headers['content-type']), /application\/json/)
  assert.deepEqual(empty.body, { ok: true, protocol: PROTOCOL, online: 0 })

  const a = await relay.connect({ deviceId: 'dev-a', name: 'A' })
  await a.next(m => m.type === RELAY.welcome, { label: 'A welcome' })
  await waitFor(async () => (await relay.health()).body.online === 1, { label: 'healthz online === 1' })

  const withTwo = await relay.connect({ deviceId: 'dev-b', name: 'B' })
  await withTwo.next(m => m.type === RELAY.welcome, { label: 'B welcome' })
  await waitFor(async () => (await relay.health()).body.online === 2, { label: 'healthz online === 2' })

  const notFound = await httpRequest(`${relay.httpUrl}/nope`)
  assert.equal(notFound.status, 404)
  assert.equal(notFound.text, 'pluribus relay')
})

test('relay：超过 PLURIBUS_MAX_FRAME 的帧导致连接被关闭且不转发；其他连接不受影响', async (t) => {
  const relay = await startRelay(t, { PLURIBUS_MAX_FRAME: '1024' })
  const a = await relay.connect({ deviceId: 'dev-a', name: 'Mac-A' })
  const b = await relay.connect({ deviceId: 'dev-b', name: 'Win-B' })
  await a.next(m => m.type === RELAY.welcome, { label: 'A welcome' })
  await b.next(m => m.type === RELAY.welcome, { label: 'B welcome' })

  const oversized = 'x'.repeat(4096)
  const frame = { type: 'room.message', roomId: 'room-1', message: { id: 'big', text: oversized } }
  assert.ok(Buffer.byteLength(JSON.stringify({ type: RELAY.send, to: 'dev-b', frame })) > 1024)
  a.send({ type: RELAY.send, to: 'dev-b', frame })

  // 服务端 close() → socket.destroy()，客户端看到 close（无 close 帧，code 1006）
  const closed = await a.waitClosed()
  assert.equal(typeof closed.code, 'number')

  // 超限帧不应被转发
  await delay(100)
  assert.equal(b.inbox.some(m => m.type === RELAY.frame), false, 'oversized frame must not be forwarded')

  // relay 仍健康：新连接 C 仍可给 B 转发小帧
  const c = await relay.connect({ deviceId: 'dev-c', name: 'Win-C' })
  await c.next(m => m.type === RELAY.welcome, { label: 'C welcome' })
  const small = { type: 'card', card: { deviceId: 'dev-c', name: 'Win-C' } }
  c.send({ type: RELAY.send, to: 'dev-b', frame: small })
  const got = await b.next(m => m.type === RELAY.frame, { label: 'B receives frame from C after oversize close' })
  assert.equal(got.from, 'dev-c')
  assert.deepEqual(got.frame, small)
  await waitFor(async () => (await relay.health()).body.online === 2, { label: 'relay online count recovers to 2' })
})

test('relay（重复 hello 回归）：同一连接换 deviceId 再 hello，旧 id 不留幽灵；同 id 重复 hello 不增在线数', async (t) => {
  const relay = await startRelay(t)
  const a = await relay.connect({ deviceId: 'dev-a', name: 'A' })
  const b = await relay.connect({ deviceId: 'dev-b', name: 'B' })
  await a.next(m => m.type === RELAY.welcome, { label: 'A welcome' })
  await b.next(m => m.type === RELAY.welcome, { label: 'B welcome' })
  await waitFor(async () => (await relay.health()).body.online === 2, { label: 'online === 2' })

  // 同一 socket 用新 deviceId 重新 hello
  a.hello({ deviceId: 'dev-a2', name: 'A2' })
  const welcome2 = await a.next(m => m.type === RELAY.welcome && m.peers?.['dev-a2'], { label: 'A welcome #2 (dev-a2)' })
  assert.deepEqual(Object.keys(welcome2.peers).sort(), ['dev-a2', 'dev-b'])

  // 旧 id 必须已从 online 移除：在线数不变，B 收到的 devices 里也只剩 dev-a2
  await waitFor(async () => (await relay.health()).body.online === 2, { label: 'online stays 2 after id change' })
  const broadcast = await b.next(m => m.type === RELAY.devices && m.peers?.['dev-a2'] && !m.peers?.['dev-a'], { label: 'B devices without ghost dev-a' })
  assert.deepEqual(Object.keys(broadcast.peers).sort(), ['dev-a2', 'dev-b'])

  // 新 id 可收到帧
  b.send({ type: RELAY.send, to: 'dev-a2', frame: { type: 'card', probe: 'new-id' } })
  const viaNew = await a.next(m => m.type === RELAY.frame, { label: 'A receives frame on dev-a2' })
  assert.equal(viaNew.from, 'dev-b')
  assert.equal(viaNew.frame.probe, 'new-id')

  // 同 id 重复 hello：在线数不增，仍可收帧
  a.hello({ deviceId: 'dev-a2', name: 'A2-again' })
  await a.next(m => m.type === RELAY.welcome, { label: 'A welcome #3 (same id)' })
  await waitFor(async () => (await relay.health()).body.online === 2, { label: 'online stays 2 after same-id hello' })
  b.send({ type: RELAY.send, to: 'dev-a2', frame: { type: 'card', probe: 'same-id' } })
  const viaSame = await a.next(m => m.type === RELAY.frame && m.frame?.probe === 'same-id', { label: 'A receives frame after same-id hello' })
  assert.equal(viaSame.from, 'dev-b')

  // 旧 id 不再是幽灵在线设备：发给旧 id 的帧不会被投到 A 的连接，而是进入旧 id 的离线队列
  await a.next(m => m.type === RELAY.devices, { label: 'A devices after same-id hello' })
  b.send({ type: RELAY.send, to: 'dev-a', frame: { type: 'card', probe: 'old-id' } })
  await delay(120)
  assert.equal(a.inbox.some(m => m.type === RELAY.frame && m.frame?.probe === 'old-id'), false,
    'frame addressed to the old id must not reach the socket now registered as dev-a2')

  // A 断开：在线只剩 B（dev-a2 不会因旧 id 残留）
  await a.close()
  await waitFor(async () => (await relay.health()).body.online === 1, { label: 'online === 1 after A closes' })

  // 以旧 id 重连：能拿到发给旧 id 的离线帧（说明它确实是“离线队列”而非幽灵在线）
  const aOld = await relay.connect({ deviceId: 'dev-a', name: 'A-old' })
  const oldWelcome = await aOld.next(m => m.type === RELAY.welcome, { label: 'old id welcome' })
  assert.equal(oldWelcome.peers['dev-a2'], undefined, 'ghost dev-a2 must not be present')
  const drained = await aOld.next(m => m.type === RELAY.frame, { label: 'old id drains its offline frame' })
  assert.equal(drained.from, 'dev-b')
  assert.equal(drained.frame.probe, 'old-id')
})

test('relay（重复 hello 回归）：另一连接用同一 deviceId 重新 hello → 旧连接被接管关闭，帧只到新连接且在线数保持 1', async (t) => {
  const relay = await startRelay(t)
  const first = await relay.connect({ deviceId: 'dev-a', name: 'A-first' })
  await first.next(m => m.type === RELAY.welcome, { label: 'first welcome' })

  // 第二个 live socket 声明同一 id：旧连接被服务端关闭，新连接成为该 id 的 owner
  const second = await relay.connect({ deviceId: 'dev-a', name: 'A-second' })
  const welcome = await second.next(m => m.type === RELAY.welcome, { label: 'second welcome' })
  assert.ok(welcome.peers['dev-a'])
  await first.waitClosed()
  await waitFor(async () => (await relay.health()).body.online === 1, { label: 'online === 1 after takeover' })

  // 帧只能到第二个连接；旧连接不会收到
  const b = await relay.connect({ deviceId: 'dev-b', name: 'B' })
  await b.next(m => m.type === RELAY.welcome, { label: 'B welcome' })
  await waitFor(async () => (await relay.health()).body.online === 2, { label: 'online === 2' })
  b.send({ type: RELAY.send, to: 'dev-a', frame: { type: 'card', probe: 'takeover' } })
  const got = await second.next(m => m.type === RELAY.frame, { label: 'new connection receives frame' })
  assert.equal(got.from, 'dev-b')
  assert.equal(got.frame.probe, 'takeover')
  await delay(80)
  assert.equal(first.inbox.filter(m => m.type === RELAY.frame).length, 0, 'taken-over connection must not receive frames')

  // 第二个连接断开后在线数回落到 1（只剩 B），不会因旧连接 close 误删新 owner
  await second.close()
  await waitFor(async () => (await relay.health()).body.online === 1, { label: 'online === 1 after second closes' })
  await delay(80)
  assert.equal((await relay.health()).body.online, 1)
})


test('relay: history.request 转发为带 from 的 RELAY.frame 给在线 peer', async (t) => {
  const relay = await startRelay(t)
  const a = await relay.connect({ deviceId: 'ha', name: 'A' })
  const b = await relay.connect({ deviceId: 'hb', name: 'B' })
  await a.next(m => m.type === RELAY.welcome)
  await b.next(m => m.type === RELAY.welcome)
  await delay(50)
  a.send({ type: 'history.request', to: 'hb', frame: { type: 'room.history.request', roomId: 'r1', requestId: 'q1' } })
  const msg = await b.next(m => m.type === RELAY.frame && m.frame?.type === 'room.history.request', { label: 'history.request frame' })
  assert.equal(msg.from, 'ha')
  assert.equal(msg.frame.roomId, 'r1')
  assert.equal(msg.frame.requestId, 'q1')
})

test('relay 的 peer 卡片透传 lanEndpoints（LAN 自动拨号依赖）', async (t) => {
  const relay = await startRelay(t)
  const a = await relay.connect({
    deviceId: 'lan-a', name: 'Mac', card: { name: 'Mac', deviceId: 'lan-a', kind: 'desktop', lanEndpoints: [{ host: '192.168.50.174', port: 8788 }] },
  })
  await a.next(m => m.type === RELAY.welcome)
  const b = await relay.connect({ deviceId: 'lan-b', name: 'Win' })
  const welcomeB = await b.next(m => m.type === RELAY.welcome)
  const peer = welcomeB.peers['lan-a']
  assert.ok(peer, 'peer card present in welcome')
  assert.deepEqual(peer.lanEndpoints, [{ host: '192.168.50.174', port: 8788 }], 'lanEndpoints survive relay cardSummary')
})


test('relay：新增 FRAME（pair.invite / group.sync / dispatch / room.deleted 等）无白名单，原样单播到指定 deviceId', async (t) => {
  const relay = await startRelay(t)
  const a = await relay.connect({ deviceId: 'fr-a', name: 'A' })
  const b = await relay.connect({ deviceId: 'fr-b', name: 'B' })
  const c = await relay.connect({ deviceId: 'fr-c', name: 'C' })
  await a.next(m => m.type === RELAY.welcome)
  await b.next(m => m.type === RELAY.welcome)
  await c.next(m => m.type === RELAY.welcome)

  const invite = {
    type: 'pair.invite', inviteId: 'inv-relay-1',
    from: { deviceId: 'fr-a', name: 'A', platform: process.platform, lanPort: 8788, lanAddrs: ['192.168.1.10'] },
    expiresAt: Date.now() + 5 * 60 * 1000,
  }
  a.send({ type: RELAY.send, to: 'fr-b', frame: invite })
  const got = await b.next(m => m.type === RELAY.frame && m.frame?.type === 'pair.invite', { label: 'pair.invite forwarded' })
  assert.equal(got.from, 'fr-a')
  assert.deepEqual(got.frame, invite, 'pair.invite payload is forwarded verbatim')

  // Unicast only: C must not see it.
  await delay(80)
  assert.equal(c.inbox.some(m => m.type === RELAY.frame && m.frame?.type === 'pair.invite'), false,
    'pair.invite is unicast to the addressed deviceId, not broadcast')

  // Every FRAME added in plan §10.1 passes through without a relay whitelist.
  for (const frame of [
    { type: 'pair.accept', inviteId: 'inv-relay-1', from: { deviceId: 'fr-b', name: 'B' } },
    { type: 'pair.reject', inviteId: 'inv-relay-1', from: { deviceId: 'fr-b', name: 'B' } },
    { type: 'pair.revoke', inviteId: 'inv-relay-1', from: { deviceId: 'fr-a', name: 'A' } },
    { type: 'group.sync', groups: [{ id: 'g1', name: 'G', memberDeviceIds: ['fr-a'], rev: 1 }], rev: 1 },
    { type: 'dispatch', taskId: 't1', roomId: 'r1', targets: [{ kind: 'device', id: 'fr-b', name: 'B', deviceIds: ['fr-b'] }], kind: 'text', instruction: 'hi', from: { deviceId: 'fr-a', name: 'A' }, originMessageId: 'm1', depth: 0 },
    { type: 'room.deleted', roomId: 'r1', by: 'fr-a' },
    { type: 'room.memberRemoved', roomId: 'r1', deviceId: 'fr-b', by: 'fr-a' },
    { type: 'peer.blocked', deviceId: 'fr-b' },
  ]) {
    a.send({ type: RELAY.send, to: 'fr-b', frame })
    const gotFrame = await b.next(m => m.type === RELAY.frame && m.frame?.type === frame.type, { label: `forward ${frame.type}` })
    assert.deepEqual(gotFrame.frame, frame, `${frame.type} payload intact`)
  }
})

test('relay：无 blocked 状态 —— welcome/devices 仍是全体在线 peer 快照（拉黑过滤需 core 侧完成）', async (t) => {
  const relay = await startRelay(t)
  const a = await relay.connect({ deviceId: 'blk-a', name: 'A' })
  const b = await relay.connect({ deviceId: 'blk-b', name: 'B' })
  await a.next(m => m.type === RELAY.welcome)
  const welcomeB = await b.next(m => m.type === RELAY.welcome)
  // Relay has no per-device block list: a freshly-connected B's welcome lists A,
  // and a `peer.blocked` frame from A does not remove B from subsequent snapshots.
  assert.ok(welcomeB.peers['blk-a'], 'welcome includes online peers (core must filter blocked)')
  a.send({ type: RELAY.send, to: 'blk-b', frame: { type: 'peer.blocked', deviceId: 'blk-b' } })
  await b.next(m => m.type === RELAY.frame && m.frame?.type === 'peer.blocked')
  const c = await relay.connect({ deviceId: 'blk-c', name: 'C' })
  const welcomeC = await c.next(m => m.type === RELAY.welcome)
  assert.ok(welcomeC.peers['blk-b'], 'relay keeps no blocked state; core-b must filter welcome/devices')
  const devices = await a.next(m => m.type === RELAY.devices && m.peers?.['blk-c'], { label: 'devices snapshot after C' })
  assert.ok(devices.peers['blk-b'], 'devices snapshot also lists every online peer')
})
