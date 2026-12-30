import assert from 'node:assert/strict'
import test from 'node:test'
import { startMailbox, startRelay } from './servers.js'

function runWorker(servers, action, payload, onEvent) {
  const worker = new Worker(new URL('../web/transfer.worker.js', import.meta.url), { type: 'module' })
  return new Promise((resolve, reject) => {
    worker.onerror = event => reject(new Error(event.message))
    worker.onmessage = async ({ data }) => {
      try {
        const fields = {
          code: ['code'], offer: ['name', 'size'], route: ['route'], progress: ['done'],
          download: ['blob'], done: ['text'], error: ['message', 'name']
        }
        assert.deepEqual(Object.keys(data).sort(), ['type', ...fields[data.type]].sort())
        if (data.type === 'error') throw new Error(data.message)
        if (data.type === 'done') return resolve(data.text)
        await onEvent(data, worker)
      } catch (error) { reject(error) }
    }
    worker.postMessage({ action, servers, payload })
  }).finally(() => worker.terminate())
}

for (const action of ['file', 'text']) {
  test(`worker ${action} transfer exposes only UI events`, async () => {
    const mailbox = startMailbox()
    const relay = startRelay()
    const servers = { mailbox: mailbox.url, relay: relay.url }
    const message = 'A message between workers'
    const payload = action === 'text' ? message : new File([message], 'test.txt')
    let received
    let saved = false
    try {
      const code = Promise.withResolvers()
      const sender = runWorker(servers, action, payload, event => {
        if (event.type === 'code') {
          code.resolve(event.code)
        } else assert(['route', 'progress'].includes(event.type))
      })
      const receiver = code.promise.then(value => runWorker(servers, 'receive', value, async (event, worker) => {
        if (event.type === 'offer') {
          assert.deepEqual(event, { type: 'offer', name: payload.name, size: payload.size })
          worker.postMessage({ type: 'save', target: null })
        } else if (event.type === 'download') {
          received = await event.blob.text()
          saved = true
          worker.postMessage({ type: 'downloaded' })
        } else assert(['route', 'progress'].includes(event.type))
      }))
      const [, text] = await Promise.all([sender, receiver])
      assert.equal(saved, action === 'file')
      assert.equal(text ?? received, message)
    } finally {
      mailbox.close()
      relay.close()
    }
  })
}

test('cancelling an unanswered worker offer declines the file for the sender', async () => {
  const mailbox = startMailbox()
  const relay = startRelay()
  const servers = { mailbox: mailbox.url, relay: relay.url }
  try {
    let receiver
    const sender = runWorker(servers, 'file', new File(['abc'], 'test.txt'), event => {
      assert.equal(event.type, 'code')
      receiver = runWorker(servers, 'receive', event.code, (offer, worker) => {
        assert.equal(offer.type, 'offer')
        worker.postMessage({ type: 'cancel' })
      })
      return receiver
    })
    await assert.rejects(sender, /transfer rejected/)
    await receiver
  } finally {
    mailbox.close()
    relay.close()
  }
})
