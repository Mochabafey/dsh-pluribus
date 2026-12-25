/**
 * Naming consistency after the dsh-xdev → Pluribus (同乐者) rename.
 * Catches half-finished renames across package metadata, client registration,
 * wire paths, tools, views and relay defaults.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel) => readFileSync(path.join(root, rel), 'utf8')
const pkg = JSON.parse(read('package.json'))

test('package + locale metadata use Pluribus (同乐者)', () => {
  assert.equal(pkg.name, '@local/pluribus')
  assert.equal(pkg.version, '0.3.0')
  assert.equal(pkg.license, 'MIT')
  assert.equal(pkg.dshGo.title.zh, '同乐者')
  assert.equal(pkg.dshGo.title.en, 'Pluribus')
  // v3 P3: one single entry — composer.actions only; composer.strip is gone.
  assert.equal(pkg.dshGo.contributes['composer.strip'], undefined, 'composer.strip removed (single entry)')
  for (const panel of pkg.dshGo.contributes.panels) {
    assert.equal(panel.id, 'pluribus')
    assert.equal(panel.title.zh, '同乐者')
    assert.equal(panel.title.en, 'Pluribus')
    assert.equal(panel.view, './views/pluribus.json')
  }
  const actions = pkg.dshGo.contributes['composer.actions'] || []
  assert.ok(actions.length >= 1, 'composer.actions has at least one entry')
  for (const action of actions) {
    assert.match(action.id, /^pluribus/)
    assert.equal(action.effect.page, 'panel:pluribus')
  }
  assert.equal(existsSync(path.join(root, 'views', 'pluribus.json')), true)
  assert.equal(existsSync(path.join(root, 'views', 'xdev.json')), false, 'old static view removed')

  const zh = JSON.parse(read('locale/zh.json'))
  const en = JSON.parse(read('locale/en.json'))
  assert.match(zh.meta.title, /同乐者/)
  assert.equal(en.meta.title, 'Pluribus')
  assert.match(zh.meta.description, /同乐者/)
  assert.match(en.meta.description, /Pluribus/)
  assert.equal(zh.meta.detail, 'docs/DETAIL.md')
  assert.equal(en.meta.detail, 'docs/DETAIL.md')
})

test('bundle patch inserts the pluribus row named @local/pluribus', () => {
  const patch = read('cordis.patch.yml')
  assert.match(patch, /- id: pluribus\b/)
  assert.match(patch, /name: '@local\/pluribus'/)
  assert.equal(/- id: xdev\b/.test(patch), false)
})

test('host entry registers 18 pluribus_* tools and no xdev_* tools', () => {
  const src = read('index.js')
  const names = [...src.matchAll(/tool\('([a-z_]+)'/g)].map(m => m[1])
  assert.equal(names.length, 18)
  assert.deepEqual(names.filter(n => !n.startsWith('pluribus_')), [])
  for (const expected of ['pluribus_list_devices', 'pluribus_mention', 'pluribus_share_session_snapshot', 'pluribus_join_session', 'pluribus_leave_session',
    'pluribus_delete_room', 'pluribus_kick_device', 'pluribus_list_groups', 'pluribus_manage_group']) {
    assert.ok(names.includes(expected), `missing ${expected}`)
  }
  assert.equal(/xdev_/.test(src), false, 'no legacy xdev_* tool names in index.js')
  assert.match(src, /export const name = 'pluribus'/)
  assert.match(src, /RPC_PATH/, 'RPC path imported from protocol')
})

test('protocol paths and relay defaults are pluribus', async () => {
  const proto = await import('../src/shared/protocol.js')
  assert.equal(proto.RELAY_PATH, '/pluribus')
  assert.equal(proto.RPC_PATH, '/api/pluribus')
  assert.equal(proto.RPC_ENDPOINT, 'pluribus')
  const relay = read('relay/server.js')
  for (const envName of ['PLURIBUS_RELAY_PORT', 'PLURIBUS_RELAY_HOST', 'PLURIBUS_RELAY_TOKEN', 'PLURIBUS_OFFLINE_TTL_MS', 'PLURIBUS_OFFLINE_MAX', 'PLURIBUS_MAX_FRAME']) {
    assert.ok(relay.includes(envName), `relay uses ${envName}`)
  }
  assert.equal(/XDEV_/.test(relay), false, 'no legacy XDEV_ env vars in relay')
  assert.match(relay, /req\.url\.startsWith\('\/pluribus'\)/)
  assert.match(relay, /8787/, 'relay default port unchanged')
  const lan = read('src/host/lan.js')
  assert.match(lan, /const LAN_PATH = '\/pluribus'/)
})

test('client bundle registers pluribus slots and uses the new brand + locale keys', () => {
  const src = read('client.js')
  assert.equal(src.includes("id: '@local/pluribus'"), true)
  assert.equal(src.includes("id: '@local/dsh-xdev'"), false)
  // v3 1.8: no conversation tab, no header capsule; native-session slots instead.
  assert.equal(/name: 'conversation\.view'/.test(src), false, 'conversation.view not registered')
  assert.equal(/conversation\.session\.header\.utilities/.test(src), false, 'header utility not registered')
  for (const name of ['conversation.input.left', 'conversation.input.overlay', 'conversation.chat.user.before', 'conversation.input.placeholder', 'conversation.composer.dock', 'shell.overlay']) {
    assert.ok(src.includes(`name: '${name}'`), `client registers ${name}`)
  }
  assert.match(src, /name: 'conversation\.input\.left', id: 'pluribus-at', order: 60/)
  assert.match(src, /name: 'conversation\.input\.overlay', id: 'pluribus-members', order: 10/)
  assert.match(src, /name: 'conversation\.composer\.dock', id: 'pluribus-tasks', order: 20/)
  assert.match(src, /name: 'shell\.overlay', id: 'pluribus\.pair-request'/)
  assert.match(src, /name: 'main', key: 'pluribus'/)
  assert.match(src, /name: 'sidebar\.panellist', id: 'pluribus'/)
  assert.equal(src.includes("'view.pluribus': '同乐者'"), true)
  assert.equal(src.includes("'view.pluribus': 'Pluribus'"), true)
  assert.equal(/\/api\/xdev/.test(src), false)
  assert.match(src, /conn\.rpc\.call\('\/api', 'pluribus'/)
})

test('client boot manifest pins the exact dsh.client.inject list (input-trigger row only; no account UI row)', () => {
  // Order is the boot dependency list: the appending row is the client plugin
  // whose service this bundle reaches for (ctx.inputTriggers via a nested
  // inject). The personal info card reads the LOCAL self-defined profile from
  // the Host (profile.get/profile.set) — NOT the DeepSeek account, so the
  // ui-settings-account package is deliberately not a dependency.
  assert.equal(pkg.version, '0.3.0', 'version untouched')
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.equal(pkg.dsh.client.immediately, true)
  assert.deepEqual(pkg.dsh.client.inject, [
    '@deepseek-ai/dsh-client-connection',
    '@deepseek-ai/dsh-client-locale',
    '@deepseek-ai/dsh-client-ui-conversation',
    '@deepseek-ai/dsh-client-ui-chat',
    '@deepseek-ai/dsh-client-ui-session',
    '@deepseek-ai/dsh-client-ui-input-trigger',
  ])
  assert.equal(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-settings-account'), false, 'no account UI dependency')
  // The bundle's own module-level inject stays minimal; the trigger service is
  // reached through a nested ctx.inject(['inputTriggers'], …), not declared here.
  const src = read('client.js')
  assert.match(src, /inject: \['slots', 'connection', 'locale'\]/)
  assert.match(src, /ctx\.inject\(\['inputTriggers'\]/)
  assert.match(src, /registerSource\(mentionSource\)/)
  // The personal card is the local profile, never the DeepSeek login account.
  assert.equal(src.includes('remote.account'), false, 'client no longer reads ctx.remote.account')
  assert.equal(src.includes('resolveAccountService'), false, 'account resolver removed')
  assert.equal(src.includes('loadPersonalProfile'), false, 'account profile loader removed')
  assert.equal(src.includes('accountClientMetadata'), false, 'account metadata helper removed')
  assert.match(src, /profile\.get/)
  assert.match(src, /profile\.set/)
})

test('docs and detail are rebranded, no stale title or docs link', () => {
  const readme = read('README.md')
  assert.match(readme, /# Pluribus（同乐者）/)
  assert.equal(readme.includes('cross-device-dsh-plugin-'), false, 'README links use renamed docs')
  assert.equal(readme.includes('docs/pluribus-PLAN.md'), true)
  assert.equal(readme.includes('docs/pluribus-PROGRESS.md'), true)
  assert.equal(readme.includes('docs/pluribus-IDEAS.md'), true)
  for (const f of ['pluribus-PLAN.md', 'pluribus-PROGRESS.md', 'pluribus-IDEAS.md']) {
    assert.equal(existsSync(path.join(root, 'docs', f)), true, `docs/${f} exists`)
  }
  const detail = read('docs/DETAIL.md')
  assert.match(detail, /Pluribus/)
  assert.match(detail, /^# Pluribus/m, 'detail title uses the new name')
  // A rename note may mention the old package; the opening description must not.
  assert.match(detail.split('\n')[2], /@local\/pluribus/)
})

test('rename compatibility is deliberate: only legacy spots keep xdev', () => {
  const core = read('src/host/core.js')
  // legacy state path + legacy signature challenges + legacy source kind mention are intentional
  assert.match(core, /'storages', 'xdev'/)
  assert.match(core, /xdev-msg:/)
  assert.match(core, /xdev-lan-hello:/)
  assert.match(core, /legacy xdev/)
  const compat = read('tests/rename-compat.test.mjs')
  assert.match(compat, /legacy xdev state is migrated/)
  // no leftover old brand in current user-facing labels
  const client = read('client.js')
  assert.equal(client.includes('XDev'), false, 'no XDev label left in client')
  assert.equal(client.includes('跨设备'), false, 'no 跨设备 label left in client')
})

test('workspace package is self-contained: only the declared runtime files are referenced', () => {
  const files = readdirSync(root)
  assert.ok(files.includes('client.js') && files.includes('index.js') && files.includes('package.json'))
  const pkgFiles = pkg.files
  for (const entry of ['index.js', 'client.js', 'src', 'relay', 'cordis.patch.yml', 'docs', 'icon.svg', 'views', 'README.md']) {
    assert.ok(pkgFiles.includes(entry), `files includes ${entry}`)
  }
  // README / package refer to docs that exist
  for (const f of ['docs/DETAIL.md', 'docs/pluribus-PLAN.md', 'docs/pluribus-PROGRESS.md', 'docs/pluribus-IDEAS.md', 'relay/README.md']) {
    assert.equal(statSync(path.join(root, f)).isFile(), true)
  }
})
