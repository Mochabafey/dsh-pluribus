/**
 * DSH Go native panel registration (v3 P3 + one-code-side pairing card).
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
 * Host bridge API (verified against the documented dsh-go native-plugin
 * protocol and real community plugins — the actual device is NOT testable here,
 * so every registration below is 待验证 on a real DSH Go build):
 *   dshGo.panel(id, { view(scope, caps), data(scope, emit) => cancel, actions })
 *   dshGo.on(id, (scope, event) => effect | effect[] | shorthand)
 *   dshGo.refresh(id, scope?)  — best-effort re-fetch of the panel view.
 *   There is NO documented `open`/`emit` API on the bridge: effects can only be
 *   returned from a user tap (or declared static in the manifest). `openPanelNow`
 *   below therefore tries `open` / `emit` / `effect` if a future bridge exposes
 *   them and otherwise falls back to `refresh(id)` (which re-fetches the view
 *   but does NOT bring the panel to the foreground on today's bridge). See the
 *   README / report: arrival auto-open is best-effort and unverified on hardware.
 *
 * `data` emits a full snapshot (≤ 32 KiB, 4 Hz max); the view reads it through
 * `$` bindings (`{ $: 'data.…' }`) — the STATIC fallback file has none.
 *
 * Panel IA: 配对 / 设备 / 分组 / 房间 / 我的 (no keyValue status wall, no task list).
 *   - 配对: ONE-CODE-SIDE pairing. The invited device only taps 同意 → the core
 *     generates a fresh 6-digit code and this panel shows it; the inviter (the
 *     other device) types that code and dials. The panel renders:
 *       · a compact **personal info card** at the top (core.profile() → local
 *         self-defined name + userId, with a v2 `profileSave` form);
 *       · a state-driven **pairing card** (incoming pending / incoming accepted
 *         with the code / outgoing accepted with the code form / outgoing pending);
 *       · the general this-device code, its **pairing info** row 「配对链接」
 *         (`pairing.uri`, only while a code is open), nearby discovered devices
 *         (invite), outgoing/incoming invites lists (tap = accept);
 *       · ONE unified **input info card**: IP + port + 6-digit code + pairing URI
 *         fields sharing one 连接 (`pairConnect`) action (the URI field replaces
 *         the old separate paste form; the old `pairManual` / `pairPastedUrl`
 *         actions stay registered for compatibility), and an optional scan action
 *         only when the bridge advertises a camera/scan capability.
 *     DSH Go has NO dialog/sheet/modal components today: if `caps.components`
 *     ever advertises one of them the pairing card is wrapped in it, otherwise
 *     it is rendered inline at the top of the tab.
 *   - 设备: 发现设备 (discovered rows, tap = invitePair; footer 已发现 N 台),
 *     已配对设备 (connected paired devices show 已连接; tap = 解除配对 via
 *     core.removePeer, no block), separate 拉黑 rows (core.blockDevice), blocked
 *     list + 解除拉黑 (core.unblockPeer).
 *   - 分组: create form, list, delete (core.listGroups/createGroup/deleteGroup).
 *   - 房间: create form, list, delete (core.rooms/createRoom/deleteRoom).
 *
 * View language: v2 tabs + text fields only when the app advertises those
 * components (`caps.components`); otherwise a v1 stack (read-only, no inputs —
 * pairing then happens from the other device's management page, or from the
 * unified input info card on a v2 device).
 */
const PANEL_ID = 'pluribus'
const ACTION_ID = 'pluribus-open'

// `pairUri` / `parsePairUri` live in src/shared/protocol.js (the Web GUI renders
// the same URI as a QR code); re-exported here for the existing importers.
export { pairUri, parsePairUri } from '../shared/protocol.js'
import { pairUri, pairHttpUri, parsePairUri } from '../shared/protocol.js'

const clip = (value, max = 120) => {
  const s = String(value ?? '')
  return s.length > max ? `${s.slice(0, Math.max(1, max - 1))}…` : s
}
const arr = (v) => (Array.isArray(v) ? v : [])

/** The effect the bridge runs on a `pluribus-open` tap: open this panel. */
export function openPanelEffect() {
  return { type: 'open', page: `panel:${PANEL_ID}` }
}

/**
 * Which optional container (if any) this app can draw around the pairing card.
 * DSH Go has no dialog/sheet/modal components today → '' (render inline).
 */
export function cardContainerType(caps) {
  const comps = arr(caps?.components).map(String)
  for (const kind of ['dialog', 'sheet', 'modal']) if (comps.includes(kind)) return kind
  return ''
}

/**
 * Wrap the pairing card in a dialog/sheet/modal ONLY when the app advertises
 * that component; otherwise a plain stack (rendered inline at the top of the
 * 配对 tab). Never invents a component name.
 */
export function cardContainer(caps, title, children) {
  const kind = cardContainerType(caps)
  if (!kind) return { type: 'stack', children }
  return { type: kind, title, children }
}

/** Values submitted by a v2 form: event.value.values['data.form.x']. */
function formValues(event) {
  const values = event?.value?.values
  return values && typeof values === 'object' ? values : {}
}
const formValue = (event, key) => String(formValues(event)[`data.form.${key}`] ?? '').trim()

/**
 * One argument from a panel event: list-item `action` args arrive as
 * `event.value = {…}`, action-row args as `event.value.args = {…}`, and forms
 * as `event.value.values['data.form.x']`. Accept all three.
 */
