import assert from 'node:assert/strict'
import test from 'node:test'
import { Client, sendText } from '../src/index.js'
import { startMailbox } from './servers.js'

test('Node CLI preserves distinct text chunks when stdout is piped', async () => {
  const mailbox = startMailbox()
  const code = '1-gamma-delta'
  const text = Array.from('ABCDEFGHIJKL', letter => letter.repeat(65536)).join('')
  const receiver = Bun.spawn(['node', 'src/cli.js', 'receive', code, '--relay', mailbox.url], {
    stdout: 'pipe', stderr: 'inherit'
  })
  try {
    const client = new Client({ rendezvousURL: mailbox.url })
    const { result } = await sendText(client, text, { code, signal: AbortSignal.timeout(4000) })
    assert.equal(result.OK, true)
    const output = await new Response(receiver.stdout).text()
    assert.equal(await receiver.exited, 0)
    assert.ok(output === text + '\n', 'received text changed in the output pipe')
  } finally {
    if (receiver.exitCode === null) receiver.kill()
    mailbox.close()
  }
})
