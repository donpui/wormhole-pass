import assert from 'node:assert/strict'
import test from 'node:test'
import { IncomingMessage } from '../src/index.js'

test('partial reads use the current UTF-8 text after replacement', () => {
  const message = new IncomingMessage()
  const bytes = new Uint8Array(3)
  message.textData = 'abc'
  assert.equal(message.read(bytes), 3)
  message.textData = 'ąb'
  message.textOffset = 0
  assert.equal(message.read(bytes.subarray(0, 1)), 1)
  assert.equal(message.read(bytes.subarray(1)), 2)
  assert.equal(message.read(bytes), 0)
  assert.equal(new TextDecoder().decode(bytes), 'ąb')
})
