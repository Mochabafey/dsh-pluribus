/**
 * lanAddresses() unit tests (exported from src/host/core.js).
 *
 * The real machine's NICs are environment-dependent, so every ordering/filter
 * case mocks node:os networkInterfaces(). core.js imports { networkInterfaces }
 * from 'node:os' as a live ESM binding, so we replace the property on the
 * default `os` object and call syncBuiltinESMExports() — the named binding then
 * resolves to the mock. Restored in t.after().
 *
 * Contract asserted (matches current implementation, core.js:1130-1155):
 *   - only IPv4, non-internal, and not 169.254.x.x; IPv6 / loopback skipped
 *   - kept entries: { name, address, virtual } (no score leaked)
 *   - score: 192.168.* (-300) < 10.* (-200) < 172.16-31.* (-100) < other (0),
 *     +1000 for virtual adapter names → private ranges first, virtual last
 *   - VIRTUAL = vmnet | vEthernet | hyper-v | virtualbox | docker | br- | bridge
 *               | utun | tunN | tapN | tailscale | zerotier | wsl
 *
 * Known gaps are recorded as todo at the bottom (virtual-name coverage, numeric
 * family, public addresses not filtered).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import { syncBuiltinESMExports } from 'node:module'
import { lanAddresses } from '../src/host/core.js'

const ip = (address, family = 'IPv4', internal = false) => ({ address, family, internal })

/** Run lanAddresses() with a mocked networkInterfaces(); always restores the real one. */
function withIfaces(t, ifaces) {
  const original = os.networkInterfaces
  os.networkInterfaces = () => ifaces
  syncBuiltinESMExports()
  t.after(() => {
    os.networkInterfaces = original
    syncBuiltinESMExports()
  })
  return lanAddresses()
}

function addresses(list) { return list.map(a => a.address) }
function names(list) { return list.map(a => a.name) }

test('lanAddresses：过滤 IPv4-only / internal / 169.254 APIPA，保留 name/address/virtual 三字段', async (t) => {
  const out = withIfaces(t, {
    lo0: [ip('127.0.0.1', 'IPv4', true), ip('::1', 'IPv6', true)],
    en0: [ip('192.168.1.20'), ip('fe80::1', 'IPv6'), ip('240e:379::1', 'IPv6')],
    'link-local': [ip('169.254.12.34'), ip('169.254.0.5')],
    en1: [ip('10.0.0.5')],
    en2: [ip('172.16.5.6')],
    en3: [ip('8.8.8.8')],
    awdl0: [ip('2001:db8::1', 'IPv6')],
  })

  assert.deepEqual(addresses(out), ['192.168.1.20', '10.0.0.5', '172.16.5.6', '8.8.8.8'])
  for (const entry of out) {
    // 只导出三个字段（内部 score 不泄漏）
    assert.deepEqual(Object.keys(entry).sort(), ['address', 'name', 'virtual'])
    assert.equal(typeof entry.name, 'string')
    assert.equal(typeof entry.address, 'string')
    assert.equal(typeof entry.virtual, 'boolean')
  }
  assert.equal(out.find(a => a.address === '192.168.1.20').virtual, false)
})

test('lanAddresses：内网段优先（192.168.* > 10.* > 172.16-31.* > 其他），与网卡枚举顺序无关', async (t) => {
  // 故意把最不优先的放最前，且 10.* / 172.* 放中间
  const out = withIfaces(t, {
    en9: [ip('8.8.8.8')],
    en8: [ip('172.16.5.6')],
    en7: [ip('10.0.0.5')],
    en6: [ip('192.168.1.20')],
  })
  assert.deepEqual(addresses(out), ['192.168.1.20', '10.0.0.5', '172.16.5.6', '8.8.8.8'])

  // 172.16–172.31 是私有段；172.15 / 172.32 不是（落到普通 0 分）
  const ranges = withIfaces(t, {
    a15: [ip('172.15.0.1')],
    a16: [ip('172.16.0.1')],
    a31: [ip('172.31.255.1')],
    a32: [ip('172.32.0.1')],
    a10: [ip('10.0.0.1')],
    a192: [ip('192.168.0.1')],
  })
  // 前四名确定：192.168 > 10 > 172.16 > 172.31；最后两个是非私有的 172.15 / 172.32（同分，保持原顺序）
  assert.deepEqual(addresses(ranges.slice(0, 4)), ['192.168.0.1', '10.0.0.1', '172.16.0.1', '172.31.255.1'])
  assert.deepEqual(ranges.slice(4).map(a => a.address).sort(), ['172.15.0.1', '172.32.0.1'])
})

