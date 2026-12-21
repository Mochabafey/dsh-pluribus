/**
 * Session transcript snapshot: serialize a fake session's events and post the
 * snapshot to a room as a `snapshot` message.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PluribusCore } from '../src/host/core.js'
import { MSG } from '../src/shared/protocol.js'

function fakeSession(id) {
  return {
    id,
    snapshotEvents: () => [
      { type: 'user/message', data: { message: { content: [{ type: 'text', text: '帮我查一下天气' }] } } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '今天晴，26 度' }] } } },
      { type: 'user/message', data: { message: { content: [{ type: 'text', text: '谢谢' }] } } },
    ],
  }
}

async function mk(t) {
  process.env.DSH_HOME = mkdtempSync(path.join(os.tmpdir(), 'pluribus-snap-'))
  const ctx = {
    get: () => undefined, effect: fn => fn(), on: () => () => {},
    agents: { get: () => undefined }, sessions: { get: () => undefined }, logger: { warn() {} },
  }
  const core = new PluribusCore(ctx, { deviceName: 'Snap', lan: false }, { warn() {} })
  await core.start()
  t.after(() => { core.stop(); try { rmSync(process.env.DSH_HOME, { recursive: true, force: true }) } catch {} })
  return core
}

test('sessionSnapshot extracts user/assistant text pairs in order', async (t) => {
  const core = await mk(t)
  const snap = core.sessionSnapshot(fakeSession('s1'))
  assert.equal(snap.v, 1)
  assert.equal(snap.id, 's1')
  assert.deepEqual(snap.messages.map(m => m.role), ['user', 'assistant', 'user'])
  assert.equal(snap.messages[1].text, '今天晴，26 度')
  // no snapshotEvents → null
  assert.equal(core.sessionSnapshot({ id: 'x' }), null)
})

test('shareSessionSnapshot posts a snapshot message into the room', async (t) => {
  const core = await mk(t)
  const room = core.createRoom({ title: '分享' })
  core.joinSession({ sessionId: 's1', sessionTitle: '天气对话', roomId: room.id })
  core.svc = (name) => name === 'sessions' ? { get: (id) => id === 's1' ? fakeSession('s1') : undefined } : undefined
  const res = core.shareSessionSnapshot({ sessionId: 's1', roomId: room.id })
  assert.equal(res.message.kind, MSG.snapshot)
  assert.match(res.message.text, /会话快照/)
  assert.match(res.message.text, /帮我查一下天气/)
  assert.match(res.message.text, /今天晴，26 度/)
  assert.equal(res.snapshot.messages, 3)
  assert.equal(core.roomMessages(room.id).some(m => m.kind === MSG.snapshot), true)
  // snapshot messages must not be treated as remote instructions by passive merge? They're own device; check no task created
  assert.equal(Object.keys(core.state.tasks).length, 0)
})
