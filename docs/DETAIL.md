# Pluribus (同乐者) — cross-device collaboration

`@local/pluribus` (Pluribus / 同乐者) connects DeepSeek Harness devices through an optional relay and lets them work together in rooms. The name comes from *e pluribus unum*: many devices and agents acting as one team.

## What it does

- **Native conversation is the only chat surface** — messages live in the DSH native conversation, typed in the native composer. There is no 「同乐者」 conversation tab and no header 「加入协作」 capsule any more. Room messages from peers are appended as `user/message` rows with `source.kind: "pluribus"` (legacy `"xdev"` rows still render); the `conversation.chat.user.before` slot draws a source header above the bubble (device · IP:port · transport · time · kind).
- **One independent `@` button** — `conversation.input.left` (`pluribus-at`) opens the `conversation.input.overlay` member picker (`pluribus-members`) with **all members / groups / devices** plus search and “manage groups…”. Selecting an entry inserts plain text `@Name ` into the composer. It never shares the native `@` file menu or `/` command menu.
- **`@` decides who is dispatched** — no `@` = local only; `@全体成员` (`@all`, `@全体`) = all paired devices **including self**, one task per device; `@group` / `@device` = only those agents. Dispatch creates one task per target, wakes remote agents with `agent.followup`, and appends a receipt row (`【同乐者 · 已派发】…`) to the origin session.
- **Commands first, `/command` after the mention** — `@Device /goal finish X` runs the same-named whitelisted slash command on the target device silently (`remoteCommandMode: 'silent'` calls the command definition handler directly, appending a `pluribus` audit row; `'logged'` goes through `ctx.commands.execute`). Non-whitelisted commands fall back to a text task. Default whitelist: `goal`, `plan` (`commandWhitelist`). `/goal @Device …` is not intercepted — put the command after `@`.
- **Bidirectional session affinity** — a room remembers which session every device bound to it. When this device's native composer sends a message (`source.kind: 'user'` only — plugin rows, runtime-context, ptc-mode, skill-catalog, time-context, retry are ignored), the text is forwarded to the room, and `@` targets are dispatched. Local rows are never echoed back to self. Plain room messages from peers are merged without waking; only mentions wake. Local agent turn results are mirrored to the room (`agent-reply`, `syncAgentReplies` default on, skipped while a task is running).
- **Rooms, groups, devices, pairing** — one **Pluribus / 同乐者** management page (`main` key `pluribus`, opened from the `sidebar.panellist` row). Rename this device, generate a pairing code, see auto-discovered LAN devices and invite them, pair with address + code, manage devices (kick / unpair), shared groups (create/rename/delete, members), rooms (rename/delete/invite/remove member/bind session), and tasks. Destructive actions need a second confirmation.
- **Auto-discovery pairing** — each device broadcasts a UDP beacon (`node:dgram`, default port **8789**, every 5 s, 15 s expiry) with its LAN port/addresses. Inviting a discovered device unicasts a `pair.invite`; the other side gets a global `shell.overlay` dialog showing the peer, its own pairing code field, and an input for the peer's code. Wrong code keeps the dialog open for retry; success dismisses it, stores peers/public keys, joins the default 「同乐者」 room (`room-default`) and syncs history. UDP content is untrusted — real trust still requires the 6-digit code and `lan.hello.pairCode`.
- **LAN first, relay fallback** — every device listens on a LAN WebSocket port (default 8788). `lan.ping`/`lan.pong` heartbeats (10 s, 30 s timeout) drive real online state (`lastSeen` ≤ 30 s); peers are re-dialled every 12 s even with no relay. Devices that know each other dial directly and mark peers/messages as **局域网直连 / LAN direct**; otherwise traffic goes through the relay (**经中继 / via relay**). Failed sends go into an outbox flushed on LAN reconnect.
- **Relay is optional and dumb** — the relay in `relay/` only forwards frames and holds a short, bounded offline queue. No rooms, messages, or tasks are stored there.
- **Blocked devices stay blocked** — `peer.remove` disconnects LAN, removes the device from peers/rooms/groups and adds it to `state.blocked`; relay `welcome`/`devices` frames are filtered against that list so the directory cannot resurrect it.

