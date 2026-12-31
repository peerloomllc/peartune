// The folder adapter, with its tag reader.
//
// This is the source a stranger who installs PearTune from an app store actually
// gets, so these tests are about FIRST IMPRESSIONS: does a plain directory of files
// come back as a music library, or as a list of filenames?
//
// The fixtures (test/fixtures/music, made by scripts/make-music-fixtures.sh) are one
// second of silence each and are chosen entirely for their TAGS. Every directory in
// there is a case that has broken a real music scanner.

const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('path')
const fs = require('fs')
const fsp = require('fs/promises')
const os = require('os')

const { FolderAdapter } = require('../host/adapters/folder')
const { libraryId, trackId } = require('../protocol/ids')
const hcrypto = require('hypercore-crypto')

const MUSIC = path.join(__dirname, 'fixtures', 'music')
const LIB = libraryId(hcrypto.randomBytes(32))

async function scanned (root = MUSIC) {
  const a = new FolderAdapter({ root, libraryId: LIB })
  await a.scan()
  return a
}

const byName = (items, name) => items.find(x => x.name === name)

async function drain (stream) {
  const chunks = []
  for await (const c of stream) chunks.push(c)
  return Buffer.concat(chunks)
}

test('a folder of files becomes a LIBRARY: artists, albums, tracks', async () => {
  const a = await scanned()
  const stats = await a.stats()

  assert.equal(stats.tracks, 8)
  assert.equal(stats.albums, 5)
  assert.equal(stats.artists, 5)

  // The old adapter answered 0 albums and 0 artists, always. That is the whole
  // reason this file exists.
  assert.ok(stats.albums > 0 && stats.artists > 0)
})

test('tags are read, not guessed from the filename', async () => {
  const a = await scanned()
  const { items } = await a.list({ type: 'tracks' })
  const dog = items.find(t => t.title === 'Black Dog')

  assert.ok(dog, 'the ID3 title, not "01 Black Dog"')
  assert.equal(dog.artist, 'Led Zeppelin')
  assert.equal(dog.album, 'Led Zeppelin IV')
  assert.equal(dog.track, 1)
  assert.equal(dog.disc, 1)
  assert.equal(dog.year, 1971)
  assert.equal(dog.suffix, 'mp3')
  assert.ok(dog.durationMs > 0, 'a duration the app can show')
  assert.ok(dog.coverId, 'something to hang artwork on')
})

test('Vorbis (FLAC) and MP4 (m4a) tags too, not just ID3', async () => {
  const a = await scanned()
  const { items } = await a.list({ type: 'tracks' })

  const flac = items.find(t => t.title === 'Hey You')
  assert.equal(flac.artist, 'Pink Floyd')
  assert.equal(flac.suffix, 'flac')

  const m4a = items.find(t => t.title === 'Song A')
  assert.equal(m4a.artist, 'Artist A')
  assert.equal(m4a.suffix, 'm4a')
})

// The three inferences that decide whether a folder library looks sane. Each of
// these is a way real libraries break other scanners.

test('ONE album split across CD1/ and CD2/ stays one album', async () => {
  const a = await scanned()
  const { items } = await a.list({ type: 'albums' })

  const wall = byName(items, 'The Wall')
  assert.ok(wall, 'The Wall is one album, not two')
  assert.equal(items.filter(x => x.name === 'The Wall').length, 1)
  assert.equal(wall.songCount, 2)

  const full = await a.get({ id: wall.id, type: 'album' })
  assert.deepEqual(full.tracks.map(t => t.disc), [1, 2], 'in disc order')
})

test('a compilation does NOT splinter into one album per artist', async () => {
  const a = await scanned()
  const { items } = await a.list({ type: 'albums' })

  // Two tracks, two different track artists, one album tag, NO albumartist tag.
  // Grouping by (track artist, album) - the obvious implementation - gives two
  // albums called "Test Hits" with one song each, which is how compilations get
  // mangled.
  const hits = items.filter(x => x.name === 'Test Hits')
  assert.equal(hits.length, 1)
  assert.equal(hits[0].songCount, 2)
  assert.equal(hits[0].artist, 'Various Artists', 'the tags never said, and the performers differ')
})

test('an untagged file still shows up, under its directory', async () => {
  const a = await scanned()
  const { items } = await a.list({ type: 'albums' })

  const untagged = byName(items, 'Untagged')
  assert.ok(untagged, 'the directory is the album when nothing else is')
  assert.equal(untagged.artist, 'Unknown Artist')

  const full = await a.get({ id: untagged.id, type: 'album' })
  assert.equal(full.tracks[0].title, 'mystery recording', 'the filename is the title of last resort')
})

