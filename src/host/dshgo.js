/**
 * DSH Go native panel registration (v3 P3).
 *
 * Manifest (package.json `dshGo`):
 *   - ONE entry only: `composer.actions` id `pluribus-open` with the static
 *     effect `{ type:'open', page:'panel:pluribus' }` (the old `composer.strip`
 *     capsule is gone). Static effects are executed by the app without an
 *     invoke; `on('pluribus-open')` is still registered (v3 asks for one `on(id)`
 *     per non-static id) as a harmless fallback for hosts that route the tap.
 *   - `panels`: `pluribus` (title 同乐者/Pluribus), static v1 fallback
 *     `views/pluribus.json` (no `$` bindings).
 *
 * Host bridge API (verified against dsh-go bridge native/core.js at
 * f36bf91b0736e81ef40c2a7040b2ec337ca1ab40 — the actual device is NOT testable
 * here, so every registration below is 待验证 on a real DSH Go build):
 *   dshGo.panel(id, { view(scope, caps), data(scope, emit) => cancel, actions })
 *   dshGo.on(id, (scope, event) => effect | effect[] | shorthand)
 * `data` emits a full snapshot (≤ 32 KiB, 4 Hz max); the view reads it through
 * v1 `$` bindings (`{ $: 'data.…' }`) — the STATIC fallback file has none.
 *
 * Panel IA: 配对 / 设备 / 分组 / 房间 (no keyValue status wall, no task list).
 *   - 配对: this device's address + 6-digit code + `pluribus://pair?...` URI,
 *     nearby discovered devices (invite), pending invites (accept/reject),
 *     manual address+code form, optional scan action only when the bridge
 *     advertises a camera/scan capability. DSH Go's standard feature list
 *     (audio, voice, micro, overlay, files) has NO camera/QR scanner and the
 *     bridge exposes no scan API, so on today's builds scanning degrades to
 *     "show address + code text + manual input" (P3 扫码能力待验证); the QR
 *     code itself is rendered by the desktop Web GUI, not by this panel.
 *   - 设备: tap = 解除配对 (core.removePeer, no block), separate 拉黑 rows
 *     (core.blockDevice), blocked list + 解除拉黑 (core.unblockPeer) — otherwise
 *     a block on a phone could only be lifted from the desktop management page
 *     or by editing state.json.
 *   - 分组: create form, list, delete (core.listGroups/createGroup/deleteGroup).
 *   - 房间: create form, list, delete (core.rooms/createRoom/deleteRoom).
 *
 * View language: v2 tabs + text fields only when the app advertises those
 * components (`caps.components`); otherwise a v1 stack (read-only, no inputs —
 * pairing then happens from the other device's management page).
 */
const PANEL_ID = 'pluribus'
const ACTION_ID = 'pluribus-open'

// `pairUri` / `parsePairUri` live in src/shared/protocol.js (the Web GUI renders
// the same URI as a QR code); re-exported here for the existing importers.
export { pairUri, parsePairUri } from '../shared/protocol.js'
import { pairUri, parsePairUri } from '../shared/protocol.js'

const clip = (value, max = 120) => {
  const s = String(value ?? '')
  return s.length > max ? `${s.slice(0, Math.max(1, max - 1))}…` : s
}
const arr = (v) => (Array.isArray(v) ? v : [])

/** Values submitted by a v2 form: event.value.values['data.form.x']. */
function formValues(event) {
  const values = event?.value?.values
  return values && typeof values === 'object' ? values : {}
}
const formValue = (event, key) => String(formValues(event)[`data.form.${key}`] ?? '').trim()

/** Capability probe: does this bridge/app offer a camera/QR scanner? (待验证 — none do today.) */
export function scannerAvailable(caps, bridge) {
  const features = arr(caps?.features).map(f => String(f).toLowerCase())
  if (features.includes('camera') || features.includes('scan') || features.includes('scanner') || features.includes('qr')) return true
  if (caps?.scanner === true || caps?.camera === true) return true
  return Boolean(bridge && (typeof bridge.scan === 'function' || typeof bridge.qr?.scan === 'function' || typeof bridge.camera?.scan === 'function'))
}