test('lanAddresses：虚拟网卡（vmnet/vEthernet/docker/bridge/utun/tunN/tapN/tailscale/wsl）排最后并标 virtual=true', async (t) => {
  const out = withIfaces(t, {
    en0: [ip('192.168.5.5')],
    vmnet8: [ip('192.168.56.1')],
    'vEthernet (WSL)': [ip('172.20.0.1')],
    docker0: [ip('172.17.0.1')],
    bridge0: [ip('10.9.0.1')],
    utun3: [ip('10.8.0.2')],
    tun0: [ip('10.3.0.1')],
    tap0: [ip('10.4.0.1')],
    tailscale0: [ip('100.64.0.1')],
    zerotier0: [ip('10.5.0.1')],
    'VirtualBox Host-Only': [ip('192.168.60.1')],
  })

  // 真实网卡（en0）必须排第一，尽管虚拟网卡的地址段分数更“优”
  assert.equal(out[0].address, '192.168.5.5')
  assert.equal(out[0].virtual, false)

  const v = out.slice(1)
  assert.equal(v.length, 10)
  assert.ok(v.every(a => a.virtual === true), `all remaining should be virtual: ${JSON.stringify(v)}`)
  // 虚拟网卡之间仍按地址段分排序（1000+基数），所以 192.168.* 的 vmnet 在最前
  assert.deepEqual(names(v.slice(0, 1)), ['vmnet8'])
  assert.deepEqual([...names(v)].sort(), [
    'VirtualBox Host-Only', 'bridge0', 'docker0', 'tailscale0', 'tap0', 'tun0', 'utun3', 'vEthernet (WSL)', 'vmnet8', 'zerotier0',
  ])
  // 每个虚拟网卡都标 virtual=true，且没有任何 virtual 排到物理网卡 en0 前面
  assert.equal(v.every(a => a.virtual), true)
  assert.equal(out.findIndex(a => a.virtual), 1)
})

test('lanAddresses：同一网卡多个 IPv4 全部保留；顺序稳定（按接口内顺序）；空网卡/无 IPv4 返回空数组', async (t) => {
  const out = withIfaces(t, {
    en0: [ip('192.168.1.5'), ip('10.1.2.3'), ip('192.168.1.6')],
    en1: [ip('fe80::1', 'IPv6')],
    en2: [],
    en3: [ip('172.20.1.2')],
  })
  // 192.168.* 两个在前（同分保持接口内顺序），然后 10.*，然后 172.*
  assert.deepEqual(addresses(out), ['192.168.1.5', '192.168.1.6', '10.1.2.3', '172.20.1.2'])
  assert.equal(out.some(a => a.name === 'en1' || a.name === 'en2'), false)

  assert.deepEqual(withIfaces(t, {}), [])
  assert.deepEqual(withIfaces(t, { lo0: [ip('127.0.0.1', 'IPv4', true)] }), [])
})

test('lanAddresses：IPv4 字符串与数字 family(4) 都保留，IPv6 仍过滤', async (t) => {
  const out = withIfaces(t, {
    str: [ip('192.168.1.5', 'IPv4')],
    num: [{ address: '10.0.0.5', family: 4, internal: false }],
    six: [{ address: 'fe80::1', family: 'IPv6', internal: false }],
  })
  assert.deepEqual(addresses(out), ['192.168.1.5', '10.0.0.5'])
})

test('lanAddresses：networkInterfaces() 抛错时返回空数组', async (t) => {
  const original = os.networkInterfaces
  os.networkInterfaces = () => { throw new Error('ENOSYS') }
  syncBuiltinESMExports()
  t.after(() => { os.networkInterfaces = original; syncBuiltinESMExports() })
  assert.deepEqual(lanAddresses(), [])
})

test('lanAddresses：虚拟网卡名覆盖 br0/zt0/awdl0/llw0/lo，全部标 virtual 且排在物理网卡之后', async (t) => {
  const out = withIfaces(t, {
    en0: [ip('192.168.1.5')],
    br0: [ip('10.0.0.1')],
    br123: [ip('10.0.0.2')],
    zt0: [ip('10.5.0.1')],
    awdl0: [ip('10.7.0.1')],
    llw0: [ip('10.7.0.2')],
    lo: [ip('10.7.0.4')],
  })
  for (const name of ['br0', 'br123', 'zt0', 'awdl0', 'llw0', 'lo']) {
    assert.equal(out.find(a => a.name === name)?.virtual, true, `${name} should be flagged virtual`)
  }
  assert.equal(out[0].address, '192.168.1.5', 'physical en0 first')
  assert.equal(out[0].virtual, false)
})

test('lanAddresses：公网 IPv4 仍作为候选端点返回（契约：只过滤回环/APIPA/内部）；调用方可按地址选择', async (t) => {
  const out = withIfaces(t, { en3: [ip('8.8.8.8')], en0: [ip('192.168.1.5')] })
  assert.deepEqual(addresses(out), ['192.168.1.5', '8.8.8.8'])
  // They sort last, after every private range, and carry virtual:false.
  assert.equal(out[1].virtual, false)
})

