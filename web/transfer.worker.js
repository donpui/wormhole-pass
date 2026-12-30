import { Client, LITHUANIAN_WORDS, receive, sendFile, sendText, TransferType } from '../src/index.js'
import { WorkerChannel } from './direct-bridge.js'
import { saveChunks } from './save.js'

const controller = new AbortController()
const { signal } = controller

// The UI replies to one request at a time. Cancellation also releases a
// pending reply, including a file offer that still needs to be declined.
function request(message, reply) {
  signal.throwIfAborted()
  return new Promise(resolve => {
    function finish(data) {
      self.removeEventListener('message', onMessage)
      signal.removeEventListener('abort', onAbort)
      resolve(data)
    }
    function onMessage({ data }) {
      if (data.type === reply) finish(data)
    }
    const onAbort = () => finish(null)
    self.addEventListener('message', onMessage)
    signal.addEventListener('abort', onAbort)
    postMessage(message)
  })
}

function createDirectChannel(initiator, send, receive) {
  const { port1, port2 } = new MessageChannel()
  postMessage({ type: 'direct', initiator, port: port2 }, [port2])
  return new WorkerChannel(port1, send, receive)
}

async function transfer({ action, servers, language, direct, payload }) {
  const client = new Client({
    rendezvousURL: servers.mailbox,
    transitRelayURL: servers.relay,
    transitRelayAddress: servers.tcp,
    words: language === 'lt' ? LITHUANIAN_WORDS : undefined,
    createDirectChannel: direct ? createDirectChannel : null
  })
  const options = {
    signal,
    onRoute: route => postMessage({ type: 'route', route }),
    onCode: code => postMessage({ type: 'code', code }),
    progressFunc: done => postMessage({ type: 'progress', done: Number(done) })
  }
  if (action !== 'receive') {
    const send = action === 'file' ? sendFile : sendText
    const { result } = await send(client, payload, options)
    if (!result.OK) throw result.Error
    return
  }

  const offer = await receive(client, payload, options)
  if (offer.Type === TransferType.TransferText) return offer.textData
  if (signal.aborted) return offer.reject()
  const decision = await request({ type: 'offer', name: offer.Name, size: offer.TransferBytes }, 'save')
  if (!decision) return offer.reject()

  async function* tracked(chunks) {
    let done = 0
    for await (const chunk of chunks) {
      done += chunk.length
      options.progressFunc(done)
      yield chunk
    }
  }
  await offer.save(async chunks => {
    const blob = await saveChunks(decision.target, tracked(chunks), signal)
    if (blob) {
      await request({ type: 'download', blob }, 'downloaded')
      signal.throwIfAborted()
    }
  })
}

// A fresh worker handles exactly one transfer. Never serialize protocol objects.
self.addEventListener('message', ({ data }) => {
  if (data.type === 'cancel') controller.abort(new Error('cancelled'))
})
self.addEventListener('message', ({ data }) => {
  transfer(data).then(
    text => postMessage({ type: 'done', text }),
    error => postMessage({ type: 'error', message: error.message, name: error.name })
  )
}, { once: true })