/** Does the app advertise v2 tabs/forms/text fields? Missing caps → v1. */
function supportsV2(caps) {
  const comps = arr(caps?.components)
  if (comps.length === 0) return false
  return ['tabs', 'form', 'textField'].every(name => comps.includes(name))
}

export function registerDshGo(ctx, core) {
  try {
    ctx.inject(['dshGo'], (sub) => {
      const dshGo = sub.dshGo
      if (!dshGo || typeof dshGo.panel !== 'function') return

      const B = (path) => ({ $: `data.${path}` })
      const localeOf = (caps) => (typeof caps?.locale === 'string' && caps.locale.toLowerCase().startsWith('en') ? 'en' : 'zh')
      const L = (caps, zh, en) => (localeOf(caps) === 'en' ? en : zh)

      const pairInfo = () => {
        const status = core.status()
        const addrs = arr(status.lanAddrs).filter(Boolean)
        const port = Number(status.lanPort) || 0
        const code = status.lanPairOpen && core.state?.lanPairCode ? String(core.state.lanPairCode) : ''
        const host = addrs[0] || ''
        return {
          addrs,
          port,
          code,
          host,
          deviceId: status.deviceId,
          endpoints: addrs.map(a => (port ? `${a}:${port}` : a)),
          uri: host && code ? pairUri({ host, port, code, deviceId: status.deviceId }) : '',
        }
      }

      const snapshot = () => {
        const status = core.status()
        const info = pairInfo()
        const discovered = arr(typeof core.listDiscovered === 'function' ? core.listDiscovered() : [])
        const invites = arr(typeof core.listPairInvites === 'function' ? core.listPairInvites() : [])
        const devices = arr(typeof core.listDevices === 'function' ? core.listDevices() : [])
        const groups = arr(typeof core.listGroups === 'function' ? core.listGroups() : [])
        const rooms = arr(typeof core.rooms === 'function' ? core.rooms() : [])

        const discoveredItems = discovered.slice(0, 12).map(r => ({
          title: clip(r.name || r.deviceId, 60),
          subtitle: clip([...arr(r.lanAddrs).slice(0, 2), r.lanPort || r.port || ''].filter(Boolean).join(':').replace(/:$/, '') + (r.platform ? ` · ${r.platform}` : ''), 120),
          action: { id: 'invitePair', args: { deviceId: String(r.deviceId) } },
        }))
        const inviteItems = invites.slice(0, 8).map(inv => ({
          title: clip(inv.from?.name || inv.from?.deviceId || inv.inviteId, 60),
          subtitle: '待接受 · 需输入对方配对码 / pending · enter their code',
          trailing: clip(inv.inviteId, 24),
          action: { id: 'rejectInvite', args: { inviteId: String(inv.inviteId) } },
        }))
        const inviteOptions = invites.slice(0, 8).map(inv => ({
          label: clip(inv.from?.name || inv.from?.deviceId || inv.inviteId, 60),
          value: String(inv.inviteId),
        }))
        const deviceItems = devices.slice(0, 20).map(d => ({
          title: clip(d.name || d.deviceId, 60),
          subtitle: clip([d.self ? '本机/self' : (d.online ? '在线/online' : '离线/offline'), d.transport || '', ...arr(d.lanEndpoints).slice(0, 1).map(e => `${e.host}:${e.port}`)].filter(Boolean).join(' · '), 120),
          ...(d.dispatchPolicy ? { trailing: d.dispatchPolicy } : {}),
          ...(d.self ? {} : { action: { id: 'removeDevice', args: { deviceId: String(d.deviceId) } } }),
        }))
        // 拉黑 is a separate entry: a tap on a device row unpairs it (no block),
        // this row blocks it.
        const blockItems = devices.filter(d => !d.self).slice(0, 20).map(d => ({
          title: clip(`拉黑 ${d.name || d.deviceId}`, 60),
          subtitle: '拉黑后对方无法再配对/Block: it cannot pair again',
          action: { id: 'blockDevice', args: { deviceId: String(d.deviceId) } },
        }))
        const blockedIds = arr(core.state?.blocked)
        const blockedItems = blockedIds.slice(0, 20).map(id => ({
          title: clip(String(id), 60),
          subtitle: '已拉黑/blocked',
          action: { id: 'unblockDevice', args: { deviceId: String(id) } },
        }))
        const groupItems = groups.slice(0, 20).map(g => ({
          title: clip(g.name, 60),
          subtitle: clip(`${arr(g.memberDeviceIds).length} 台设备/device(s)`, 120),
          action: { id: 'deleteGroup', args: { groupId: String(g.id) } },
        }))
        const roomItems = rooms.slice(0, 20).map(r => ({
          title: clip(r.title || r.id, 60),
          subtitle: clip(`${arr(r.members).length} 台设备/device(s) · seq ${r.lastSeq || 0}`, 120),
          ...(r.default ? { trailing: '默认/default' } : {}),
          action: { id: 'deleteRoom', args: { roomId: String(r.id) } },
        }))

        return {
          deviceName: clip(status.deviceName || '', 80),
          deviceId: status.deviceId || '',
          lanReady: Boolean(status.lanReady),
          relayReady: Boolean(status.relayReady),
          discoveryReady: Boolean(status.discoveryReady),
          addrText: info.endpoints.length ? info.endpoints.join(', ') : '',
          pairing: {
            code: info.code,
            uri: info.uri,
            addrText: info.endpoints.length ? info.endpoints.join(', ') : '',
            discovered: discoveredItems.length,
            pendingInvites: inviteItems.length,
          },
          discovered: discoveredItems,
          pendingInvites: inviteItems,
          inviteOptions,
          devices: deviceItems,
          blockables: blockItems,
          blocked: blockedItems,
          groups: groupItems,
          rooms: roomItems,
          // v2 form draft fields (never mutated by periodic emits — see README note)
          form: {
            host: '', port: '', code: '', inviteId: '', inviteCode: '',
            groupName: '', roomTitle: '',
          },
          counts: {
            discovered: discoveredItems.length,
            pendingInvites: inviteItems.length,
            devices: deviceItems.length,
            blocked: blockedItems.length,
            groups: groupItems.length,
            rooms: roomItems.length,
          },
        }
      }

      // ---- views ---------------------------------------------------------

      const actionsNode = (caps, items) => ({ type: 'actions', items })

      const pairingActions = (caps) => {
        const items = [
          { label: L(caps, '生成配对码', 'New code'), action: 'newCode', icon: 'refresh' },
          { label: L(caps, '复制配对信息', 'Copy info'), action: 'copyPairInfo', icon: 'copy' },
        ]
        if (scannerAvailable(caps, dshGo)) {
          items.push({ label: L(caps, '扫码配对', 'Scan QR'), action: 'scanPair', icon: 'link' })
        }
        return actionsNode(caps, items)
      }

      const pairingHint = (caps) => L(
        caps,
        '把本机地址和配对码告诉对方；也可在下方输入对方的地址、端口和配对码。对方也可用另一台设备的管理页「同乐者 → 配对」发起。',
        'Share this address and pairing code; or enter the other device\'s address, port and code below. The other device can also use Pluribus → Pairing on its management page.',
      )
      const codeHint = (caps) => L(
        caps,
        '配对码有效期 10 分钟；点「生成配对码」刷新。扫码配对需要 bridge 的摄像头能力（当前构建未提供）：用另一台设备的相机扫「同乐者」管理页上的二维码，或直接输入地址+配对码。',
        'The code is valid for 10 minutes; tap "New code" to refresh. Scanning needs a bridge camera capability (not offered by current builds): scan the QR code on the Pluribus management page with another device\'s camera, or type the address + code.',
      )

      const v2View = (caps) => ({
        v: 2,
        type: 'tabs',
        title: L(caps, '同乐者', 'Pluribus'),
        items: [
          {
            label: L(caps, '配对', 'Pairing'),
            children: [
              { type: 'text', text: B('addrText') },
              { type: 'text', text: codeHint(caps), tone: 'muted' },
              pairingActions(caps),
              { type: 'text', text: B('pairing.code') },
              { type: 'text', text: pairingHint(caps), tone: 'muted' },
              {
                type: 'form', label: L(caps, '用地址和配对码连接', 'Connect with address + code'), submit: 'pairManual', submitLabel: L(caps, '连接', 'Connect'),
                children: [
                  { type: 'textField', label: L(caps, '对方地址', 'Host'), bind: 'data.form.host', placeholder: '192.168.1.5' },
                  { type: 'textField', label: L(caps, '端口', 'Port'), bind: 'data.form.port', placeholder: '8788' },
                  { type: 'textField', label: L(caps, '对方配对码', 'Pairing code'), bind: 'data.form.code', placeholder: '123456' },
                ],
              },
              { type: 'text', text: L(caps, '附近的设备', 'Nearby devices'), tone: 'muted' },
              { type: 'list', items: B('discovered') },
              { type: 'text', text: L(caps, '待处理邀请（点条目拒绝；在下方选邀请并填对方码接受）', 'Pending invites (tap to reject; pick one below and enter their code to accept)'), tone: 'muted' },
              { type: 'list', items: B('pendingInvites') },
              ...(hasInvites()
                ? [{
                    type: 'form', label: L(caps, '接受邀请', 'Accept invite'), submit: 'acceptInvite', submitLabel: L(caps, '接受', 'Accept'),
                    children: [
                      { type: 'select', label: L(caps, '邀请', 'Invite'), bind: 'data.form.inviteId', options: B('inviteOptions') },
                      { type: 'textField', label: L(caps, '对方配对码', 'Their pairing code'), bind: 'data.form.inviteCode' },
                    ],
                  }]
                : [{ type: 'text', text: L(caps, '暂无待处理的邀请。', 'No pending invites.'), tone: 'muted' }]),
            ],
          },
          {
            label: L(caps, '设备', 'Devices'),
            children: [
              { type: 'text', text: B('deviceName') },
              { type: 'list', items: B('devices') },
              { type: 'text', text: L(caps, '点条目 = 解除配对（不拉黑，可重新配对）。', 'Tap an entry to unpair (no block; it can pair again).'), tone: 'muted' },
              ...(hasBlockable()
                ? [
                    { type: 'text', text: L(caps, '拉黑（对方无法再配对）', 'Block (it cannot pair again)'), tone: 'muted' },
                    { type: 'list', items: B('blockables') },
                  ]
                : []),
              ...(hasBlocked()
                ? [
                    { type: 'text', text: L(caps, '已拉黑（点条目解除拉黑，可重新配对）', 'Blocked (tap an entry to unblock; it can pair again)'), tone: 'muted' },
                    { type: 'list', items: B('blocked') },
                  ]
                : []),
              actionsNode(caps, [{ label: L(caps, '刷新', 'Refresh'), action: 'refresh', icon: 'refresh' }]),
            ],
          },
          {
            label: L(caps, '分组', 'Groups'),
            children: [
              {
                type: 'form', label: L(caps, '新建分组', 'New group'), submit: 'groupCreate', submitLabel: L(caps, '新建', 'Create'),
                children: [{ type: 'textField', label: L(caps, '分组名', 'Group name'), bind: 'data.form.groupName' }],
              },
              { type: 'list', items: B('groups') },
              { type: 'text', text: L(caps, '点条目删除分组。分组全网共享。', 'Tap an entry to delete it. Groups are shared across devices.'), tone: 'muted' },
            ],
          },
          {
            label: L(caps, '房间', 'Rooms'),
            children: [
              {
                type: 'form', label: L(caps, '新建房间', 'New room'), submit: 'roomCreate', submitLabel: L(caps, '新建', 'Create'),
                children: [{ type: 'textField', label: L(caps, '房间名', 'Room title'), bind: 'data.form.roomTitle' }],
              },
              { type: 'list', items: B('rooms') },
              { type: 'text', text: L(caps, '点条目删除房间（仅房主）。', 'Tap an entry to delete it (owner only).'), tone: 'muted' },
            ],
          },
        ],
      })

      const v1View = (caps) => ({
        v: 1,
        type: 'stack',
        title: L(caps, '同乐者', 'Pluribus'),
        children: [
          { type: 'text', text: L(caps, '配对 / 设备 / 分组 / 房间', 'Pairing / Devices / Groups / Rooms') },
          { type: 'text', text: B('addrText') },
          { type: 'text', text: B('pairing.code') },
          { type: 'text', text: L(caps, '此应用版本不支持表单输入：请用另一台设备的「同乐者 → 配对」输入本机地址 + 配对码；本机可生成码并邀请附近设备。', 'This app version has no form inputs: use Pluribus → Pairing on another device with this address + code; here you can generate a code and invite nearby devices.'), tone: 'muted' },
          pairingActions(caps),
          { type: 'text', text: L(caps, '附近的设备', 'Nearby devices'), tone: 'muted' },
          { type: 'list', items: B('discovered') },
          { type: 'text', text: L(caps, '待处理邀请', 'Pending invites'), tone: 'muted' },
          { type: 'list', items: B('pendingInvites') },
          { type: 'text', text: L(caps, '设备', 'Devices'), tone: 'muted' },
          { type: 'list', items: B('devices') },
          ...(hasBlockable()
            ? [
                { type: 'text', text: L(caps, '拉黑（对方无法再配对）', 'Block (it cannot pair again)'), tone: 'muted' },
                { type: 'list', items: B('blockables') },
              ]
            : []),
          ...(hasBlocked()
            ? [
                { type: 'text', text: L(caps, '已拉黑（点条目解除拉黑）', 'Blocked (tap an entry to unblock)'), tone: 'muted' },
                { type: 'list', items: B('blocked') },
              ]
            : []),
          { type: 'text', text: L(caps, '分组', 'Groups'), tone: 'muted' },
          { type: 'list', items: B('groups') },
          { type: 'text', text: L(caps, '房间', 'Rooms'), tone: 'muted' },
          { type: 'list', items: B('rooms') },
          { type: 'actions', items: [{ label: L(caps, '刷新', 'Refresh'), action: 'refresh', icon: 'refresh' }] },
        ],
      })

      const hasInvites = () => {
        try { return arr(typeof core.listPairInvites === 'function' ? core.listPairInvites() : []).length > 0 } catch { return false }
      }
      const hasBlocked = () => {
        try { return arr(core.state?.blocked).length > 0 } catch { return false }
      }
      const hasBlockable = () => {
        try { return arr(typeof core.listDevices === 'function' ? core.listDevices() : []).some(d => !d.self) } catch { return false }
      }

      const view = (scope, caps) => (supportsV2(caps) ? v2View(caps) : v1View(caps))

      // ---- live data -----------------------------------------------------

      const subscribers = new Set()
      let pushTimer = null
      const push = () => {
        for (const send of [...subscribers]) { try { send() } catch { /* ignore */ } }
      }
      // Coalesce bursts (core events fire many times per message) to one emit/tick.
      const schedulePush = () => {
        if (pushTimer) return
        pushTimer = setTimeout(() => { pushTimer = null; push() }, 0)
        pushTimer.unref?.()
      }
      const offEvent = core.onEvent(schedulePush)

      // NOTE (待验证 on a real device): view-v2 form drafts live in the app and a
      // data re-emit for the same `data.form.*` path can replace a draft. To keep
      // that window small we only emit when the snapshot actually changed; the
      // form fields are part of the snapshot (initial empty values) and are
      // cleared by explicit `patch` after a submit. No timer: pushes are driven
      // by core events and by actions.
      const data = (scope, emit) => {
        let last = ''
        const send = () => {
          let snap
          try { snap = snapshot() } catch { return }
          let text
          try { text = JSON.stringify(snap) } catch { return }
          if (text === last) return
          last = text
          try { emit(snap) } catch { /* ignore */ }
        }
        subscribers.add(send)
        send()
        return () => { subscribers.delete(send) }
      }

      const stopAll = () => {
        try { offEvent?.() } catch { /* ignore */ }
        if (pushTimer) { clearTimeout(pushTimer); pushTimer = null }
      }
      try { sub.on?.('dispose', stopAll) } catch { /* optional */ }

      // ---- actions -------------------------------------------------------

      const toast = (text) => ({ toast: clip(text, 40) })
      const fail = (error) => toast(`失败: ${error?.message || error}`)
      const deferred = (label, work, timeoutMs = 15000) => ({ pending: { label, timeoutMs }, result: work })

      const scannerFn = () => {
        if (typeof dshGo.scan === 'function') return (...args) => dshGo.scan(...args)
        if (typeof dshGo.qr?.scan === 'function') return (...args) => dshGo.qr.scan(...args)
        if (typeof dshGo.camera?.scan === 'function') return (...args) => dshGo.camera.scan(...args)
        return null
      }

      const pairWithCode = async ({ host, port, code }) => {
        const p = Number(port) || 8788
        if (!host) throw new Error('需要对方地址')
        if (!code) throw new Error('需要对方配对码')
        if (typeof core.pairViaLan !== 'function') throw new Error('配对接口不可用')
        const ok = await core.pairViaLan({ host, port: p, code: String(code) })
        return ok
      }

      const actions = {
        refresh: () => ({ refresh: true }),
        newCode: () => {
          try { core.newLanPairCode() } catch (e) { return fail(e) }
          push()
          return { refresh: true }
        },
        copyPairInfo: () => {
          const info = pairInfo()
          const text = info.uri || (info.endpoints.length ? `${info.endpoints[0]}` : '')
          if (!text) return toast('没有可用地址')
          return { copy: info.uri ? `${info.uri}\n${info.code}` : text }
        },
        invitePair: (scope, event) => {
          const deviceId = String(event?.value?.deviceId || '')
          if (!deviceId) return toast('缺少设备')
          try { core.invitePair({ deviceId }) } catch (e) { return fail(e) }
          push()
          return { refresh: true, toast: '已发送配对邀请' }
        },
        rejectInvite: (scope, event) => {
          const inviteId = String(event?.value?.inviteId || '')
          if (!inviteId) return toast('缺少邀请')
          Promise.resolve(core.respondPairInvite?.({ inviteId, accept: false })).then(push).catch(() => {})
          return { refresh: true, toast: '已拒绝邀请' }
        },
        acceptInvite: (scope, event) => {
          const inviteId = formValue(event, 'inviteId')
          const code = formValue(event, 'inviteCode')
          if (!inviteId) return toast('请选择邀请')
          if (!code) return toast('请填写对方配对码')
          return deferred('配对中', async () => {
            try {
              const result = await core.respondPairInvite({ inviteId, code, accept: true })
              if (result && result.ok === false) return toast(`配对失败: ${result.error || '请检查配对码'}`)
              push()
              return [{ patch: { form: { inviteId: '', inviteCode: '' } } }, toast('配对成功')]
            } catch (e) { return fail(e) }
          }, 20000)
        },
        pairManual: (scope, event) => {
          const host = formValue(event, 'host')
          const port = formValue(event, 'port') || '8788'
          const code = formValue(event, 'code')
          if (!host || !code) return toast('请填写地址和配对码')
          return deferred('连接中', async () => {
            try {
              const ok = await pairWithCode({ host, port, code })
              if (!ok) return toast('配对失败: 配对码错误或不可达')
              push()
              return [{ patch: { form: { host: '', port: '', code: '' } } }, toast('配对成功')]
            } catch (e) { return fail(e) }
          }, 15000)
        },
        scanPair: () => {
          const scan = scannerFn()
          if (!scan) return toast('此设备不支持扫码，请用地址+配对码')
          return deferred('扫码中', async () => {
            try {
              const scanned = await scan()
              const text = typeof scanned === 'string' ? scanned : (scanned?.text || scanned?.value || '')
              const parsed = parsePairUri(text)
              if (!parsed) return toast('二维码不是 Pluribus 配对码')
              const ok = await pairWithCode(parsed)
              if (ok) push()
              return ok ? toast('配对成功') : toast('配对失败: 配对码错误或不可达')
            } catch (e) { return fail(e) }
          }, 30000)
        },
        removeDevice: (scope, event) => {
          const deviceId = String(event?.value?.deviceId || '')
          if (!deviceId) return toast('缺少设备')
          try { core.removePeer({ deviceId }) } catch (e) { return fail(e) }
          push()
          return { refresh: true, toast: '已解除配对，可重新配对' }
        },
        blockDevice: (scope, event) => {
          const deviceId = String(event?.value?.deviceId || '')
          if (!deviceId) return toast('缺少设备')
          try { core.blockDevice({ deviceId }) } catch (e) { return fail(e) }
          push()
          return { refresh: true, toast: '已拉黑，对方无法再配对' }
        },
        unblockDevice: (scope, event) => {
          const deviceId = String(event?.value?.deviceId || '')
          if (!deviceId) return toast('缺少设备')
          try { core.unblockPeer({ deviceId }) } catch (e) { return fail(e) }
          push()
          return { refresh: true, toast: '已解除拉黑，可重新配对' }
        },
        groupCreate: (scope, event) => {
          const name = formValue(event, 'groupName')
          if (!name) return toast('请填写分组名')
          try { core.createGroup({ name, memberDeviceIds: [] }) } catch (e) { return fail(e) }
          push()
          return [{ refresh: true }, { patch: { form: { groupName: '' } } }, toast('已创建分组')]
        },
        deleteGroup: (scope, event) => {
          const groupId = String(event?.value?.groupId || '')
          if (!groupId) return toast('缺少分组')
          try { core.deleteGroup({ groupId }) } catch (e) { return fail(e) }
          push()
          return { refresh: true, toast: '已删除分组' }
        },
        roomCreate: (scope, event) => {
          const title = formValue(event, 'roomTitle')
          if (!title) return toast('请填写房间名')
          try { core.createRoom({ title, goal: '', members: [] }) } catch (e) { return fail(e) }
          push()
          return [{ refresh: true }, { patch: { form: { roomTitle: '' } } }, toast('已创建房间')]
        },
        deleteRoom: (scope, event) => {
          const roomId = String(event?.value?.roomId || '')
          if (!roomId) return toast('缺少房间')
          try { core.deleteRoom({ roomId }) } catch (e) { return fail(e) }
          push()
          return { refresh: true, toast: '已删除房间' }
        },
        kickMember: (scope, event) => {
          const roomId = String(event?.value?.roomId || '')
          const deviceId = String(event?.value?.deviceId || '')
          if (!roomId || !deviceId) return toast('缺少参数')
          try { core.kickMember({ roomId, deviceId }) } catch (e) { return fail(e) }
          push()
          return { refresh: true, toast: '已移除成员' }
        },
      }

      dshGo.panel(PANEL_ID, { view, data, actions })

      // v3 P3: register an `on(id)` handler for the contribution id. The manifest
      // entry carries a static `open` effect (the app runs it without an invoke),
      // so this handler is a fallback and is never reached on conforming builds.
      try {
        if (typeof dshGo.on === 'function') {
          dshGo.on(ACTION_ID, () => ({ type: 'open', page: `panel:${PANEL_ID}` }))
        }
      } catch (error) {
        (ctx.logger || console).warn?.(`[pluribus] dshGo on() unavailable: ${error?.message || error}`)
      }
    })
  } catch (error) {
    (ctx.logger || console).warn?.(`[pluribus] dshGo panel unavailable: ${error?.message || error}`)
  }
}

export const DSHGO_PANEL_ID = PANEL_ID
export const DSHGO_ACTION_ID = ACTION_ID
