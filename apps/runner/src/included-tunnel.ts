// The way from a thread's own network to the runner's AI included relay (included-relay.ts). On a
// cloud computer a teammate's processes run in their thread's network, which does not reach the
// runner's loopback. So a small process starts there with the harness, as the teammate: it listens
// on the thread's loopback and passes each connection made to it, as frames, over its standard
// output to the runner, which opens the same connection to the relay, and back over its standard
// input. It holds no credential: what goes through it still needs the relay's token. It ends with
// its input, when the runner stops it or goes.
//
// Frames, both ways: a type byte, the connection's number (4 bytes), the payload's length (4
// bytes), the payload. Types: 1 opened (from the tunnel), 2 data, 3 ended (no more data that way),
// 4 closed (the connection is gone both ways); 5 the tunnel's port (from the tunnel, first).
import { connect, type Socket } from 'node:net'
import type { Readable, Writable } from 'node:stream'

export const OPENED = 1
export const DATA = 2
export const ENDED = 3
export const CLOSED = 4
export const LISTENING = 5

/** Most of one frame's payload. */
const FRAME_MAX = 1024 * 1024

/**
 * The tunnel itself, run with `node -e` in the thread (its source, as a string: it runs as the
 * teammate, from no file of the runner's).
 */
export const TUNNEL_SOURCE = `
const net = require('node:net')
const out = process.stdout
const frame = (type, id, payload) => {
  const head = Buffer.alloc(9)
  head.writeUInt8(type, 0); head.writeUInt32BE(id, 1); head.writeUInt32BE(payload ? payload.length : 0, 5)
  out.write(payload && payload.length ? Buffer.concat([head, payload]) : head)
}
const sockets = new Map()
let next = 0
const server = net.createServer((socket) => {
  const id = ++next
  sockets.set(id, socket)
  frame(1, id)
  socket.on('data', (data) => {
    for (let at = 0; at < data.length; at += ${FRAME_MAX}) frame(2, id, data.subarray(at, at + ${FRAME_MAX}))
  })
  socket.on('end', () => frame(3, id))
  socket.on('error', () => {})
  socket.on('close', () => { if (sockets.delete(id)) frame(4, id) })
})
server.listen(0, '127.0.0.1', () => {
  const port = Buffer.alloc(4); port.writeUInt32BE(server.address().port, 0)
  frame(5, 0, port)
})
let pending = Buffer.alloc(0)
process.stdin.on('data', (chunk) => {
  pending = pending.length ? Buffer.concat([pending, chunk]) : chunk
  while (pending.length >= 9) {
    const length = pending.readUInt32BE(5)
    if (pending.length < 9 + length) break
    const type = pending.readUInt8(0), id = pending.readUInt32BE(1)
    const payload = pending.subarray(9, 9 + length)
    pending = pending.subarray(9 + length)
    const socket = sockets.get(id)
    if (!socket) continue
    if (type === 2) socket.write(payload)
    else if (type === 3) socket.end()
    else if (type === 4) { sockets.delete(id); socket.destroy() }
  }
})
const stop = () => { for (const s of sockets.values()) s.destroy(); process.exit(0) }
process.stdin.on('end', stop)
process.stdin.on('error', stop)
out.on('error', stop)
`

/** One frame, as both sides write it. */
export function frame(type: number, id: number, payload?: Buffer) {
  const head = Buffer.alloc(9)
  head.writeUInt8(type, 0)
  head.writeUInt32BE(id, 1)
  head.writeUInt32BE(payload?.length ?? 0, 5)
  return payload?.length ? Buffer.concat([head, payload]) : head
}

/**
 * The runner's end of a tunnel: reads the tunnel's output, opens a connection to the relay on the
 * runner's loopback (`port`) for each it opened, and passes their data both ways. Resolves to the
 * port the tunnel listens on in the thread, once it says it.
 */
export function serveTunnel(
  from: Readable,
  to: Writable,
  port: number,
  host = '127.0.0.1',
): Promise<number> {
  const sockets = new Map<number, Socket>()
  let pending: Buffer = Buffer.alloc(0)
  let closed = false
  const send = (type: number, id: number, payload?: Buffer) => {
    if (!closed) to.write(frame(type, id, payload))
  }
  to.on('error', () => (closed = true))
  return new Promise<number>((resolve, reject) => {
    let listening = false
    const end = (error?: Error) => {
      closed = true
      for (const socket of sockets.values()) socket.destroy()
      sockets.clear()
      if (!listening) reject(error ?? new Error('The AI included tunnel ended before it started'))
    }
    from.on('error', end)
    from.on('end', () => end())
    from.on('close', () => end())
    from.on('data', (chunk: Buffer) => {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk
      while (pending.length >= 9) {
        const length = pending.readUInt32BE(5)
        if (length > FRAME_MAX) {
          from.destroy()
          return end(new Error('The AI included tunnel sent a frame too large'))
        }
        if (pending.length < 9 + length) break
        const type = pending.readUInt8(0)
        const id = pending.readUInt32BE(1)
        const payload = pending.subarray(9, 9 + length)
        pending = pending.subarray(9 + length)
        if (type === LISTENING && !listening && payload.length === 4) {
          listening = true
          resolve(payload.readUInt32BE(0))
        } else if (type === OPENED && !sockets.has(id)) {
          const socket = connect(port, host)
          sockets.set(id, socket)
          socket.on('data', (data: Buffer) => {
            for (let at = 0; at < data.length; at += FRAME_MAX)
              send(DATA, id, data.subarray(at, at + FRAME_MAX))
          })
          socket.on('end', () => send(ENDED, id))
          socket.on('error', () => undefined)
          socket.on('close', () => {
            if (sockets.delete(id)) send(CLOSED, id)
          })
        } else {
          const socket = sockets.get(id)
          if (!socket) continue
          if (type === DATA) socket.write(Buffer.from(payload))
          else if (type === ENDED) socket.end()
          else if (type === CLOSED) {
            sockets.delete(id)
            socket.destroy()
          }
        }
      }
    })
  })
}