test('an artist page is that artist\'s albums', async () => {
  const a = await scanned()
  const { items } = await a.list({ type: 'artists' })

  const zep = byName(items, 'Led Zeppelin')
  assert.equal(zep.albumCount, 1)
  assert.ok(zep.coverId, 'an artist tile has a picture: their first album')

  const full = await a.get({ id: zep.id, type: 'artist' })
  assert.equal(full.albums.length, 1)
  assert.equal(full.albums[0].name, 'Led Zeppelin IV')
})

test('search finds artists, albums and tracks - and still searches the PATH', async () => {
  const a = await scanned()

  const hey = await a.search({ q: 'hey' })
  assert.equal(hey.tracks[0].title, 'Hey You')

  const floyd = await a.search({ q: 'floyd' })
  assert.equal(floyd.artists[0].name, 'Pink Floyd')
  assert.ok(floyd.albums.some(x => x.name === 'The Wall'), 'an album by a matching artist')

  // The path stays searchable. It is the only thing an untagged library has, and
  // dropping it the day we learned to read tags would make search WORSE for the
  // people this adapter exists for.
  const byPath = await a.search({ q: 'mystery' })
  assert.equal(byPath.tracks.length, 1)

  assert.deepEqual(await a.search({ q: '' }), { artists: [], albums: [], tracks: [] })
})

test('artwork: embedded art, and a cover.jpg beside the music', async () => {
  const a = await scanned()
  const { items } = await a.list({ type: 'albums' })

  const zep = byName(items, 'Led Zeppelin IV')
  const embedded = await drain(await a.art({ coverId: zep.coverId }))
  assert.ok(embedded.length > 0)
  assert.equal(embedded.subarray(0, 3).toString('hex'), 'ffd8ff', 'a JPEG, pulled out of the ID3 tag')

  // An image FILE next to the music wins over an embedded one: it is usually the
  // better scan, and reading it costs one open() instead of parsing a whole FLAC.
  const messiah = byName(items, 'Messiah')
  const external = await drain(await a.art({ coverId: messiah.coverId }))
  const onDisk = await fsp.readFile(path.join(MUSIC, 'Handel', 'Messiah', 'cover.jpg'))
  assert.deepEqual(external, onDisk, 'byte for byte the cover.jpg on disk')

  // No art anywhere is a normal answer, not an error.
  const untagged = byName(items, 'Untagged')
  assert.equal(await a.art({ coverId: untagged.coverId }), null)
  assert.equal(await a.art({ coverId: 'nonsense' }), null)
  assert.equal(await a.art({}), null)
})

test('the art cache remembers a MISS, not just a hit', async () => {
  const a = await scanned()
  const { items } = await a.list({ type: 'albums' })
  const untagged = byName(items, 'Untagged')

  await a.art({ coverId: untagged.coverId })
  // Without a negative cache, an album with no art re-parses its files every time
  // its tile scrolls past. Forever.
  assert.ok(a.artCache.has(untagged.coverId))
  assert.equal(a.artCache.get(untagged.coverId), null)
})

test('a track id is the PATH, so a rescan does not orphan play counts', async () => {
  const a = await scanned()
  const { items } = await a.list({ type: 'tracks' })
  const dog = items.find(t => t.title === 'Black Dog')

  // Derived from the library-relative path, and from nothing else. If it were
  // derived from the tags, fixing a typo in a title would orphan that track's
  // resume position and play count (DECISIONS 2026-07-13).
  assert.equal(dog.id, trackId(LIB, 'folder', path.join('Led Zeppelin', 'IV', '01 Black Dog.mp3')))

  const again = await scanned()
  const same = (await again.list({ type: 'tracks' })).items.find(t => t.title === 'Black Dog')
  assert.equal(same.id, dog.id, 'stable across a rescan')
})

test('the phone never learns the host\'s filesystem layout', async () => {
  const a = await scanned()
  const { items } = await a.list({ type: 'tracks' })
  for (const t of items) assert.equal(t.absPath, undefined)

  const one = await a.get({ id: items[0].id })
  assert.equal(one.absPath, undefined)
  assert.ok(one.path, 'the library-RELATIVE path is fine, and useful')
})

