import test from 'node:test'
import assert from 'node:assert/strict'
import {
  parseMentions, formatForSession, truncate, redactSecrets, stripMentions, resolveTargets, FRAME,
  pairUri, parsePairUri,
} from '../src/shared/protocol.js'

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

test('parseMentions matches device names containing spaces', () => {
  const devices = [
    { deviceId: 'dsh', name: 'DSH Device' },
    { deviceId: 'mbp', name: 'MacBook Pro' },
  ]
  assert.deepEqual(parseMentions('@DSH Device hi', devices), [{ deviceId: 'dsh', name: 'DSH Device' }])
  assert.deepEqual(parseMentions('@MacBook Pro 跑测试', devices), [{ deviceId: 'mbp', name: 'MacBook Pro' }])
})

test('parseMentions matches deviceId and ignores unknown tokens', () => {
  const devices = [
    { deviceId: 'dsh', name: 'DSH Device' },
    { deviceId: 'mbp', name: 'MacBook Pro' },
  ]
  assert.deepEqual(parseMentions('@dsh hi', devices), [{ deviceId: 'dsh', name: 'DSH Device' }])
  assert.deepEqual(parseMentions('@mbp hi', devices), [{ deviceId: 'mbp', name: 'MacBook Pro' }])
  assert.deepEqual(parseMentions('@foo hi', devices), [])
  assert.deepEqual(parseMentions('@foo @mbp hi', devices), [{ deviceId: 'mbp', name: 'MacBook Pro' }])
})

test('parseMentions is case-insensitive and requires a boundary after the token', () => {
  const devices = [{ deviceId: 'm', name: 'Mac' }, { deviceId: 'ds', name: 'DSH Device' }]
  assert.deepEqual(parseMentions('@MAC hi', devices), [{ deviceId: 'm', name: 'Mac' }])
  assert.deepEqual(parseMentions('@dsh device hi', devices), [{ deviceId: 'ds', name: 'DSH Device' }])
  assert.deepEqual(parseMentions('@MacX hi', devices), [])
  assert.deepEqual(parseMentions('@Mac, hi', devices), [{ deviceId: 'm', name: 'Mac' }])
  assert.deepEqual(parseMentions('@Mac', devices), [{ deviceId: 'm', name: 'Mac' }])
})

test('parseMentions prefers the longest token and dedupes', () => {
  const devices = [
    { deviceId: 'short', name: 'DSH' },
    { deviceId: 'long', name: 'DSH Device' },
  ]
  assert.deepEqual(parseMentions('@DSH Device hi', devices), [{ deviceId: 'long', name: 'DSH Device' }])
  assert.deepEqual(parseMentions('@DSH hi', devices), [{ deviceId: 'short', name: 'DSH' }])
  assert.deepEqual(parseMentions('@Mac @mac', [{ deviceId: 'm', name: 'Mac' }]), [{ deviceId: 'm', name: 'Mac' }])
})

test('parseMentions expands @all / @全体 / @全体成员 to every device', () => {
  const devices = [{ deviceId: 'a', name: 'Mac' }, { deviceId: 'b', name: 'Windows' }]
  for (const word of ['@all', '@全体', '@全体成员', '@ALL']) {
    assert.deepEqual(parseMentions(`${word} build`, devices), [
      { deviceId: 'a', name: 'Mac' }, { deviceId: 'b', name: 'Windows' },
    ], word)
  }
})

test('stripMentions with matched tokens strips only those tokens, including names with spaces', () => {
  const dsh = { deviceId: 'dsh', name: 'DSH Device' }
  const mbp = { deviceId: 'mbp', name: 'MacBook Pro' }
  assert.equal(stripMentions('@DSH Device hi', [dsh]), 'hi')
  assert.equal(stripMentions('@MacBook Pro 跑测试', [mbp]), '跑测试')
  assert.equal(stripMentions('@macbook pro 跑测试', [mbp]), '跑测试')
  assert.equal(stripMentions('@mbp hi', [mbp]), 'hi')
  assert.equal(stripMentions('@MacBook Pro @mbp 跑测试', [mbp]), '跑测试')
  assert.equal(stripMentions('@foo hi', [mbp]), '@foo hi')
  assert.equal(stripMentions('@all hi', [mbp]), 'hi')
  assert.equal(stripMentions('no mention', [mbp]), 'no mention')
})