test('lanReady=false 时 status.lanError 带 code/message；成功启动则 lanError=null', async (t) => {
  const { PluribusCore } = await import('../src/host/core.js')
  const { mkdtempSync, rmSync } = await import('node:fs')
  const os2 = (await import('node:os')).default
  const path2 = (await import('node:path')).default
  const net = await import('node:net')
  // Occupy a port so the LAN listener fails with EADDRINUSE (limit tries to 1).
  const blocker = net.createServer()
  await new Promise(r => blocker.listen(0, '0.0.0.0', r))
  const busyPort = blocker.address().port
  const home = mkdtempSync(path2.join(os2.tmpdir(), 'pluribus-lanerr-'))
  process.env.DSH_HOME = home
  const ctx = { get: () => undefined, effect: fn => fn(), on: () => () => {}, agents: { get: () => undefined }, sessions: { get: () => undefined }, logger: { warn() {} } }
  const core = new PluribusCore(ctx, { deviceName: 'Err', lan: false, lanPort: busyPort, lanPortTries: 1 }, console)
  await core.start()
  t.after(() => { core.stop(); blocker.close(); try { rmSync(home, { recursive: true, force: true }) } catch {} })
  await core.startLan()
  assert.equal(core.status().lanReady, false)
  assert.ok(core.status().lanError)
  assert.equal(core.status().lanError.code, 'EADDRINUSE')
  assert.match(core.status().lanError.message, /EADDRINUSE/)
})

// ---------------------------------------------------------------------------
// 0.3 设备名：默认 os.hostname()、迁移、校验、重名显示后缀
// ---------------------------------------------------------------------------

test('0.3 默认设备名用 os.hostname()（不是 process.env.HOSTNAME / DSH Device）', async (t) => {
  const { PluribusCore } = await import('../src/host/core.js')
  const { mkdtempSync, rmSync } = await import('node:fs')
  const path2 = (await import('node:path')).default
  const home = mkdtempSync(path2.join(os.tmpdir(), 'pluribus-name-'))
  process.env.DSH_HOME = home
  const ctx = { get: () => undefined, effect: fn => fn(), on: () => () => {}, agents: { get: () => undefined }, sessions: { get: () => undefined } }
  const core = new PluribusCore(ctx, { lan: false }, { warn() {} })
  t.after(() => { core.stop(); try { rmSync(home, { recursive: true, force: true }) } catch {} })
  await core.start()
  assert.equal(core.deviceName, os.hostname())
  assert.notEqual(core.deviceName, 'DSH Device')
  assert.equal(core.deviceName.length <= 32, true)
})

test('0.3 setDeviceName：trim、空/含 @/超过 32 字符都抛错且不改名', async (t) => {
  const { PluribusCore } = await import('../src/host/core.js')
  const { mkdtempSync, rmSync } = await import('node:fs')
  const path2 = (await import('node:path')).default
  const home = mkdtempSync(path2.join(os.tmpdir(), 'pluribus-name2-'))
  process.env.DSH_HOME = home
  const ctx = { get: () => undefined, effect: fn => fn(), on: () => () => {}, agents: { get: () => undefined }, sessions: { get: () => undefined } }
  const core = new PluribusCore(ctx, { deviceName: '原名字', lan: false }, { warn() {} })
  t.after(() => { core.stop(); try { rmSync(home, { recursive: true, force: true }) } catch {} })
  await core.start()
  assert.equal(core.setDeviceName('  新名字  ').name, '新名字')
  assert.equal(core.deviceName, '新名字')
  assert.equal(core.state.deviceName, '新名字')
  assert.throws(() => core.setDeviceName('   '), /must not be empty/)
  assert.throws(() => core.setDeviceName('a@b'), /must not contain "@"/)
  assert.throws(() => core.setDeviceName('x'.repeat(33)), /at most 32/)
  assert.throws(() => core.setDeviceName(null), /must not be empty/)
  assert.equal(core.deviceName, '新名字', 'rejected names leave the current name untouched')
  // 32 chars is the inclusive upper bound.
  assert.equal(core.setDeviceName('y'.repeat(32)).name.length, 32)
})