test('non-audio files are not tracks', async () => {
  const a = await scanned()
  const { items } = await a.list({ type: 'tracks' })
  assert.ok(!items.some(t => t.title.includes('notes')), 'notes.txt sits in the fixture library')
})

// --- transcoding (spike) ----------------------------------------------------
//
// The one thing a server connector had over a folder: capping a FLAC for cellular.
// If ffmpeg is on the box the folder adapter now does it too. These skip cleanly
// where ffmpeg is not installed, so the gate stays green on a bare CI box.
let HAS_FFMPEG = false
try { require('child_process').execSync('ffmpeg -hide_banner -version', { stdio: 'ignore' }); HAS_FFMPEG = true } catch {}

test('transcode: format+bitrate yields a valid, different stream', { skip: !HAS_FFMPEG && 'ffmpeg not installed' }, async () => {
  const a = await scanned()
  const { items } = await a.list({ type: 'tracks' })
  const flac = items.find(t => t.suffix === 'flac')

  const raw = await drain(await a.stream({ trackId: flac.id }))
  const mp3 = await drain(await a.stream({ trackId: flac.id, format: 'mp3', bitrate: 128 }))

  assert.ok(mp3.length > 0, 'produced audio')
  assert.notEqual(mp3.length, raw.length, 'it is not just the raw file')
  // ID3 tag or an MPEG frame sync (0xFFEx) at the head - i.e. a real MP3.
  const head = mp3.subarray(0, 3).toString('hex')
  assert.ok(head === '494433' || (mp3[0] === 0xff && (mp3[1] & 0xe0) === 0xe0), 'looks like an MP3')
})

test('transcode honours timeOffsetMs - starting mid-track yields a shorter stream', { skip: !HAS_FFMPEG && 'ffmpeg not installed' }, async () => {
  // The fixtures are one second long, so half a second in is a meaningful offset.
  // CBR mp3 makes the comparison sturdy: half the duration is roughly half the
  // bytes, and certainly fewer - if -ss were ignored the two would be identical.
  const a = await scanned()
  const { items } = await a.list({ type: 'tracks' })
  const flac = items.find(t => t.suffix === 'flac')

  const full = await drain(await a.stream({ trackId: flac.id, format: 'mp3', bitrate: 128 }))
  const tail = await drain(await a.stream({ trackId: flac.id, format: 'mp3', bitrate: 128, timeOffsetMs: 500 }))

  assert.ok(tail.length > 0, 'produced audio')
  assert.ok(tail.length < full.length, `offset stream (${tail.length}b) is shorter than the full one (${full.length}b)`)
  const head = tail.subarray(0, 3).toString('hex')
  assert.ok(head === '494433' || (tail[0] === 0xff && (tail[1] & 0xe0) === 0xe0), 'still a real MP3')
})

test('transcode is REQUESTED-only - no format means exact original bytes', async () => {
  const a = await scanned()
  const { items } = await a.list({ type: 'tracks' })
  const t = items[0]
  const raw = await drain(await a.stream({ trackId: t.id }))
  assert.equal(raw.length, t.size, 'a plain stream is byte-for-byte the file')
})

test('transcode requested but ffmpeg ABSENT falls back to raw, never errors', async (t) => {
  // A fresh module instance with a broken ffmpeg path, so hasFfmpeg() resolves false.
  const dir = require('path').join(__dirname, '..', 'host', 'adapters', 'folder.js')
  const tdir = require('path').join(__dirname, '..', 'host', 'transcode.js')
  const resolved = require.resolve(dir)
  const tresolved = require.resolve(tdir)
  const saved = require.cache[resolved]
  const tsaved = require.cache[tresolved]
  delete require.cache[resolved]
  delete require.cache[tresolved]
  const prev = process.env.PEARTUNE_FFMPEG
  process.env.PEARTUNE_FFMPEG = '/nonexistent/ffmpeg'
  t.after(() => {
    delete require.cache[resolved]
    delete require.cache[tresolved]
    if (saved) require.cache[resolved] = saved
    if (tsaved) require.cache[tresolved] = tsaved
    if (prev === undefined) delete process.env.PEARTUNE_FFMPEG; else process.env.PEARTUNE_FFMPEG = prev
  })

  const { FolderAdapter } = require(dir)
  const a = new FolderAdapter({ root: MUSIC, libraryId: LIB })
  await a.scan()
  const track = (await a.list({ type: 'tracks' })).items[0]
  const buf = await drain(await a.stream({ trackId: track.id, format: 'mp3', bitrate: 128 }))
  assert.equal(buf.length, track.size, 'degrades to the raw file rather than failing')
})

