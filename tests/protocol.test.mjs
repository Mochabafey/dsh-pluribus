import test from 'node:test'
import assert from 'node:assert/strict'
import { parseMentions, formatForSession, truncate, redactSecrets, stripMentions } from '../src/shared/protocol.js'

test('parseMentions resolves device names by exact case-insensitive token', () => {
  const devices = [{ deviceId: 'a', name: 'Mac' }, { deviceId: 'b', name: 'Windows' }]
  assert.deepEqual(parseMentions('@Windows please build', devices), [{ deviceId: 'b', name: 'Windows' }])
  assert.deepEqual(parseMentions('@windows and @Mac', devices), [
    { deviceId: 'b', name: 'Windows' }, { deviceId: 'a', name: 'Mac' },
  ])
  assert.deepEqual(parseMentions('@all', devices).length, 2)
  assert.deepEqual(parseMentions('no mentions', devices), [])
})

test('formatForSession names the room, sender and kind', () => {
  const msg = { sender: { name: 'Windows', kind: 'agent' }, text: 'done' }
  const text = formatForSession({ title: 'Build' }, msg, 'a')
  assert.match(text, /Build/)
  assert.match(text, /Windows（Agent）/)
  assert.match(text, /done/)
})

test('truncate bounds output', () => {
  assert.equal(truncate('abc', 2), 'ab…（已截断，共 3 字符）')
  assert.equal(truncate('abc', 5), 'abc')
})

test('redactSecrets hides common key shapes', () => {
  const out = redactSecrets('key sk-abcdefghijklmnop and Bearer abcdefghijkl')
  assert.doesNotMatch(out, /sk-abcdefghijklmnop/)
  assert.doesNotMatch(out, /Bearer abcdefghijkl/)
})

test('stripMentions removes @tokens and collapses whitespace', () => {
  assert.equal(stripMentions('@Win  please  build'), 'please build')
  assert.equal(stripMentions('x @A y @B z'), 'x y z')
  assert.equal(stripMentions('no mention'), 'no mention')
})
