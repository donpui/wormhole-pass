import assert from 'node:assert/strict'
import test from 'node:test'
import { safeName, saveChunks, shortName } from '../web/save.js'

test('safeName shows the real file type and removes paths', () => {
  assert.equal(safeName('invoice\u202efdp.exe'), 'invoicefdp.exe') // would display as invoiceexe.pdf
  assert.equal(safeName('a\u0000b\n.txt'), 'ab.txt')
  assert.equal(safeName('../../etc/passwd'), '.._.._etc_passwd')
  assert.equal(safeName('C:\\x.txt'), 'C__x.txt')
  assert.equal(safeName(' \u200b '), 'file')
  assert.equal(safeName('Ąžuolas – kopija 📄.pdf'), 'Ąžuolas – kopija 📄.pdf')
})

test('shortName keeps the file type in view', () => {
  assert.equal(shortName('photo.jpg'), 'photo.jpg')
  const short = shortName(`${'Annual report '.repeat(20)}.pdf.exe`)
  assert.ok(short.endsWith('.pdf.exe'))
  assert.equal([...short].length, 48)
})

test('cancellation during the final disk write aborts instead of committing', async () => {
  const controller = new AbortController()
  const started = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const calls = []
  const target = {
    async createWritable() {
      return {
        write() {
          started.resolve()
          return finish.promise
        },
        async close() { calls.push('close') },
        async abort() { calls.push('abort') }
      }
    }
  }
  const saving = saveChunks(target, [new Uint8Array([1])], controller.signal)
  await started.promise
  controller.abort(new Error('cancelled'))
  finish.resolve()
  await assert.rejects(saving, /cancelled/)
  assert.deepEqual(calls, ['abort'])
})

test('an already cancelled save never opens the file', async () => {
  let opened = false
  const target = { createWritable() { opened = true } }
  await assert.rejects(saveChunks(target, [], AbortSignal.abort(new Error('cancelled'))), /cancelled/)
  assert.equal(opened, false)
})
