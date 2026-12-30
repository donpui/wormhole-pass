import {
  NonceSize,
  SecretboxOverhead,
  bytesToHex,
  bytesToUtf8,
  concatBytes,
  hexToBytes,
  hkdf,
  randNonce,
  secretboxOpen,
  secretboxSeal,
  sha256,
  toBytes,
  utf8ToBytes
} from './crypto.js'
import { DirectChannel } from './direct.js'
import { magicWormhole } from 'web-spake2-js/magic-wormhole'

export const WormholeCLIAppID = 'lothar.com/wormhole/text-or-file-xfer'
export const DefaultRendezvousURL = 'ws://relay.magic-wormhole.io:4000/v1'

const SECRETBOX_KEY_SIZE = 32
const MAX_PENDING_PHASES = 16

export class Client {
  constructor(options = {}) {
    this.appID = options.appID || WormholeCLIAppID
    this.rendezvousURL = options.rendezvousURL || DefaultRendezvousURL
    // WebSocket URL of the transit relay this client uses to move file contents.
    this.transitRelayURL = options.transitRelayURL || null
    // TCP "host:port" of that same relay, advertised to peers without WebSocket.
    this.transitRelayAddress = options.transitRelayAddress || null
    this.passPhraseComponentLength = options.passPhraseComponentLength || 2
    // Word list for generated codes; undefined means English.
    this.words = options.words
    this.verifierOk = options.verifierOk ?? null
    if (this.verifierOk !== null && typeof this.verifierOk !== 'function') {
      throw new TypeError('verifierOk must be a function')
    }
    this.handshakeTimeout = options.handshakeTimeout ?? 300_000
    if (!Number.isInteger(this.handshakeTimeout) || this.handshakeTimeout < 1 || this.handshakeTimeout > 0x7fffffff) {
      throw new RangeError('invalid handshake timeout in milliseconds')
    }
    // Returns an RTCPeerConnection. Setting it allows files to skip the relay, if
    // the peer allows it too. The peer then learns this device's IP address.
    const create = options.createPeerConnection
    this.createDirectChannel = options.createDirectChannel || (create
      ? (initiator, send, receive) => new DirectChannel(create, initiator, send, receive)
      : null)
  }

  _url() {
    return this.rendezvousURL || DefaultRendezvousURL
  }

  _appID() {
    return this.appID || WormholeCLIAppID
  }

  _wordCount() {
    return this.passPhraseComponentLength > 1 ? this.passPhraseComponentLength : 2
  }

  _relayAddr() {
    return this.transitRelayAddress
  }

  _transitURL() {
    if (!this.transitRelayURL) throw new Error('file transfer requires the transitRelayURL client option')
    return this.transitRelayURL
  }
}

export function derivePhaseKey(key, side, phase) {
  const purpose = concatBytes(
    utf8ToBytes('wormhole:phase:'),
    sha256(toBytes(side)),
    sha256(toBytes(phase))
  )

  return hkdf(key, null, purpose, SECRETBOX_KEY_SIZE)
}

export function deriveTransitKey(key, appID) {
  const purpose = `${appID}/transit-key`
  return hkdf(key, null, purpose, SECRETBOX_KEY_SIZE)
}

export function deriveVerifier(key) {
  const purpose = 'wormhole:verifier'
  return hkdf(key, null, purpose, SECRETBOX_KEY_SIZE)
}

export function openAndUnmarshal(mb, sharedKey) {
  const keySlice = derivePhaseKey(sharedKey, mb.side, mb.phase)
  const nonceAndSealedMsg = hexToBytes(mb.body)

  if (nonceAndSealedMsg.length < NonceSize + SecretboxOverhead) throw errDecryptFailed

  // Split nonce (24 bytes) and sealed message
  const nonce = nonceAndSealedMsg.subarray(0, NonceSize)
  const sealedMsg = nonceAndSealedMsg.subarray(NonceSize)
  const out = secretboxOpen(sealedMsg, nonce, keySlice)
  
  if (!out) {
    throw errDecryptFailed
  }

  return JSON.parse(bytesToUtf8(out))
}

export async function sendEncryptedMessage(rc, msgBytes, sharedKey, sideID, phase) {
  const nonce = randNonce()

  const msgKey = derivePhaseKey(sharedKey, sideID, phase)
  const sealedMsg = secretboxSeal(msgBytes, nonce, msgKey)
  const hexNonceAndSealedMsg = bytesToHex(concatBytes(nonce, sealedMsg))
  return rc.addMessage(phase, hexNonceAndSealedMsg)
}

// Helper functions