test('0.3 与本机重名的对端显示名加 (2)/(3)…：peers()/listDevices()/发送者显示一致，state 原值不变', async (t) => {
  const { PluribusCore } = await import('../src/host/core.js')
  const { mkdtempSync, rmSync } = await import('node:fs')
  const path2 = (await import('node:path')).default
  const home = mkdtempSync(path2.join(os.tmpdir(), 'pluribus-name3-'))
  process.env.DSH_HOME = home
  const ctx = { get: () => undefined, effect: fn => fn(), on: () => () => {}, agents: { get: () => undefined }, sessions: { get: () => undefined } }
  const core = new PluribusCore(ctx, { deviceName: 'Same', lan: false }, { warn() {} })
  t.after(() => { core.stop(); try { rmSync(home, { recursive: true, force: true }) } catch {} })
  await core.start()
  core.ensurePeerCard('p1', { name: 'Same' })
  core.ensurePeerCard('p2', { name: 'Same' })
  core.ensurePeerCard('p3', { name: 'Other' })
  const names = Object.fromEntries(core.peers().map(p => [p.deviceId, p]))
  assert.equal(names.p1.name, 'Same (2)')
  assert.equal(names.p1.displayName, 'Same (2)')
  assert.equal(names.p1.rawName, 'Same')
  assert.equal(names.p2.name, 'Same (3)')
  assert.equal(names.p3.name, 'Other', 'non-colliding names unchanged')
  assert.equal('rawName' in names.p3, false)
  // state keeps the raw peer names (not rewritten).
  assert.equal(core.state.peers.p1.name, 'Same')
  assert.equal(core.state.peers.p2.name, 'Same')
  // stable across repeated calls / listDevices / restart-from-state.
  assert.deepEqual(core.peers().map(p => p.name), ['Same (2)', 'Same (3)', 'Other'])
  assert.deepEqual(core.peers().map(p => p.name), ['Same (2)', 'Same (3)', 'Other'])
  const dev = Object.fromEntries(core.listDevices().map(d => [d.deviceId, d]))
  assert.equal(dev.p1.name, 'Same (2)')
  assert.equal(dev.p2.name, 'Same (3)')
  assert.equal(dev[core.deviceId].name, 'Same', 'self keeps its name')
  // sender display name in room messages uses the same suffixed name.
  const room = core.createRoom({ title: 'Dup', members: ['p1', 'p2'] })
  const msg = core.addRoomMessage(room.id, {
    text: 'hi', sender: { deviceId: 'p1', name: 'Same', kind: 'human' }, mentions: [],
  }, { fanout: false })
  assert.equal(msg.sender.name, 'Same (2)')
  // @Same resolves to self only; @Same (2) resolves to p1.
  const parsed = core.sendMessage({ roomId: room.id, text: '@Same (2) 看一下', senderKind: 'human' }).mentions
  assert.deepEqual(parsed.map(m => m.deviceId), ['p1'])
  // After renaming self, the old collision disappears.
  core.setDeviceName('Unique-Self')
  assert.equal(core.peers().find(p => p.deviceId === 'p1').name, 'Same')
})

test('0.4 onlineOf：lastSeen ≤30s 才在线；peers()/listDevices() 的 online 由它计算', async (t) => {
  const { PluribusCore } = await import('../src/host/core.js')
  const { mkdtempSync, rmSync } = await import('node:fs')
  const path2 = (await import('node:path')).default
  const home = mkdtempSync(path2.join(os.tmpdir(), 'pluribus-online-'))
  process.env.DSH_HOME = home
  const ctx = { get: () => undefined, effect: fn => fn(), on: () => () => {}, agents: { get: () => undefined }, sessions: { get: () => undefined } }
  const core = new PluribusCore(ctx, { deviceName: 'On', lan: false }, { warn() {} })
  t.after(() => { core.stop(); try { rmSync(home, { recursive: true, force: true }) } catch {} })
  await core.start()
  core.ensurePeerCard('p1', { name: 'Alpha' })
  core.ensurePeerCard('p2', { name: 'Beta' })
  core.state.peers.p1.lastSeen = Date.now() - 29_000
  core.state.peers.p2.lastSeen = Date.now() - 31_000
  assert.equal(core.onlineOf(core.state.peers.p1), true)
  assert.equal(core.onlineOf(core.state.peers.p2), false)
  assert.equal(core.onlineOf({}), false)
  assert.equal(core.onlineOf(null), false)
  const peers = Object.fromEntries(core.peers().map(p => [p.deviceId, p]))
  assert.equal(peers.p1.online, true)
  assert.equal(peers.p2.online, false)
  const dev = Object.fromEntries(core.listDevices().map(d => [d.deviceId, d]))
  assert.equal(dev.p1.online, true)
  assert.equal(dev.p2.online, false)
  assert.equal(dev[core.deviceId].online, true, 'self is online')
  // receiving a frame from the peer refreshes lastSeen → online again
  await core.onPeerFrame('p2', { type: 'card', card: { name: 'Beta' } })
  assert.equal(core.peers().find(p => p.deviceId === 'p2').online, true)
})
