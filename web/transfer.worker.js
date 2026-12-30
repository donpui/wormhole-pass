import { Client, LITHUANIAN_WORDS, receive, sendFile, sendText, TransferType } from '../src/index.js'
import { WorkerChannel } from './direct-bridge.js'
import { saveChunks } from './save.js'

const controller = new AbortController()
const { signal } = controller
let decide
let downloaded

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
  postMessage({ type: 'offer', name: offer.Name, size: offer.TransferBytes })
  const decision = await new Promise(resolve => { decide = resolve })
  decide = null
  if (decision.type === 'cancel') return offer.reject()

  async function* tracked(chunks) {
    let done = 0
    for await (const chunk of chunks) {
      done += chunk.length
      options.progressFunc(done)
      yield chunk
    }
  }
  await offer.save(async chunks => {
    const blob = await saveChunks(decision.target, tracked(chunks))
    if (blob) {
      postMessage({ type: 'download', blob })
      await new Promise(resolve => { downloaded = resolve })
      signal.throwIfAborted()
    }
  })
}

// A fresh worker handles exactly one transfer. Never serialize protocol objects.
self.onmessage = ({ data }) => {
  self.onmessage = ({ data }) => {
    if (data.type === 'cancel') {
      controller.abort(new Error('cancelled'))
      decide?.(data)
      downloaded?.()
    } else if (data.type === 'save') decide?.(data)
    else if (data.type === 'downloaded') downloaded?.()
  }
  transfer(data).then(
    text => postMessage({ type: 'done', text }),
    error => postMessage({ type: 'error', message: error.message, name: error.name })
  )
}
