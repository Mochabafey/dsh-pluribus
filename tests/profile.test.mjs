/**
 * Local self-defined profile (NOT the DeepSeek account):
 *   - state.profile = { userName, userId, avatar } with a stable DSHO### userId
 *     generated once (deterministically from deviceId) and persisted;
 *   - old state files without a profile are filled on start;
 *   - profile.set validates userName like setDeviceName (non-empty, <=32, no "@");
 *   - card() carries the profile (broadcast to peers), room messages never do;
 *   - index.js RPC: profile.get / profile.set.
 *
 * Fake ctx only: no relay, no LAN listener, no real DSH runtime.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { PluribusCore } from '../src/host/core.js'
import { apply } from '../index.js'

async function waitFor(fn, { timeoutMs = 3000, intervalMs = 10, label = 'condition' } = {}) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await fn()) return true
    await delay(intervalMs)
  }
  throw new Error(`timed out waiting for ${label}`)
}

function makeCtx() {
  return {
    get: () => undefined,
    effect(fn) { fn(); return () => {} },
    on() { return () => {} },
    agents: { get: () => undefined },
    sessions: { get: () => undefined },
  }
}

/** Start a core on a fresh DSH_HOME; returns { core, home, events }. */
async function startCore(t, { deviceName = 'Profile-Test', home = null } = {}) {
  const dir = home || mkdtempSync(path.join(os.tmpdir(), 'pluribus-profile-'))
  process.env.DSH_HOME = dir
  const core = new PluribusCore(makeCtx(), { deviceName, lan: false, discovery: false }, { warn() {} })
  const events = []
  core.onEvent((event) => events.push(event))
  await core.start()
  t.after(() => {
    try { core.stop() } catch { /* ignore */ }
    if (!home) { try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } }
  })
  return { core, home: dir, events }
}

const statePathOf = (home) => path.join(home, 'storages', 'pluribus', 'state.json')
const readState = (home) => JSON.parse(readFileSync(statePathOf(home), 'utf8'))

// ------------------------------------------------------------------ defaults & stability

test('fresh core: profile defaults {userName:"", userId:DSHO###, avatar:""} and userId is stable across calls', async (t) => {
  const { core } = await startCore(t)
  const profile = core.profile()
  assert.equal(profile.userName, '')
  assert.equal(profile.avatar, '')
  assert.match(profile.userId, /^DSHO\d{3}$/)
  assert.deepEqual(core.profile(), profile, 'same profile on repeated calls')
  assert.deepEqual(core.profile(), profile, 'and again')
  // profile() returns a copy: mutating it never leaks into state.
  const copy = core.profile()
  copy.userName = 'mutated'
  assert.equal(core.profile().userName, '')
  // status() also carries the profile (client polling).
  assert.deepEqual(core.status().profile, profile)
})

test('userId is persisted in state.json and survives a restart on the same DSH_HOME', async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'pluribus-profile-restart-'))
  const first = await startCore(t, { home })
  const userId = first.core.profile().userId
  await waitFor(() => existsSync(statePathOf(home)) && readState(home).profile?.userId === userId,
    { label: 'userId persisted to state.json' })
  first.core.stop()
  // Same state file, brand-new core instance: the id must not change.
  const second = await startCore(t, { home, deviceName: 'Profile-Test-2' })
  assert.equal(second.core.profile().userId, userId)
  assert.equal(second.core.state.deviceId, first.core.state.deviceId, 'device identity kept')
  assert.equal(second.core.profile().userName, '', 'unset stays unset (not copied from deviceName)')
  try { rmSync(home, { recursive: true, force: true }) } catch { /* ignore */ }
})

test('deterministic: the same deviceId yields the same userId without any saved profile', async () => {
  const ctx = makeCtx()
  const a = new PluribusCore(ctx, { deviceName: 'A', lan: false }, { warn() {} })
  const b = new PluribusCore(ctx, { deviceName: 'B', lan: false }, { warn() {} })
  a.state.deviceId = 'fixed-device-id'
  b.state.deviceId = 'fixed-device-id'
  assert.equal(a.profile().userId, b.profile().userId)
  assert.match(a.profile().userId, /^DSHO\d{3}$/)
  b.state.deviceId = 'another-device-id'
  // not a hard guarantee (1000 buckets), but different inputs normally differ
  assert.match(b.profile().userId, /^DSHO\d{3}$/)
  a.stop(); b.stop()
})