function argOf(event, key) {
  const v = event?.value
  if (!v || typeof v !== 'object') return ''
  if (v[key] !== undefined && v[key] !== null && typeof v[key] !== 'object') return String(v[key])
  if (v.args && v.args[key] !== undefined) return String(v.args[key])
  const formKey = `data.form.${key}`
  if (v.values && v.values[formKey] !== undefined) return String(v.values[formKey]).trim()
  return ''
}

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

      // ---- state readers (core.pairInfo / listPairInvites / listOutgoingPairInvites)

      const pairInfo = () => {
        let status = {}
        try { status = core.status() || {} } catch { status = {} }
        let info = null
        try { if (typeof core.pairInfo === 'function') info = core.pairInfo() } catch { info = null }
        if (info && typeof info === 'object') {
          const code = String(info.code || '')
          const state = String(info.state || status.lanPairState || (code ? 'open' : 'none'))
          return {
            addrs: arr(status.lanAddrs).filter(Boolean),
            port: Number(info.port) || Number(status.lanPort) || 0,
            code,
            host: String(info.host || ''),
            deviceId: info.deviceId || status.deviceId || '',
            endpoints: arr(info.endpoints),
            uri: String(info.uri || ''),
            pluribusUri: String(info.pluribusUri || ''),
            state: state === 'open' || state === 'expired' || state === 'burned' ? state : 'none',
            expiresAt: Number(info.expiresAt) || 0,
          }
        }
        // Fallback for a core without pairInfo(): legacy fields only.
        const addrs = arr(status.lanAddrs).filter(Boolean)
        const port = Number(status.lanPort) || 0
        const code = status.lanPairOpen && core.state?.lanPairCode ? String(core.state.lanPairCode) : ''
        const host = addrs[0] || ''
        const state = String(status.lanPairState || (code ? 'open' : 'none'))
        return {
          addrs,
          port,
          code,
          host,
          deviceId: status.deviceId,
          endpoints: addrs.map(a => (port ? `${a}:${port}` : a)),
          uri: host && code ? pairHttpUri({ host, port, code, deviceId: status.deviceId }) : '',
          pluribusUri: host && code ? pairUri({ host, port, code, deviceId: status.deviceId }) : '',
          state: state === 'open' || state === 'expired' || state === 'burned' ? state : 'none',
          expiresAt: 0,
        }
      }

      const incomingList = () => {
        try { return arr(typeof core.listPairInvites === 'function' ? core.listPairInvites() : []) } catch { return [] }
      }
      const outgoingList = () => {
        try { return arr(typeof core.listOutgoingPairInvites === 'function' ? core.listOutgoingPairInvites() : []) } catch { return [] }
      }
      const sortedOutgoing = () => outgoingList().slice().sort((a, b) => (Number(b?.createdAt) || 0) - (Number(a?.createdAt) || 0))

      /** Local self-defined profile (core.profile()); old cores without it → empty. */
      const readProfile = () => {
        let raw = null
        try { if (typeof core.profile === 'function') raw = core.profile() } catch { raw = null }
        const p = raw && typeof raw === 'object' ? raw : {}
        return {
          userName: clip(String(p.userName || ''), 32),
          userId: clip(String(p.userId || ''), 32),
          avatar: clip(String(p.avatar || ''), 64),
        }
      }

      /**
       * The state-driven pairing card (small + JSON-serializable). Priority:
       *   incoming accepted → incoming newest pending → outgoing accepted →
       *   outgoing newest pending → null.
       */
      const pairCard = () => {
        const invites = incomingList()
        const acceptedIn = invites.filter(i => i && i.status === 'accepted')
        const pendingIn = invites.filter(i => i && i.status !== 'accepted')
        const inPick = acceptedIn.at(-1) || pendingIn.slice().sort((a, b) => (Number(b?.expiresAt) || 0) - (Number(a?.expiresAt) || 0))[0]
        if (inPick) {
          const status = inPick.status === 'accepted' ? 'accepted' : 'pending'
          const code = status === 'accepted' ? String(inPick.code || '') : ''
          const name = clip(inPick.from?.name || inPick.from?.deviceId || inPick.inviteId || '', 60)
          return {
            kind: 'incoming',
            status,
            inviteId: String(inPick.inviteId || ''),
            name,
            code,
            expiresAt: Number(inPick.expiresAt) || 0,
            text: status === 'accepted'
              ? '已同意，等待对方输入配对码 / accepted — waiting for them to enter your code'
              : '对方邀请你配对：同意后本机生成 6 位配对码 / invited — accept to show your code',
          }
        }
        const outs = sortedOutgoing()
        const outPick = outs.find(o => o && o.status === 'accepted') || outs[0]
        if (outPick) {
          const status = outPick.status === 'accepted' ? 'accepted' : 'pending'
          const legacy = outPick.legacy === true
          const name = clip(outPick.to?.name || outPick.to?.deviceId || outPick.inviteId || '', 60)
          let text
          if (status === 'pending') text = legacy ? '等待对方同意…（对方版本较旧，请改用二维码/手动方式）/ waiting… (older peer: use QR/manual)' : '等待对方同意… / waiting for the other device to accept'
          else text = legacy ? '对方版本较旧，请改用二维码/手动方式 / older peer — use QR/manual pairing' : '对方已同意，请输入配对码 / accepted — enter the code on their screen'
          return {
            kind: 'outgoing',
            status,
            inviteId: String(outPick.inviteId || ''),
            name,
            legacy,
            expiresAt: Number(outPick.expiresAt) || 0,
            text,
          }
        }
        return null
      }

      // ---- snapshot ------------------------------------------------------

      const snapshot = () => {
        const status = core.status()
        const info = pairInfo()
        const discovered = arr(typeof core.listDiscovered === 'function' ? core.listDiscovered() : [])
        const invites = incomingList()
        const outgoingAll = outgoingList()
        const devices = arr(typeof core.listDevices === 'function' ? core.listDevices() : [])
        const groups = arr(typeof core.listGroups === 'function' ? core.listGroups() : [])
        const rooms = arr(typeof core.rooms === 'function' ? core.rooms() : [])
        const profile = readProfile()
        const discoveredCount = discovered.length

        // Discovered devices: one row shows IP:port + platform; tap = 配对 (invitePair).
        const discoveredItems = discovered.slice(0, 12).map(r => {
          const ip = String(arr(r.lanAddrs)[0] || r.host || '')
          const port = Number(r.lanPort || r.port) || 0
          return {
            title: clip(r.name || r.deviceId, 60),
            ip,
            port,
            subtitle: clip([[ip, port].filter(Boolean).join(':'), r.platform].filter(Boolean).join(' · '), 120),
            action: { id: 'invitePair', args: { deviceId: String(r.deviceId) } },
          }
        })

        // Incoming invites: a tap on the row ACCEPTS (never rejects). 拒绝 is the
        // explicit action-row button on the pairing card ("rejectCard").
        const inviteItems = invites.slice(0, 8).map(inv => {
          const accepted = inv.status === 'accepted'
          const code = accepted ? String(inv.code || '') : ''
          return {
            title: clip(inv.from?.name || inv.from?.deviceId || inv.inviteId, 60),
            subtitle: accepted ? '已同意 · 等待对方输入配对码' : '待同意 · 同意后显示本机配对码',
            trailing: code ? clip(code, 24) : clip(inv.inviteId, 24),
            action: accepted
              ? { id: 'openInvite', args: { inviteId: String(inv.inviteId) } }
              : { id: 'acceptInvite', args: { inviteId: String(inv.inviteId) } },
          }
        })
        const inviteOptions = invites.slice(0, 8).map(inv => ({
          label: clip(inv.from?.name || inv.from?.deviceId || inv.inviteId, 60),
          value: String(inv.inviteId),
        }))

        // Outgoing invites (we are the inviter): waiting accept → accepted (type
        // the code the other device shows) → legacy peer (old protocol).
        const outgoingItems = sortedOutgoing().slice(0, 8).map(o => {
          const accepted = o.status === 'accepted'
          const legacy = o.legacy === true
          const subtitle = legacy
            ? '对方版本较旧，请改用二维码/手动方式'
            : accepted ? '对方已同意，请输入配对码' : '等待对方同意…'
          return {
            title: clip(o.to?.name || o.to?.deviceId || o.inviteId, 60),
            subtitle,
            ...(accepted && !legacy
              ? { trailing: '已同意/accepted', action: { id: 'openInvite', args: { inviteId: String(o.inviteId) } } }
              : { trailing: legacy ? '旧版本/legacy' : '等待/waiting', action: { id: 'cancelInvite', args: { inviteId: String(o.inviteId) } } }),
          }
        })

        // Paired devices (incl. self): IP + port + a `connected` flag. Connected =
        // self, or a peer that is online over lan/relay. Connected rows say 已连接.
        const selfIp = String(arr(status.lanAddrs)[0] || '')
        const selfPort = Number(status.lanPort) || 0
        const deviceItems = devices.slice(0, 20).map(d => {
          const isSelf = d.self === true
          const ep = arr(d.lanEndpoints)[0]
          const epObj = ep && typeof ep === 'object' ? ep : {}
          const ip = String(isSelf ? selfIp : (epObj.host || arr(d.lanAddrs)[0] || ''))
          const port = Number(isSelf ? selfPort : (epObj.port || d.lanPort || 0)) || 0
          const transport = String(d.transport || '')
          const connected = isSelf || (d.online !== false && (transport === 'lan' || transport === 'relay'))
          const where = [ip, port].filter(Boolean).join(':')
          const head = isSelf ? '本机/self' : (connected ? '已连接/connected' : (d.online ? '在线/online' : '离线/offline'))
          return {
            title: clip(d.name || d.deviceId, 60),
            ip,
            port,
            connected,
            ...(isSelf ? { self: true } : {}),
            subtitle: clip([head, connected && !isSelf ? transport : '', where].filter(Boolean).join(' · '), 120),
            ...(d.dispatchPolicy ? { trailing: d.dispatchPolicy } : {}),
            ...(isSelf ? {} : { action: { id: 'removeDevice', args: { deviceId: String(d.deviceId) } } }),
          }
        })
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

        const pendingCount = invites.filter(i => i && i.status !== 'accepted').length
        const card = pairCard()
        const profileLine = profile.userName
          ? clip(`个人信息：${profile.userName}${profile.userId ? ` · ${profile.userId}` : ''}`, 120)
          : '个人信息：未设置 / not set'
        const discoveredFooter = `已发现 ${discoveredCount} 台 / ${discoveredCount} discovered`

        return {
          deviceName: clip(status.deviceName || '', 80),
          deviceId: status.deviceId || '',
          lanReady: Boolean(status.lanReady),
          relayReady: Boolean(status.relayReady),
          discoveryReady: Boolean(status.discoveryReady),
          addrText: info.endpoints.length ? info.endpoints.join(', ') : '',
          profile,
          profileConfigured: Boolean(profile.userName),
          profileLine,
          profileInitial: profile.userName ? [...profile.userName][0].toUpperCase() : '?',
          pairing: {
            code: info.code,
            uri: info.uri,
            addrText: info.endpoints.length ? info.endpoints.join(', ') : '',
            discovered: discoveredItems.length,
            pendingInvites: inviteItems.length,
            pendingCount,
            outgoingCount: outgoingAll.length,
            state: info.state,
            expired: info.state === 'expired',
            burned: info.state === 'burned',
            card,
          },
          discovered: discoveredItems,
          discoveredCount,
          discoveredFooter,
          pendingInvites: inviteItems,
          inviteOptions,
          outgoingInvites: outgoingItems,
          devices: deviceItems,
          blockables: blockItems,
          blocked: blockedItems,
          groups: groupItems,
          rooms: roomItems,
          // v2 form draft fields (never mutated by periodic emits — see README note)
          form: {
            host: '', port: '', code: '', inviteId: '', inviteCode: '',
            groupName: '', roomTitle: '',
            pairUrl: '', dialCode: '', profileName: '',
          },
          counts: {
            discovered: discoveredItems.length,
            pendingInvites: inviteItems.length,
            outgoingInvites: outgoingItems.length,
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
        '把本机地址和配对码告诉对方；也可在下方输入信息卡里填对方的 IP、端口和 6 位配对码（或粘贴配对 URI），点「连接」。你被邀请时只需点「同意」，让对方输入本机配对码。',
        'Share this address and pairing code; or fill the other device\'s IP, port and 6-digit code (or paste the pairing URI) in the input info card below and tap Connect. When invited, just tap Accept and let the other device enter the code this one shows.',
      )
      const codeHint = (caps) => L(
        caps,
        '配对码 10 分钟内有效；点「生成配对码」刷新。扫码配对需要 bridge 的摄像头能力（当前构建未提供）：用手机相机扫「同乐者」管理页上的二维码并粘贴配对 URI，或直接输入 IP+端口+配对码。',
        'The code is valid for 10 minutes; tap "New code" to refresh. Scanning needs a bridge camera capability (not offered by current builds): scan the QR on the Pluribus management page with the phone camera and paste the pairing URI, or type the IP + port + code.',
      )

      // The pairing card is state-driven: the view function reads the live core
      // state at view time (like hasInvites()/hasBlocked() did before).
      const acceptActions = (caps) => actionsNode(caps, [
        { label: L(caps, '同意', 'Accept'), action: 'acceptCard', icon: 'check' },
        { label: L(caps, '拒绝', 'Reject'), action: 'rejectCard', icon: 'clear' },
      ])
      const rejectOnlyActions = (caps) => actionsNode(caps, [
        { label: L(caps, '拒绝', 'Reject'), action: 'rejectCard', icon: 'clear' },
      ])
      const cancelCardActions = (caps) => actionsNode(caps, [
        { label: L(caps, '取消邀请', 'Cancel invite'), action: 'cancelInvite', icon: 'clear' },
      ])

      const LEGACY_HINT = (caps) => L(caps, '对方版本较旧，请改用二维码/手动方式', 'Peer version is older — use the QR code or manual pairing instead.')

      const v2CardNodes = (caps) => {
        const c = pairCard()
        if (!c) return []
        const name = c.name || L(caps, '对方设备', 'Other device')
        if (c.kind === 'incoming' && c.status === 'pending') {
          return [cardContainer(caps, L(caps, '配对邀请', 'Pairing invite'), [
            { type: 'text', text: name },
            { type: 'text', text: L(caps, '对方邀请你配对。点「同意」后本机会生成 6 位配对码，由对方输入。', 'They invited you. Tap Accept and this device will generate a 6-digit code for them to type.'), tone: 'muted' },
            acceptActions(caps),
          ])]
        }
        if (c.kind === 'incoming') {
          return [cardContainer(caps, L(caps, '配对邀请', 'Pairing invite'), [
            { type: 'text', text: name },
            { type: 'text', text: L(caps, '本机配对码', 'Your pairing code'), tone: 'muted' },
            { type: 'text', text: B('pairing.card.code'), style: { size: 'display', weight: 'bold' } },
            { type: 'text', text: L(caps, '已同意，等待对方输入配对码', 'Accepted — waiting for them to enter your code'), tone: 'muted' },
            rejectOnlyActions(caps),
          ])]
        }
        if (c.status === 'pending') {
          return [cardContainer(caps, L(caps, '配对邀请', 'Pairing invite'), [
            { type: 'text', text: name },
            { type: 'text', text: L(caps, '等待对方同意…', 'Waiting for them to accept…'), tone: 'muted' },
            ...(c.legacy ? [{ type: 'text', text: LEGACY_HINT(caps), tone: 'muted' }] : []),
            cancelCardActions(caps),
          ])]
        }
        return [cardContainer(caps, L(caps, '配对邀请', 'Pairing invite'), [
          { type: 'text', text: name },
          ...(c.legacy
            ? [{ type: 'text', text: LEGACY_HINT(caps), tone: 'muted' }]
            : [{ type: 'text', text: L(caps, '对方已同意，请输入配对码', 'Accepted — enter the pairing code shown on their screen'), tone: 'muted' }]),
          { type: 'form', label: L(caps, '输入对方屏幕上显示的配对码', 'Enter the code shown on their screen'), submit: 'dialInvite', submitLabel: L(caps, '配对', 'Pair'), children: [
            { type: 'textField', label: L(caps, '配对码', 'Pairing code'), bind: 'data.form.dialCode', placeholder: '123456' },
          ] },
          cancelCardActions(caps),
        ])]
      }

      const v1CardNodes = (caps) => {
        const c = pairCard()
        if (!c) return []
        const name = c.name || L(caps, '对方设备', 'Other device')
        if (c.kind === 'incoming' && c.status === 'pending') {
          return [
            { type: 'text', text: `${name} · ${L(caps, '配对邀请', 'Pairing invite')}` },
            { type: 'text', text: L(caps, '对方邀请你配对。点「同意」后本机会生成 6 位配对码，由对方输入。', 'They invited you. Tap Accept and this device will generate a 6-digit code for them to type.'), tone: 'muted' },
            acceptActions(caps),
          ]
        }
        if (c.kind === 'incoming') {
          return [
            { type: 'text', text: `${name} · ${L(caps, '已同意', 'Accepted')}` },
            { type: 'text', text: L(caps, '本机配对码', 'Your pairing code'), tone: 'muted' },
            { type: 'text', text: B('pairing.card.code'), style: { size: 'display', weight: 'bold' } },
            { type: 'text', text: L(caps, '已同意，等待对方输入配对码', 'Accepted — waiting for them to enter your code'), tone: 'muted' },
            rejectOnlyActions(caps),
          ]
        }
        if (c.status === 'pending') {
          return [
            { type: 'text', text: `${name} · ${L(caps, '等待对方同意…', 'Waiting for them to accept…')}` },
            ...(c.legacy ? [{ type: 'text', text: LEGACY_HINT(caps), tone: 'muted' }] : []),
            cancelCardActions(caps),
          ]
        }
        return [
          { type: 'text', text: `${name} · ${L(caps, '对方已同意，请输入配对码', 'Accepted — enter the pairing code shown on their screen')}` },
          ...(c.legacy ? [{ type: 'text', text: LEGACY_HINT(caps), tone: 'muted' }] : []),
          { type: 'text', text: L(caps, '此版本不支持输入配对码：请用另一台设备的「同乐者 → 配对」输入对方屏幕上的配对码。', 'This version has no code input: use Pluribus → Pairing on the other device to enter the code it shows.'), tone: 'muted' },
          cancelCardActions(caps),
        ]
      }

      const codeStateNotices = (caps) => {
        const state = pairInfo().state
        if (state === 'expired') return [{ type: 'text', text: L(caps, '配对码已过期，请刷新', 'Pairing code expired — tap New code to refresh'), tone: 'muted' }]
        if (state === 'burned') return [{ type: 'text', text: L(caps, '配对码已失效，请让对方重新生成', 'Pairing code invalidated — generate a new one'), tone: 'muted' }]
        return []
      }

      // One "input info" card: IP + port + 6-digit code + pairing URI, all sharing
      // one 连接 submit (`pairConnect`). The URI field replaces the old separate
      // "paste pairing URL" form; the old `pairManual` / `pairPastedUrl` actions
      // stay registered for compatibility.
      const inputCardNodes = (caps) => [
        { type: 'text', text: L(caps, '手机相机扫二维码后复制链接粘贴到这里', 'After scanning the QR with the phone camera, copy the link and paste it here.'), tone: 'muted' },
        {
          type: 'form',
          label: L(caps, '输入信息', 'Enter pairing info'),
          submit: 'pairConnect',
          submitLabel: L(caps, '连接', 'Connect'),
          children: [
            { type: 'textField', label: L(caps, 'IP 地址', 'IP address'), bind: 'data.form.host', placeholder: '192.168.1.114' },
            { type: 'textField', label: L(caps, '端口', 'Port'), bind: 'data.form.port', placeholder: '8080' },
            { type: 'textField', label: L(caps, '6 位配对码', '6-digit code'), bind: 'data.form.code', placeholder: '123456' },
            { type: 'textField', label: L(caps, '配对 URI', 'Pairing URI'), bind: 'data.form.pairUrl', placeholder: 'http://192.168.1.114:8080/pair?...' },
          ],
        },
      ]

      // 「配对链接」 row: only while a code is open (an expired/burned/absent
      // code has no usable link, so no stale URI is rendered at all).
      const uriRowNodes = (caps) => {
        if (!pairInfo().uri) return []
        return [
          { type: 'text', text: L(caps, '配对链接', 'Pairing link'), tone: 'muted' },
          { type: 'text', text: B('pairing.uri') },
        ]
      }

      /** Local self-defined profile card: read-only line + v2 edit form (profileSave). */
      const profileCardNodes = (caps) => [
        { type: 'text', text: L(caps, '个人信息', 'Personal info') },
        { type: 'text', text: B('profileInitial'), style: { size: 'display', weight: 'bold' } },
        { type: 'text', text: B('profileLine') },
        {
          type: 'form', label: L(caps, '修改昵称', 'Edit name'), submit: 'profileSave', submitLabel: L(caps, '保存', 'Save'),
          children: [
            { type: 'textField', label: L(caps, '昵称（不含 @）', 'Name (no @)'), bind: 'data.form.profileName', placeholder: L(caps, '输入昵称', 'Your name') },
          ],
        },
      ]

      const v2View = (caps) => ({
        v: 2,
        type: 'tabs',
        title: L(caps, '同乐者', 'Pluribus'),
        items: [
          {
            label: L(caps, '配对', 'Pairing'),
            children: [
              ...v2CardNodes(caps),
              { type: 'text', text: B('addrText') },
              ...codeStateNotices(caps),
              pairingActions(caps),
              { type: 'text', text: B('pairing.code') },
              ...uriRowNodes(caps),
              { type: 'text', text: codeHint(caps), tone: 'muted' },
              { type: 'text', text: pairingHint(caps), tone: 'muted' },
              ...inputCardNodes(caps),
              ...(hasOutgoing()
                ? [
                    { type: 'text', text: L(caps, '已发出的邀请（点条目取消 / 收到同意后输入配对码）', 'Sent invites (tap to cancel / enter the code once accepted)'), tone: 'muted' },
                    { type: 'list', items: B('outgoingInvites') },
                  ]
                : []),
              { type: 'text', text: L(caps, '待处理的邀请（点条目同意；拒绝请用上方卡片按钮）', 'Invites (tap an entry to accept; use the card button above to reject)'), tone: 'muted' },
              { type: 'list', items: B('pendingInvites') },
              ...(!hasInvites() ? [{ type: 'text', text: L(caps, '暂无待处理的邀请。', 'No pending invites.'), tone: 'muted' }] : []),
              { type: 'text', text: L(caps, '附近的设备', 'Nearby devices'), tone: 'muted' },
              { type: 'list', items: B('discovered') },
            ],
          },
          {
            label: L(caps, '设备', 'Devices'),
            children: [
              { type: 'text', text: B('deviceName') },
              { type: 'text', text: L(caps, '发现设备', 'Discovered devices') },
              { type: 'text', text: L(caps, '附近的设备（点「配对」邀请）', 'Nearby devices (tap 配对 to invite)'), tone: 'muted' },
              { type: 'list', items: B('discovered') },
              { type: 'text', text: B('discoveredFooter'), tone: 'muted' },
              { type: 'text', text: L(caps, '已配对设备', 'Paired devices') },
              { type: 'list', items: B('devices') },
              { type: 'text', text: L(caps, '已连接 = 已配对设备（点条目解除配对，不拉黑，可重新配对）。', 'connected = paired device (tap to unpair; no block, it can pair again).'), tone: 'muted' },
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
          {
            label: L(caps, '我的', 'Me'),
            children: [
              ...profileCardNodes(caps),
              { type: 'text', text: L(caps, '个人信息只保存在本机，用来在设备列表里显示你的昵称。', 'Your profile is stored only on this device and used to show your name in device lists.'), tone: 'muted' },
            ],
          },
        ],
      })

      const v1View = (caps) => ({
        v: 1,
        type: 'stack',
        title: L(caps, '同乐者', 'Pluribus'),
        children: [
          { type: 'text', text: L(caps, '配对 / 设备 / 分组 / 房间 / 我的', 'Pairing / Devices / Groups / Rooms / Me') },
          ...v1CardNodes(caps),
          { type: 'text', text: B('profileLine'), tone: 'muted' },
          { type: 'text', text: B('addrText') },
          ...codeStateNotices(caps),
          { type: 'text', text: B('pairing.code') },
          ...uriRowNodes(caps),
          { type: 'text', text: L(caps, '此应用版本不支持表单输入：请用另一台设备的「同乐者 → 配对」输入本机地址 + 配对码；本机可生成码并邀请附近设备。', 'This app version has no form inputs: use Pluribus → Pairing on another device with this address + code; here you can generate a code and invite nearby devices.'), tone: 'muted' },
          pairingActions(caps),
          ...(hasOutgoing()
            ? [
                { type: 'text', text: L(caps, '已发出的邀请（点条目取消 / 收到同意后输入配对码）', 'Sent invites (tap to cancel / enter the code once accepted)'), tone: 'muted' },
                { type: 'list', items: B('outgoingInvites') },
              ]
            : []),
          { type: 'text', text: L(caps, '附近的设备', 'Nearby devices'), tone: 'muted' },
          { type: 'list', items: B('discovered') },
          { type: 'text', text: B('discoveredFooter'), tone: 'muted' },
          { type: 'text', text: L(caps, '待处理邀请（点条目同意）', 'Pending invites (tap an entry to accept)'), tone: 'muted' },
          { type: 'list', items: B('pendingInvites') },
          { type: 'text', text: L(caps, '已配对设备', 'Paired devices'), tone: 'muted' },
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

      const hasInvites = () => incomingList().length > 0
      const hasOutgoing = () => outgoingList().length > 0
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
      let refreshTimer = null
      const push = () => {
        try { syncViewShape() } catch { /* ignore */ }
        for (const send of [...subscribers]) { try { send() } catch { /* ignore */ } }
      }

      /**
       * Ask the bridge to re-fetch the panel view. The card's node structure
       * differs per state (pending text vs. code display vs. code form), and the
       * app caches the view tree while it live-patches only `data.*` — so a state
       * change (from a tap OR from a core event like UDP pair.accept) must call
       * refresh(id), the documented "re-fetch this plugin's panel view" hook.
       * Coalesced to one call per tick.
       */
      const refreshView = () => {
        if (refreshTimer) return
        refreshTimer = setTimeout(() => {
          refreshTimer = null
          try { if (typeof dshGo.refresh === 'function') dshGo.refresh(PANEL_ID) } catch { /* best effort */ }
        }, 0)
        refreshTimer.unref?.()
      }

      /** Key of everything that changes the view TREE (not just bound data). */
      const viewShapeKey = () => {
        try {
          const c = pairCard()
          const info = pairInfo()
          return JSON.stringify([
            c ? [c.kind, c.status, c.inviteId, c.legacy === true] : null,
            hasInvites(), hasOutgoing(), hasBlocked(), hasBlockable(), info.state, Boolean(info.uri),
          ])
        } catch { return '' }
      }
      let lastViewKey = ''
      let viewKeyPrimed = false
      /** Refresh the view only when its shape changed since the last data emit. */
      const syncViewShape = () => {
        const key = viewShapeKey()
        if (!key) return false
        if (!viewKeyPrimed) { viewKeyPrimed = true; lastViewKey = key; return false }
        if (key === lastViewKey) return false
        lastViewKey = key
        refreshView()
        return true
      }

      /**
       * Bring the panel to the foreground when an invite first needs attention.
       * The documented bridge has no `open` API (effects only come from taps), so
       * this tries any future `open`/`emit`/`effect` hook and falls back to
       * `refresh(id)` — which re-fetches the view but cannot focus the panel on
       * today's bridge. Kept in try/catch: a missing API must never break a push.
       */
      const openPanelNow = () => {
        const effect = openPanelEffect()
        try {
          if (typeof dshGo.open === 'function') { dshGo.open(effect); return effect }
          if (typeof dshGo.emit === 'function') { dshGo.emit(ACTION_ID, effect); return effect }
          if (typeof dshGo.effect === 'function') { dshGo.effect(effect); return effect }
        } catch { /* fall through to refresh */ }
        refreshView()
        return effect
      }

      /** Key of the card state that should raise the panel; '' when none. */
      const inviteArrivalKey = () => {
        try {
          const card = pairCard()
          if (!card) return ''
          if (card.kind === 'incoming') return `in:${card.inviteId}:${card.status}`
          if (card.kind === 'outgoing' && card.status === 'accepted') return `out:${card.inviteId}:accepted`
          return ''
        } catch { return '' }
      }
      let lastInviteKey = ''
      const checkInviteArrival = () => {
        const key = inviteArrivalKey()
        if (key && key !== lastInviteKey) {
          lastInviteKey = key
          return openPanelNow()
        }
        if (!key) lastInviteKey = ''
        return null
      }

      // Coalesce bursts (core events fire many times per message) to one emit/tick.
      const schedulePush = () => {
        if (pushTimer) return
        pushTimer = setTimeout(() => {
          pushTimer = null
          try { checkInviteArrival() } catch { /* ignore */ }
          push()
        }, 0)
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
          try { checkInviteArrival() } catch { /* ignore */ }
          try { syncViewShape() } catch { /* ignore */ }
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
        if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = null }
      }
      try { sub.on?.('dispose', stopAll) } catch { /* optional */ }

      // ---- actions -------------------------------------------------------

      const toast = (text) => ({ toast: clip(text, 40) })
      const fail = (error) => toast(`失败: ${error?.message || error}`)
      const deferred = (label, work, timeoutMs = 15000) => ({ pending: { label, timeoutMs }, result: work })

      // User-facing failure text for pair dial/accept failures. Shared by
      // dialInvite / pairManual / pairPastedUrl / scanPair / acceptInvite.
      const PAIR_FAIL_TEXT = {
        'code-burned': '配对码已失效，请让对方重新生成',
        'code-expired': '配对码已过期',
        'code-mismatch': '配对码不正确',
        'no-code-open': '对方尚未生成配对码',
        timeout: '连接超时',
        unreachable: '无法连接到对方设备',
        blocked: '已被对方拉黑',
        'missing-signature': '身份校验失败',
        'bad-signature': '身份校验失败',
        'invite-missing': '邀请已失效',
        'not-accepted': '对方尚未同意邀请',
        'code-required': '请填写配对码',
        'no-endpoint': '对方没有可用的局域网地址',
        'lan-off': '本机局域网未启动',
        'not-delivered': '邀请未送达',
        undelivered: '同意未送达，请重试',
        outgoing: '无法处理自己发出的邀请',
      }
      const pairFailText = (result, fallback = '配对失败') => {
        const reason = result?.reason ? String(result.reason) : ''
        if (reason && PAIR_FAIL_TEXT[reason]) return PAIR_FAIL_TEXT[reason]
        if (typeof result?.error === 'string' && result.error) return result.error
        if (typeof result?.message === 'string' && result.message) return result.message
        return fallback
      }
      /** Specific failure for the legacy dial (pairViaLan) using core.lastPairFailure. */
      const lastFailureText = () => pairFailText(core.lastPairFailure, '配对失败: 配对码错误或不可达')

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

      /** The invite id a card action / list item refers to: event arg, else the active card. */
      const cardInviteId = (kind, status) => {
        try {
          const c = pairCard()
          if (!c || c.kind !== kind) return ''
          if (status && c.status !== status) return ''
          return c.inviteId
        } catch { return '' }
      }

      const actions = {
        refresh: () => ({ refresh: true }),
        newCode: () => {
          try { core.newLanPairCode({ force: true }) } catch (e) { return fail(e) }
          push()
          refreshView()
          return { refresh: true }
        },
        copyPairInfo: () => {
          const info = pairInfo()
          if (info.uri) return { copy: `${info.uri}\n${info.code}` }
          if (info.pluribusUri) return { copy: `${info.pluribusUri}\n${info.code}` }
          const text = info.code || (info.endpoints.length ? `${info.endpoints[0]}` : '')
          if (!text) return toast('没有可用地址')
          return { copy: text }
        },
        invitePair: (scope, event) => {
          const deviceId = String(event?.value?.deviceId || event?.value?.args?.deviceId || '')
          if (!deviceId) return toast('缺少设备')
          let result
          try { result = core.invitePair({ deviceId }) } catch { return toast('邀请未送达') }
          if (!result || result.delivered === false) return toast('邀请未送达')
          push()
          refreshView()
          if (result.legacy === true) return { refresh: true, toast: '对方版本较旧，请改用二维码/手动方式' }
          return { refresh: true, toast: '已发送配对邀请，等待对方同意' }
        },
        // Tap on an invite list row / the card's 同意 button: accept WITHOUT typing
        // any code — the invited side shows its own code, the inviter types it.
        acceptInvite: (scope, event) => {
          const inviteId = argOf(event, 'inviteId') || formValue(event, 'inviteId') || cardInviteId('incoming')
          if (!inviteId) return toast('没有待处理的邀请')
          return deferred('配对中', async () => {
            try {
              const result = await core.respondPairInvite({ inviteId, accept: true })
              if (!result || result.ok !== true) return toast(pairFailText(result, '接受邀请失败'))
              push()
              refreshView()
              return toast('已同意，请让对方输入本机配对码')
            } catch (e) { return fail(e) }
          }, 15000)
        },
        acceptCard: (scope, event) => actions.acceptInvite(scope, event || {}),
        rejectInvite: (scope, event) => {
          const inviteId = argOf(event, 'inviteId') || formValue(event, 'inviteId') || cardInviteId('incoming')
          if (!inviteId) return toast('没有待处理的邀请')
          return deferred('拒绝中', async () => {
            try {
              const result = await core.respondPairInvite({ inviteId, accept: false })
              push()
              refreshView()
              if (result && result.ok === false) return toast(pairFailText(result, '拒绝失败'))
              return toast('已拒绝')
            } catch (e) { return fail(e) }
          }, 15000)
        },
        rejectCard: (scope, event) => actions.rejectInvite(scope, event || {}),
        cancelInvite: (scope, event) => {
          const inviteId = argOf(event, 'inviteId') || cardInviteId('outgoing')
          if (!inviteId) return toast('没有可取消的邀请')
          try { core.cancelOutgoingInvite?.({ inviteId }) } catch (e) { return fail(e) }
          push()
          refreshView()
          return { refresh: true, toast: '已取消邀请' }
        },
        openInvite: () => {
          push()
          refreshView()
          return { refresh: true }
        },
        // The inviter types the 6-digit code shown on the accepted device.
        dialInvite: (scope, event) => {
          const code = formValue(event, 'dialCode')
          if (!code) return toast('请填写对方屏幕上显示的配对码')
          const inviteId = argOf(event, 'inviteId') || cardInviteId('outgoing', 'accepted')
          if (!inviteId) return toast('没有等待输入配对码的邀请')
          return deferred('配对中', async () => {
            try {
              const result = await core.pairWithInvite({ inviteId, code })
              if (!result || result.ok !== true) return toast(pairFailText(result, '配对失败'))
              push()
              refreshView()
              return [{ patch: { form: { dialCode: '' } } }, toast('配对成功')]
            } catch (e) { return toast('配对失败: 连接出错') }
          }, 15000)
        },
        // Phone-camera QR path: scan the QR on the other device's management page,
        // copy the pairing URL, paste it here. Works with a full static code.
        pairPastedUrl: (scope, event) => {
          const text = formValue(event, 'pairUrl')
          if (!text) return toast('请粘贴配对 URL')
          const parsed = parsePairUri(text)
          if (!parsed) return toast('不是有效的配对链接')
          if (!parsed.code) return toast('链接里没有配对码，请在设备上生成新的二维码')
          return deferred('连接中', async () => {
            try {
              const ok = await pairWithCode({ host: parsed.host, port: parsed.port, code: parsed.code })
              if (!ok) return toast(lastFailureText())
              push()
              refreshView()
              return [{ patch: { form: { pairUrl: '' } } }, toast('配对成功')]
            } catch (e) { return fail(e) }
          }, 15000)
        },
        pairManual: (scope, event) => {
          const host = formValue(event, 'host')
          const port = formValue(event, 'port') || '8788'
          const code = formValue(event, 'code')
          if (!host || !code) return toast('请填写地址和配对码')
          return deferred('连接中', async () => {
            try {
              const ok = await pairWithCode({ host, port, code })
              if (!ok) return toast(lastFailureText())
              push()
              refreshView()
              return [{ patch: { form: { host: '', port: '', code: '' } } }, toast('配对成功')]
            } catch (e) { return fail(e) }
          }, 15000)
        },
        // Unified "input info card": one 连接 submit tries the pairing URI first
        // (when non-empty), otherwise IP + port + 6-digit code. Clears the drafts
        // on success; keeps them on failure so the user can retry.
        pairConnect: (scope, event) => {
          const pairUrl = formValue(event, 'pairUrl')
          const host = formValue(event, 'host')
          const portText = formValue(event, 'port') || '8788'
          const code = formValue(event, 'code')
          if (pairUrl) {
            const parsed = parsePairUri(pairUrl)
            if (!parsed) return toast('不是有效的配对链接')
            if (!parsed.code) return toast('链接里没有配对码，请在设备上生成新的二维码')
            return deferred('连接中', async () => {
              try {
                const ok = await pairWithCode({ host: parsed.host, port: parsed.port, code: parsed.code })
                if (!ok) return toast(lastFailureText())
                push()
                refreshView()
                return [{ patch: { form: { pairUrl: '', host: '', port: '', code: '' } } }, toast('配对成功')]
              } catch (e) { return fail(e) }
            }, 15000)
          }
          if (!host) return toast('请填写 IP 地址')
          const port = Number(portText)
          if (!portText || !Number.isInteger(port) || port < 1 || port > 65535) return toast('请填写端口')
          if (!code) return toast('请填写 6 位配对码')
          return deferred('连接中', async () => {
            try {
              const ok = await pairWithCode({ host, port, code })
              if (!ok) return toast(lastFailureText())
              push()
              refreshView()
              return [{ patch: { form: { host: '', port: '', code: '', pairUrl: '' } } }, toast('配对成功')]
            } catch (e) { return fail(e) }
          }, 15000)
        },
        // Personal info card (v2 only): save the local self-defined nickname into
        // core.setProfile (same validation as core: non-empty, <=32, no '@').
        profileSave: (scope, event) => {
          const userName = formValue(event, 'profileName')
          if (typeof core.setProfile !== 'function') return toast('当前版本不支持保存个人资料')
          if (!userName) return toast('请填写昵称')
          if (userName.includes('@')) return toast('昵称不能包含 @')
          if (userName.length > 32) return toast('昵称不能超过 32 个字符')
          try { core.setProfile({ userName }) } catch (e) { return toast(`保存失败: ${clip(String(e?.message || e), 30)}`) }
          push()
          refreshView()
          return [{ refresh: true }, { patch: { form: { profileName: '' } } }, toast('已保存个人资料')]
        },
        scanPair: () => {
          const scan = scannerFn()
          if (!scan) return toast('此设备不支持扫码，请粘贴配对 URL 或输入地址+配对码')
          return deferred('扫码中', async () => {
            try {
              const scanned = await scan()
              const text = typeof scanned === 'string' ? scanned : (scanned?.text || scanned?.value || '')
              const parsed = parsePairUri(text)
              if (!parsed) return toast('二维码不是 Pluribus 配对码')
              if (!parsed.code) return toast('链接里没有配对码，请在设备上生成新的二维码')
              const ok = await pairWithCode(parsed)
              if (!ok) return toast(lastFailureText())
              push()
              refreshView()
              return toast('配对成功')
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
      // It also returns the effect the arrival path tries to dispatch.
      try {
        if (typeof dshGo.on === 'function') {
          dshGo.on(ACTION_ID, () => openPanelEffect())
        }
      } catch (error) {
        (ctx.logger || console).warn?.(`[pluribus] dshGo on() unavailable: ${error?.message || error}`)
      }

      // An invite that was already live when the plugin registered (e.g. plugin
      // reload while the phone was showing an invite) is treated as an arrival.
      try { checkInviteArrival() } catch { /* ignore */ }
    })
  } catch (error) {
    (ctx.logger || console).warn?.(`[pluribus] dshGo panel unavailable: ${error?.message || error}`)
  }
}

export const DSHGO_PANEL_ID = PANEL_ID
export const DSHGO_ACTION_ID = ACTION_ID
