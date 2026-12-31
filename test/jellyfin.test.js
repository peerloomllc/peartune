// Jellyfin / Emby adapter: auth headers, id mapping, labelling.
//
// No network. The load-bearing thing to pin is the AUTH SHIM: one adapter serves both
// Jellyfin and Emby by sending both header flavors, and if that drifts an Emby box
// silently 401s on every call. Also the id mapping (drift orphans listening state) and
// the ProductName-driven label.

const test = require('node:test')
const assert = require('node:assert/strict')
const hcrypto = require('hypercore-crypto')

const { JellyfinAdapter } = require('../host/adapters/jellyfin')
const { libraryId, trackId } = require('../protocol/ids')

const lib = libraryId(hcrypto.keyPair().publicKey)
const make = (opts = {}) => new JellyfinAdapter({
  url: 'http://localhost:8096/',
  username: 'tim',
  password: 'hunter2',
  libraryId: lib,
  ...opts
})

// --- the Emby shim: BOTH auth flavors on every request ----------------------

test('unauthenticated: sends the identity in BOTH Authorization and X-Emby-Authorization', () => {
  const a = make()
  const h = a._authHeaders()

  // Jellyfin reads this.
  assert.ok(h.authorization.startsWith('MediaBrowser '), 'Jellyfin Authorization header')
  assert.ok(h.authorization.includes('Client="PearTune"'))
  assert.ok(h.authorization.includes('DeviceId="' + a.deviceId + '"'))

  // Emby reads this.
  assert.ok(h['x-emby-authorization'].startsWith('MediaBrowser '), 'Emby X-Emby-Authorization header')
  assert.ok(h['x-emby-authorization'].includes('Client="PearTune"'))

  // No token yet: neither carries one.
  assert.ok(!h.authorization.includes('Token='), 'no token before login')
  assert.equal(h['x-emby-token'], undefined, 'no X-Emby-Token before login')
})

test('authenticated: token rides in Authorization (Jellyfin) AND X-Emby-Token (Emby)', () => {
  const a = make()
  a.token = 'TOKEN123' // what _auth() sets after AuthenticateByName

  const h = a._authHeaders()
  // Jellyfin: token embedded in the Authorization header.
  assert.ok(h.authorization.includes('Token="TOKEN123"'), 'Jellyfin token in Authorization')
  // Emby: token in its own header.
  assert.equal(h['x-emby-token'], 'TOKEN123', 'Emby token in X-Emby-Token')
  // Emby's X-Emby-Authorization stays identity-only (Emby does NOT read a token there).
  assert.ok(!h['x-emby-authorization'].includes('Token='), 'X-Emby-Authorization is identity only')
})

test('the deviceId is stable (derived from the library, not random)', () => {
  assert.equal(make().deviceId, make().deviceId, 'two adapters on one library share a deviceId')
  assert.ok(make().deviceId.startsWith('peartune-'))
})

// --- labelling: the server names itself -------------------------------------

test('_nameFromInfo: Jellyfin advertises ProductName, Emby does not (so no-ProductName = Emby)', () => {
  const a = make()
  // Jellyfin's /System/Info/Public.
  assert.equal(a._nameFromInfo({ ProductName: 'Jellyfin Server', Version: '10.11' }), 'Jellyfin Server')
  // Emby's - measured on a real 4.9 box: ServerName + Version, NO ProductName.
  assert.equal(a._nameFromInfo({ ServerName: 'a30c7575530d', Version: '4.9.5.0' }), 'Emby')
  // Unreachable: null, and stats() then falls back to the kind's primary label.
  assert.equal(a._nameFromInfo(null), null)
})

test('sourceName is the server\'s OWN name, with a Jellyfin fallback when unknown', async () => {
  const unknown = make()
  assert.equal((await unknown.stats()).sourceName, 'Jellyfin', 'fallback when we have not scanned')

  const emby = make()
  emby._serverName = 'Emby'
  assert.equal((await emby.stats()).sourceName, 'Emby')
})

// --- id mapping -------------------------------------------------------------

test('track ids match protocol/ids.js and are SOURCE-SCOPED to jellyfin', () => {
  const a = make()
  const t = a._track({ Id: 'item-42', Name: 'Payback', MediaSources: [{ Size: 100, Container: 'flac' }] })

  assert.equal(t.id, trackId(lib, 'jellyfin', 'item-42'))
  // A different family than a Subsonic or folder track for the same key.
  assert.notEqual(t.id, trackId(lib, 'subsonic', 'item-42'))
  // _track remembers the Jellyfin/Emby item id so stream() can map back.
  assert.equal(a.itemIds.get(t.id), 'item-42')
})

test('_track converts RunTimeTicks (100ns) to ms and reads size from MediaSources', () => {
  const a = make()
  const t = a._track({ Id: 'i', Name: 'x', RunTimeTicks: 1800000000, MediaSources: [{ Size: 4096 }] })
  assert.equal(t.durationMs, 180000, '1.8e9 ticks / 10000 = 180000 ms')
  assert.equal(t.size, 4096)
})

