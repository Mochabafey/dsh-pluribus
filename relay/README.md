# pluribus relay

The relay is a rendezvous and forwarding service only. It keeps no rooms, messages, or tasks in durable storage.

## Run

```sh
PLURIBUS_RELAY_PORT=8787 PLURIBUS_RELAY_TOKEN=change-me node relay/server.js
```

Environment:

| Variable | Default | Meaning |
|---|---|---|
| `PLURIBUS_RELAY_PORT` | `8787` | Listen port |
| `PLURIBUS_RELAY_HOST` | `0.0.0.0` | Bind address |
| `PLURIBUS_RELAY_TOKEN` | empty | Shared token; when set, devices must send it in `hello` |
| `PLURIBUS_OFFLINE_TTL_MS` | 7 days | Lifetime of an offline peer's queued frame |
| `PLURIBUS_OFFLINE_MAX` | `500` | Max queued frames per offline peer |
| `PLURIBUS_MAX_FRAME` | 1 MiB | Max WebSocket payload |

Endpoints: `GET /healthz` and a WebSocket upgrade on `/pluribus`. Put Caddy or nginx in front for TLS, and point the plugin's `relayUrl` at `wss://<host>/pluribus`.

## Notes

- Queue entries live in memory and are lost on restart; devices ask online peers for room history.
- The relay never sees room or task state; it only sees device ids, frame sizes, and routing metadata. Device-to-device frames are encrypted end-to-end (X25519 ECDH + AES-256-GCM) once peers have exchanged box keys via their cards, so the relay forwards ciphertext only.