// ------------------------------------------------------------------ old state migration

test('old state.json without profile: start fills state.profile with a generated userId and persists it', async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'pluribus-profile-old-'))
  process.env.DSH_HOME = home
  mkdirSync(path.join(home, 'storages', 'pluribus'), { recursive: true })
  writeFileSync(statePathOf(home), JSON.stringify({
    deviceId: 'old-device-1', deviceName: '旧设备', rooms: {}, messages: {}, bindings: {}, peers: {},
  }))
  const { core } = await startCore(t, { home })
  assert.equal(core.state.profile.userName, '')
  assert.equal(core.state.profile.avatar, '')
  assert.match(core.state.profile.userId, /^DSHO\d{3}$/)
  assert.equal(core.profile().userId, core.state.profile.userId)
  await waitFor(() => readState(home).profile?.userId === core.state.profile.userId,
    { label: 'migrated profile persisted' })
  const saved = readState(home)
  assert.equal(saved.profile.userId, core.state.profile.userId)
  assert.equal(saved.profile.userName, '', 'old state must not get deviceName as userName')
  // restart keeps the generated id
  core.stop()
  const again = await startCore(t, { home })
  assert.equal(again.core.profile().userId, saved.profile.userId)
  try { rmSync(home, { recursive: true, force: true }) } catch { /* ignore */ }
})

test('partial / malformed profile in state is coerced to an object with defaults', async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'pluribus-profile-malformed-'))
  process.env.DSH_HOME = home
  mkdirSync(path.join(home, 'storages', 'pluribus'), { recursive: true })
  writeFileSync(statePathOf(home), JSON.stringify({
    deviceId: 'malformed-device', deviceName: 'Bad', rooms: {}, messages: {}, bindings: {}, peers: {},
    profile: 'not-an-object',
  }))
  const first = await startCore(t, { home })
  assert.equal(typeof first.core.state.profile, 'object')
  assert.deepEqual(Object.keys(first.core.state.profile).sort(), ['avatar', 'userId', 'userName'])
  assert.match(first.core.state.profile.userId, /^DSHO\d{3}$/)
  assert.equal(first.core.state.profile.userName, '')
  first.core.stop()
  try { rmSync(home, { recursive: true, force: true }) } catch { /* ignore */ }

  // partial object: missing avatar/userId filled, existing userName kept
  const home2 = mkdtempSync(path.join(os.tmpdir(), 'pluribus-profile-partial-'))
  process.env.DSH_HOME = home2
  mkdirSync(path.join(home2, 'storages', 'pluribus'), { recursive: true })
  writeFileSync(statePathOf(home2), JSON.stringify({
    deviceId: 'partial-device', deviceName: 'P', rooms: {}, messages: {}, bindings: {}, peers: {},
    profile: { userName: '保留名字' },
  }))
  const second = await startCore(t, { home: home2 })
  assert.equal(second.core.state.profile.userName, '保留名字')
  assert.match(second.core.state.profile.userId, /^DSHO\d{3}$/)
  assert.equal(second.core.state.profile.avatar, '')
  second.core.stop()
  try { rmSync(home2, { recursive: true, force: true }) } catch { /* ignore */ }
})

// ------------------------------------------------------------------ setProfile validation & persistence