test('stripMentions keeps its legacy default behaviour', () => {
  assert.equal(stripMentions('@Win please build'), 'please build')
  assert.equal(stripMentions('x @A y @B z'), 'x y z')
})

test('resolveTargets resolves leading @all / @全体 / @全体成员 to all devices plus self', () => {
  const devices = [{ deviceId: 'a', name: 'Mac' }, { deviceId: 'b', name: 'Windows' }]
  for (const word of ['@all', '@全体', '@全体成员']) {
    const out = resolveTargets(`${word} 跑测试`, { devices, groups: [], selfId: 'self' })
    assert.deepEqual(out.targets, [
      { kind: 'all', id: 'all', name: '全体成员', deviceIds: ['a', 'b', 'self'] },
    ], word)
    assert.equal(out.rest, '跑测试')
  }
  const dedup = resolveTargets('@all hi', {
    devices: [{ deviceId: 'a', name: 'Mac' }, { deviceId: 'self', name: 'Self' }],
    selfId: 'self',
  })
  assert.deepEqual(dedup.targets[0].deviceIds, ['a', 'self'])
})

test('resolveTargets resolves group and device targets by name or deviceId', () => {
  const devices = [{ deviceId: 'a', name: 'Mac' }, { deviceId: 'b', name: 'Windows' }]
  const groups = [{ id: 'g1', name: '研发组', memberDeviceIds: ['b', 'a', 'b'] }]

  const group = resolveTargets('@研发组 跑测试', { devices, groups, selfId: 'self' })
  assert.deepEqual(group.targets, [
    { kind: 'group', id: 'g1', name: '研发组', deviceIds: ['b', 'a'] },
  ])
  assert.equal(group.rest, '跑测试')

  const device = resolveTargets('@Windows 跑测试', { devices, groups, selfId: 'self' })
  assert.deepEqual(device.targets, [{ kind: 'device', id: 'b', name: 'Windows', deviceIds: ['b'] }])
  assert.equal(device.rest, '跑测试')

  const byId = resolveTargets('@a hi', { devices, groups, selfId: 'self' })
  assert.deepEqual(byId.targets, [{ kind: 'device', id: 'a', name: 'Mac', deviceIds: ['a'] }])
  assert.equal(byId.rest, 'hi')
})

test('resolveTargets supports the built-in 本地 group and the groups object form', () => {
  const devices = [{ deviceId: 'a', name: 'Mac' }]
  const local = resolveTargets('@本地 hi', { devices, groups: [], selfId: 'self' })
  assert.deepEqual(local.targets, [{ kind: 'group', id: 'local', name: '本地', deviceIds: ['self'] }])
  assert.equal(local.rest, 'hi')

  const fromObject = resolveTargets('@研发组 hi', {
    devices,
    groups: { g1: { id: 'g1', name: '研发组', memberDeviceIds: ['a'] } },
    selfId: 'self',
  })
  assert.deepEqual(fromObject.targets, [{ kind: 'group', id: 'g1', name: '研发组', deviceIds: ['a'] }])
})

test('resolveTargets consumes consecutive leading targets, dedupes and leaves rest', () => {
  const devices = [{ deviceId: 'a', name: 'Mac' }, { deviceId: 'b', name: 'Windows' }]
  const groups = [{ id: 'g1', name: '研发组', memberDeviceIds: ['b'] }]

  const multiple = resolveTargets('@研发组 @Windows hi', { devices, groups, selfId: 'self' })
  assert.deepEqual(multiple.targets.map(t => `${t.kind}:${t.id}`), ['group:g1', 'device:b'])
  assert.equal(multiple.rest, 'hi')

  const dedup = resolveTargets('@Mac @mac @Windows hi', { devices, groups, selfId: 'self' })
  assert.deepEqual(dedup.targets.map(t => `${t.kind}:${t.id}`), ['device:a', 'device:b'])
  assert.equal(dedup.rest, 'hi')
})