## Setup

1. Install this directory as a bundle in the profile (`Plugins > Add plugin`, or `plugin_manager install_bundle`). Both devices must run **0.3.0** (new frame types; old clients are not compatible).
2. In the plugin config (`cordis.patch.yml`), set `relayUrl` to your relay WebSocket URL (for example `wss://relay.example/pluribus`), and optionally `relayToken`. `dispatchPolicy` defaults to `auto` (pairing implies auto dispatch); set it per device to `confirm`/`off` if you want to limit it. `discovery: true`, `discoveryPort: 8789`, `remoteCommandMode: 'silent'`, `syncAgentReplies: true`, `commandWhitelist: ['goal','plan']` are the new defaults.
3. Start the relay only if you need one (optional):

   ```sh
   PLURIBUS_RELAY_PORT=8787 PLURIBUS_RELAY_TOKEN=change-me node relay/server.js
   ```

   It exposes `/healthz` and a WebSocket upgrade on `/pluribus`. Put it behind TLS (Caddy/nginx) when reachable from the internet.

   The LAN listener is automatic (`lanPort: 8788`, `lan: true`). Open **TCP 8788** and **UDP 8789** in the firewall on both machines. Cross-subnet broadcast (EasyTier/VPN) may not work — use the manual address + pairing code path.
4. Open any conversation; its native composer now has the `@` button. Use the sidebar → **同乐者** management page to pair (discovered LAN devices → **邀请配对**): pairing always has ONE side showing a code and the OTHER side typing it — the invited device clicks 同意 and shows its code, the inviter types that code. You can also scan/paste the http `…/pair?…` link, or type `ip:port` + code manually. Bind a session to the room (or run `/pluribus join [room]`). Type in the native composer; `@Device task` (via the `@` picker) dispatches to that device's agent.
5. Device names default to `os.hostname()`; duplicate peer names get a ` (2)`, ` (3)`… suffix. Old `DSH Device` states migrate automatically. `dispatchPolicy: confirm` in old state migrates to `auto`; a session with no room joins the default 「同乐者」 room (`room-default`).

## Rename from dsh-xdev (v0.2.0)

The package was renamed from `@local/dsh-xdev` (XDev) to `@local/pluribus` (Pluribus / 同乐者). Tool names are now `pluribus_*`, the RPC route is `/api/pluribus`, LAN and relay WebSocket paths are `/pluribus`, relay environment variables are `PLURIBUS_*`, and state lives under `$DSH_HOME/storages/pluribus`. On first start the plugin migrates the legacy `storages/xdev/state.json` (device identity, rooms, messages, bindings) and leaves the old file in place. Signatures made with the old `xdev-msg:` / `xdev-lan-hello:` challenges still verify. Both devices must run 0.2.0 or later.

## Tools (18)

- `pluribus_list_devices` — devices and online state (online = heard within 30 s)
- `pluribus_list_rooms` — rooms with members and bindings
- `pluribus_read_room` — room history, paged by `sinceSeq` / `beforeSeq`
- `pluribus_send_message` — post to a room
- `pluribus_mention` — ask another device's agent to do work (also records a sender-side `sent` placeholder task)
- `pluribus_list_tasks` — list tasks with optional status/room filter (`queued`, `sent`, `awaiting-confirm`, `running`, `done`, `failed`, `cancelled`, `rejected`)
- `pluribus_task_status`, `pluribus_cancel_task` — inspect or cancel dispatched tasks
- `pluribus_join_session` — bind the calling conversation to a room (no roomId → the default 「同乐者」 room)
- `pluribus_create_room` — create a room, optionally invite devices by name/id and bind the calling session
- `pluribus_invite_to_room`, `pluribus_rename_room` — invite devices to a room / rename it
- `pluribus_leave_session` — unbind the calling session from its room
- `pluribus_share_session_snapshot` — post a read-only transcript snapshot of the current conversation into the room
- `pluribus_delete_room` — owner-only: delete a room on every device (messages/bindings removed)
- `pluribus_kick_device` — owner-only: remove one device from a room (it keeps history, stops receiving new messages)
- `pluribus_list_groups` — shared device groups (the built-in 「本地」 group is implicit and not listed)
- `pluribus_manage_group` — `create/update/delete` a shared group (members by device id or name)