test('profile.set validation: empty/whitespace/@/too-long rejected; valid name trimmed and saved', async (t) => {
  const { core, home } = await startCore(t)
  const before = core.profile()
  assert.throws(() => core.setProfile({ userName: '' }), /must not be empty/)
  assert.throws(() => core.setProfile({ userName: '   ' }), /must not be empty/)
  assert.throws(() => core.setProfile({}), /must not be empty/)
  assert.throws(() => core.setProfile({ userName: null }), /must not be empty/)
  assert.throws(() => core.setProfile({ userName: 'a@b' }), /must not contain "@"/)
  assert.throws(() => core.setProfile({ userName: 'x'.repeat(33) }), /at most 32/)
  // failed calls leave the profile untouched
  assert.deepEqual(core.profile(), before)

  const saved = core.setProfile({ userName: '  我的手机  ' })
  assert.equal(saved.userName, '我的手机', 'trimmed')
  assert.equal(saved.userId, before.userId, 'userId never changes')
  assert.equal(saved.avatar, '')
  // 32 chars is allowed
  assert.equal(core.setProfile({ userName: 'y'.repeat(32) }).userName.length, 32)
  // avatar: short string kept, control chars stripped, long value truncated (never fails)
  const withAvatar = core.setProfile({ userName: '我的手机', avatar: '  #7c3aed  ' })
  assert.equal(withAvatar.avatar, '#7c3aed')
  assert.equal(core.setProfile({ userName: '我的手机', avatar: 'a\u0000b' }).avatar, 'ab')
  assert.equal(core.setProfile({ userName: '我的手机', avatar: 'z'.repeat(100) }).avatar.length, 64)
  // non-string avatar is ignored (keeps the previous value)
  assert.equal(core.setProfile({ userName: '我的手机', avatar: 123 }).avatar, 'z'.repeat(64))
  // omitted avatar keeps the previous one
  core.setProfile({ userName: '我的手机', avatar: '#111111' })
  assert.equal(core.setProfile({ userName: '新名字' }).avatar, '#111111')

  await waitFor(() => readState(home).profile?.userName === '新名字', { label: 'profile saved to state.json' })
  const disk = readState(home).profile
  assert.equal(disk.userName, '新名字')
  assert.equal(disk.avatar, '#111111')
  assert.equal(disk.userId, before.userId)
  assert.equal(disk.userName.includes('@'), false)
})

// ------------------------------------------------------------------ card broadcast & room isolation

test('setProfile updates card().profile and broadcasts a card frame with the profile', async (t) => {
  const { core, events } = await startCore(t)
  core.ensurePeerCard('p1', { name: 'P' })
  core.state.outbox.length = 0
  events.length = 0

  const saved = core.setProfile({ userName: '我的手机' })
  const card = core.card()
  assert.equal(card.profile.userName, '我的手机')
  assert.equal(card.profile.userId, saved.userId)
  assert.equal(card.profile.avatar, '')
  assert.equal(card.name, core.deviceName, 'device name unchanged')

  const cardFrames = core.state.outbox.filter(item => item.frame?.type === 'card')
  assert.equal(cardFrames.length >= 1, true, 'a card frame was queued for the peer')
  const frame = cardFrames.find(item => item.to === 'p1')
  assert.ok(frame, 'card frame addressed to p1')
  assert.equal(frame.frame.card.profile.userName, '我的手机')
  assert.equal(frame.frame.card.profile.userId, saved.userId)
  assert.ok(events.some(e => e.type === 'card' && e.card?.profile?.userName === '我的手机'), 'card event emitted')

  // Invalid input must not broadcast.
  const outboxBefore = core.state.outbox.length
  const eventsBefore = events.length
  assert.throws(() => core.setProfile({ userName: 'bad@name' }))
  assert.equal(core.state.outbox.length, outboxBefore)
  assert.equal(events.length, eventsBefore)
  assert.equal(core.profile().userName, '我的手机')
})

test('profile is not written into room messages or message frames', async (t) => {
  const { core } = await startCore(t)
  core.ensurePeerCard('p1', { name: 'P' })
  core.setProfile({ userName: '私密称呼XYZ', avatar: '#abcdef' })
  const room = core.createRoom({ title: 'R', members: ['p1'] })
  core.state.outbox.length = 0
  core.sendMessage({ roomId: room.id, text: 'hello room' })
  const msgs = core.roomMessages(room.id)
  assert.equal(msgs.length, 1)
  assert.equal(msgs.some(m => Object.hasOwn(m, 'profile')), false, 'no profile field on messages')
  assert.equal(JSON.stringify(msgs).includes('私密称呼XYZ'), false, 'userName not embedded in messages')
  assert.equal(JSON.stringify(msgs).includes('#abcdef'), false, 'avatar not embedded in messages')
  // The outgoing roomMessage frame carries only the message, not the profile.
  const msgFrame = core.state.outbox.find(item => item.frame?.type === 'room.message')
  assert.ok(msgFrame, 'roomMessage frame queued')
  assert.equal(Object.hasOwn(msgFrame.frame, 'profile'), false)
  assert.equal(Object.hasOwn(msgFrame.frame.message, 'profile'), false)
  assert.equal(JSON.stringify(msgFrame.frame).includes('私密称呼XYZ'), false)
})

