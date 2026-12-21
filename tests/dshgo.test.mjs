/**
 * DSH Go native panel registration: fake a `ctx.inject(['dshGo'], cb)` bridge
 * and verify the panel view/data/actions shape and that it degrades cleanly.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PluribusCore } from '../src/host/core.js'
import { registerDshGo } from '../src/host/dshgo.js'

async function setup(t, { withBridge = true } = {}) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'pluribus-dshgo-'))
  process.env.DSH_HOME = home
  const ctx = {
    get: () => undefined, effect: fn => fn(), on: () => () => {},
    agents: { get: () => undefined }, sessions: { get: () => undefined }, logger: { warn() {} },
  }
  const core = new PluribusCore(ctx, { deviceName: 'GoPhone', lan: false }, { warn() {} })
  await core.start()
  t.after(() => { core.stop(); try { rmSync(home, { recursive: true, force: true }) } catch {} })
  const calls = []
  const bridge = { panel(id, def) { calls.push({ id, def }) } }
  const fakeCtx = {
    inject(names, cb) { if (withBridge && names.includes('dshGo')) cb({ dshGo: bridge }) },
    logger: console,
  }
  registerDshGo(fakeCtx, core)
  return { core, calls }
}

test('dshGo panel: registers pluribus panel with view/data/actions', async (t) => {
  const { core, calls } = await setup(t)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].id, 'pluribus')
  const def = calls[0].def
  const view = def.view({ sessionId: 's1' }, { locale: 'en' })
  assert.equal(view.type, 'stack')
  assert.ok(JSON.stringify(view).includes('data.deviceName'))
  const json = JSON.stringify(view)
  assert.ok(json.length < 32 * 1024)
  // data callback emits a snapshot and returns a cancel function
  const emitted = []
  const cancel = def.data({}, (data) => emitted.push(data))
  assert.equal(typeof cancel, 'function')
  assert.ok(emitted.length >= 1)
  const snap = emitted[0]
  assert.equal(snap.deviceName, 'GoPhone')
  assert.ok(Array.isArray(snap.rooms))
  cancel()
  // actions return refresh effect
  assert.deepEqual(def.actions.refresh(), { refresh: true })
  core.ensurePeerCard('p1', { name: 'Peer' })
  const room = core.createRoom({ title: 'R', members: ['p1'] })
  const emitted2 = []
  const cancel2 = def.data({}, (d) => emitted2.push(d))
  assert.equal(emitted2[0].rooms.length, 1)
  assert.equal(emitted2[0].rooms[0].title, 'R')
  cancel2()
})

test('dshGo: no bridge → silently skipped without throwing', async (t) => {
  const { calls } = await setup(t, { withBridge: false })
  assert.equal(calls.length, 0)
})