test('streaming: whole file, and a range for seeking', async () => {
  const a = await scanned()
  const { items } = await a.list({ type: 'tracks' })
  const t = items[0]

  const whole = await drain(await a.stream({ trackId: t.id }))
  assert.equal(whole.length, t.size)

  const part = await drain(await a.stream({ trackId: t.id, offset: 10, length: 32 }))
  assert.equal(part.length, 32)
  assert.deepEqual(part, whole.subarray(10, 42))

  assert.equal(await a.stream({ trackId: 'nope' }), null)
  assert.equal(await a.stream({ trackId: t.id, offset: t.size }), null, 'past the end')
})

// THE BUG THAT COST A REAL EVENING.
//
// Tim typed the path Navidrome uses on the HOST (/home/umbrel/.../music) into the
// dashboard and got zero tracks. Correctly - that path does not exist inside the
// container - but "0 tracks" is indistinguishable from an empty library, so it looks
// like PearTune is broken rather than like the path is wrong.
test('a folder that does not exist THROWS, and says what the container can see', async (t) => {
  process.env.PEARTUNE_CONTAINER = '1'
  t.after(() => { delete process.env.PEARTUNE_CONTAINER })
  const a = new FolderAdapter({ root: '/definitely/not/mounted', libraryId: LIB })
  await assert.rejects(a.scan(), (e) => {
    assert.match(e.message, /does not exist inside the PearTune container/)
    assert.match(e.message, /MOUNTED/)
    return true
  })
})

test('a FILE where a folder should be is also an error, not an empty library', async (t) => {
  const d = await fsp.mkdtemp(path.join(os.tmpdir(), 'pt-folder-'))
  t.after(() => fsp.rm(d, { recursive: true, force: true }))
  const f = path.join(d, 'music.mp3')
  await fsp.writeFile(f, 'not a folder')

  const a = new FolderAdapter({ root: f, libraryId: LIB })
  await assert.rejects(a.scan(), /is a file, not a folder/)
})

test('an EMPTY folder is not an error - it is an empty folder', async (t) => {
  const d = await fsp.mkdtemp(path.join(os.tmpdir(), 'pt-folder-'))
  t.after(() => fsp.rm(d, { recursive: true, force: true }))

  const a = new FolderAdapter({ root: d, libraryId: LIB })
  assert.equal(await a.scan(), 0)
  assert.deepEqual((await a.list({ type: 'albums' })).items, [])
})

test('a file with unreadable tags is still a track', async (t) => {
  const d = await fsp.mkdtemp(path.join(os.tmpdir(), 'pt-folder-'))
  t.after(() => fsp.rm(d, { recursive: true, force: true }))
  // Random bytes with an audio extension: this is exactly what test/integration
  // writes, and what a truncated download looks like.
  await fsp.writeFile(path.join(d, 'broken.flac'), Buffer.alloc(64, 7))

  const a = new FolderAdapter({ root: d, libraryId: LIB })
  assert.equal(await a.scan(), 1, 'the file exists and plays; losing it would be the tag reader making things worse')

  const { items } = await a.list({ type: 'tracks' })
  assert.equal(items[0].title, 'broken')
})

test('two scans of the same library are identical (ids and all)', async () => {
  const a = await scanned()
  const b = await scanned()
  assert.deepEqual(
    (await a.list({ type: 'albums' })).items,
    (await b.list({ type: 'albums' })).items
  )
})

test('a rescan while one is running is the SAME scan, not a second one', async () => {
  const a = new FolderAdapter({ root: MUSIC, libraryId: LIB })
  const [x, y] = await Promise.all([a.scan(), a.scan()])
  assert.equal(x, y)
  assert.equal((await a.stats()).tracks, 8, 'not doubled')
})

// --- sorting (folder holds the whole library in memory, so it sorts anything) -----

const isSortedBy = (vals, order = 'asc') => {
  const c = (a, b) => String(a ?? '').localeCompare(String(b ?? ''), undefined, { sensitivity: 'base', numeric: true })
  for (let i = 1; i < vals.length; i++) {
    const d = c(vals[i - 1], vals[i])
    if (order === 'asc' ? d > 0 : d < 0) return false
  }
  return true
}

