/** Minimal, dependency-free WebSocket server (RFC 6455) for the pluribus relay. */
import { createHash } from 'node:crypto'

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

export function acceptKey(key) {
  return createHash('sha1').update(`${key}${GUID}`).digest('base64')
}

function encodeFrame(opcode, payload) {
  const len = payload.length
  let header
  if (len < 126) {
    header = Buffer.alloc(2)
    header[1] = len
  } else if (len < 65536) {
    header = Buffer.alloc(4)
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.alloc(10)
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  header[0] = 0x80 | opcode
  return Buffer.concat([header, payload])
}

/**
 * Wrap a `http.Server` upgrade handler.
 * @param {(conn: {send: (text: string) => void, close: () => void, remoteAddress: string}) => void} onOpen
 * @returns {(req, socket, head) => void}
 */
export function createUpgradeHandler(onOpen, { maxPayload = 2 * 1024 * 1024 } = {}) {
  return (req, socket) => {
    const key = req.headers['sec-websocket-key']
    if (!key) { socket.destroy(); return }
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptKey(String(key))}`,
      '',
      '',
    ].join('\r\n'))
    socket.setNoDelay(true)

    let buffer = Buffer.alloc(0)
    let closed = false
    const conn = {
      remoteAddress: socket.remoteAddress,
      socket,
      send(text) {
        if (closed) return
        try { socket.write(encodeFrame(0x1, Buffer.from(text, 'utf8'))) } catch { /* peer gone */ }
      },
      close() {
        if (closed) return
        closed = true
        try { socket.write(encodeFrame(0x8, Buffer.alloc(0))) } catch { /* ignore */ }
        socket.destroy()
      },
    }
    onOpen(conn)

    const close = () => {
      if (closed) return
      closed = true
      socket.destroy()
    }
    socket.on('close', close)
    socket.on('error', close)

    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      while (buffer.length >= 2) {
        const b0 = buffer[0]
        const b1 = buffer[1]
        const opcode = b0 & 0x0f
        const masked = (b1 & 0x80) !== 0
        let len = b1 & 0x7f
        let offset = 2
        if (len === 126) {
          if (buffer.length < 4) return
          len = buffer.readUInt16BE(2)
          offset = 4
        } else if (len === 127) {
          if (buffer.length < 10) return
          const big = buffer.readBigUInt64BE(2)
          if (big > BigInt(Number.MAX_SAFE_INTEGER)) { close(); return }
          len = Number(big)
          offset = 10
        }
        if (len > maxPayload) { close(); return }
        const maskLen = masked ? 4 : 0
        if (buffer.length < offset + maskLen + len) return
        const mask = masked ? buffer.subarray(offset, offset + 4) : null
        offset += maskLen
        const payload = Buffer.from(buffer.subarray(offset, offset + len))
        if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4]
        buffer = buffer.subarray(offset + len)
        if (opcode === 0x8) { close(); return }
        if (opcode === 0x9) { try { socket.write(encodeFrame(0xA, payload)) } catch { /* ignore */ } continue }
        if (opcode === 0xA) continue
        if (opcode === 0x1) {
          let text
          try { text = payload.toString('utf8') } catch { continue }
          socket.emit('message', text)
        }
      }
    })
  }
}