test('_track carries the first genre', () => {
  const a = make()
  assert.equal(a._track({ Id: 'i', Genres: ['Jazz', 'Funk'] }).genre, 'Jazz')
  assert.equal(a._track({ Id: 'i', Genres: [] }).genre, null)
  assert.equal(a._track({ Id: 'i' }).genre, null)
})

test('a sparse item normalizes without throwing', () => {
  const a = make()
  const t = a._track({ Id: 'i' })
  assert.equal(t.title, 'Unknown')
  assert.equal(t.size, 0)
  assert.equal(t.durationMs, null)
})

// --- playlists (v2: read the server's own, resolved to our track ids) --------

test('get(playlist) returns the ordered tracks with OUR ids', async () => {
  const a = make()
  a.userId = 'u1'
  a._call = async (path) => {
    if (path === '/Users/u1/Items/pl-1') return { Name: 'Roadtrip' }
    if (path === '/Playlists/pl-1/Items') return { Items: [{ Id: 'i2', Name: 'B' }, { Id: 'i1', Name: 'A' }] }
    return null
  }
  const pl = await a.get({ type: 'playlist', id: 'pl-1' })
  assert.equal(pl.name, 'Roadtrip')
  // Playlist order is the server's; the ids are ours (source-scoped).
  assert.deepEqual(pl.tracks.map(t => t.title), ['B', 'A'])
  assert.deepEqual(pl.tracks.map(t => t.id), [trackId(lib, 'jellyfin', 'i2'), trackId(lib, 'jellyfin', 'i1')])
})

test('get(playlist) is null when neither the playlist nor its items resolve', async () => {
  const a = make()
  a.userId = 'u1'
  a._call = async () => { throw new Error('Jellyfin: 404') }
  assert.equal(await a.get({ type: 'playlist', id: 'gone' }), null)
})

// --- sorting (Jellyfin sorts server-side via SortBy + SortOrder) -----------------

test('stats advertises the full sort set (Jellyfin sorts every field server-side)', async () => {
  const { FULL_SORTS } = require('../host/adapters/sort')
  const a = make()
  a._call = async () => ({})
  assert.deepEqual((await a.stats()).sorts, FULL_SORTS)
})

test('track and album sort map to SortBy/SortOrder; default is unchanged', async () => {
  const a = make()
  a.userId = 'u1'
  let params = null
  a._call = async (path, p) => { params = p; return { Items: [], TotalRecordCount: 0 } }

  await a.list({ type: 'tracks' })
  assert.match(params.SortBy, /^AlbumArtist,Album/, 'default track order is unchanged')
  assert.equal(params.SortOrder, 'Ascending')

  await a.list({ type: 'tracks', sort: 'title', order: 'desc' })
  assert.equal(params.SortBy, 'SortName')
  assert.equal(params.SortOrder, 'Descending')

  await a.list({ type: 'tracks', sort: 'duration' })
  assert.match(params.SortBy, /^Runtime/)

  await a.list({ type: 'albums', sort: 'year' })
  assert.match(params.SortBy, /^ProductionYear/)
})

test('album list requests DateCreated and maps it to addedAt (merged recently-added shelf)', async () => {
  const a = make()
  a.userId = 'u1'
  let fields = null
  a._call = async (path, p) => {
    fields = p.Fields
    return { Items: [
      { Id: 'al-1', Name: 'IV', DateCreated: '2026-07-01T12:00:00.000Z' },
      { Id: 'al-2', Name: 'V' } // no DateCreated -> null
    ] }
  }
  const { items } = await a.list({ type: 'albums' })
  assert.match(fields, /DateCreated/, 'DateCreated must be in Fields or the API omits it')
  assert.equal(items[0].addedAt, Date.parse('2026-07-01T12:00:00.000Z'))
  assert.equal(items[1].addedAt, null)
})

// --- genres ---------------------------------------------------------------

test('list({type:"genres"}) maps MusicGenres', async () => {
  const a = make()
  a.userId = 'u1'
  a._call = async (path) => {
    assert.equal(path, '/MusicGenres')
    return { Items: [{ Id: 'g1', Name: 'Rock', ImageTags: { Primary: 'x' } }, { Id: 'g2', Name: 'Jazz' }] }
  }
  const r = await a.list({ type: 'genres' })
  assert.equal(r.items.length, 2)
  assert.equal(r.items[0].id, 'g1')
  assert.equal(r.items[0].name, 'Rock')
  assert.equal(r.items[0].coverId, 'g1') // has a Primary image
  assert.equal(r.items[1].coverId, null) // none -> placeholder
})

test('get({type:"genre"}) returns the genre albums filtered by GenreIds', async () => {
  const a = make()
  a.userId = 'u1'
  a._call = async (path, params) => {
    if (path === '/MusicGenres') return {} // not used here
    if (path.startsWith('/Users/')) return { Id: 'g1', Name: 'Rock' }
    assert.equal(params.IncludeItemTypes, 'MusicAlbum')
    assert.equal(params.GenreIds, 'g1')
    return { Items: [{ Id: 'al-1', Name: 'IV', ProductionYear: 1971 }] }
  }
  const r = await a.get({ id: 'g1', type: 'genre' })
  assert.equal(r.name, 'Rock')
  assert.equal(r.albums.length, 1)
  assert.equal(r.albums[0].name, 'IV')
})

