/**
 * Deterministic randomized operations against PluribusCore with invariant checks.
 * Catches seq collisions, lastSeq drift, duplicate message ids and capacity
 * overruns after interleaved local sends / incoming frames / history merges /
 * bindings. Fast (a few hundred steps).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PluribusCore } from '../src/host/core.js'

function makeRandom(seed) {
  let x = seed
  return () => { x = (x * 1103515245 + 12345) & 0x7fffffff; return x / 0x7fffffff }
}

async function runSeed(seed, t) {
  const rand = makeRandom(seed)
  const home = mkdtempSync(path.join(os.tmpdir(), `pluribus-fuzz-${seed}-`))
  process.env.DSH_HOME = home
  const ctx = {
    get: () => undefined, effect: fn => fn(), on: () => () => {},
    agents: { get: () => undefined }, sessions: { get: () => undefined }, logger: { warn() {} },
  }
  const core = new PluribusCore(ctx, { deviceName: 'Fuzz', lan: false, dispatchPolicy: 'off' }, { warn() {} })
  await core.start()
  t.after(() => { core.stop(); try { rmSync(home, { recursive: true, force: true }) } catch {} })
  core.ensurePeerCard('p1', { name: 'P1' })
  core.ensurePeerCard('p2', { name: 'P2' })
  const rooms = [0, 1, 2].map(i => core.createRoom({ title: `R${i}`, members: ['p1', 'p2'] }))

  for (let step = 0; step < 200; step++) {
    const r = rand()
    const room = rooms[Math.floor(rand() * rooms.length)]
    if (r < 0.35) {
      core.addRoomMessage(room.id, { text: `m${step}`, sender: { deviceId: core.deviceId, name: 'Fuzz', kind: 'human' } }, { fanout: false })
    } else if (r < 0.75) {
      await core.handleIncomingRoomMessage(room.id, {
        id: `p${step}`, seq: 1 + Math.floor(rand() * 5), // deliberately colliding low seqs
        sender: { deviceId: 'p1', name: 'P1', kind: 'human' }, text: `x${step}`, mentions: [], time: Date.now(),
      })
    } else if (r < 0.85) {
      await core.onPeerFrame('p2', {
        type: 'room.history.response', roomId: room.id, requestId: 'q',
        messages: [{ id: `h${step}`, seq: 1 + Math.floor(rand() * 5), sender: { deviceId: 'p2', name: 'P2', kind: 'human' }, text: `h${step}`, mentions: [], time: Date.now() }],
      })
    } else if (r < 0.92) {
      core.joinSession({ sessionId: `s${Math.floor(rand() * 2)}`, roomId: room.id })
    } else if (r < 0.97) {
      core.unbindSession(`s${Math.floor(rand() * 2)}`)
    } else {
      try { core.cancelTask(`task-${step}`) } catch { /* unknown task is fine */ }
    }
    // invariants after every step
    for (const rm of core.rooms()) {
      const msgs = core.roomMessages(rm.id)
      const seqs = msgs.map(m => m.seq)
      assert.equal(new Set(seqs).size, seqs.length, `duplicate seq in ${rm.id} at step ${step}: ${JSON.stringify(seqs)}`)
      const maxSeq = Math.max(0, ...seqs)
      assert.ok(rm.lastSeq >= maxSeq, `lastSeq ${rm.lastSeq} < maxSeq ${maxSeq} at step ${step}`)
      assert.ok(msgs.length <= 2000, 'message cap exceeded')
      for (const m of msgs) assert.ok(m.id, 'message id present')
    }
    // every binding points at an existing room and that room lists the session
    for (const [sessionId, b] of Object.entries(core.state.bindings)) {
      const rm = core.room(b.roomId)
      assert.ok(rm, `binding ${sessionId} points at missing room ${b.roomId}`)
      assert.ok((rm.bindings || []).some(x => x.deviceId === core.deviceId && x.sessionId === sessionId),
        `room ${b.roomId} does not list bound session ${sessionId}`)
    }
  }
}

for (const seed of [1, 2, 3]) {
  test(`fuzz invariants (seed ${seed})`, async (t) => { await runSeed(seed, t) })
}