test('resolveTargets is case-insensitive, boundary-checked and does not consume non-leading mentions', () => {
  const devices = [{ deviceId: 'a', name: 'Mac' }, { deviceId: 'b', name: 'DSH Device' }]
  assert.deepEqual(
    resolveTargets('@dsh device hi', { devices, selfId: 'self' }).targets,
    [{ kind: 'device', id: 'b', name: 'DSH Device', deviceIds: ['b'] }],
  )
  assert.deepEqual(resolveTargets('@MacX hi', { devices, selfId: 'self' }), { targets: [], rest: '@MacX hi' })
  assert.deepEqual(resolveTargets('hello @Mac', { devices, selfId: 'self' }), { targets: [], rest: 'hello @Mac' })
  assert.deepEqual(resolveTargets('@Mac hi @Windows', { devices, selfId: 'self' }), {
    targets: [{ kind: 'device', id: 'a', name: 'Mac', deviceIds: ['a'] }],
    rest: 'hi @Windows',
  })
})

test('resolveTargets stops at an unknown leading token and trims rest', () => {
  const devices = [{ deviceId: 'a', name: 'Mac' }]
  assert.deepEqual(resolveTargets('@foo @Mac hi', { devices, selfId: 'self' }), {
    targets: [], rest: '@foo @Mac hi',
  })
  assert.deepEqual(resolveTargets('@Mac @foo hi', { devices, selfId: 'self' }), {
    targets: [{ kind: 'device', id: 'a', name: 'Mac', deviceIds: ['a'] }],
    rest: '@foo hi',
  })
  assert.deepEqual(resolveTargets('  plain text  ', { devices, selfId: 'self' }), {
    targets: [], rest: 'plain text',
  })
  assert.deepEqual(resolveTargets('', { devices, selfId: 'self' }), { targets: [], rest: '' })
})

test('FRAME exposes the v3 wire names and keeps existing keys', () => {
  assert.equal(FRAME.pairInvite, 'pair.invite')
  assert.equal(FRAME.pairAccept, 'pair.accept')
  assert.equal(FRAME.pairReject, 'pair.reject')
  assert.equal(FRAME.pairRevoke, 'pair.revoke')
  assert.equal(FRAME.groupSync, 'group.sync')
  assert.equal(FRAME.dispatch, 'dispatch')
  assert.equal(FRAME.roomDeleted, 'room.deleted')
  assert.equal(FRAME.roomMemberRemoved, 'room.memberRemoved')
  assert.equal(FRAME.peerBlocked, 'peer.blocked')
  for (const [key, value] of Object.entries({
    card: 'card',
    roomInvite: 'room.invite',
    roomMessage: 'room.message',
    roomBind: 'room.bind',
    taskCreate: 'task.create',
    taskUpdate: 'task.update',
    taskCancel: 'task.cancel',
    roomHistoryRequest: 'room.history.request',
    roomHistoryResponse: 'room.history.response',
    sealed: 'sealed',
  })) {
    assert.equal(FRAME[key], value, key)
  }
})

// ── pairing URI helpers ──────────────────────────────────────────────────────

test('parsePairUri accepts http(s)://host:port/pair?… and lets query host/port override the authority', () => {
  assert.deepEqual(
    parsePairUri('http://192.168.1.5:8788/pair?host=10.0.0.2&port=8788&code=123456&deviceId=dev-1'),
    { host: '10.0.0.2', port: 8788, code: '123456', deviceId: 'dev-1' },
  )
  assert.deepEqual(
    parsePairUri('https://example.com/pair?host=192.168.1.5&port=8788&code=123456'),
    { host: '192.168.1.5', port: 8788, code: '123456', deviceId: '' },
  )
  // The query may name a different port than the web page's authority.
  assert.deepEqual(
    parsePairUri('https://example.com:443/pair?host=10.0.0.2&port=9000&code=654321'),
    { host: '10.0.0.2', port: 9000, code: '654321', deviceId: '' },
  )
  // Trailing slash and an uppercase scheme are accepted.
  assert.deepEqual(
    parsePairUri('HTTP://192.168.1.5:8788/pair/?host=10.0.0.2&port=9000'),
    { host: '10.0.0.2', port: 9000, code: '', deviceId: '' },
  )
})

