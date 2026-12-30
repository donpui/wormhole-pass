import { defineConfig } from 'vite'

const csp = [
  "default-src 'none'",
  "script-src 'self'",
  "worker-src 'self'",
  "object-src 'none'",
  "style-src 'self'",
  "font-src 'self'",
  "img-src 'self' data:",
  // The user can point the app at their own servers. Lighthouse reads robots.txt from the page, so it needs 'self'.
  "connect-src 'self' ws: wss:",
  "base-uri 'none'",
  "form-action 'none'",
  "require-trusted-types-for 'script'",
  'trusted-types page-texts transfer-worker'
].join('; ')

const headers = {
  'Content-Security-Policy': csp + "; frame-ancestors 'none'",
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), display-capture=(), payment=()'
}

export default defineConfig({
  preview: { headers },
  root: 'web',
  base: './', // GitHub Pages serves the app from a sub-path
  build: {
    outDir: '../dist',
    emptyOutDir: true,
    target: 'es2022',
    rolldownOptions: { output: { codeSplitting: false } }
  },
  plugins: [{
    name: 'csp',
    apply: 'build', // the dev server injects inline styles
    generateBundle() {
      const lines = Object.entries(headers).map(([name, value]) => `  ${name}: ${value}`)
      this.emitFile({ type: 'asset', fileName: '_headers', source: ['/*', ...lines, ''].join('\n') })
    },
    transformIndexHtml: () => [
      { tag: 'meta', attrs: { 'http-equiv': 'Content-Security-Policy', content: csp }, injectTo: 'head-prepend' }
    ]
  }]
})
