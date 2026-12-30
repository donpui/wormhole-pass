import workerURL from './transfer.worker.js?worker&url'
import { DirectChannel } from '../src/direct.js'
import { bridgeDirect } from './direct-bridge.js'
import { createPeerConnection, currentServers, directEnabled } from './servers.js'
import { language } from './language.js'
import { download } from './save.js'

// Only the bundled entry point can become a TrustedScriptURL.
const script = globalThis.trustedTypes?.createPolicy('transfer-worker', {
  createScriptURL: () => workerURL
}).createScriptURL('') ?? workerURL

export function runTransfer(action, payload, signal, handlers) {
  const direct = directEnabled()
  return new Promise((resolve, reject) => {
    const worker = new Worker(script, { type: 'module' })
    let stopDirect
    let timeout
    const dispose = () => {
      clearTimeout(timeout)
      signal.removeEventListener('abort', cancel)
      worker.terminate()
      stopDirect?.()
    }
    function cancel() {
      // Give the peer a decline/cancellation message even if the UI has left.
      worker.postMessage({ type: 'cancel' })
      timeout = setTimeout(dispose, 2000)
      reject(signal.reason)
    }
    function fail(error) {
      dispose()
      reject(error)
    }
    signal.addEventListener('abort', cancel, { once: true })
    worker.onerror = worker.onmessageerror = () => fail(new Error('Transfer worker failed'))
    worker.onmessage = ({ data }) => {
      if (signal.aborted && !['done', 'error'].includes(data.type)) return
      try {
        switch (data.type) {
          case 'direct':
            if (!direct || stopDirect) throw new Error('Unexpected direct connection')
            try {
              stopDirect = bridgeDirect(data.port, (send, receive) =>
                new DirectChannel(createPeerConnection, data.initiator, send, receive))
            } catch {
              // Browser policy can block WebRTC even when its API exists.
              data.port.postMessage({ type: 'close' })
            }
            break
          case 'code': handlers.code(data.code); break
          case 'progress': handlers.progress(data.done); break
          case 'route': handlers.route(data.route); break
          case 'offer':
            handlers.offer(data.name, data.size, target => {
              try { worker.postMessage({ type: 'save', target }) } catch (error) { fail(error) }
            })
            break
          case 'download':
            download(handlers.name(), data.blob)
            worker.postMessage({ type: 'downloaded' })
            break
          case 'done':
            dispose()
            resolve(data.text)
            break
          case 'error':
            fail(Object.assign(new Error(data.message), { name: data.name }))
            break
        }
      } catch (error) { fail(error) }
    }
    try {
      worker.postMessage({ action, payload, direct, servers: currentServers(), language: language() })
    } catch (error) { fail(error) }
  })
}