test('stats advertises the FULL sort set (folder can sort every field, both ways)', async () => {
  const { FULL_SORTS } = require('../host/adapters/sort')
  const a = await scanned()
  assert.deepEqual((await a.stats()).sorts, FULL_SORTS)
})

test('tracks sort by title ascending, and desc is the reverse', async () => {
  const a = await scanned()
  const asc = (await a.list({ type: 'tracks', sort: 'title', order: 'asc' })).items.map(t => t.title)
  assert.ok(isSortedBy(asc, 'asc'), 'titles ascending: ' + asc.join(', '))
  const desc = (await a.list({ type: 'tracks', sort: 'title', order: 'desc' })).items.map(t => t.title)
  assert.deepEqual(desc, [...asc].reverse())
})

test('albums sort by name; artists sort by name', async () => {
  const a = await scanned()
  const albums = (await a.list({ type: 'albums', sort: 'name' })).items.map(x => x.name)
  assert.ok(isSortedBy(albums, 'asc'), 'album names ascending: ' + albums.join(', '))
  const artists = (await a.list({ type: 'artists', sort: 'name', order: 'desc' })).items.map(x => x.name)
  assert.ok(isSortedBy(artists, 'desc'), 'artist names descending: ' + artists.join(', '))
})

test('no sort param is the default (shelf) order, unchanged', async () => {
  const a = await scanned()
  const plain = (await a.list({ type: 'tracks' })).items.map(t => t.id)
  const bogus = (await a.list({ type: 'tracks', sort: 'nonsense' })).items.map(t => t.id)
  assert.deepEqual(bogus, plain, 'an unknown sort key falls through to the default order')
})

test('a sorted page is stable across repeated calls (the memo does not corrupt)', async () => {
  const a = await scanned()
  const one = (await a.list({ type: 'tracks', sort: 'year', order: 'desc' })).items.map(t => t.id)
  const two = (await a.list({ type: 'tracks', sort: 'year', order: 'desc' })).items.map(t => t.id)
  assert.deepEqual(one, two)
})

// --- genres: the broadest way in ------------------------------------------

test('genres are indexed from tags: a genre is its albums, genreless tracks are skipped', async () => {
  const a = await scanned()
  const stats = await a.stats()

  // Only Led Zeppelin IV carries a genre tag in the fixtures, so exactly one genre -
  // proof that the 7 tracks WITHOUT a genre tag are not swept into an empty/"null"
  // bucket (the `if (!t.genre) continue` guard).
  assert.equal(stats.genres, 1)

  const { items } = await a.list({ type: 'genres' })
  assert.equal(items.length, 1)
  const rock = byName(items, 'Rock')
  assert.ok(rock, 'the ID3 genre, "Rock"')
  assert.equal(rock.albumCount, 1)
  assert.ok(rock.coverId, "a genre's cover is its first album's, not a grey placeholder")
})

test('a genre drills into its albums; an unknown genre id is a clean null', async () => {
  const a = await scanned()
  const { items } = await a.list({ type: 'genres' })
  const g = await a.get({ id: items[0].id, type: 'genre' })
  assert.equal(g.name, 'Rock')
  assert.deepEqual(g.albums.map(al => al.name), ['Led Zeppelin IV'])
  assert.equal(await a.get({ id: 'no-such-genre', type: 'genre' }), null)
})

test('genres advertise a name sort, reversible', async () => {
  const a = await scanned()
  const { sorts } = await a.stats()
  assert.deepEqual(sorts.genres, { keys: ['name'], reversible: true })
})

// --- recently added (date-added sort) ---------------------------------------

test('albums advertise an "added" sort, and it floats the newest file to the top', async () => {
  // Give every fixture file an old date-added, then bump ONE so its album is newest.
  const files = fs.readdirSync(MUSIC, { recursive: true })
    .filter(f => /\.(flac|mp3|m4a|ogg|opus|wav)$/i.test(f))
    .map(f => path.join(MUSIC, f))
  const old = new Date('2020-01-01T00:00:00Z')
  for (const f of files) fs.utimesSync(f, old, old)
  const bumped = files[0]
  const recent = new Date('2024-06-01T00:00:00Z')
  fs.utimesSync(bumped, recent, recent)

  const a = await scanned()
  const { sorts } = await a.stats()
  assert.ok(sorts.albums.keys.includes('added'), 'the added album sort is advertised')

  const rel = path.relative(MUSIC, bumped)
  const track = (await a.list({ type: 'tracks' })).items.find(t => a.tracks.get(t.id).path === rel)
  assert.ok(track, 'the bumped file is in the library')

  const desc = (await a.list({ type: 'albums', sort: 'added', order: 'desc' })).items
  assert.equal(desc[0].id, track.albumId, 'the album with the newest file sorts first')
  // Same albums, no drops or dupes, whatever the order.
  const all = (await a.list({ type: 'albums' })).items
  assert.equal(desc.length, all.length)
})

