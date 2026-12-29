'use strict'

// The dashboard's own protections in the browser: no other site may show it in a frame,
// and it runs no script but the one it was built with.

const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('crypto')

const { startDashboard } = require('../host/ui/server')

const host = {
  log: () => {}, libraryName: 'T', libraryId: 'l', publicKey: Buffer.alloc(32), pairing: false,
  sourceView: null, sourceError: null, speakers: { enabled: false }, connections: { size: 0 }
}

test('every answer carries the protections, and each page\'s own script is allowed', async (t) => {
  for (const password of ['', 'secret']) {
    const dash = await startDashboard({ host, bind: '127.0.0.1', port: 0, password })
    t.after(() => dash.close())
    const base = `http://127.0.0.1:${dash.server.address().port}`
    for (const url of ['/', '/api/state', '/nothing-here']) {
      const res = await fetch(base + url)
      const csp = res.headers.get('content-security-policy')
      assert.match(csp, /frame-ancestors 'none'/, url)
      assert.match(csp, /default-src 'none'/, url)
      assert.doesNotMatch(csp.match(/script-src[^;]*/)[0], /unsafe/, url)
      assert.equal(res.headers.get('x-frame-options'), 'DENY')
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
      if (url !== '/') { await res.arrayBuffer(); continue }
      const scripts = [...(await res.text()).matchAll(/<script>([\s\S]*?)<\/script>/g)]
      assert.equal(scripts.length, 1, password ? 'the login page' : 'the dashboard')
      const hash = crypto.createHash('sha256').update(scripts[0][1]).digest('base64')
      assert.ok(csp.includes(`'sha256-${hash}'`), 'or the page stays blank')
    }
  }
})