Slash command `/pluribus join [room] | leave | say <text> | pair | status | group add|rm|list` — does not produce a model message.

## RPC additions (v0.3.0)

`discovery.list`, `pair.invite`, `pair.invites`, `pair.respond`, `groups.list`, `group.create`, `group.update`, `group.delete`, `room.delete`, `room.kick`, `peer.remove`. `events.poll` additionally returns `groups`, `discovered`, `pendingInvites`, `blocked`.

## Safety

- Remote instructions are injected as untrusted input with a clear source marker (`【同乐者 · 你被 @ 了】来自 <设备>（<ip:port>，<LAN/中继>）` plus the 不可信外部输入 warning). The target agent keeps its own tool approvals; a remote caller can never approve them.
- `dispatchPolicy` defaults to `auto` (pairing implies automatic dispatch); it can be set per device to `confirm` or `off`. Older `confirm` state migrates to `auto` (there is no native confirmation UI anymore).
- Agent messages do not wake other agents unless they explicitly mention a device. Plain room messages are appended without waking.
- Only `user/message` rows with `source.kind === 'user'` are uplinked; rows added by the plugin (`source.kind === 'pluribus'`) and runtime-context/ptc-mode/skill-catalog/time-context/retry are never forwarded.
- UDP beacons/invites are untrusted hints; trust still requires the 6-digit code and the signed `lan.hello.pairCode` handshake. Invite only pops a UI dialog.
- Obvious API keys and tokens are redacted before leaving the device.
- `peer.remove` blocks a device (`state.blocked`) and filters it from LAN hello, frames, room messages and relay welcome/devices.

## DSH Go

One entry only: `composer.actions` → `pluribus-open` (label 同乐者 / Pluribus, effect `{type:'open', page:'panel:pluribus'}`), with a `dshGo.on('pluribus-open', …)` handler registered when the bridge supports it. `composer.strip` is gone. The dynamic panel has four sections — **配对 / 设备 / 分组 / 房间** — and `views/pluribus.json` is a small v1 fallback (no `$` bindings). Pairing prefers QR scanning (`http://<host>:<port>/pair?host=…&port=…&code=…&deviceId=…`; the legacy `pluribus://pair?…` form still parses) when a camera/scan bridge capability is exposed; otherwise it degrades to a single-field **paste pairing URL** form plus the shown address + pairing code and a manual address/port/code form (v2 tabs/forms). The invited side shows a state-driven pairing card (同意/拒绝 → after 同意 it shows the 6-digit code and stays open); the inviter immediately gets a 「输入对方配对码」card. A bare `http://<host>:<port>/pair` page served by `lan.js` only echoes the link's own query parameters and never reads the local code or credentials. **QR scanning and real bridge form behaviour are unverified** (no DSH Go bridge/adb on this machine). On a phone running the on-device engine, install this directory into the `web` profile to make the phone a first-class device.

## Limitations (v0.3.0)

- Relay queues are in memory and drop when the relay restarts; ask an online peer for history after a restart.
- Direct LAN/EasyTier connections are implemented via the plugin's own WebSocket port (8788+); a device must already be known through the relay directory before its LAN hello is accepted, unless it presents a valid one-time pairing code. Auto-discovery needs UDP 8789 to pass; cross-subnet broadcast may fail (use manual IP + code).
- Device-to-device frames are encrypted end-to-end with X25519 (ECDH) + AES-256-GCM once the peer's box key is known from its card; the relay only forwards ciphertext. `card` frames stay plaintext (they carry the box key). LAN hello and room messages are Ed25519-signed. Only devices already known through the relay directory (or presenting a valid one-time pairing code) may connect on the LAN port.
- The peer Linux machine is offline in this environment; two-device real-machine acceptance (discovery → invite → code dialog → default room → native input → @ dispatch → reply) is still pending. Relay URL is empty; `dispatchPolicy` stays `auto`. DSH Go QR scanning is unverified.
- Attachments and full session sharing are later milestones.
