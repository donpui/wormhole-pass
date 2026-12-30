import assert from 'node:assert/strict'
import test from 'node:test'
import { bridgeDirect, WorkerChannel } from '../web/direct-bridge.js'

for (const finish of ['write', 'close']) {
  test(`direct bridge releases a blocked writer on ${finish}`, async () => {
    const { port1, port2 } = new MessageChannel()
    const received = Promise.withResolvers()
    const writable = Promise.withResolvers()
    const channel = Object.assign(new EventTarget(), {
      send: bytes => received.resolve(bytes.byteLength),
      drain: () => writable.promise,
      close() { this.dispatchEvent(new Event('close')) }
    })
    const dispose = bridgeDirect(port1, () => channel)
    const worker = new WorkerChannel(port2, () => {}, async () => ({ sdp: 'test' }))
    try {
      const size = 300 * 1024
      worker.send(new Uint8Array(size))
      let drained = false
      const waiting = worker.drain().then(() => { drained = true })
      assert.equal(await received.promise, size)
      assert.equal(drained, false)
      if (finish === 'close') channel.close()
      else writable.resolve()
      await waiting
      assert.equal(worker.bufferedAmount, 0)
    } finally {
      writable.resolve()
      worker.close()
      dispose()
    }
  })
}