// --- start-of-song transcodes are LOCAL, not upstream (2026-08-17) ----------
//
// Each /Audio/{id}/universal call spawns a fresh Jellyfin ffmpeg job that runs to
// COMPLETION even after the listener is gone (13 jobs in a minute for 3 tracks,
// observed on the Umbrel). With ffmpeg on the host, stream() must fetch the
// ORIGINAL (static=true) and decode locally - where an abandoned reader kills the
// transcode - and must not touch /universal at all.

const fsj = require('fs')
const pathj = require('path')
let HAS_FFMPEG = false
try { require('child_process').execSync('ffmpeg -hide_banner -version', { stdio: 'ignore' }); HAS_FFMPEG = true } catch {}

test('a transcode from second 0 fetches the ORIGINAL and decodes locally', { skip: !HAS_FFMPEG && 'ffmpeg not installed' }, async (t) => {
  const dir = pathj.join(__dirname, 'fixtures', 'music', 'Led Zeppelin', 'IV')
  const file = pathj.join(dir, fsj.readdirSync(dir).find(n => /\.(flac|mp3|m4a|ogg)$/.test(n)))

  const urls = []
  const realFetch = global.fetch
  t.after(() => { global.fetch = realFetch })
  global.fetch = async (url) => {
    urls.push(String(url))
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      body: require('stream').Readable.toWeb(fsj.createReadStream(file))
    }
  }

  const a = make()
  a.token = 'T'
  a.userId = 'u'
  a._auth = async () => {}
  a._itemId = async () => 'item1'

  const out = await a.stream({ trackId: 'whatever', format: 'mp3', bitrate: 128 })
  assert.ok(out, 'a stream came back')
  const chunks = []
  for await (const c of out) chunks.push(c)
  const buf = Buffer.concat(chunks)
  assert.ok(buf.length > 1000, `local ffmpeg produced audio (${buf.length} bytes)`)

  assert.equal(urls.length, 1, 'exactly one upstream fetch')
  assert.ok(urls[0].includes('/Audio/item1/stream'), 'it was the ORIGINAL-bytes endpoint')
  assert.ok(urls[0].includes('static=true'), 'with static=true (no upstream transcode)')
  assert.ok(!urls.some(u => u.includes('/universal')), 'and /universal was never called')
})

test('get() answers null when a stale id 400s/404s upstream, and still throws on real errors', async (t) => {
  const realFetch = global.fetch
  t.after(() => { global.fetch = realFetch })

  const a2 = make()
  a2.token = 'T'
  a2.userId = 'u'
  a2._auth = async () => {}

  // The companion /Items query 400s on a stale filter id - the case the primary
  // fetch's own null-guard does not cover. Must come back null, not a throw.
  global.fetch = async (url) => String(url).includes('/Users/')
    ? { ok: true, status: 200, json: async () => ({ Id: 'x', Name: 'X', Type: 'MusicAlbum' }) }
    : { ok: false, status: 400, json: async () => ({}) }
  assert.equal(await a2.get({ id: 'stale', type: 'album' }), null, 'HTTP 400 on the companion query -> null')

  global.fetch = async () => ({ ok: false, status: 500, json: async () => ({}) })
  await assert.rejects(() => a2.get({ id: 'x', type: 'album' }), /HTTP 500/, 'a real failure still throws')
})

// --- suffix ----------------------------------------------------------------
//
// The quality policy's unplayable list keys on the FILE SUFFIX (worklet/quality.js): a .wma
// must transcode whatever the setting says. This adapter reported Jellyfin's CONTAINER name
// instead - `asf` for a WMA - so a Jellyfin .wma was direct-played as raw ASF and sat silent
// while the same file through a Folder source played (Tim, 2026-08-29).

test('suffix is the file EXTENSION when Jellyfin gives a path, not the container name', () => {
  const a = make()
  const t = a._track({ Id: 'w', Name: 'Payback', Path: '/music/AC-DC/Payback.wma', MediaSources: [{ Size: 1, Container: 'asf', Path: '/music/AC-DC/Payback.wma' }] })
  assert.equal(t.suffix, 'wma')
  assert.equal(t.path, 'track.wma', 'phones up to 1.1.16 read the type from the end of the path')
})

test('a Windows path still yields the extension', () => {
  const a = make()
  const t = a._track({ Id: 'w', Name: 'x', MediaSources: [{ Container: 'asf', Path: 'C:\\Music\\x.WMA' }] })
  assert.equal(t.suffix, 'wma')
})

test('with no path at all the container is still the fallback', () => {
  const a = make()
  assert.equal(a._track({ Id: 'c', Name: 'x', MediaSources: [{ Container: 'flac' }] }).suffix, 'flac')
  assert.equal(a._track({ Id: 'n', Name: 'x' }).suffix, null)
  assert.equal(a._track({ Id: 'd', Name: 'x', Path: '/music/no-extension' }).suffix, null, 'a dotless name is not an extension')
})

