'use strict'

// What a phone gets from the host, and what it may ask for: no folder names, no more rows
// or streams than a phone needs.

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const hcrypto = require('hypercore-crypto')

const { FolderAdapter, AUDIO_EXT } = require('../host/adapters/folder')
const { JellyfinAdapter } = require('../host/adapters/jellyfin')
const { AudiobookshelfAdapter } = require('../host/adapters/audiobookshelf')
const { CombinedAdapter } = require('../host/adapters/combined')
const { viewOf } = require('../host/visibility')
const { createMedia } = require('../host/media')
const { mimeFor, mimeForTrack } = require('../worklet/shim')
const { needsTranscode } = require('../worklet/quality')
const { libraryId } = require('../protocol/ids')
const { fakeAbs } = require('./fixtures/audiobookshelf/fake-server')

const LIB = libraryId(hcrypto.randomBytes(32))

// A library whose folders have telling names, with one file of every type we read.
function musicDir (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-SECRET-root-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  for (const ext of AUDIO_EXT) {
    const sub = path.join(dir, 'SECRET-folder ' + ext.slice(1))
    fs.mkdirSync(sub)
    fs.writeFileSync(path.join(sub, 'song' + ext), Buffer.alloc(2048, 1))
  }
  return dir
}

// Everything a phone can read out of an adapter.
async function everything (a) {
  const out = [await a.stats(), await a.search({ q: 'SECRET' }), await a.search({ q: 'song' })]
  for (const type of ['tracks', 'albums', 'artists', 'genres']) {
    for (const kind of [undefined, 'music', 'book']) out.push(await a.list({ type, kind, limit: 500 }))
  }
  for (const al of (await a.list({ type: 'albums', limit: 500 })).items) out.push(await a.get({ type: 'album', id: al.id }))
  for (const t of (await a.list({ type: 'tracks', limit: 500 })).items) out.push(await a.get({ id: t.id }))
  return out
}

test('no folder name reaches a phone from a folder library, a narrowed one or one with books', async (t) => {
  const root = musicDir(t)
  const music = new FolderAdapter({ root, libraryId: LIB })
  await music.scan()
  const abs = await fakeAbs(t)
  const both = new CombinedAdapter({ music, books: new AudiobookshelfAdapter({ url: abs.url, apiKey: 'key-1', libraryId: LIB }) })
  await both.scan()
  const narrow = viewOf(music, { scope: 'full', paths: [{ root, rel: 'SECRET-folder mp3' }] })
  assert.equal((await narrow.list({ type: 'tracks' })).items.length, 1)

  for (const a of [music, both, narrow]) {
    // An untagged file's album is named after its folder. That is the album's name in the app.
    const sent = JSON.stringify(await everything(a), (k, v) => (['album', 'name', 'albumName'].includes(k) ? undefined : v))
    assert.doesNotMatch(sent, /SECRET/)
    assert.doesNotMatch(sent, new RegExp(os.tmpdir()))
  }
  assert.ok((await music.search({ q: 'secret-folder' })).tracks.length, 'searching by folder name still works, on the server')
})

test('no path reaches a phone from Jellyfin or Audiobookshelf', async (t) => {
  const j = new JellyfinAdapter({ url: 'http://x', apiKey: 'k', userId: 'u', libraryId: LIB })
  for (const file of ['/media/SECRET/a.flac', 'D:\\SECRET\\a.flac']) {
    const row = j._track({ Id: '1', Name: 'x', Path: file, MediaSources: [{ Container: 'flac', Size: 1, Path: file }] })
    assert.doesNotMatch(JSON.stringify(row), /SECRET/)
    assert.equal(row.path, 'track.flac')
  }
  const abs = await fakeAbs(t)
  const a = new AudiobookshelfAdapter({ url: abs.url, apiKey: 'key-1', libraryId: LIB })
  await a.scan()
  const rows = (await a.list({ type: 'tracks', limit: 100 })).items
  assert.ok(rows.length)
  for (const r of rows) assert.equal(r.path, 'track.' + r.suffix)
})

test('every file type is still told apart, by phones up to 1.1.16 and by newer ones', async (t) => {
  const a = new FolderAdapter({ root: musicDir(t), libraryId: LIB })
  await a.scan()
  const rows = (await a.list({ type: 'tracks', limit: 100 })).items
  assert.equal(rows.length, AUDIO_EXT.size)
  for (const r of rows) {
    const real = a.tracks.get(r.id).path
    assert.equal(mimeFor(r.path || r.title), mimeFor(real), `an old phone, ${real}`)
    assert.equal(mimeForTrack(r), mimeFor(real), `a new phone, ${real}`)
    // The suffix decides what a phone cannot play itself and asks converted.
    assert.equal(needsTranscode(r.suffix, 'android'), needsTranscode(path.extname(real).slice(1), 'android'))
  }
  // A new phone and a server that sends the real path, or no path and no suffix at all.
  assert.equal(mimeForTrack({ path: 'A/B/c.flac', title: 'c' }), 'audio/flac')
  assert.equal(mimeForTrack({ suffix: 'ogg', path: 'A/B/c.ogg' }), mimeFor('c.ogg'))
  assert.equal(mimeForTrack({ title: 'c' }), mimeFor('c'))
})

test('a phone gets at most 1000 rows at once, and only known sort names pass', async () => {
  const seen = []
  const adapter = { list: async (p) => { seen.push(p); return {} }, search: async (p) => { seen.push(p); return {} } }
  const media = createMedia({ getAdapter: () => adapter, libraryName: () => '', grants: {}, state: {}, log: () => {} })
  const call = (method, params) => media.methods[method]({ method, params, grant: { scope: 'full' }, reply: (r) => r })
  await call('library.list', { type: 'tracks', limit: 5e9, sort: 'title', cursor: 3 })
  await call('library.list', { type: 'tracks', limit: 200, sort: 'made up' })
  await call('library.search', { q: 'x', limit: 5e9 })
  await call('library.list', { type: 'tracks', limit: -1 })
  assert.deepEqual(seen, [
    { type: 'tracks', cursor: 3, limit: 1000, sort: 'title' },
    { type: 'tracks', limit: 200 },
    { q: 'x', limit: 1000 },
    { type: 'tracks' }
  ])
})
