const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const Module = require('node:module')
const { Readable } = require('node:stream')

const realLoad = Module._load
Module._load = function (request, ...rest) {
  if (request === 'bare-http1') return http
  return realLoad.call(this, request, ...rest)
}

const { AudioCache } = require('../worklet/cache')
const { createAudioShim } = require('../worklet/shim')

function tmpDir () {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'pt-worklet-audit-'))
}

test('AudioCache overlapping sinks use unique temp paths and do not collide on abort', async () => {
  const dir = tmpDir()
  try {
    const cache = new AudioCache({ dir, cap: 1024 * 1024 })
    const s1 = cache.createSink('t1', { mime: 'audio/mpeg', size: 5 })
    const s2 = cache.createSink('t1', { mime: 'audio/mpeg', size: 5 })
    s1.write(Buffer.from('AAAAA'))
    s2.write(Buffer.from('BBBBB'))
    s1.abort()
    assert.equal(await s2.commit(), true)
    assert.equal(cache.has('t1'), true)
    assert.equal(fs.readFileSync(path.join(dir, 't1'), 'utf8'), 'BBBBB')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('AudioCache sink write error resolves commit(false) without crashing', async () => {
  const dir = tmpDir()
  try {
    const cache = new AudioCache({ dir, cap: 1024 * 1024 })
    const sink = cache.createSink('t-err', { mime: 'audio/mpeg', size: 10 })
    sink.stream.emit('error', new Error('ENOSPC'))
    assert.equal(await sink.commit(), false)
    assert.equal(cache.has('t-err'), false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('AudioCache pinned sink is not evicted when larger than cacheCap', async () => {
  const dir = tmpDir()
  try {
    const cache = new AudioCache({ dir, cap: 4 })
    const sink = cache.createSink('t-big', { mime: 'audio/mpeg', size: 10, pinned: true })
    sink.write(Buffer.from('0123456789'))
    assert.equal(await sink.commit(), true)
    assert.equal(cache.has('t-big'), true)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('shim cancels transcode stream when HTTP client hangs up', async () => {
  let canceled = false
  let releaseStream
  const client = {
    get: async () => ({ id: 't1', size: 1000, suffix: 'flac' }),
    streamTo: (_req, onChunk) => {
      onChunk(Buffer.from('chunk1'))
      const p = new Promise((resolve) => { releaseStream = resolve })
      p.cancel = () => { canceled = true; releaseStream({ total: 6 }) }
      return p
    }
  }
  const shim = createAudioShim({
    defaultClient: async () => client,
    quality: () => ({ format: 'mp3', bitrate: 128 })
  })
  const port = await shim.listen()
  try {
    await new Promise((resolve) => {
      const req = http.get(shim.urlFor('t1'), (res) => {
        res.once('data', () => {
          req.destroy()
          setTimeout(resolve, 40)
        })
      })
      req.on('error', () => {})
    })
    assert.ok(port > 0)
    assert.equal(canceled, true)
  } finally {
    await shim.close()
  }
})

test('shim serveFromCache destroys readStream on client hangup and passes libraryId to leaseOk', async () => {
  let destroyed = false
  let leaseArg = null
  const fakeCache = {
    has: () => true,
    get: () => ({ size: 1024 * 1024, mime: 'audio/mpeg', library: 'lib-B' }),
    touch: () => {},
    readStream: () => new Readable({
      read () { this.push(Buffer.alloc(16384, 0x41)) },
      destroy (err, cb) { destroyed = true; cb(err) }
    })
  }
  const shim = createAudioShim({
    cache: fakeCache,
    leaseOk: (libId) => { leaseArg = libId; return true }
  })
  const port = await shim.listen()
  try {
    await new Promise((resolve) => {
      const req = http.get(shim.urlFor('t1'), (res) => {
        res.once('data', () => {
          req.destroy()
          setTimeout(resolve, 40)
        })
      })
      req.on('error', () => {})
    })
    assert.ok(port > 0)
    assert.equal(leaseArg, 'lib-B')
    assert.equal(destroyed, true)
  } finally {
    await shim.close()
  }
})

test('bare.js saves audioCache on unpinAlbum and resets merged/revoked state on forget', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'bare.js'), 'utf8')
  const unpinBlock = src.slice(src.indexOf('async unpinAlbum'), src.indexOf('async unpinAlbum') + 1200)
  assert.match(unpinBlock, /audioCache\.save\(\)/)

  const forgetBlock = src.slice(src.indexOf('async forget ()'), src.indexOf('async forget ()') + 2200)
  assert.match(forgetBlock, /_mergedMode = false/)
  assert.match(forgetBlock, /purgeMerged\(\)/)
  assert.match(forgetBlock, /revokedLibs\.clear\(\)/)
})
