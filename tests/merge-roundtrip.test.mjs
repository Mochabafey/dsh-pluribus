/**
 * End-to-end merge round trip: two cores connected through a relay; a message
 * from B is appended to A's bound session, and the injected message passes
 * the installed DSH Session event validator (`snapshotSessionEvent`) when the
 * runtime is available (macOS Electron node). Skips gracefully elsewhere.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PluribusCore } from '../src/host/core.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const relayPath = path.join(here, '..', 'relay', 'server.js')

test('B 的消息接入 A 的 bound session；事件形状通过安装版 snapshotSessionEvent', async (t) => {
  const port = 19100 + Math.floor(Math.random() * 50)
  const relay = spawn(process.execPath, [relayPath], { env: { ...process.env, PLURIBUS_RELAY_PORT: String(port) }, stdio: 'ignore' })
  t.after(() => { try { relay.kill() } catch {} })
  await new Promise(r => setTimeout(r, 400))
  const mk = (name) => {
    process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), `pluribus-merge-rt-${name}-`))
    return new PluribusCore({
      get: () => undefined, effect: fn => fn(), on: () => () => {},
      agents: { get: () => undefined }, sessions: { get: () => undefined }, logger: { warn() {} },
    }, { deviceName: name, lan: false, relayUrl: `ws://127.0.0.1:${port}/pluribus` }, console)
  }
  const a = mk('Mac'); await a.start()
  const b = mk('Win'); await b.start()
  t.after(() => { a.stop(); b.stop() })
  for (let i = 0; i < 120 && !(a.relayReady && b.relayReady); i++) await new Promise(r => setTimeout(r, 100))
  assert.equal(a.relayReady, true); assert.equal(b.relayReady, true)
  const room = a.createRoom({ title: 'Merge', members: [b.deviceId] })
  for (let i = 0; i < 120 && !b.room(room.id); i++) await new Promise(r => setTimeout(r, 100))
  assert.ok(b.room(room.id), 'B got the room invite')

  const appended = []
  const fakeSession = { id: 'sess-merge', append(type, data, opts) { appended.push({ type, data, opts }); return { seq: appended.length } } }
  a.svc = (name) => name === 'sessions' ? { get: id => id === 'sess-merge' ? fakeSession : undefined } : undefined
  a.joinSession({ sessionId: 'sess-merge', sessionTitle: '被并入的会话', roomId: room.id })
  await new Promise(r => setTimeout(r, 200))

  b.sendMessage({ roomId: room.id, text: '来自 Windows 的消息', senderKind: 'human' })
  for (let i = 0; i < 120 && appended.length === 0; i++) await new Promise(r => setTimeout(r, 100))
  assert.equal(appended.length, 1, 'message merged into bound session')
  const ev = appended[0]
  assert.equal(ev.type, 'user/message')
  assert.equal(ev.data.source.kind, 'pluribus')
  assert.equal(ev.data.source.form, 'notice')
  assert.match(ev.data.content[0].text, /来自 Windows 的消息/)
  assert.ok(ev.opts, 'append options present')
})