test('parsePairUri falls back to the URL authority for host and port', () => {
  assert.deepEqual(
    parsePairUri('http://192.168.1.5:8788/pair?code=123456'),
    { host: '192.168.1.5', port: 8788, code: '123456', deviceId: '' },
  )
  assert.deepEqual(
    parsePairUri('http://192.168.1.5:8788/pair'),
    { host: '192.168.1.5', port: 8788, code: '', deviceId: '' },
  )
  // Empty query host falls back to the authority; query values are trimmed.
  assert.deepEqual(
    parsePairUri('http://192.168.1.5:8788/pair?host=&code=%20123456%20&deviceId=%20dev-1%20'),
    { host: '192.168.1.5', port: 8788, code: '123456', deviceId: 'dev-1' },
  )
  // An empty query port is present-but-invalid and is not rescued by the authority port.
  assert.equal(parsePairUri('http://192.168.1.5:8788/pair?port='), null)
  // A default http port with no explicit authority port has no usable port → null.
  assert.equal(parsePairUri('http://192.168.1.5/pair?code=123456'), null)
  assert.equal(parsePairUri('https://example.com/pair'), null)
})

test('parsePairUri rejects http(s) URLs with a wrong path, invalid query or scheme, or malformed input', () => {
  assert.equal(parsePairUri('http://192.168.1.5:8788/other?host=10.0.0.2&port=8788&code=123456'), null)
  assert.equal(parsePairUri('http://192.168.1.5:8788/pair/extra?host=10.0.0.2&port=8788'), null)
  assert.equal(parsePairUri('http://192.168.1.5:8788/pair?host=&port=0'), null)
  assert.equal(parsePairUri('http://192.168.1.5/pair?host=&port=0'), null)
  // A present-but-invalid query port is not rescued by a valid authority port.
  assert.equal(parsePairUri('http://192.168.1.5:8788/pair?port=0'), null)
  assert.equal(parsePairUri('http://192.168.1.5:8788/pair?port=abc'), null)
  assert.equal(parsePairUri('http://192.168.1.5:8788/pair?host=10.0.0.2&port=70000'), null)
  assert.equal(parsePairUri('http://192.168.1.5:8788/pair?host=10.0.0.2&port=1.5'), null)
  // Only http(s) URLs (and pluribus://pair) are accepted; other schemes never hit the loose branch.
  assert.equal(parsePairUri('ftp://host/pair?host=10.0.0.2&port=8788&code=123456'), null)
  assert.equal(parsePairUri('ws://192.168.1.5:8788/pair?host=10.0.0.2&port=8788'), null)
  assert.equal(parsePairUri('not-a-pair-uri'), null)
  assert.equal(parsePairUri('http://'), null)
  assert.equal(parsePairUri('http://[::1/pair?host=10.0.0.2&port=8788'), null)
  assert.equal(parsePairUri(''), null)
  assert.equal(parsePairUri(null), null)
})

test('parsePairUri keeps the existing pluribus://pair, bare-query and loose forms', () => {
  const uri = pairUri({ host: '192.168.1.5', port: 8788, code: '123456', deviceId: 'dev-1' })
  assert.equal(uri, 'pluribus://pair?host=192.168.1.5&port=8788&code=123456&deviceId=dev-1')
  assert.deepEqual(parsePairUri(uri), { host: '192.168.1.5', port: 8788, code: '123456', deviceId: 'dev-1' })
  assert.equal(pairUri({ host: '' }), '')
  assert.equal(pairUri({ host: '', port: 8788, code: '1' }), '')
  // Legacy forms: bare query, loose `…?host=…&port=…`, and trailing whitespace.
  assert.deepEqual(
    parsePairUri('?host=192.168.1.5&port=8788&code=123456&deviceId=dev-1'),
    { host: '192.168.1.5', port: 8788, code: '123456', deviceId: 'dev-1' },
  )
  assert.deepEqual(
    parsePairUri('  anything?host=192.168.1.5&port=8788&code=123456  '),
    { host: '192.168.1.5', port: 8788, code: '123456', deviceId: '' },
  )
  // Legacy invalid inputs stay rejected.
  assert.equal(parsePairUri('not-a-pair-uri'), null)
  assert.equal(parsePairUri('pluribus://pair?host=&port=8788'), null)
  assert.equal(parsePairUri('pluribus://pair?host=h&port=0'), null)
  assert.equal(parsePairUri('pluribus://pair?host=h&port=1.5'), null)
  assert.equal(parsePairUri('pluribus://pair?host=h&port=65600'), null)
  assert.equal(parsePairUri('?host=h&port=abc'), null)
})