// Settles like `promise`, or rejects with the signal's reason once it aborts.
export async function abortable(promise, signal) {
  if (!signal) return promise
  promise.catch(() => {}) // it may still fail after the abort won the race
  let onAbort
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason)
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([promise, aborted])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

// Tells a connected peer that we gave up, so it does not wait forever.
export async function notifyCancelled(protocol, signal) {
  if (signal?.aborted && protocol?.sharedKey) {
    await protocol.writeAppData({ error: 'transfer cancelled' }).catch(() => {})
  }
}

export function nameplateFromCode(code) {
  if (typeof code !== 'string' || !/^\d{1,40}(-[\p{L}\p{N}]+)+$/u.test(code)) {
    throw new Error('invalid wormhole code: expected a numeric nameplate and secret words')
  }
  return code.split('-', 1)[0]
}

export function jsonHexMarshal(msg) {
  return bytesToHex(utf8ToBytes(JSON.stringify(msg)))
}

export function jsonHexUnmarshal(hexStr) {
  return JSON.parse(bytesToUtf8(hexToBytes(hexStr)))
}

export class ClientProtocol {
  // createDirectChannel comes from the client, if direct connections are allowed.
  constructor(rc, sideID, appID, createDirectChannel = null) {
    this.rc = rc
    this.createDirectChannel = createDirectChannel
    this.peerVersions = {}
    this.sideID = sideID
    this.appID = appID
    this.sharedKey = null
    this.phaseCounter = 0
    this.messages = rc.msgChan()[Symbol.asyncIterator]()
    this.pendingProtocolMessages = new Map()
    this.nextIncomingPhase = 0
    this.spake = null
  }

  async handshake(code, client, role, signal) {
    // Aborts for the caller's signal or the deadline. AbortSignal.any would do
    // the same, but Safari before 17.4 and Chrome before 116 don't have it.
    const either = new AbortController()
    const stop = either.signal
    const onAbort = () => either.abort(signal.reason)
    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })
    let timer
    try {
      stop.throwIfAborted()
      await this.writePake(code)
      // The other person may take any time to enter the code, so the deadline
      // starts only once their first handshake message has arrived.
      await this.readPake()
      timer = setTimeout(() => {
        const error = new Error('timeout waiting for the peer to complete the handshake')
        either.abort(error)
        this.rc.abort(error)
      }, client.handshakeTimeout)
      await this.writeVersion()
      await this.readVersion()
      stop.throwIfAborted()
      if (client.verifierOk) {
        const message = `${role} rejected verification check, abandoned transfer`
        try {
          const decision = client.verifierOk(bytesToHex(this.verifier()))
          if (await abortable(Promise.resolve(decision), stop) !== true) throw new Error(message)
        } catch (error) {
          if (!stop.aborted) await this.writeAppData({ error: message }).catch(() => {})
          throw error
        }
      }
      stop.throwIfAborted()
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      this.discardPake()
    }
  }

  discardPake() {
    const state = this.spake
    this.spake = null
    if (!state) return
    if (state.destroy) return state.destroy()
    // Compatibility with pinned web-spake2-js 61a8faf. Its password bytes
    // are owned by the instance because we always pass a string.
    state.password.fill(0)
    state.w = state.x = state.outboundMessage = undefined
    state.finished = true
  }

  // Magic Wormhole deploys the legacy symmetric python-spake2 profile. It is
  // deliberately different from RFC 9382 SPAKE2 and SPAKE2+.
  async writePake(code) {
    nameplateFromCode(code)
    this.spake = magicWormhole(code, this.appID)
    const pakeMsgBody = this.spake.start()
    const pm = {
      pake_v1: bytesToHex(pakeMsgBody)
    }

    return this.rc.addMessage('pake', jsonHexMarshal(pm))
  }

  // Read PAKE message and complete handshake
  async readPake() {
    if (!this.spake) throw new Error('SPAKE2 not initialized - must call writePake first')
    try {
      const gotMsg = await this._nextProtocolMessage('pake')
      if (gotMsg.body.length > 4096) throw new Error('PAKE message too large')
      const pake = jsonHexUnmarshal(gotMsg.body)
      if (typeof pake?.pake_v1 !== 'string' || pake.pake_v1.length !== 66) {
        throw new Error('invalid PAKE message')
      }
      this.sharedKey = this.spake.finish(hexToBytes(pake.pake_v1))
      return this.sharedKey
    } finally {
      this.discardPake()
    }
  }

  verifier() {
    if (!this.sharedKey) {
      throw new Error('shared key not established yet')
    }
    return deriveVerifier(this.sharedKey)
  }

  async writeVersion() {
    const phase = 'version'
    const verInfo = {
      app_versions: this.createDirectChannel ? { 'direct-v1': true } : {}
    }

    const jsonOut = JSON.stringify(verInfo)
    return await sendEncryptedMessage(
      this.rc,
      utf8ToBytes(jsonOut),
      this.sharedKey,
      this.sideID,
      phase
    )
  }

  async readVersion() {
    const gotMsg = await this._nextProtocolMessage('version')
    const versions = openAndUnmarshal(gotMsg, this.sharedKey)
    this.peerVersions = versions.app_versions || {}
    return versions
  }

  // How to open a direct connection, or null unless both sides allow it. The
  // collector must still be open, because the peer's addresses arrive through it.
  directOpener(collector, initiator) {
    if (!this.allowsDirect()) return null
    return () => this.createDirectChannel(
      initiator,
      sdp => this.writeAppData({ direct: { sdp } }),
      () => collector.waitFor('direct')
    )
  }

  allowsDirect() {
    return Boolean(this.createDirectChannel) && this.peerVersions['direct-v1'] === true
  }

  async writeAppData(v) {
    const nextPhase = String(this.phaseCounter)
    this.phaseCounter++

    const jsonOut = JSON.stringify(v)
    return await sendEncryptedMessage(
      this.rc,
      utf8ToBytes(jsonOut),
      this.sharedKey,
      this.sideID,
      nextPhase
    )
  }

  collect() {
    return new MessageCollector(
      this.sharedKey,
      () => this._nextProtocolMessage(String(this.nextIncomingPhase++)),
      () => this.pendingProtocolMessages.clear()
    )
  }

  // Pull directly from the bounded mailbox. A relay may reorder or repeat
  // messages. Deliver numeric phases once in sequence, starting at zero.
  async _nextProtocolMessage(phase) {
    if (this.pendingProtocolMessages.has(phase)) {
      const message = this.pendingProtocolMessages.get(phase)
      this.pendingProtocolMessages.delete(phase)
      return message
    }
    while (true) {
      const { value: message, done } = await this.messages.next()
      if (done || message.type === 'close') throw new Error('mailbox connection closed')
      if (message.type === 'error') throw new Error(message.error)
      if (message.phase === phase) return message
      const earlyVersion = message.phase === 'version' && phase === 'pake'
      const futureData = /^(0|[1-9]\d*)$/.test(message.phase) && Number(message.phase) >= this.nextIncomingPhase
      if (!earlyVersion && !futureData) continue
      if (this.pendingProtocolMessages.has(message.phase)) continue
      if (this.pendingProtocolMessages.size >= MAX_PENDING_PHASES) throw new Error('pending phase limit exceeded')
      this.pendingProtocolMessages.set(message.phase, message)
    }
  }
}

