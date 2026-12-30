// The iPhone player only takes an .opus file that is labeled audio/ogg. With audio/opus it gives
// up at once (AVFoundation -11828), so every opus song was skipped. Measured with AVPlayer on the
// iOS 27 Simulator, 2026-12-30.

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const Module = require('node:module')

const realLoad = Module._load
Module._load = function (request, ...rest) {
  if (request === 'bare-http1') return http
  return realLoad.call(this, request, ...rest)
}
const { AudioCache } = require('../worklet/cache')
const { createAudioShim, mimeForTrack } = require('../worklet/shim')

test('an opus song is labeled audio/ogg', () => {
  assert.equal(mimeForTrack({ suffix: 'opus' }), 'audio/ogg')
  assert.equal(mimeForTrack({ path: 'A/B/c.opus' }), 'audio/ogg')
})

test('an opus song kept on the phone before that is served as audio/ogg too', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-opus-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const cache = new AudioCache({ dir, cap: 1024 * 1024 })
  for (const [id, mime] of [['old', 'audio/opus'], ['mp3', 'audio/mpeg']]) {
    const sink = cache.createSink(id, { mime, size: 5, pinned: true })
    sink.write(Buffer.from('AAAAA'))
    assert.equal(await sink.commit(), true)
  }

  const shim = createAudioShim({ cache, leaseOk: () => true })
  await new Promise((resolve) => shim.server.listen(0, '127.0.0.1', resolve))
  t.after(() => shim.server.close())
  const type = async (id) => {
    const res = await fetch(`http://127.0.0.1:${shim.server.address().port}/t/${id}`)
    await res.arrayBuffer()
    return res.headers.get('content-type')
  }
  assert.equal(await type('old'), 'audio/ogg')
  assert.equal(await type('mp3'), 'audio/mpeg')
})
