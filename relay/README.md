# xdev relay

The relay is a rendezvous and forwarding service only. It keeps no rooms, messages, or tasks in durable storage.

## Run

```sh
XDEV_RELAY_PORT=8787 XDEV_RELAY_TOKEN=change-me node relay/server.js
```

Environment:

| Variable | Default | Meaning |
|---|---|---|
| `XDEV_RELAY_PORT` | `8787` | Listen port |
| `XDEV_RELAY_HOST` | `0.0.0.0` | Bind address |
| `XDEV_RELAY_TOKEN` | empty | Shared token; when set, devices must send it in `hello` |
| `XDEV_OFFLINE_TTL_MS` | 7 days | Lifetime of an offline peer's queued frame |
| `XDEV_OFFLINE_MAX` | `500` | Max queued frames per offline peer |
| `XDEV_MAX_FRAME` | 1 MiB | Max WebSocket payload |

Endpoints: `GET /healthz` and a WebSocket upgrade on `/xdev`. Put Caddy or nginx in front for TLS, and point the plugin's `relayUrl` at `wss://<host>/xdev`.

## Notes

- Queue entries live in memory and are lost on restart; devices ask online peers for room history.
- The relay never sees room or task state; it only sees device ids, frame sizes, and routing metadata. Device-to-device frames are encrypted end-to-end (X25519 ECDH + AES-256-GCM) once peers have exchanged box keys via their cards, so the relay forwards ciphertext only.