test('a peer card with profile is merged into state.peers (ensurePeerCard path)', async (t) => {
  const { core } = await startCore(t)
  await core.onPeerFrame('p2', { type: 'card', card: { name: 'Peer', profile: { userName: '对方手机', userId: 'DSHO999', avatar: '#123456' } } })
  assert.equal(core.state.peers.p2.profile.userName, '对方手机')
  assert.equal(core.state.peers.p2.profile.userId, 'DSHO999')
})

// ------------------------------------------------------------------ RPC switch in index.js

async function startHost(t) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'pluribus-profile-rpc-'))
  process.env.DSH_HOME = home
  const disposers = []
  const tools = []
  let route = null
  let core = null
  const ctx = {
    get(name) {
      if (name === 'connection') return { fetch: { register(r) { route = r; return () => {} } } }
      return undefined
    },
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); return () => {} },
    on() { return () => {} },
    tools: { register(tool) { tools.push(tool); return () => {} } },
    provide(name, value) { if (name === 'pluribus') core = value },
    inject(deps, cb) { cb({ get: () => undefined, commands: undefined }) },
    logger: { warn() {} },
    agents: { get: () => undefined },
    sessions: { get: () => undefined },
  }
  apply(ctx, { deviceName: 'Profile-RPC', lan: false, discovery: false })
  await waitFor(() => route && core && core.statePath && core.timeoutTimer,
    { label: 'pluribus RPC route + core started' })
  t.after(() => {
    for (const d of [...disposers].reverse()) { try { d() } catch { /* ignore */ } }
    try { core?.stop() } catch { /* ignore */ }
    try { rmSync(home, { recursive: true, force: true }) } catch { /* ignore */ }
  })

  let rpcSeq = 0
  async function rpc(method, payload = {}) {
    const res = await route.fetch(new Request('http://pluribus.local/api/pluribus', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', method: 'pluribus', rpcId: `rpc-${++rpcSeq}`, payload: { method, payload } }),
    }))
    return res.json()
  }
  return { core, rpc, home, tools }
}

test('RPC profile.get returns {ok:true, value:{userName,userId,avatar}}; profile.set validates and saves', async (t) => {
  const { core, rpc, home } = await startHost(t)

  const got = await rpc('profile.get', {})
  assert.equal(got.type, 'server-response')
  assert.equal(got.result.ok, true)
  const value = got.result.value
  assert.deepEqual(Object.keys(value).sort(), ['avatar', 'userId', 'userName'])
  assert.equal(value.userName, '')
  assert.equal(value.avatar, '')
  assert.match(value.userId, /^DSHO\d{3}$/)
  assert.deepEqual(value, core.profile())

  // invalid payloads surface {ok:false, error:{message}} and do not change state
  for (const bad of ['', '   ', 'a@b', 'x'.repeat(33)]) {
    const res = await rpc('profile.set', { userName: bad })
    assert.equal(res.result.ok, false, `rejects ${JSON.stringify(bad)}`)
    assert.equal(typeof res.result.error.message, 'string')
    assert.match(res.result.error.message, /profile name/)
    assert.equal(core.profile().userName, '')
  }
  const missing = await rpc('profile.set', {})
  assert.equal(missing.result.ok, false)
  assert.equal(core.profile().userName, '')

  const saved = await rpc('profile.set', { userName: '  我的手机  ', avatar: '#7c3aed' })
  assert.equal(saved.result.ok, true)
  assert.equal(saved.result.value.userName, '我的手机')
  assert.equal(saved.result.value.avatar, '#7c3aed')
  assert.equal(saved.result.value.userId, value.userId)

  // profile.get now reflects the saved profile
  const again = await rpc('profile.get', {})
  assert.deepEqual(again.result.value, saved.result.value)
  assert.equal(core.card().profile.userName, '我的手机')

  await waitFor(() => {
    try { return readState(home).profile?.userName === '我的手机' } catch { return false }
  }, { label: 'profile.set saved to disk' })
  const disk = readState(home).profile
  assert.equal(disk.userName, '我的手机')
  assert.equal(disk.avatar, '#7c3aed')
  assert.equal(disk.userId, value.userId)
})
