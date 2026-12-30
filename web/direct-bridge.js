// RTCPeerConnection lives on Window. Only SDP and the encrypted transit
// protocol cross this port. Keep a bounded window of unacknowledged writes.
export class WorkerChannel extends EventTarget {
  bufferedAmount = 0

  constructor(port, send, receive) {
    super()
    this.port = port
    port.onmessage = async ({ data: { type, value } }) => {
      if (type === 'written') {
        this.bufferedAmount -= value
        this.resume?.()
      } else if (type === 'sdp') {
        try { await send(value) } catch { this.close() }
      } else if (type === 'message') {
        this.dispatchEvent(new MessageEvent('message', { data: value }))
      } else if (type === 'open') {
        this.dispatchEvent(new Event('open'))
      } else if (type === 'close') {
        this.close()
      }
    }
    receive().then(({ sdp }) => port.postMessage({ type: 'sdp', value: sdp })).catch(() => this.close())
  }

  send(bytes) {
    this.bufferedAmount += bytes.byteLength
    this.port.postMessage({ type: 'write', value: bytes })
  }

  async drain() {
    while (this.bufferedAmount > 256 * 1024) {
      await new Promise(resolve => { this.resume = resolve })
    }
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.port.postMessage({ type: 'close' })
    this.port.close()
    this.bufferedAmount = 0
    this.resume?.()
    this.dispatchEvent(new Event('close'))
  }
}

export function bridgeDirect(port, open) {
  let remote
  const description = new Promise(resolve => { remote = resolve })
  const channel = open(sdp => port.postMessage({ type: 'sdp', value: sdp }), () => description)
  channel.addEventListener('open', () => port.postMessage({ type: 'open' }))
  channel.addEventListener('close', () => port.postMessage({ type: 'close' }))
  channel.addEventListener('message', ({ data }) => port.postMessage({ type: 'message', value: data }, [data]))
  port.onmessage = async ({ data: { type, value } }) => {
    if (type === 'sdp') remote({ sdp: value })
    if (type === 'close') channel.close()
    if (type === 'write') {
      try {
        channel.send(value)
        await channel.drain()
        port.postMessage({ type: 'written', value: value.byteLength })
      } catch {
        channel.close()
      }
    }
  }
  return () => {
    port.close()
    channel.close()
  }
}
