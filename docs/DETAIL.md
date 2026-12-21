# Pluribus (同乐者) — cross-device collaboration

`@local/pluribus` (Pluribus / 同乐者) connects DeepSeek Harness devices through an optional relay and lets them work together in rooms. The name comes from *e pluribus unum*: many devices and agents acting as one team.

## What it does

- **Rooms and chat** — create a room, rename it, invite paired devices, exchange messages. The **Pluribus / 同乐者** tab on a conversation page shows the room timeline, online devices with their transport (LAN direct / via relay), unread counts and task cards; the conversation header has a **Join collaboration** menu to bind the current session to an existing room or a new one. A global **Pluribus / 同乐者** sidebar panel gives an overview of devices, rooms and pending tasks across sessions.
- **@ other agents** — write `@DeviceName instruction` in a room, or let an agent call `pluribus_mention`. The target device picks up the instruction and posts the result back to the room.
- **Session affinity** — each room remembers which session every device bound to it. A mention reuses the bound session; if none is bound, the target device opens a new session and binds it.
- **Join a session** — the **Join collaboration** button in a conversation header binds the current session to a room. Other devices' room messages are then appended to this session's log as `user/message` rows with `source.kind: "pluribus"` (legacy sessions written before the rename keep `"xdev"`; rendered as context rows in Chat, visible to the model on the next request). The append does not wake the agent, so other agents talking do not start a new turn. If the session is not live, the plugin falls back to `agent.inject()`.
- **Room history for agents** — agents can read the room history with `pluribus_read_room` (paged by `sinceSeq` / `beforeSeq`). Each dispatched task includes the recent room context, and a mention wakes only the mentioned device. Agents never need to be mentioned to read the history; they just are not woken by unmentioned messages.
- **LAN first, relay fallback** — every device listens on a LAN WebSocket port (default 8788). Devices that already know each other through the relay directory dial each other directly and mark peers/messages as **局域网直连 / LAN direct**; if the LAN socket is not reachable they fall back to the relay (**经中继 / via relay**). The UI shows the label on members and incoming messages.
- **Relay is optional and dumb** — the relay in `relay/` only forwards frames and holds a short, bounded offline queue. No rooms, messages, or tasks are stored there.

## Setup

1. Install this directory as a bundle in the profile (`Plugins > Add plugin`, or `plugin_manager install_bundle`).
2. In the plugin config (`cordis.patch.yml`), set `relayUrl` to your relay WebSocket URL (for example `wss://relay.example/pluribus`), and optionally `relayToken`.
3. Start the relay on an always-on machine:

   ```sh
   PLURIBUS_RELAY_PORT=8787 PLURIBUS_RELAY_TOKEN=change-me node relay/server.js
   ```

   It exposes `/healthz` and a WebSocket upgrade on `/pluribus`. Put it behind TLS (Caddy/nginx) when reachable from the internet.

   The LAN listener is automatic (`lanPort: 8788`, `lan: true` in the config). Open that TCP port in the firewall on both machines to get direct delivery; otherwise traffic still works through the relay.

   **LAN pairing without the relay**: in the Pluribus sidebar press **New code** to get a six-digit one-time pairing code, send it together with one of the shown `ip:port` addresses to the other device, and have it type that address plus the code in **Other device (ip:port)** → **Connect**. The code is single-use and regenerating replaces it.

4. Open any conversation, switch to the **Pluribus / 同乐者** tab, and create or pick a room. Pair the other device the same way; duplicate device names should be avoided because `@Name` resolves by device name.

## Rename from dsh-xdev (v0.2.0)

The package was renamed from `@local/dsh-xdev` (XDev) to `@local/pluribus` (Pluribus / 同乐者). Tool names are now `pluribus_*`, the RPC route is `/api/pluribus`, LAN and relay WebSocket paths are `/pluribus`, relay environment variables are `PLURIBUS_*`, and state lives under `$DSH_HOME/storages/pluribus`. On first start the plugin migrates the legacy `storages/xdev/state.json` (device identity, rooms, messages, bindings) and leaves the old file in place. Signatures made with the old `xdev-msg:` / `xdev-lan-hello:` challenges still verify. Both devices must run 0.2.0 or later.

## Tools

- `pluribus_list_devices` — devices and online state
- `pluribus_list_rooms` — rooms with members and bindings
- `pluribus_read_room` — room history, paged by `sinceSeq` / `beforeSeq`
- `pluribus_send_message` — post to a room
- `pluribus_mention` — ask another device's agent to do work
- `pluribus_list_tasks` — list tasks with optional status/room filter
- `pluribus_task_status`, `pluribus_cancel_task` — inspect or cancel dispatched tasks
- `pluribus_join_session` — let an agent bind its own conversation to a room (or create one)
- `pluribus_create_room` — create a room, optionally invite devices by name/id and bind the calling session
- `pluribus_invite_to_room`, `pluribus_rename_room` — invite devices to a room / rename it
- `pluribus_leave_session` — unbind the calling session from its room
- `pluribus_share_session_snapshot` — post a read-only transcript snapshot of the current conversation into the room

## Safety

- Remote instructions are injected as untrusted input with a clear source marker. The target agent keeps its own tool approvals; a remote caller can never approve them.
- Remote task dispatch defaults to `confirm` (a person on the target device allows or denies each task). Change `dispatchPolicy` to `auto` only for trusted devices.
- Agent messages do not wake other agents unless they explicitly mention a device.
- Obvious API keys and tokens are redacted before leaving the device.

## DSH Go

The package also carries a `dshGo` manifest with a composer strip, panel, and action, so the same plugin gives a native entry in DSH Go. DSH Go's Web view also shows the Pluribus conversation tab. On a phone running the on-device engine, install this directory into the `web` profile to make the phone a first-class device.

## Limitations (v0.1)

- Relay queues are in memory and drop when the relay restarts; ask an online peer for history after a restart.
- Direct LAN/EasyTier connections are implemented via the plugin's own WebSocket port (8788+); a device must already be known through the relay directory before its LAN hello is accepted.
- Device-to-device frames are encrypted end-to-end with X25519 (ECDH) + AES-256-GCM once the peer's box key is known from its card; the relay only forwards ciphertext. `card` frames stay plaintext (they carry the box key). LAN hello and room messages are Ed25519-signed. Only devices already known through the relay directory (or presenting a valid one-time pairing code) may connect on the LAN port.
- Attachments and full session sharing are later milestones.
