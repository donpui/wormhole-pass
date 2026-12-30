import test from 'node:test'
import assert from 'node:assert/strict'
import config from '../vite.config.js'

test('static host and preview send the same headers, with framing enforced by HTTP', () => {
  const plugin = config.plugins.find(plugin => plugin.name === 'csp')
  let file
  plugin.generateBundle.call({ emitFile(asset) { file = asset } })
  assert.equal(file.fileName, '_headers')
  const [path, ...lines] = file.source.trim().split('\n')
  assert.equal(path, '/*')
  const headers = Object.fromEntries(lines.map(line => line.trim().split(/: (.*)/).slice(0, 2)))
  assert.deepEqual(headers, config.preview.headers)
  const policy = headers['Content-Security-Policy']
  assert.match(policy, /frame-ancestors 'none'/)
  assert.match(policy, /worker-src 'self'/)
  assert.equal(headers['X-Content-Type-Options'], 'nosniff')
  assert.equal(headers['Referrer-Policy'], 'no-referrer')
  assert.equal(headers['Cross-Origin-Opener-Policy'], 'same-origin')
  assert.equal(headers['Cross-Origin-Resource-Policy'], 'same-origin')
  assert.match(headers['Permissions-Policy'], /camera=\(\)/)
  assert.doesNotMatch(plugin.transformIndexHtml()[0].attrs.content, /frame-ancestors/)
})