const MESSAGE_TYPES = ['offer', 'transit', 'answer', 'direct']

// Messages arrive in phase order, but the caller can wait for any type first.
// Keep at most one unread message and one outstanding request per type.
class MessageCollector {
  constructor(sharedKey, nextMessage, closeChannel) {
    this.closeChannel = closeChannel
    this.pending = new Map()
    this.waiters = new Map()
    this.collect(sharedKey, nextMessage).catch(error => this.close(error))
  }

  async collect(sharedKey, nextMessage) {
    while (!this.error) {
      const frame = await nextMessage()
      if (this.error) return
      const msg = openAndUnmarshal(frame, sharedKey)
      const type = MESSAGE_TYPES.find(key => msg[key])
      if (!type) {
        if (msg.error) throw new Error(`TransferError: ${msg.error}`)
        continue
      }
      const waiter = this.waiters.get(type)
      if (waiter) {
        this.waiters.delete(type)
        waiter.resolve(msg[type])
      } else {
        if (this.pending.has(type)) throw new Error(`got multiple messages of type ${type}`)
        this.pending.set(type, msg[type])
      }
    }
  }

  async waitFor(type) {
    if (this.error) throw this.error
    if (!MESSAGE_TYPES.includes(type)) throw new Error(`unknown collect message type ${type}`)
    if (this.pending.has(type)) {
      const message = this.pending.get(type)
      this.pending.delete(type)
      return message
    }
    if (this.waiters.has(type)) throw new Error('there is already a pending collect request for this type')
    return new Promise((resolve, reject) => this.waiters.set(type, { resolve, reject }))
  }

  close(error = new Error('message collector closed')) {
    if (this.error) return
    this.error = error
    this.closeChannel()
    for (const waiter of this.waiters.values()) waiter.reject(error)
    this.waiters.clear()
    this.pending.clear()
  }
}

export const errDecryptFailed = new Error('decrypt message failed')