test('an album carries its addedAt to the CLIENT, not just to the local sort', async () => {
  // The sort test above passes on order alone, which is how a folder library shipped for months
  // with no date at all in the payload the phone receives: `list` projected id/name/artist/year/
  // songCount/coverId and dropped addedAt. Server-side ordering hid it - a single host asked for
  // sort:'added' and got the right ORDER - but the merged blend sorts client-side from this field,
  // so every folder album ranked as 0 behind any Subsonic/Jellyfin host, and the phone's
  // "recently added" shelf could not tell how old any of them were. Assert the field, not the order.
  const files = fs.readdirSync(MUSIC, { recursive: true })
    .filter(f => /\.(flac|mp3|m4a|ogg|opus|wav)$/i.test(f))
    .map(f => path.join(MUSIC, f))
  const old = new Date('2020-01-01T00:00:00Z')
  for (const f of files) fs.utimesSync(f, old, old)
  const bumped = files[0]
  const recent = new Date('2024-06-01T00:00:00Z')
  fs.utimesSync(bumped, recent, recent)

  const a = await scanned()
  const albums = (await a.list({ type: 'albums' })).items
  assert.ok(albums.length, 'there are albums to check')
  for (const al of albums) {
    assert.equal(typeof al.addedAt, 'number', `${al.name} carries a numeric addedAt`)
    assert.ok(al.addedAt > 0, `${al.name} addedAt is a real timestamp`)
  }

  // And it is the NEWEST file in the album, so a bumped track re-dates its album.
  const rel = path.relative(MUSIC, bumped)
  const track = (await a.list({ type: 'tracks' })).items.find(t => a.tracks.get(t.id).path === rel)
  const bumpedAlbum = albums.find(al => al.id === track.albumId)
  assert.equal(bumpedAlbum.addedAt, recent.getTime(), 'the album is dated by its newest file')

  // TRACKS carry their own date too. The scan read the mtime into the row and the album kept it,
  // but the track record dropped it - so a folder library arrived with dated albums and dateless
  // songs, and the merged Songs view had nothing to order by.
  const tracks = (await a.list({ type: 'tracks' })).items
  for (const t of tracks) assert.equal(typeof t.addedAt, 'number', `${t.title} carries addedAt`)
  assert.equal(track.addedAt, recent.getTime(), 'a track is dated by its own file, not its album')
  const others = tracks.filter(t => t.id !== track.id)
  assert.ok(others.length && others.every(t => t.addedAt === old.getTime()), 'the untouched files keep their own date')
})

// --- damaged files -----------------------------------------------------------

test('an .m4a with stray bytes at its end or its end missing keeps its tags', { skip: !HAS_FFMPEG && 'ffmpeg not installed' }, async (t) => {
  // music-metadata 11.16 throws on both, where earlier versions gave the tags. Without them
  // the song would leave its album after an update.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-damaged-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const whole = path.join(dir, 'whole.m4a')
  require('child_process').execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=440:duration=3', '-metadata', 'title=Song', '-metadata', 'artist=Band',
    '-metadata', 'album=Record', '-c:a', 'aac', '-movflags', '+faststart', whole])
  const bytes = fs.readFileSync(whole)
  fs.writeFileSync(path.join(dir, 'stray.m4a'), Buffer.concat([bytes, Buffer.from('junkjunkjunk')]))
  fs.writeFileSync(path.join(dir, 'cut.m4a'), bytes.subarray(0, bytes.length - 5000))
  fs.writeFileSync(path.join(dir, 'noise.m4a'), Buffer.alloc(4000, 0x5a))

  const a = new FolderAdapter({ root: dir, libraryId: LIB })
  await a.scan()
  const titles = Object.fromEntries([...a.tracks.values()].map(x => [x.path, [x.title, x.album]]))
  for (const f of ['whole.m4a', 'stray.m4a', 'cut.m4a']) assert.deepEqual(titles[f], ['Song', 'Record'], f)
  assert.equal(titles['noise.m4a'][0], 'noise', 'a file with nothing to read keeps its file name')
})
