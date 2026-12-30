// End-to-end over a HyperDHT testnet: a real host, a real client, real
// connections, no mocks.
//
// The revoke-mid-stream test is the reason this project exists. Everything else
// here is table stakes for a music player; that one is the thing holesail cannot
// do and the thing we would be embarrassed to get wrong.

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const fsp = require('fs/promises')
const os = require('os')
const path = require('path')
const createTestnet = require('hyperdht/testnet')
const HyperDHT = require('hyperdht')
const Protomux = require('protomux')
const hcrypto = require('hypercore-crypto')
const b4a = require('b4a')
const z32 = require('z32')

const { PearTuneHost } = require('../host/server')
const { PearTuneClient } = require('../client')
const { parseLink, encodeLink } = require('../protocol/link')
const { libraryId } = require('../protocol/ids')
const { PAIR_PROTOCOL, SCOPE } = require('../protocol/constants')
const framing = require('../protocol/framing')
const merge = require('../worklet/merge')

const QUIET = () => {}

// A recognisable "track": big enough to span many 64 KiB frames, so a revoke
// mid-stream lands in the middle of a real transfer rather than after it.
const TRACK_BYTES = 3 * 1024 * 1024

async function scaffold (t) {
  const testnet = await createTestnet(3)
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'peartune-'))
  const musicDir = path.join(dir, 'music')
  await fsp.mkdir(musicDir, { recursive: true })

  const track = b4a.alloc(TRACK_BYTES)
  for (let i = 0; i < track.length; i++) track[i] = i % 251 // non-repeating-ish
  await fsp.writeFile(path.join(musicDir, 'test-track.flac'), track)

  const host = new PearTuneHost({
    dataDir: path.join(dir, 'host-data'),
    musicDir,
    libraryName: 'Test Library',
    bootstrap: testnet.bootstrap,
    log: QUIET
  })
  await host.ready()

  t.after(async () => {
    await host.close()
    await testnet.destroy()
    await fsp.rm(dir, { recursive: true, force: true })
  })

  return { testnet, host, track, dir }
}

function newClient (testnet) {
  return new PearTuneClient({
    keyPair: hcrypto.keyPair(),
    bootstrap: testnet.bootstrap,
    log: QUIET
  })
}

async function pairAndConnect (testnet, host) {
  const client = newClient(testnet)
  const link = host.startPairing()
  const paired = await client.pair(link, { label: 'test-phone', platform: 'android' })
  await client.connect({ hostKey: paired.hostKey, libraryId: paired.libraryId })
  return { client, paired }
}

test('pair by QR link, then reach the library', async (t) => {
  const { testnet, host, track } = await scaffold(t)

  const { client, paired } = await pairAndConnect(testnet, host)
  t.after(() => client.close())

  assert.equal(paired.libraryId, host.libraryId)
  assert.equal(paired.libraryName, 'Test Library')

  const pong = await client.ping()
  assert.equal(pong.protocol, 1)
  assert.equal(pong.libraryId, host.libraryId)
  // The capability the phone's seek gate reads: hosts that cannot honour a
  // timeOffsetMs must not be sent one, or the clock jumps while the audio restarts
  // (found on a real Pixel against a pre-timeOffset host, 2026-08-16).
  // True wherever ffmpeg exists (the shipped image bundles it); a box without it
  // must answer FALSE - inviting ?t= requests it would serve from second 0 is the
  // clock-lies-audio-restarts bug the caps gate exists to prevent.
  let ffmpegHere = false
  try { require('child_process').execSync('ffmpeg -hide_banner -version', { stdio: 'ignore' }); ffmpegHere = true } catch {}
  assert.equal(pong.caps.timeOffset, ffmpegHere)
  // A folder source labels audiobooks (proposal 2026-09-13), and says so.
  assert.equal(pong.caps.books, 1)

  const stats = await client.stats()
  assert.equal(stats.source, 'folder')
  assert.equal(stats.tracks, 1)

  const { items } = await client.list({ type: 'tracks' })
  assert.equal(items.length, 1)
  assert.equal(items[0].size, track.length)

  // The grant exists, and it is keyed to the phone's REAL public key.
  const devices = await host.listDevices()
  assert.equal(devices.length, 1)
  assert.equal(devices[0].deviceKey, z32.encode(client.keyPair.publicKey))
  assert.equal(devices[0].label, 'test-phone')
  assert.equal(devices[0].revokedAt, null)
})

// --- favorites (host-as-hub, milestone 3) -----------------------------------

test('favorites: set track/album, list back grouped, toggle off - over the real connection', async (t) => {
  const { testnet, host } = await scaffold(t)
  const { client } = await pairAndConnect(testnet, host)
  t.after(() => client.close())

  const { items } = await client.list({ type: 'tracks' })
  const id = items[0].id

  assert.deepEqual(await client.favList(), { track: [], album: [], artist: [] })

  // A track (default kind) and an album, to prove the kinds are independent.
  const r = await client.favSet({ id, on: true })
  assert.equal(r.ok, true)
  assert.equal(r.kind, 'track')
  await client.favSet({ kind: 'album', id: 'album-99', on: true })

  assert.deepEqual(await client.favList(), { track: [id], album: ['album-99'], artist: [] })

  await client.favSet({ id, on: false })
  assert.deepEqual(await client.favList(), { track: [], album: ['album-99'], artist: [] })
})

test('favorites are the DEVICE\'s: a second unclaimed device does not see them', async (t) => {
  const { testnet, host } = await scaffold(t)
  const a = await pairAndConnect(testnet, host)
  const b = await pairAndConnect(testnet, host)
  t.after(() => a.client.close())
  t.after(() => b.client.close())

  const { items } = await a.client.list({ type: 'tracks' })
  await a.client.favSet({ id: items[0].id, on: true })

  // B is a different device with no person assigned, so it is a different owner and
  // sees nothing of A's. The owner came from A's Noise-authenticated connection - B
  // could not have set it as A even if it tried (there is no owner param to send).
  assert.deepEqual((await b.client.favList()).track, [], 'per-owner isolation over the wire')
})

// --- playlists (host-as-hub, milestone 3, phase 4) --------------------------

test('playlists: create, add, reorder/remove, rename, delete - over the real connection', async (t) => {
  const { testnet, host } = await scaffold(t)
  const { client } = await pairAndConnect(testnet, host)
  t.after(() => client.close())

  assert.deepEqual((await client.playlistList()).items, [], 'no playlists yet')

  const pl = await client.playlistCreate({ name: 'Roadtrip' })
  assert.ok(pl.id, 'the host mints the id')
  assert.equal(pl.name, 'Roadtrip')

  // Append, skipping duplicates: 't2' is already in the list, so only 't3' lands.
  await client.playlistAdd({ id: pl.id, trackIds: ['t1', 't2'] })
  const add2 = await client.playlistAdd({ id: pl.id, trackIds: ['t2', 't3'] })
  assert.equal(add2.count, 3)
  assert.equal(add2.added, 1, 'only the new track counts as added')
  assert.deepEqual((await client.playlistGet({ id: pl.id })).trackIds, ['t1', 't2', 't3'])

  // The list view carries a count and the name.
  assert.deepEqual((await client.playlistList()).items.map(p => [p.name, p.count]), [['Roadtrip', 3]])

  // Reorder + remove is one setTracks call (the app sends the new order).
  await client.playlistSetTracks({ id: pl.id, trackIds: ['t3', 't1'] })
  assert.deepEqual((await client.playlistGet({ id: pl.id })).trackIds, ['t3', 't1'])

  const rn = await client.playlistRename({ id: pl.id, name: 'Summer' })
  assert.equal(rn.name, 'Summer')

  await client.playlistDelete({ id: pl.id })
  assert.deepEqual((await client.playlistList()).items, [], 'gone after delete')
})

test('a playlist is the DEVICE\'s: a second unclaimed device cannot see or touch it', async (t) => {
  const { testnet, host } = await scaffold(t)
  const a = await pairAndConnect(testnet, host)
  const b = await pairAndConnect(testnet, host)
  t.after(() => a.client.close())
  t.after(() => b.client.close())

  const pl = await a.client.playlistCreate({ name: 'private' })

  // B is a different owner: it sees none of A's playlists...
  assert.deepEqual((await b.client.playlistList()).items, [], 'per-owner isolation over the wire')
  // ...and cannot reach A's even knowing its id - the host keys by the connection's owner.
  await assert.rejects(() => b.client.playlistGet({ id: pl.id }), /no such playlist/)
  await assert.rejects(() => b.client.playlistRename({ id: pl.id, name: 'hijack' }), /no such playlist/)
  // A's playlist is untouched.
  assert.equal((await a.client.playlistList()).items[0].name, 'private')
})

// --- session handoff: instant presence (proposal 2026-07-17, follow-up #1) ---

// Pair two devices, assign BOTH to one person (so they share a session owner), then connect.
// Assignment must precede connect: the grant - and the owner derived from it - is captured at
// connect time, so a device assigned after connecting would still own state as itself.
async function twoDevicesOnePerson (testnet, host, name = 'Tim') {
  const aClient = newClient(testnet)
  const bClient = newClient(testnet)
  const linkA = host.startPairing()
  const pairedA = await aClient.pair(linkA, { label: 'Phone', platform: 'android' })
  const linkB = host.startPairing()
  const pairedB = await bClient.pair(linkB, { label: 'Tablet', platform: 'android' })

  const person = await host.grants.addPerson(name)
  await host.grants.assign(z32.encode(aClient.keyPair.publicKey), person.id)
  await host.grants.assign(z32.encode(bClient.keyPair.publicKey), person.id)

  await aClient.connect({ hostKey: pairedA.hostKey, libraryId: pairedA.libraryId })
  await bClient.connect({ hostKey: pairedB.hostKey, libraryId: pairedB.libraryId })
  // Shaped like pairAndConnect ({ client, ... }) so the tests read a.client / b.client.
  return { a: { client: aClient }, b: { client: bClient } }
}

// Poll until `fn()` is truthy or the deadline passes. device.leave replies BEFORE the host
// finishes revoking + cutting the connection, so tests wait for the durable effect to land.
async function until (fn, ms = 3000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    if (await fn()) return true
    await new Promise((r) => setTimeout(r, 25))
  }
  return false
}

// Resolve when `client` receives a push of `kind`, preserving any handler already set.
function oncePush (client, kind, ms = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no push: ' + kind)), ms)
    if (timer.unref) timer.unref()
    const prev = client.onPush
    client.onPush = (m) => {
      if (prev) { try { prev(m) } catch {} }
      if (m && m.kind === kind) { clearTimeout(timer); resolve(m) }
    }
  })
}

test('HANDOFF: claiming the session pushes "superseded" to the device that held it (instant presence)', async (t) => {
  const { testnet, host } = await scaffold(t)
  const { a, b } = await twoDevicesOnePerson(testnet, host)
  t.after(() => a.client.close())
  t.after(() => b.client.close())

  // A becomes the active player and mirrors a queue + its exact spot.
  const c0 = await a.client.sessionGet()
  const claimedA = await a.client.sessionClaim({ generation: c0?.generation || 0 })
  assert.equal(claimedA.ok, true)
  await a.client.sessionSet({ queue: [{ trackId: 't1' }, { trackId: 't2' }], index: 1, positionMs: 42000, playing: true })

  // B reads the session (same owner, so it SEES A's) and "Play here".
  const seen = await b.client.sessionGet()
  assert.equal(seen.isActiveHere, false)
  assert.equal(seen.activeDeviceName, 'Phone')
  assert.equal(seen.playing, true)           // the card would read "Playing on Phone"
  assert.equal(seen.queue.length, 2)

  // The claim must push "superseded" to A. Arm the listener BEFORE claiming so we cannot miss it.
  const pushed = oncePush(a.client, 'session-superseded')
  const claimedB = await b.client.sessionClaim({ generation: seen.generation })
  assert.equal(claimedB.ok, true)
  assert.equal(claimedB.session.positionMs, 42000, 'B adopts the exact spot from the claim reply')
  assert.equal(claimedB.session.index, 1)

  const evt = await pushed
  assert.equal(evt.data.generation, claimedB.session.generation, 'the push carries the winning generation')

  // The push is the fast path; the lazy backstop still holds - A, now superseded, is refused if
  // it writes (ok:false, which is how it would have learned lazily without the push).
  const rejected = await a.client.sessionSet({ queue: [{ trackId: 'x' }], index: 0 })
  assert.equal(rejected.ok, false, 'a superseded device cannot overwrite the session')
  const after = await b.client.sessionGet()
  assert.equal(after.isActiveHere, true, 'B holds the token')
})

// A favorite made on one of a person's devices reaches the OTHERS while they are connected, with
// no reload. Before this, no push existed for user state at all, so a phone sitting connected
// showed the old hearts and the old Favorites list until the app was reopened (Tim, 2026-07-30;
// proposal 2026-07-30-favorites-live-update).
test('FAVORITES: favoriting on one device pushes to the person\'s OTHER devices, not back to itself', async (t) => {
  const { testnet, host } = await scaffold(t)
  const { a, b } = await twoDevicesOnePerson(testnet, host)
  t.after(() => a.client.close())
  t.after(() => b.client.close())

  const { items } = await a.client.list({ type: 'tracks' })
  const id = items[0].id

  // B must hear about it. A must NOT - it already knows, and a push would fight its own
  // optimistic render. Arm both BEFORE the write so neither can be missed.
  const heard = oncePush(b.client, 'favorites:changed')
  let aHeard = false
  a.client.onPush = (m) => { if (m?.kind === 'favorites:changed') aHeard = true }

  await a.client.favSet({ kind: 'track', id, on: true })

  const evt = await heard
  assert.equal(evt.data.kind, 'track')
  assert.equal(evt.data.id, id)
  assert.equal(evt.data.on, true)
  assert.ok(evt.data.libraryId, 'the payload says WHICH library changed, for the merged blend')

  // ...and the push is not a substitute for the truth: B reading live now sees it.
  assert.deepEqual((await b.client.favList()).track, [id])

  await new Promise((r) => setTimeout(r, 300))
  assert.equal(aHeard, false, 'the device that made the change is not told about it')
})

// Playlists had the identical gap favorites did: one created or edited on a person's device did
// not reach their others until something made the app ask again, and nothing does while it sits
// connected. All five mutations push.
test('PLAYLISTS: every mutation pushes to the person\'s OTHER devices, never back to itself', async (t) => {
  const { testnet, host } = await scaffold(t)
  const { a, b } = await twoDevicesOnePerson(testnet, host)
  t.after(() => a.client.close())
  t.after(() => b.client.close())

  let aHeard = 0
  a.client.onPush = (m) => { if (m?.kind === 'playlists:changed') aHeard++ }

  // CREATE
  let heard = oncePush(b.client, 'playlists:changed')
  const pl = await a.client.playlistCreate({ name: 'Road trip' })
  let evt = await heard
  assert.equal(evt.data.reason, 'created')
  assert.equal(evt.data.id, pl.id)
  assert.ok(evt.data.libraryId, 'the payload says which library, for the merged blend')

  // ADD TRACKS
  heard = oncePush(b.client, 'playlists:changed')
  await a.client.playlistAdd({ id: pl.id, trackIds: ['t1', 't2'] })
  assert.equal((await heard).data.reason, 'tracks-added')

  // REORDER / SET
  heard = oncePush(b.client, 'playlists:changed')
  await a.client.playlistSetTracks({ id: pl.id, trackIds: ['t2', 't1'] })
  assert.equal((await heard).data.reason, 'tracks-set')

  // RENAME
  heard = oncePush(b.client, 'playlists:changed')
  await a.client.playlistRename({ id: pl.id, name: 'Long drive' })
  assert.equal((await heard).data.reason, 'renamed')

  // DELETE
  heard = oncePush(b.client, 'playlists:changed')
  await a.client.playlistDelete({ id: pl.id })
  evt = await heard
  assert.equal(evt.data.reason, 'deleted')
  assert.deepEqual((await b.client.playlistList()).items, [], 'and B reading live agrees')

  await new Promise((r) => setTimeout(r, 300))
  assert.equal(aHeard, 0, 'the device making the changes is never told about its own')
})

test('FAVORITES: UNfavoriting pushes too, so the other device clears its heart', async (t) => {
  const { testnet, host } = await scaffold(t)
  const { a, b } = await twoDevicesOnePerson(testnet, host)
  t.after(() => a.client.close())
  t.after(() => b.client.close())

  const { items } = await a.client.list({ type: 'tracks' })
  const id = items[0].id

  // Wait for the ADD's push to land before arming for the REMOVE. favSet resolves on the host's
  // reply, but the push to B travels on B's own connection and can arrive after - so arming
  // straight after the write catches the previous event and the assertion reads the wrong one.
  const added = oncePush(b.client, 'favorites:changed')
  await a.client.favSet({ kind: 'track', id, on: true })
  await added

  const heard = oncePush(b.client, 'favorites:changed')
  await a.client.favSet({ kind: 'track', id, on: false })
  const evt = await heard
  assert.equal(evt.data.on, false, 'a removal is as much news as an addition')
  assert.deepEqual((await b.client.favList()).track, [])
})

// "Continue listening" belongs to the ASKING device, and is dated by when that device LISTENED,
// not by when the write landed here. Both halves of a bug measured on hardware 2026-07-30: a
// phone back from offline drained its outbox, the host dated those writes from the moment they
// arrived, and the card on the phone that was actually playing flipped to the other phone's
// track. Proposal 2026-07-30-one-device-plays.
test('CONTINUE LISTENING: a device asks and gets ITS OWN last track, not the other phone\'s', async (t) => {
  const { testnet, host } = await scaffold(t)
  const { a, b } = await twoDevicesOnePerson(testnet, host)
  t.after(() => a.client.close())
  t.after(() => b.client.close())

  // Resume rows are keyed by id and never dereferenced by the host, so opaque ids keep this
  // about the ordering rule rather than about the scaffold's one-track library.
  // A listened a minute ago. B listened just now.
  await a.client.resumeSet({ trackId: 'trackA', positionMs: 30_000, playedAt: Date.now() - 60_000 })
  await b.client.resumeSet({ trackId: 'trackB', positionMs: 60_000, playedAt: Date.now() })

  assert.equal((await a.client.resumeLatest()).trackId, 'trackA', "A's card is A's track")
  assert.equal((await b.client.resumeLatest()).trackId, 'trackB', "B's card is B's track")
})

test('an Audiobookshelf books source over the wire: added beside the music, narrowing limits music only, removable', async (t) => {
  const { fakeAbs } = require('./fixtures/audiobookshelf/fake-server')
  const abs = await fakeAbs(t)
  const { testnet, host } = await scaffold(t)
  const { a, b } = await twoDevicesOnePerson(testnet, host)
  t.after(() => a.client.close())
  t.after(() => b.client.close())

  await assert.rejects(host.setBooks({ url: abs.url, apiKey: 'wrong' }), /refused/)
  assert.equal(host.sources.books(), null, 'a refused key saves nothing')

  const added = await host.setBooks({ url: abs.url, apiKey: 'key-1' })
  assert.equal(added.books, 2)
  assert.equal((await host.booksStatus()).hasApiKey, true)
  assert.equal('apiKey' in (await host.booksStatus()), false, 'the dashboard never gets the key')

  const books = await a.client.list({ type: 'albums', kind: 'book', limit: 100 })
  assert.deepEqual(books.items.map(x => x.name).sort(), ['The Book in Parts', 'The Short Book'])
  const music = await a.client.list({ type: 'tracks', kind: 'music', limit: 100 })
  assert.equal(music.items.length, 1, 'the music is still the one test track')
  assert.equal((await a.client.ping()).caps.books, 1)

  // Narrow the person to a folder with no music in it: no music, every book.
  const person = (await host.grants.listPersons())[0]
  await host.setPersonPaths(person.id, [{ root: host.musicAdapter.roots[0], rel: 'nothing-here' }])
  await until(async () => (await b.client.list({ type: 'tracks', kind: 'music', limit: 100 })).items.length === 0)
  assert.equal((await b.client.list({ type: 'albums', kind: 'book', limit: 100 })).items.length, 2)

  await host.removeBooks()
  assert.equal(host.sources.books(), null)
  assert.equal((await a.client.list({ type: 'albums', kind: 'book', limit: 100 })).items.length, 0)
})

test('bookmarks over the wire: one person\'s devices share them', async (t) => {
  const { testnet, host } = await scaffold(t)
  const { a, b } = await twoDevicesOnePerson(testnet, host)
  t.after(() => a.client.close())
  t.after(() => b.client.close())

  const { items } = await a.client.list({ type: 'tracks' })
  const trackId = items[0].id
  const added = await a.client.bookmarkAdd({ id: 'bm1', trackId, positionMs: 42_000, note: 'the good bit' })
  assert.equal(added.positionMs, 42_000)

  const seen = await b.client.bookmarkList({ trackIds: [trackId] })
  assert.deepEqual(seen.map(x => [x.id, x.positionMs, x.note]), [['bm1', 42_000, 'the good bit']])

  await b.client.bookmarkRemove({ trackId, id: 'bm1' })
  assert.deepEqual(await a.client.bookmarkList({ trackIds: [trackId] }), [])
})

test('resume.list returns the person\'s rows with their tracks, filtered by kind, hidden ids dropped', async (t) => {
  const { testnet, host } = await scaffold(t)
  const { a, b } = await twoDevicesOnePerson(testnet, host)
  t.after(() => a.client.close())
  t.after(() => b.client.close())

  const { items } = await a.client.list({ type: 'tracks' })
  const real = items[0]
  await a.client.resumeSet({ trackId: real.id, positionMs: 30_000, durationMs: 60_000, playedAt: Date.now() })
  await a.client.resumeSet({ trackId: 'gone', positionMs: 10_000, playedAt: Date.now() - 1000 })

  const rows = await b.client.resumeList()
  assert.equal(rows.length, 1, 'a row whose track no longer exists is dropped')
  assert.equal(rows[0].trackId, real.id)
  assert.equal(rows[0].positionMs, 30_000)
  assert.equal(rows[0].track.id, real.id)
  assert.equal((await b.client.resumeList({ kind: 'music' })).length, 1)
  assert.equal((await b.client.resumeList({ kind: 'book' })).length, 0, 'the scaffold track is music')
})

test('CONTINUE LISTENING: a late outbox flush cannot jump in front of the device playing now', async (t) => {
  const { testnet, host } = await scaffold(t)
  const { a, b } = await twoDevicesOnePerson(testnet, host)
  t.after(() => a.client.close())
  t.after(() => b.client.close())

  // A is playing now and writes straight through.
  await a.client.resumeSet({ trackId: 'nowPlaying', positionMs: 30_000, playedAt: Date.now() })
  // B was offline for hours and only now drains its outbox - the write is LATE, the listening
  // was OLD. This is the exact shape that used to hijack the card.
  await b.client.resumeSet({ trackId: 'staleFlush', positionMs: 60_000, playedAt: Date.now() - 6 * 3600_000 })

  // A asks: its own track, obviously. The interesting assertion is the person-wide fallback a
  // device with no listening of its own gets - it must be the RECENT one, not the flushed one.
  assert.equal((await a.client.resumeLatest()).trackId, 'nowPlaying')
  const person = (await host.grants.list()).find((g) => !g.revokedAt).personId
  const anyDevice = await host.userState.latestResume('p:' + person)
  assert.equal(anyDevice.trackId, 'nowPlaying', 'the person-wide newest is the one actually listened to last')
})

test('CONTINUE LISTENING: a client that sends no playedAt still works (old app, new host)', async (t) => {
  const { testnet, host } = await scaffold(t)
  const { a, b } = await twoDevicesOnePerson(testnet, host)
  t.after(() => a.client.close())
  t.after(() => b.client.close()) // both, or the open connection keeps the runner alive

  await a.client.resumeSet({ trackId: 'oldClientTrack', positionMs: 12_000 })
  const r = await a.client.resumeLatest()
  assert.equal(r.trackId, 'oldClientTrack')
  assert.ok(r.playedAt > 0, 'the host stamped one, so ordering never has to special-case it')
})

// ACROSS SCOPES (proposal 2026-07-30-one-token-across-scopes). A phone in the blended library view
// and one focused on a single library used to hold two independent tokens, so both could be "the
// active player" and both play. Merged mode turns itself on at 2+ paired libraries, so the two
// phones only need different pairing sets - no odd user action required.
test('HANDOFF: claiming the MERGED session supersedes the single-library holder over the wire', async (t) => {
  const { testnet, host } = await scaffold(t)
  const { a, b } = await twoDevicesOnePerson(testnet, host)
  t.after(() => a.client.close())
  t.after(() => b.client.close())

  // A is the active player in the SINGLE-library scope, playing.
  const c0 = await a.client.sessionGet()
  await a.client.sessionClaim({ generation: c0?.generation || 0 })
  await a.client.sessionSet({ queue: [{ trackId: 'local1' }], index: 0, playing: true })

  // B starts playing in the BLEND. Arm A's listener before the claim so it cannot be missed.
  const pushed = oncePush(a.client, 'session-superseded')
  const claimed = await b.client.sessionClaim({ generation: 0, merged: true })
  assert.equal(claimed.ok, true)

  const evt = await pushed
  assert.equal(evt.data.merged, false, "the push names A's OWN scope, not the claimer's")
  assert.ok(evt.data.generation, 'and carries the generation of the row A actually reads')

  // The lazy backstop holds too: A's next write is refused, which is how it stops if it missed
  // the push - the same mechanism a same-scope loser has always relied on.
  const rejected = await a.client.sessionSet({ queue: [{ trackId: 'x' }], index: 0 })
  assert.equal(rejected.ok, false, 'a cross-scope loser is refused exactly like a same-scope one')

  // ...and A's queue is still there for a "Play here", because only the TOKEN moved.
  const single = await b.client.sessionGet()
  assert.equal(single.isActiveHere, true, 'B now holds the single-library token as well')
  assert.deepEqual(single.queue.map((x) => x.trackId), ['local1'], 'the single-library queue survives')
})

test('HANDOFF: an idempotent re-claim by the current holder pushes nobody', async (t) => {
  const { testnet, host } = await scaffold(t)
  const { a, b } = await twoDevicesOnePerson(testnet, host)
  t.after(() => a.client.close())
  t.after(() => b.client.close())

  const c0 = await a.client.sessionGet()
  const claimed = await a.client.sessionClaim({ generation: c0?.generation || 0 })

  // A re-claims with the CURRENT generation (it still holds the token). No prior holder changed,
  // so B must not be told anything. Assert B gets no push within a short window.
  let bGotPush = false
  b.client.onPush = () => { bGotPush = true }
  await a.client.sessionClaim({ generation: claimed.session.generation })
  await new Promise(r => setTimeout(r, 500))
  assert.equal(bGotPush, false, 'a self re-claim supersedes nobody')
})

test('OWNER WINDOW: pairing through one grants owner scope, and the link is flagged', async (t) => {
  const { testnet, host } = await scaffold(t)
  const client = newClient(testnet)
  t.after(() => client.close())
  // The first-run wizard opens exactly this - an owner window - so the operator's own phone
  // comes in as the owner rather than a plain device (issue: "It's mine" never granted ownership).
  const link = host.startPairing({ owner: true })
  assert.equal(parseLink(link).owner, true, 'an owner window link carries the owner hint for the phone')

  const paired = await client.pair(link, { label: 'MyPhone', platform: 'android' })
  await client.connect({ hostKey: paired.hostKey, libraryId: paired.libraryId })

  const grant = await host.grants.get(z32.encode(client.keyPair.publicKey))
  assert.equal(grant.scope, SCOPE.OWNER, 'a device paired through an owner window gets owner scope')
})

test('DEVICES CHANGED: revoking a device pushes "devices:changed" to a connected owner', async (t) => {
  const { testnet, host } = await scaffold(t)
  // An owner phone (to receive the push) plus a normal device that will be revoked.
  const owner = newClient(testnet)
  const victim = newClient(testnet)
  t.after(() => owner.close())
  t.after(() => victim.close())

  const po = await owner.pair(host.startPairing({ owner: true }), { label: 'Owner', platform: 'node' })
  const pv = await victim.pair(host.startPairing(), { label: 'Victim', platform: 'android' })
  await owner.connect({ hostKey: po.hostKey, libraryId: po.libraryId })
  await victim.connect({ hostKey: pv.hostKey, libraryId: pv.libraryId })

  // The owner's in-app Manage list refreshes off this push instead of only on reopen.
  const pushed = oncePush(owner, 'devices:changed')
  await host.revokeDevice(z32.encode(victim.keyPair.publicKey))
  const evt = await pushed
  assert.equal(evt.data.libraryId, host.libraryId, 'the push names the library whose roster changed')
})

// --- Tier A request notifications (proposal 2026-07-24-owner-in-the-app, P3) ---
//
// The host speaks unsolicited on two more occasions: a new request nudges every connected
// OWNER, and resolving one tells whoever asked. Both ride the same presence rail as handoff.
// The properties worth pinning over the wire: the owner is reached (with who asked), a
// non-owner is NOT, and the requester hears the resolution wherever they are signed in.

// Pair a requester (assigned to a person, so the push carries a real name) and an owner (scope
// promoted host-side, as the dashboard does). Scope + assignment are captured at connect, so
// both must be set BEFORE connecting - same rule as the handoff owner.
async function requesterAndOwner (testnet, host, { requesterName = 'Sam' } = {}) {
  const reqClient = newClient(testnet)
  const ownClient = newClient(testnet)
  const paired1 = await reqClient.pair(host.startPairing(), { label: 'Phone', platform: 'android' })
  const paired2 = await ownClient.pair(host.startPairing(), { label: 'Server', platform: 'node' })

  const person = await host.grants.addPerson(requesterName)
  await host.grants.assign(z32.encode(reqClient.keyPair.publicKey), person.id)
  await host.grants.setScope(z32.encode(ownClient.keyPair.publicKey), SCOPE.OWNER)

  await reqClient.connect({ hostKey: paired1.hostKey, libraryId: paired1.libraryId })
  await ownClient.connect({ hostKey: paired2.hostKey, libraryId: paired2.libraryId })
  return { req: reqClient, own: ownClient }
}

test('REQUEST: a new request pushes "request:new" to a connected owner, with who asked', async (t) => {
  const { testnet, host } = await scaffold(t)
  const { req, own } = await requesterAndOwner(testnet, host, { requesterName: 'Sam' })
  t.after(() => req.close())
  t.after(() => own.close())

  // The requester must NOT be notified (only owners are), so watch it for a false positive.
  let reqGotNew = false
  req.onPush = (m) => { if (m?.kind === 'request:new') reqGotNew = true }

  // Arm the owner's listener BEFORE filing so the push cannot be missed.
  const pushed = oncePush(own, 'request:new')
  const added = await req.requestAdd({ kind: 'album', name: 'Discovery', artist: 'Daft Punk' })
  assert.equal(added.ok, true)

  const evt = await pushed
  assert.equal(evt.data.name, 'Discovery')
  assert.equal(evt.data.artist, 'Daft Punk')
  assert.equal(evt.data.kind, 'album')
  assert.equal(evt.data.requesterName, 'Sam', 'the push names who asked, host-derived')
  assert.equal(evt.data.id, added.id, 'the push carries the request id')

  await new Promise(r => setTimeout(r, 300))
  assert.equal(reqGotNew, false, 'a non-owner requester is never sent request:new')
})

// AN OWNER WATCHING MANAGE SAW THE QUEUE GROW AND NEVER SHRINK. Only the ARRIVAL of a request was
// ever pushed to owners: a withdrawal pushed nothing at all, and a resolve pushed only to the
// requester - so a row resolved on the dashboard sat in the app's Manage list as still pending
// until something made it ask again (Tim, 2026-07-30).
test('REQUEST: WITHDRAWING pushes "requests:changed" to the owner, so Manage drops the row', async (t) => {
  const { testnet, host } = await scaffold(t)
  const { req, own } = await requesterAndOwner(testnet, host, { requesterName: 'Sam' })
  t.after(() => req.close())
  t.after(() => own.close())

  // Let the ARRIVAL push land first, or the listener below catches that instead of the withdrawal.
  const arrived = oncePush(own, 'request:new')
  const added = await req.requestAdd({ kind: 'album', name: 'Discovery', artist: 'Daft Punk' })
  await arrived

  const pushed = oncePush(own, 'requests:changed')
  const gone = await req.requestDelete({ id: added.id })
  assert.equal(gone.deleted, true)

  const evt = await pushed
  assert.equal(evt.data.reason, 'withdrawn')
  assert.equal(evt.data.id, added.id)
  // ...and the owner reading live now sees an empty queue, so the push is not a lie.
  assert.deepEqual((await own.ownerRequests()).requests, [])
})

test('REQUEST: RESOLVING pushes "requests:changed" to owners as well as the requester', async (t) => {
  const { testnet, host } = await scaffold(t)
  const { req, own } = await requesterAndOwner(testnet, host, { requesterName: 'Sam' })
  t.after(() => req.close())
  t.after(() => own.close())

  const arrived = oncePush(own, 'request:new')
  const added = await req.requestAdd({ kind: 'track', name: 'Aerodynamic' })
  await arrived

  // BOTH sides must hear, for different reasons: the requester so their status colour is right,
  // the owner so the queue they are looking at loses the row. Resolving is a dashboard-side call.
  const ownerHeard = oncePush(own, 'requests:changed')
  const requesterHeard = oncePush(req, 'request:resolved')
  await host.resolveRequestAndNotify(added.id, 'added')

  const evt = await ownerHeard
  assert.equal(evt.data.reason, 'resolved')
  assert.equal(evt.data.status, 'added')
  assert.equal(evt.data.id, added.id)
  const reqEvt = await requesterHeard
  assert.equal(reqEvt.data.status, 'added', 'the requester still gets their own push, unchanged')
})

test('REQUEST: resolving pushes "request:resolved" to the requester over the wire', async (t) => {
  const { testnet, host } = await scaffold(t)
  const { req, own } = await requesterAndOwner(testnet, host, { requesterName: 'Sam' })
  t.after(() => req.close())
  t.after(() => own.close())

  const added = await req.requestAdd({ kind: 'track', name: 'One More Time', artist: 'Daft Punk' })

  // Arm the requester's listener, then the owner resolves it from their phone.
  const pushed = oncePush(req, 'request:resolved')
  const resolved = await own.ownerResolveRequest({ id: added.id, status: 'added' })
  assert.equal(resolved.ok, true)

  const evt = await pushed
  assert.equal(evt.data.id, added.id)
  assert.equal(evt.data.status, 'added')
  assert.equal(evt.data.name, 'One More Time')
})

test('stream a whole track, bytes identical to the file on disk', async (t) => {
  const { testnet, host, track } = await scaffold(t)
  const { client } = await pairAndConnect(testnet, host)
  t.after(() => client.close())

  const { items } = await client.list({ type: 'tracks' })
  const body = await client.stream({ trackId: items[0].id })

  assert.equal(body.length, track.length)
  assert.ok(b4a.equals(body, track), 'streamed bytes must match the source file exactly')
})

test('range request returns the correct slice (this is what makes seeking work)', async (t) => {
  const { testnet, host, track } = await scaffold(t)
  const { client } = await pairAndConnect(testnet, host)
  t.after(() => client.close())

  const { items } = await client.list({ type: 'tracks' })
  const id = items[0].id

  const offset = 1_000_000
  const length = 50_000
  const slice = await client.stream({ trackId: id, offset, length })

  assert.equal(slice.length, length)
  assert.ok(b4a.equals(slice, track.subarray(offset, offset + length)), 'range must match the same window of the file')

  // A tail read (no length) runs to EOF - the resumable-download case.
  const tail = await client.stream({ trackId: id, offset: track.length - 10 })
  assert.equal(tail.length, 10)
  assert.ok(b4a.equals(tail, track.subarray(track.length - 10)))
})

test('an unpaired device is REFUSED by the firewall', async (t) => {
  const { testnet, host } = await scaffold(t)

  const stranger = newClient(testnet)
  t.after(() => stranger.close())

  // Never paired, so no grant exists. It knows the host key (it is public) but
  // that must not be enough.
  await assert.rejects(
    withTimeout(stranger.connect({ hostKey: host.publicKey, libraryId: host.libraryId }), 4000),
    'a device with no grant must not be able to open a connection'
  )
})

test('HEADLINE: revoke kills the music mid-stream, and denies reconnect', async (t) => {
  const { testnet, host } = await scaffold(t)
  const { client } = await pairAndConnect(testnet, host)
  t.after(() => client.close())

  const { items } = await client.list({ type: 'tracks' })
  const id = items[0].id
  const deviceKey = z32.encode(client.keyPair.publicKey)

  assert.equal(host.connections.count(deviceKey), 1, 'the live connection must be registered')

  // Start a real transfer, then pull the rug halfway through it.
  let received = 0
  let revoked = false
  const playback = client.stream({ trackId: id }, (chunk) => {
    received += chunk.length
    // Revoke once the stream is genuinely in flight, not before it starts.
    if (!revoked && received > 256 * 1024) {
      revoked = true
      host.revokeDevice(deviceKey)
    }
  })

  // The in-flight request must FAIL, not hang and not quietly complete. A
  // revoked device finishing its song is exactly the bug this design exists to
  // prevent.
  await assert.rejects(
    withTimeout(playback, 5000),
    'the in-flight stream must die when the device is revoked'
  )

  assert.ok(revoked, 'the test must actually have revoked mid-stream')
  assert.ok(received > 0, 'some audio must have flowed before the revoke')
  assert.ok(received < TRACK_BYTES, `the stream must NOT have completed (got ${received} of ${TRACK_BYTES})`)
  assert.equal(host.connections.count(deviceKey), 0, 'the killed connection must be deregistered')

  // And it stays out - but a device this host ONCE GRANTED is told so, once
  // (proposal 2026-08-31-grant-fixes-trio). The acceptance test changes shape:
  // one socket opens, it is told why, every method is refused, the host hangs
  // up, and the next knock inside the minute is refused outright. Nothing NEW
  // is ever served - the goodbye channel has no method table.
  const again = new PearTuneClient({
    keyPair: client.keyPair, // same device identity
    bootstrap: testnet.bootstrap,
    log: QUIET
  })
  t.after(() => again.close())

  const goodbye = new Promise((resolve) => { again.onPush = (m) => { if (m?.kind === 'access:revoked') resolve(m) } })
  await withTimeout(again.connect({ hostKey: host.publicKey, libraryId: host.libraryId }), 8000)

  const told = await withTimeout(goodbye, 4000)
  assert.equal(told.data.reason, 'device-revoked', 'the goodbye names the reason')
  assert.equal(told.data.libraryId, host.libraryId)

  // The channel it was told on can DO nothing, and the host hangs up on its own.
  await assert.rejects(
    withTimeout(again.ping(), 4000),
    'the goodbye channel must refuse every method'
  )

  // The next knock inside the rate limit is refused at the firewall, exactly as
  // before the goodbye existed - saying it once is not a channel that stays open.
  const third = new PearTuneClient({
    keyPair: client.keyPair,
    bootstrap: testnet.bootstrap,
    log: QUIET
  })
  t.after(() => third.close())
  await assert.rejects(
    withTimeout(third.connect({ hostKey: host.publicKey, libraryId: host.libraryId }), 4000),
    'a revoked device must not reconnect once the goodbye is spent'
  )

  const devices = await host.listDevices()
  assert.ok(devices[0].revokedAt, 'the grant must be tombstoned, not deleted')
  assert.equal(devices[0].online, false)
})

test('reassigning a device reaches its LIVE connection: no reconnect needed', async (t) => {
  const { testnet, host } = await scaffold(t)
  const a = await pairAndConnect(testnet, host)
  const b = await pairAndConnect(testnet, host)
  t.after(() => a.client.close())
  t.after(() => b.client.close())

  const aKey = z32.encode(a.client.keyPair.publicKey)
  const bKey = z32.encode(b.client.keyPair.publicKey)

  // A favorite set while unassigned belongs to the DEVICE.
  const { items } = await a.client.list({ type: 'tracks' })
  await a.client.favSet({ id: items[0].id, on: true })

  // The operator assigns both devices to one person, mid-connection, through the
  // host (the path the dashboard takes). The push and the in-place grant swap are
  // the fix: before it, A kept filing under its device owner until it reconnected.
  const changed = new Promise((resolve) => { a.client.onPush = (m) => { if (m?.kind === 'grant:changed') resolve(m) } })
  const sam = await host.grants.addPerson('Sam')
  const outA = await host.assignDevice(aKey, sam.id)
  assert.equal(outA.refreshed, 1, "A's live connection took the new grant")
  const pushed = await withTimeout(changed, 4000)
  assert.equal(pushed.data.personId, sam.id, 'the device is told its grant changed')
  await host.assignDevice(bKey, sam.id)

  // A write from A AFTER the reassignment must land under Sam - proved by B, a
  // different device of the same person, seeing it WITHOUT A ever reconnecting.
  await a.client.favSet({ kind: 'album', id: 'album-7', on: true })
  assert.deepEqual((await b.client.favList()).album, ['album-7'], "Sam's other device sees the post-assign write")

  // The device-era favorite did not follow: it belongs to the old owner. That is
  // today's ownerOf rule, not a regression - the test pins that the SNAPSHOT
  // moved, not that history migrated.
  assert.deepEqual((await a.client.favList()).track, [], 'reads now answer as Sam too')
})

test('revoking one device does not disturb another', async (t) => {
  const { testnet, host, track } = await scaffold(t)

  const a = await pairAndConnect(testnet, host)
  const b = await pairAndConnect(testnet, host)
  t.after(() => a.client.close())
  t.after(() => b.client.close())

  const { items } = await client_list(a.client)
  const id = items[0].id

  const aKey = z32.encode(a.client.keyPair.publicKey)
  await host.revokeDevice(aKey)

  // B was never touched and must still be able to play the whole track.
  const body = await b.client.stream({ trackId: id })
  assert.equal(body.length, track.length, 'the untouched device must still stream fine')
  assert.ok(b4a.equals(body, track))

  const devices = await host.listDevices()
  const bRow = devices.find(d => d.deviceKey === z32.encode(b.client.keyPair.publicKey))
  assert.equal(bRow.revokedAt, null, 'the bystander grant must be untouched')
})

// A hand-rolled client that speaks the pairing protocol but can lie in its hello.
// Used for the two attack tests below.
async function forgedPair (testnet, host, link, { deviceKey, rv }) {
  const { hostKey } = parseLink(link)
  const libId = libraryId(hostKey)
  const attacker = hcrypto.keyPair()

  const dht = new HyperDHT({ bootstrap: testnet.bootstrap })
  const conn = dht.connect(hostKey, { keyPair: attacker })
  conn.on('error', () => {})

  const hungUp = new Promise((resolve) => conn.once('close', () => resolve(true)))

  try {
    await withTimeout(conn.opened, 8000)
    const mux = Protomux.from(conn)
    const channel = mux.createChannel({ protocol: PAIR_PROTOCOL, id: b4a.from(libId) })
    const hello = channel.addMessage({ encoding: framing.deviceHello })
    channel.open()
    hello.send({
      rv: rv ?? parseLink(link).rv,
      deviceKey: deviceKey ?? attacker.publicKey,
      label: 'impostor',
      platform: 'android'
    })
    await withTimeout(hungUp, 8000)
  } finally {
    conn.destroy()
    await dht.destroy()
  }
}

test('ATTACK: pairing as someone else (forged deviceKey) is rejected', async (t) => {
  const { testnet, host } = await scaffold(t)

  // The hello claims a device key the attacker does not hold. Noise has already
  // proven its REAL key to the host, so the claim contradicts the proof.
  //
  // Without this check an attacker could mint a grant for a key whose owner
  // never consented, or inherit a victim's existing grant.
  const victimKey = hcrypto.keyPair().publicKey
  const link = host.startPairing()

  await forgedPair(testnet, host, link, { deviceKey: victimKey })

  const devices = await host.listDevices()
  assert.equal(devices.length, 0, 'no grant may be written for a forged hello')
})

test('ATTACK: pairing without the QR token is rejected', async (t) => {
  const { testnet, host } = await scaffold(t)

  // The host key is an ADDRESS, not a secret - anyone who has ever seen it can
  // dial the host. So dialing must not be sufficient to pair. Only the one-time
  // `rv` from the QR the operator is holding proves the device is standing in
  // front of that screen.
  const link = host.startPairing()

  await forgedPair(testnet, host, link, { rv: hcrypto.randomBytes(32) })

  const devices = await host.listDevices()
  assert.equal(devices.length, 0, 'a wrong pairing token must not produce a grant')
})

test('a pairing window that is CLOSED admits nobody', async (t) => {
  const { testnet, host } = await scaffold(t)

  const client = newClient(testnet)
  t.after(() => client.close())

  const link = host.startPairing()
  host.stopPairing() // operator closed the dashboard

  await assert.rejects(
    withTimeout(client.pair(link, { timeout: 20000 }), 25000),
    (e) => {
      // A firewall deny never opens the connection, and hyperdht reports it exactly as
      // it reports a network that ate the holepunch. So the client must classify it as
      // UNREACHABLE and let the copy say "we don't know which" - claiming the code
      // expired here is a guess, and it was the wrong guess often enough to cost a
      // debugging session.
      assert.equal(e.code, 'EUNREACHABLE')
      return true
    },
    'no device may pair once the window is closed'
  )

  const devices = await host.listDevices()
  assert.equal(devices.length, 0)
})

// --- the intermittent-pair fix (2026-07-21) ---------------------------------

// A dht node whose first `failFirst` dials go NOWHERE - dialed at a key nobody serves, so
// they die before the connection opens. That is the shape of both failures the client has
// to ride out: a cold routing table, and a holepunch the network dropped. `dials` lets a
// test assert that a retry happened - or that one deliberately did not.
function flakyDht (testnet, { failFirst = 0 } = {}) {
  const dht = new HyperDHT({ bootstrap: testnet.bootstrap })
  const nowhere = hcrypto.keyPair().publicKey

  return {
    dials: 0,
    connect (key, opts) {
      this.dials++
      return dht.connect(this.dials <= failFirst ? nowhere : key, opts)
    },
    fullyBootstrapped: () => dht.fullyBootstrapped(),
    destroy: () => dht.destroy()
  }
}

test('a dial that dies before it opens is RETRIED, so a blip does not fail the pair', async (t) => {
  const { testnet, host } = await scaffold(t)

  const dht = flakyDht(testnet, { failFirst: 1 })
  const client = new PearTuneClient({ keyPair: hcrypto.keyPair(), dht, log: QUIET })
  t.after(async () => { await client.close(); await dht.destroy() })

  const link = host.startPairing()
  const paired = await withTimeout(
    client.pair(link, { label: 'flaky-phone', platform: 'android', timeout: 20000 }),
    25000
  )

  assert.equal(paired.libraryId, host.libraryId)
  assert.equal(dht.dials, 2, 'the first dial failed and the second one paired')

  const devices = await host.listDevices()
  assert.equal(devices.length, 1, 'the retry pairs exactly one device, not two')
})

test('a code the host TURNS DOWN is a refusal, and is never retried', async (t) => {
  const { testnet, host } = await scaffold(t)

  const dht = flakyDht(testnet)
  const client = new PearTuneClient({ keyPair: hcrypto.keyPair(), dht, log: QUIET })
  t.after(async () => { await client.close(); await dht.destroy() })

  const link = host.startPairing()
  const wrongToken = encodeLink({
    rv: hcrypto.randomBytes(32),
    hostKey: parseLink(link).hostKey,
    name: 'Test Library'
  })

  await assert.rejects(
    withTimeout(client.pair(wrongToken, { timeout: 20000 }), 25000),
    (e) => {
      // The connection OPENED, so the host read the hello and said no. That is a
      // decision about the code, and the only failure allowed to be reported as one.
      assert.equal(e.code, 'EREFUSED')
      return true
    }
  )

  assert.equal(dht.dials, 1, 'a decision is not retried - dialing again asks the same question')

  const devices = await host.listDevices()
  assert.equal(devices.length, 0)
})

// --- helpers ----------------------------------------------------------------

function client_list (client) {
  return client.list({ type: 'tracks' })
}

function withTimeout (promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms).unref?.())
  ])
}

// --- library rename push (instant relabel, follow-up to the on-connect sync) ----

test('RENAME: setLibraryName pushes "library-renamed" to a connected device', async (t) => {
  const { testnet, host } = await scaffold(t)
  const { client, paired } = await pairAndConnect(testnet, host)
  t.after(() => client.close())

  // A round-trip first, so the host has finished opening the media channel and REGISTERED this
  // connection in the presence registry (connect() resolves client-side before that host-side work).
  await client.ping()

  // Arm the listener BEFORE renaming so we cannot miss the push.
  const pushed = oncePush(client, 'library-renamed')
  const clean = host.setLibraryName('Tim’s Umbrel')
  assert.equal(clean, 'Tim’s Umbrel')

  const evt = await pushed
  assert.equal(evt.data.libraryName, 'Tim’s Umbrel')
  // Self-describing: the push carries the libraryId so a device updates the RIGHT host record -
  // it works for a non-active pool host exactly as for the active one.
  assert.equal(evt.data.libraryId, host.libraryId)
  assert.equal(evt.data.libraryId, paired.libraryId)

  // The push is the FAST path, not the only one: identity.get still hands back the current name,
  // so a device offline during the rename catches up on its next connect.
  const id = await client.getIdentity()
  assert.equal(id.libraryName, 'Tim’s Umbrel')
})

test('RENAME: setting the SAME name pushes nobody (no spurious relabel)', async (t) => {
  const { testnet, host } = await scaffold(t)
  const { client } = await pairAndConnect(testnet, host)
  t.after(() => client.close())

  let pushes = 0
  client.onPush = (m) => { if (m?.kind === 'library-renamed') pushes++ }
  host.setLibraryName('Test Library') // scaffold's existing name - unchanged
  await new Promise((r) => { const tm = setTimeout(r, 200); if (tm.unref) tm.unref() })
  assert.equal(pushes, 0)
})

// --- client self-leave (proposal 2026-07-20) ---------------------------------

test('LEAVE: device.leave revokes the caller\'s OWN grant and cuts its connection', async (t) => {
  const { testnet, host } = await scaffold(t)
  const { client } = await pairAndConnect(testnet, host)
  t.after(() => client.close())
  const deviceKey = z32.encode(client.keyPair.publicKey)

  await client.ping() // ensure the media channel is open + registered host-side
  assert.equal(host.connections.count(deviceKey), 1)

  const r = await client.deviceLeave()
  assert.equal(r.ok, true)

  // Same teeth as an operator revoke: the grant is tombstoned (NOT deleted) and the live
  // connection is cut - so "remove library" on the phone actually ends access here.
  assert.ok(await until(async () => host.connections.count(deviceKey) === 0),
    'the connection must be cut')
  const row = (await host.listDevices()).find((d) => d.deviceKey === deviceKey)
  assert.ok(row, 'the row survives as a tombstone (hidden by the dashboard\'s show-revoked toggle)')
  assert.ok(row.revokedAt, 'the grant is revoked, not deleted')
})

test('LEAVE: leaving affects ONLY the caller, not another device under the same person', async (t) => {
  const { testnet, host } = await scaffold(t)
  const { a, b } = await twoDevicesOnePerson(testnet, host)
  t.after(() => a.client.close())
  t.after(() => b.client.close())
  const aKey = z32.encode(a.client.keyPair.publicKey)
  const bKey = z32.encode(b.client.keyPair.publicKey)
  await a.client.ping()
  await b.client.ping()

  await a.client.deviceLeave()
  assert.ok(await until(async () =>
    (await host.listDevices()).find((d) => d.deviceKey === aKey)?.revokedAt),
  'the leaving device gets revoked')

  const devices = await host.listDevices()
  const bRow = devices.find((d) => d.deviceKey === bKey)
  assert.equal(bRow.revokedAt, null, 'the OTHER device under the same person is untouched')
  assert.equal(host.connections.count(bKey), 1, 'and its connection stays live')
})

// --- coming back: person carry-over (proposal 2026-07-21) --------------------

// Pair, put the device under a person, let it claim that name, and leave a favorite behind -
// the state that lives on the PERSON and is what makes coming back worth anything.
async function settledUnderPerson (testnet, host, name = 'Tim') {
  const { client, paired } = await pairAndConnect(testnet, host)
  const key = z32.encode(client.keyPair.publicKey)
  const person = await host.grants.addPerson(name)
  await host.grants.setIdentity(key, { userName: name })
  await host.grants.assign(key, person.id)
  return { client, paired, key, person }
}

test('COMING BACK: a device that LEFT BY ITSELF returns to its person, with its state', async (t) => {
  const { testnet, host } = await scaffold(t)
  const { client, key, person } = await settledUnderPerson(testnet, host)
  t.after(() => client.close())

  // Reconnect so the connection's owner is the PERSON (it is captured at connect), then
  // leave something behind that only that person can see.
  await client.close()
  const back = new PearTuneClient({ keyPair: client.keyPair, bootstrap: testnet.bootstrap, log: QUIET })
  t.after(() => back.close())
  await back.connect({ hostKey: host.identity.publicKey, libraryId: host.libraryId })
  const { items } = await back.list({ type: 'tracks' })
  await back.favSet({ id: items[0].id, on: true })

  // The phone removes the library.
  await back.deviceLeave()
  assert.ok(await until(async () =>
    (await host.listDevices()).find((d) => d.deviceKey === key)?.revokedAt), 'the leave lands')

  // ...and pairs again later, through a window the operator opened.
  const again = new PearTuneClient({ keyPair: client.keyPair, bootstrap: testnet.bootstrap, log: QUIET })
  t.after(() => again.close())
  await again.pair(host.startPairing(), { label: 'test-phone', platform: 'android' })

  const row = (await host.listDevices()).find((d) => d.deviceKey === key)
  assert.equal(row.revokedAt, null, 'a live grant again')
  assert.equal(row.personId, person.id, 'back under the person it left')
  assert.equal(row.claimedUser, 'Tim', 'and still claiming that name, so it is not "pending"')

  // The payoff: the favorite is reachable again, because the owner resolves to the person.
  await again.connect({ hostKey: host.identity.publicKey, libraryId: host.libraryId })
  assert.deepEqual((await again.favList()).track, [items[0].id], 'its history came back with it')
})

test('COMING BACK: a device the OPERATOR revoked returns as a stranger', async (t) => {
  const { testnet, host } = await scaffold(t)
  const { client, key, person } = await settledUnderPerson(testnet, host)
  t.after(() => client.close())

  // The operator threw it out. That decision must survive a re-pair - otherwise "revoke"
  // means nothing to anyone holding the QR.
  await host.revokeDevice(key)

  const again = new PearTuneClient({ keyPair: client.keyPair, bootstrap: testnet.bootstrap, log: QUIET })
  t.after(() => again.close())
  await again.pair(host.startPairing(), { label: 'test-phone', platform: 'android' })

  const row = (await host.listDevices()).find((d) => d.deviceKey === key)
  assert.equal(row.revokedAt, null, 'it may pair again - the operator opened a window')
  assert.equal(row.personId, null, 'but it comes back as NOBODY, pending a confirm')
  assert.equal(row.claimedUser, null, 'and carries no claim from its old life')

  // The person is untouched by any of this; it simply holds one fewer device.
  assert.equal((await host.grants.getPerson(person.id)).revokedAt, null)
})

test('COMING BACK: a person REVOKED while the device was away is not walked back into', async (t) => {
  const { testnet, host } = await scaffold(t)
  const { client, key, person } = await settledUnderPerson(testnet, host)
  t.after(() => client.close())

  await client.close()
  const back = new PearTuneClient({ keyPair: client.keyPair, bootstrap: testnet.bootstrap, log: QUIET })
  t.after(() => back.close())
  await back.connect({ hostKey: host.identity.publicKey, libraryId: host.libraryId })
  await back.deviceLeave() // a genuine self-leave: the ONLY case that carries over
  assert.ok(await until(async () =>
    (await host.listDevices()).find((d) => d.deviceKey === key)?.revokedAt))

  // Then the operator revokes the person entirely.
  await host.revokePerson(person.id)

  const again = new PearTuneClient({ keyPair: client.keyPair, bootstrap: testnet.bootstrap, log: QUIET })
  t.after(() => again.close())
  await again.pair(host.startPairing(), { label: 'test-phone', platform: 'android' })

  const row = (await host.listDevices()).find((d) => d.deviceKey === key)
  assert.equal(row.personId, null, 'a revoked person is not a home to come back to')
})

// --- dashboard now-playing (per-device, reported BY the device) --------------

test('now-playing comes from the DEVICE, expires on its own, and clears on request', async (t) => {
  // The session lives on ONE elected host in a blend, so the library actually serving the music
  // could not say anyone was listening. Having each host report what it last SERVED was tried
  // first and was worse - a phone fetches a track once and plays it for minutes, so hosts reported
  // stale tracks and two dashboards claimed two different songs. Only the phone knows.
  // Proposal 2026-07-28-nowplaying-from-the-phone.
  const { testnet, host } = await scaffold(t)
  const { client } = await pairAndConnect(testnet, host)
  t.after(() => client.close())

  const deviceKey = z32.encode(client.keyPair.publicKey)
  const { items } = await client.list({ type: 'tracks' })
  const track = items[0]
  const row = async () => (await host.listDevices()).find(d => d.deviceKey === deviceKey)

  assert.equal((await row()).nowPlaying, null, 'idle device reports nothing')

  // A SESSION alone must not put a song on this dashboard any more: only the library the track
  // came from shows it, which is the one the phone reported to. Holding a session and reporting
  // nothing means this host has no business displaying a song (Tim, 2026-07-28 - before this,
  // every track appeared on two dashboards at once, the session home and the owning library).
  const ownerId = 'd:' + deviceKey
  await host.userState.claimSession(ownerId, deviceKey, 0)
  await host.userState.setSession(ownerId, deviceKey, {
    queue: [{ trackId: track.id, title: 'Session Song', artist: 'Session Artist', durationMs: 1000 }],
    index: 0, shuffle: false, repeat: 0, positionMs: 0, playing: true
  })
  assert.equal((await row()).nowPlaying, null, 'a session with no report shows nothing')

  await client.nowPlaying({ trackId: track.id, title: 'Reported Song', artist: 'Reported Artist', playing: true })
  let me = await row()
  assert.ok(me.nowPlaying, 'the owning host shows it with no session and no claim')
  assert.equal(me.nowPlaying.title, 'Reported Song')
  assert.equal(me.nowPlaying.artist, 'Reported Artist')
  assert.equal(me.nowPlaying.playing, true)
  assert.equal(me.nowPlaying.reported, true, 'flagged as the device speaking, not a session')
  assert.ok(me.nowPlaying.coverId, 'a coverId is resolved for the thumbnail')

  // An explicit clear (the phone moved to a track another library owns) drops it AT ONCE - no
  // waiting for the timeout.
  await client.nowPlaying({ trackId: null })
  assert.equal((await row()).nowPlaying, null, 'a null report clears the row immediately')

  // And EXPIRY is the stop signal: with the report backdated past the window, the row goes on its
  // own, with no message from a phone that may have vanished.
  await client.nowPlaying({ trackId: track.id, title: 'Stale Song', playing: true })
  assert.ok((await row()).nowPlaying, 'reported again')
  host._nowPlaying.get(deviceKey).at -= 60_000
  assert.equal((await row()).nowPlaying, null, 'a report nobody refreshed expires by itself')
})

// --- scheduled auto-rescan (host setting + timer) ----------------------------

test('scheduled rescan: persists, clamps, arms a timer, and shares library.json without clobber', async (t) => {
  const { host } = await scaffold(t)

  assert.equal(host.getRescanIntervalMin(), 0) // default off
  assert.equal(host._rescanTimer ?? null, null)

  assert.equal(host.setRescanIntervalMin(30), 30)
  assert.equal(host.getRescanIntervalMin(), 30)
  assert.ok(host._rescanTimer, 'a positive interval arms the timer')

  // name and interval share library.json - neither write may wipe the other.
  host.setLibraryName('My Music')
  assert.equal(host.getRescanIntervalMin(), 30, 'setLibraryName kept the interval')
  host.setRescanIntervalMin(60)
  assert.equal(host._readSettings().name, 'My Music', 'setRescanIntervalMin kept the name')

  // clamps out of range, and off disarms.
  assert.equal(host.setRescanIntervalMin(99999), 1440)
  assert.equal(host.setRescanIntervalMin(-5), 0)
  assert.equal(host._rescanTimer, null, 'off clears the timer')
})

// --- device avatars (set by the device, over the identity channel) -----------

test('a device sets and clears its own avatar over the wire, stored per deviceKey', async (t) => {
  const { testnet, host } = await scaffold(t)
  const { client } = await pairAndConnect(testnet, host)
  t.after(() => client.close())

  const deviceKey = z32.encode(client.keyPair.publicKey)
  assert.equal(host.avatars.has(deviceKey), false)

  const bytes = Buffer.from('pretend-jpeg-bytes')
  await client.setAvatar({ avatar: bytes.toString('base64') })
  assert.equal(host.avatars.has(deviceKey), true)
  assert.deepEqual(host.avatars.get(deviceKey), bytes)

  // it surfaces on the dashboard device list
  const dev = (await host.listDevices()).find(d => d.deviceKey === deviceKey)
  assert.equal(dev.hasAvatar, true)

  // an empty avatar clears it
  await client.setAvatar({ avatar: '' })
  assert.equal(host.avatars.has(deviceKey), false)
})

// The stale-snapshot bug, found on-device 2026-07-21: identity.get used to answer from the
// CONNECTION's grant (captured when the firewall admitted it), so it reported the state as of
// connect time forever. A device that had just claimed a name got told it had none, and the app
// sat on "Waiting for your server to confirm you are X" until it reconnected.
test('IDENTITY: a claim is visible to identity.get on the SAME connection (no stale snapshot)', async (t) => {
  const { testnet, host } = await scaffold(t)
  const { client } = await pairAndConnect(testnet, host)
  t.after(() => client.close())

  const before = await client.getIdentity()
  assert.equal(before.user, null, 'no claim yet')

  await client.setIdentity({ deviceName: 'Phone', userName: 'Robin' })

  // The SAME connection must now see it. This is the whole point: no reconnect, no relaunch.
  const after = await client.getIdentity()
  assert.equal(after.user?.name, 'Robin', 'the claim this device just made is visible')
  assert.equal(after.deviceName, 'Phone', 'and so is the device name')
  // A name nobody else holds auto-creates its person (proposal 2026-07-21), so this device is
  // confirmed straight away - which is exactly what the app renders as "your server has confirmed".
  assert.equal(after.user?.confirmed, true, 'auto-created person means confirmed immediately')
  assert.equal(after.belongsTo, 'Robin')
})

// The same staleness, for the OWNER of user state (issue #449 follow-up, seen on the TCL
// 2026-10-01). A claim that auto-creates a person assigned it in the grant store, but the live
// connection kept the connect-time grant, so every position saved for the rest of that session
// was filed under the DEVICE, and the person - what the next connection reads as - never saw it.
test('IDENTITY: a claim that creates a person files later saves under that person, same connection', async (t) => {
  const { testnet, host } = await scaffold(t)
  const { client } = await pairAndConnect(testnet, host)
  t.after(() => client.close())
  const deviceKey = z32.encode(client.keyPair.publicKey)

  await client.setIdentity({ deviceName: 'Phone', userName: 'Robin' })
  const row = await host.grants.get(deviceKey)
  assert.ok(row.personId, 'the claim minted and assigned a person')

  await client.resumeSet({ trackId: 'trackA', positionMs: 30_000, playedAt: Date.now() })
  const asPerson = await host.userState.getResume('p:' + row.personId, 'trackA')
  assert.equal(asPerson?.positionMs, 30_000, 'saved under the person')
  assert.equal(await host.userState.getResume('d:' + deviceKey, 'trackA'), null, 'not under the device')
})

// The operator side of the same staleness: a change made on the DASHBOARD must reach a device
// that is already connected, next time it asks - without it having to reconnect first.
test('IDENTITY: an operator assignment reaches an ALREADY-connected device on its next read', async (t) => {
  const { testnet, host } = await scaffold(t)
  const { client } = await pairAndConnect(testnet, host)
  t.after(() => client.close())
  const deviceKey = z32.encode(client.keyPair.publicKey)

  await client.setIdentity({ deviceName: 'Phone', userName: 'Robin' })
  // The operator renames that person on the dashboard while the device stays connected.
  const person = await host.grants.personByName('Robin')
  await host.grants.renamePerson(person.id, 'Robin Hood')

  const after = await client.getIdentity()
  assert.equal(after.belongsTo, 'Robin Hood', 'the device sees the rename without reconnecting')
})

// Deleting a person is the dashboard's tidy-up for a row that lost its last device.
// Their personId is minted fresh and never reused, so anything still keyed to it would
// be unreachable from that moment on - a slow leak, and a lie, since the button says
// delete. So the delete takes the user state with it.
test('DELETING A PERSON purges their user state; a person still holding a device is refused', async (t) => {
  const { testnet, host } = await scaffold(t)
  const { client, key, person } = await settledUnderPerson(testnet, host)
  t.after(() => client.close())

  // Reconnect so this connection's owner is the PERSON, then leave history behind.
  await client.close()
  const back = new PearTuneClient({ keyPair: client.keyPair, bootstrap: testnet.bootstrap, log: QUIET })
  t.after(() => back.close())
  await back.connect({ hostKey: host.identity.publicKey, libraryId: host.libraryId })
  const { items } = await back.list({ type: 'tracks' })
  await back.favSet({ id: items[0].id, on: true })
  await back.resumeSet({ trackId: items[0].id, positionMs: 42_000 })

  const owner = 'p:' + person.id
  assert.deepEqual((await host.userState.listFavs(owner)).track, [items[0].id], 'history is there to lose')

  // While the device is live, the delete is refused - and nothing is purged, because the
  // guarded person delete runs FIRST and short-circuits.
  assert.equal((await host.deletePerson(person.id)).deleted, null, 'refused while a device holds them')
  assert.deepEqual((await host.userState.listFavs(owner)).track, [items[0].id], 'a refused delete purges nothing')

  // Revoke the device, and the person is now the empty row the dashboard offers to clear.
  await host.revokeDevice(key)
  const res = await host.deletePerson(person.id)
  assert.equal(res.deleted.id, person.id)
  assert.ok(res.purged >= 2, 'the favorite and the resume point went with them, got ' + res.purged)

  assert.equal(await host.grants.getPerson(person.id), null)
  assert.deepEqual((await host.userState.listFavs(owner)), { track: [], album: [], artist: [] })
  assert.equal(await host.userState.latestResume(owner), null)
})

// WHY THIS REPLACED TWO TESTS. The dashboard row used to be driven by the play SESSION, and both
// of the bugs those tests pinned came from that: a merged-mode phone writes to
// `session:merged:{owner}` on the ELECTED HOME and never touches the single-library row again, so
// the home host showed nothing while every other host showed its last single-library session
// forever (Tim: the Mac blank, the Umbrel displaying a track from days earlier); and a session left
// behind by a phone that had stopped read as "now playing" for as long as it sat there.
//
// The session no longer feeds this row at all (2026-07-28) - only a fresh report from the device
// does - so BOTH failures are now structurally impossible rather than guarded against. This test
// keeps the history and pins the rule that makes it so.
test('DASHBOARD now-playing: a session NEVER drives the row - not merged, not single, not stale', async (t) => {
  const { testnet, host } = await scaffold(t)
  const { client } = await pairAndConnect(testnet, host)
  t.after(() => client.close())

  const deviceKey = z32.encode(client.keyPair.publicKey)
  const ownerId = 'd:' + deviceKey
  const { items } = await client.list({ type: 'tracks' })
  const row = async () => (await host.listDevices()).find(d => d.deviceKey === deviceKey)

  // A single-library session, freshly written.
  await host.userState.claimSession(ownerId, deviceKey, 0, false)
  await host.userState.setSession(ownerId, deviceKey, {
    queue: [{ trackId: items[0].id, title: 'Yesterday', artist: 'Old' }], index: 0, playing: false
  }, false)
  assert.equal((await row()).nowPlaying, null, 'a single-library session shows nothing')

  // A merged session, written later - the one that used to win.
  await host.userState.claimSession(ownerId, deviceKey, 0, true)
  await host.userState.setSession(ownerId, deviceKey, {
    queue: [{ trackId: items[0].id, title: 'Right Now', artist: 'Live' }], index: 0, playing: true
  }, true)
  assert.equal((await row()).nowPlaying, null, 'a merged session shows nothing either')
  assert.equal((await row()).online, true, 'and the device is connected, so this is not the online check')

  // Only the device saying so puts a song on this dashboard.
  await client.nowPlaying({ trackId: items[0].id, title: 'Actually Playing', artist: 'The Phone', playing: true })
  const me = await row()
  assert.equal(me.nowPlaying.title, 'Actually Playing', 'the report is the only source')
  assert.equal(me.nowPlaying.reported, true)
})

// The dashboard renders a device photo as <img src="/api/device/avatar?id=KEY">. That src is
// identical on every 3s poll, so the browser never re-fetches it: a NEW photo kept rendering
// as the old one until you reloaded the page. The row now carries when the photo was written,
// which the dashboard puts in the URL - so a changed photo changes the src.
test('a device row reports WHEN its avatar was written, so the dashboard can bust its cache', async (t) => {
  const { testnet, host } = await scaffold(t)
  const { client } = await pairAndConnect(testnet, host)
  t.after(() => client.close())
  const deviceKey = z32.encode(client.keyPair.publicKey)

  const before = (await host.listDevices()).find(d => d.deviceKey === deviceKey)
  assert.equal(before.hasAvatar, false)
  assert.equal(before.avatarAt, 0, 'no photo, no timestamp')

  await client.setAvatar({ avatar: Buffer.from('first-photo').toString('base64') })
  const one = (await host.listDevices()).find(d => d.deviceKey === deviceKey)
  assert.equal(one.hasAvatar, true)
  assert.ok(one.avatarAt > 0, 'a photo has a timestamp')

  // The point: REPLACING the photo must move the timestamp, or the dashboard's <img> URL
  // stays the same and the browser keeps showing the previous picture.
  await new Promise(r => setTimeout(r, 1100)) // mtime granularity
  await client.setAvatar({ avatar: Buffer.from('second-photo-different').toString('base64') })
  const two = (await host.listDevices()).find(d => d.deviceKey === deviceKey)
  assert.ok(two.avatarAt > one.avatarAt, `avatarAt must advance on a new photo (${one.avatarAt} -> ${two.avatarAt})`)

  // THROUGH THE HTTP LAYER, which is where the first cut of this fix fell over: /api/state
  // whitelists the fields it forwards, so a field can exist on listDevices() and still never
  // reach the dashboard. Testing only the method above passed while the bug was fully intact.
  const { startDashboard } = require('../host/ui/server')
  const dash = await startDashboard({ host, bind: '127.0.0.1', port: 8791, password: '' })
  t.after(() => dash.close())
  const state = await fetch('http://127.0.0.1:8791/api/state').then(r => r.json())
  const row = state.devices.find(d => d.deviceKey === deviceKey)
  assert.equal(row.avatarAt, two.avatarAt, '/api/state forwards avatarAt, not just hasAvatar')
})

// Off-LAN on cellular, two diagnostics runs eight minutes apart on the SAME phone and the
// same DHT node: the first aborted the hole-punch against both hosts after ~11s, the second
// reached both in ~1.6s. The punch is INTERMITTENT on a carrier NAT. connect() used to make
// exactly one dial, so a blip became a hard failure the user had to work around by hand -
// while pairing had retried since #125.
test('CONNECT retries a dial that dies before it opens, and succeeds on a later attempt', async (t) => {
  const { testnet, host } = await scaffold(t)
  const { client } = await pairAndConnect(testnet, host)
  t.after(() => client.close())
  await client.close()

  const back = new PearTuneClient({ keyPair: client.keyPair, bootstrap: testnet.bootstrap, log: QUIET })
  t.after(() => back.close())

  // Kill the first two dials the moment they exist - a close BEFORE open, exactly what an
  // aborted hole-punch looks like from here.
  await back._ready()
  const real = back.dht.connect.bind(back.dht)
  let dials = 0
  back.dht.connect = (...args) => {
    const conn = real(...args)
    if (++dials <= 2) setImmediate(() => { try { conn.destroy() } catch {} })
    return conn
  }

  await back.connect({ hostKey: host.identity.publicKey, libraryId: host.libraryId })
  assert.equal(dials, 3, 'two dials died, the third connected')

  // And it is a REAL connection, not just a resolved promise.
  const { items } = await back.list({ type: 'tracks' })
  assert.ok(items.length > 0, 'the retried connection actually serves the library')
})

test('a connect that never opens reports UNREACHABLE, not "the host refused"', async (t) => {
  const { testnet } = await scaffold(t)
  const nobody = new PearTuneClient({ keyPair: hcrypto.keyPair(), bootstrap: testnet.bootstrap, log: QUIET })
  t.after(() => nobody.close())

  // A key nobody serves. The old code called this EREFUSED - "host refused the connection" -
  // which reads as a decision the host made. It cannot be: a hole-punch that never completes
  // closes exactly like a firewall deny, and asserting either is what #125 stopped doing for
  // pairing. The hyperdht code is kept for the bug report.
  const key = z32.encode(hcrypto.keyPair().publicKey)
  await assert.rejects(
    () => nobody.connect({ hostKey: key, libraryId: 'nope' }),
    (e) => {
      assert.equal(e.code, 'EUNREACHABLE', 'not EREFUSED: we cannot know the host decided anything')
      assert.ok('dhtCode' in e, 'and the hyperdht code survives for the report')
      return true
    }
  )
})


// #149 refactored connect() and silently dropped `this.conn = conn`. Nothing FUNCTIONAL broke
// in a single-host test - the media channel still worked off the local `conn` variable - but
// poolClient() in src/bare.js gates the merged view on `client.conn && !client.conn.destroyed`,
// so every pool host read as disconnected and the blended library showed "can't reach your
// libraries" while a raw dial reached the same host in the same instant. The connection object
// must be reachable from the client after connect.
test('connect() leaves the live connection on client.conn (poolClient depends on it)', async (t) => {
  const { testnet, host } = await scaffold(t)
  const { client } = await pairAndConnect(testnet, host)
  t.after(() => client.close())

  assert.ok(client.conn, 'client.conn is set after connect')
  assert.equal(client.conn.destroyed, false, 'and it is the LIVE connection, which poolClient checks')
})

// --- source swap push (stale ids must not strand a connected app) ---------------

test('SOURCE SWAP: setSource pushes "library:changed" to a connected device', async (t) => {
  const { testnet, host, dir } = await scaffold(t)
  const { client, paired } = await pairAndConnect(testnet, host)
  t.after(() => client.close())

  // Registered in presence before we swap (connect() resolves client-side first).
  await client.ping()

  // A second folder source, so the swap is real: new adapter, new scan, new ids.
  const otherDir = path.join(dir, 'other-music')
  await fsp.mkdir(otherDir, { recursive: true })
  await fsp.copyFile(path.join(dir, 'music', 'test-track.flac'), path.join(otherDir, 'other.flac'))

  // Arm BEFORE swapping so the push cannot be missed. Every id this device holds goes
  // stale at the swap - the push is what lets it reload instead of painting an error
  // (Tim, 2026-08-17, Jellyfin -> Navidrome mid-session).
  const pushed = oncePush(client, 'library:changed')
  await host.setSource({ kind: 'folder', roots: [otherDir] })

  const evt = await pushed
  assert.equal(evt.data.libraryId, paired.libraryId, 'self-describing: carries the libraryId')
  assert.equal(evt.data.source, 'folder', 'and names the new source kind')

  // And the library actually serves the NEW catalog on the same connection.
  const { items } = await client.list({ type: 'tracks' })
  assert.equal(items.length, 1)
})

test('per-person folders: a narrowing lands on a LIVE connection, and only that person shrinks', async (t) => {
  const { testnet, host, dir } = await scaffold(t)
  const musicDir = path.join(dir, 'music')
  await fsp.mkdir(path.join(musicDir, 'Kids'), { recursive: true })
  await fsp.mkdir(path.join(musicDir, 'Rock'), { recursive: true })
  await fsp.writeFile(path.join(musicDir, 'Kids', 'lullaby.mp3'), b4a.alloc(64 * 1024, 7))
  await fsp.writeFile(path.join(musicDir, 'Rock', 'anthem.mp3'), b4a.alloc(64 * 1024, 9))
  await host.adapter.scan()

  const a = await pairAndConnect(testnet, host) // to be narrowed
  const b = await pairAndConnect(testnet, host) // bystander
  t.after(() => a.client.close())
  t.after(() => b.client.close())

  const aKey = z32.encode(a.client.keyPair.publicKey)
  const wide = await a.client.list({ type: 'tracks' })
  assert.equal(wide.items.length, 3, 'the wide library: root track + Kids + Rock')
  const pathOf = (x) => host.adapter.tracks.get(x.id).path
  const rock = wide.items.find(x => pathOf(x) === 'Rock/anthem.mp3')

  const sam = await host.grants.addPerson('Sam')
  await host.assignDevice(aKey, sam.id)

  // A favorite of a soon-hidden track, filed AS SAM (after the assignment - state
  // follows the owner), to watch it leave the list (not the store).
  await a.client.favSet({ id: rock.id, on: true })

  const changed = new Promise((resolve) => { a.client.onPush = (m) => { if (m?.kind === 'grant:changed') resolve(m) } })
  const out = await host.setPersonPaths(sam.id, [{ root: host.adapter.roots[0], rel: 'Kids' }])
  assert.equal(out.refreshed, 1, "A's live connection took the narrowing in place")
  await withTimeout(changed, 4000)

  // The very next call is filtered - A never reconnected.
  const narrow = await a.client.list({ type: 'tracks' })
  assert.deepEqual(narrow.items.map(pathOf), ['Kids/lullaby.mp3'])
  assert.equal(await a.client.get({ id: rock.id }), null, 'a hidden id is no such track')
  await assert.rejects(
    withTimeout(a.client.stream({ trackId: rock.id }), 4000),
    'the hidden bytes themselves are refused'
  )
  assert.deepEqual((await a.client.favList()).track, [], 'the hidden favorite left the list on the way out')

  // The bystander is untouched, and so is the owner's view of the store.
  assert.equal((await b.client.list({ type: 'tracks' })).items.length, 3)

  // Widening back is one write, and the favorite comes back whole - it was
  // filtered, never deleted.
  await host.setPersonPaths(sam.id, null)
  assert.equal((await a.client.list({ type: 'tracks' })).items.length, 3)
  assert.deepEqual((await a.client.favList()).track, [rock.id])
})

test('per-person folders: revoke still cuts a narrowed device off within a second', async (t) => {
  const { testnet, host } = await scaffold(t)
  const a = await pairAndConnect(testnet, host)
  t.after(() => a.client.close())
  const aKey = z32.encode(a.client.keyPair.publicKey)

  const sam = await host.grants.addPerson('Sam')
  await host.assignDevice(aKey, sam.id)
  await host.setPersonPaths(sam.id, [{ root: host.adapter.roots[0], rel: 'nowhere' }])

  assert.equal(host.connections.count(aKey), 1)
  await host.revokeDevice(aKey)
  assert.equal(host.connections.count(aKey), 0, 'narrowed or not, the teeth are the same')
})

test('per-person folders: a window opened with paths mints an already-narrow grant - no wide moment', async (t) => {
  const { testnet, host, dir } = await scaffold(t)
  const musicDir = path.join(dir, 'music')
  await fsp.mkdir(path.join(musicDir, 'Kids'), { recursive: true })
  await fsp.writeFile(path.join(musicDir, 'Kids', 'lullaby.mp3'), b4a.alloc(64 * 1024, 7))
  await host.adapter.scan()

  const client = newClient(testnet)
  t.after(() => client.close())
  const link = host.startPairing({ paths: [{ root: host.adapter.roots[0], rel: 'Kids' }] })
  const paired = await client.pair(link, { label: 'guest-phone', platform: 'android' })
  await client.connect({ hostKey: paired.hostKey, libraryId: paired.libraryId })

  // The FIRST thing this device ever hears is already the narrow library.
  const { items } = await client.list({ type: 'tracks' })
  assert.deepEqual(items.map(x => host.adapter.tracks.get(x.id).path), ['Kids/lullaby.mp3'])

  const row = await host.grants.get(z32.encode(client.keyPair.publicKey))
  assert.deepEqual(row.paths, [{ root: host.adapter.roots[0], rel: 'Kids' }], 'the narrowing is on the grant from birth')

  // An owner window refuses to carry a narrowing - the owner is never filtered,
  // so accepting one would only record a lie.
  host.stopPairing()
  const ownerLink = host.startPairing({ owner: true, paths: [{ root: host.adapter.roots[0], rel: 'Kids' }] })
  assert.ok(ownerLink, 'owner + paths opens, with the paths dropped')
  // undefined in @peerloom/host: the window says nothing about folders.
  assert.equal(host.pairSession.paths ?? null, null)
})

// --- the requester closes the ask (proposal 2026-08-31) ----------------------

test('request gate: the row\'s requester may mark it added; nobody else, nothing else', async (t) => {
  const { testnet, host } = await scaffold(t)
  const asker = await pairAndConnect(testnet, host)
  const stranger = await pairAndConnect(testnet, host)
  t.after(() => asker.client.close())
  t.after(() => stranger.client.close())

  const filed = await asker.client.requestAdd({ kind: 'album', name: 'Kind of Blue', artist: 'Miles Davis' })
  assert.equal(filed.ok, true)

  // A stranger holding a full (non-owner) grant may not resolve somebody else's row.
  await assert.rejects(stranger.client.ownerResolveRequest({ id: filed.id, status: 'added' }), /owner only/)
  // The requester may not decline their own row through this gate - a decline is an
  // owner's answer, and withdrawing is what request.delete is for.
  await assert.rejects(asker.client.ownerResolveRequest({ id: filed.id, status: 'declined' }), /owner only/)

  // The requester marking their own pending row added is the whole feature.
  const closed = await asker.client.ownerResolveRequest({ id: filed.id, status: 'added' })
  assert.equal(closed.ok, true)
  assert.equal(closed.status, 'added')

  // Idempotence: a copy that is no longer pending is not rewritten.
  const again = await asker.client.ownerResolveRequest({ id: filed.id, status: 'added' })
  assert.equal(again.ok, false)

  const rows = await host.userState.listRequests()
  assert.equal(rows.find(r => r.id === filed.id).status, 'added')
})

test('two hosts, one ask: the answer on one closes the pending copy on the other', async (t) => {
  const { testnet, host } = await scaffold(t)

  // A second, independent host on the same testnet - a friend's machine.
  const dirB = await fsp.mkdtemp(path.join(os.tmpdir(), 'peartune-b-'))
  const musicB = path.join(dirB, 'music')
  await fsp.mkdir(musicB, { recursive: true })
  await fsp.writeFile(path.join(musicB, 'b-track.flac'), b4a.alloc(64 * 1024, 3))
  const hostB = new PearTuneHost({
    dataDir: path.join(dirB, 'host-data'),
    musicDir: musicB,
    libraryName: 'Library B',
    bootstrap: testnet.bootstrap,
    log: QUIET
  })
  await hostB.ready()
  t.after(async () => { await hostB.close(); await fsp.rm(dirB, { recursive: true, force: true }) })

  // One person, one device, paired to BOTH libraries; the same ask filed with both -
  // exactly what the worklet's merged requestAdd fan-out does.
  const keyPair = hcrypto.keyPair()
  const clients = []
  for (const h of [host, hostB]) {
    const c = new PearTuneClient({ keyPair, bootstrap: testnet.bootstrap, log: QUIET })
    const link = h.startPairing()
    const paired = await c.pair(link, { label: 'phone', platform: 'android' })
    await c.connect({ hostKey: paired.hostKey, libraryId: paired.libraryId })
    clients.push(c)
    t.after(() => c.close())
  }
  const [onA, onB] = clients
  const filedA = await onA.requestAdd({ kind: 'album', name: 'Blue Train', artist: 'Coltrane' })
  const filedB = await onB.requestAdd({ kind: 'album', name: 'Blue Train', artist: 'Coltrane' })

  // The owner of A answers on A ONLY - the dashboard path, which never reaches B.
  await host.resolveRequestAndNotify(filedA.id, 'added')

  // The requester's device collapses its per-host lists and closes what was
  // answered elsewhere - the exact steps src/bare.js requestList runs.
  const tagged = []
  for (const [lib, c] of [[host.libraryId, onA], [hostB.libraryId, onB]]) {
    for (const r of (await c.requestList()).requests) tagged.push({ ...r, libraryId: lib })
  }
  const collapsed = merge.collapseRequests(tagged)
  assert.equal(collapsed.length, 1, 'one ask, however many hosts it was filed with')
  const stale = merge.answeredElsewhere(collapsed)
  assert.deepEqual(stale, [{ libraryId: hostB.libraryId, id: filedB.id }])
  for (const s of stale) {
    const c = s.libraryId === hostB.libraryId ? onB : onA
    assert.equal((await c.ownerResolveRequest({ id: s.id, status: 'added' })).ok, true)
  }

  // Host B's owner queue no longer shows a pending copy of an answered ask.
  assert.equal((await hostB.userState.listRequests()).find(r => r.id === filedB.id).status, 'added')

  // And after the close, a re-list finds nothing left to heal.
  const tagged2 = []
  for (const [lib, c] of [[host.libraryId, onA], [hostB.libraryId, onB]]) {
    for (const r of (await c.requestList()).requests) tagged2.push({ ...r, libraryId: lib })
  }
  assert.deepEqual(merge.answeredElsewhere(merge.collapseRequests(tagged2)), [])
})

test('two hosts, one ask: a DECLINE on one leaves the other pending', async (t) => {
  const { testnet, host } = await scaffold(t)
  const dirB = await fsp.mkdtemp(path.join(os.tmpdir(), 'peartune-b2-'))
  const musicB = path.join(dirB, 'music')
  await fsp.mkdir(musicB, { recursive: true })
  await fsp.writeFile(path.join(musicB, 'b.flac'), b4a.alloc(64 * 1024, 3))
  const hostB = new PearTuneHost({ dataDir: path.join(dirB, 'host-data'), musicDir: musicB, libraryName: 'B', bootstrap: testnet.bootstrap, log: QUIET })
  await hostB.ready()
  t.after(async () => { await hostB.close(); await fsp.rm(dirB, { recursive: true, force: true }) })

  const keyPair = hcrypto.keyPair()
  const clients = []
  for (const h of [host, hostB]) {
    const c = new PearTuneClient({ keyPair, bootstrap: testnet.bootstrap, log: QUIET })
    const paired = await c.pair(h.startPairing(), { label: 'phone', platform: 'android' })
    await c.connect({ hostKey: paired.hostKey, libraryId: paired.libraryId })
    clients.push(c)
    t.after(() => c.close())
  }
  const [onA, onB] = clients
  await onA.requestAdd({ kind: 'album', name: 'X', artist: 'Y' })
  const filedB = await onB.requestAdd({ kind: 'album', name: 'X', artist: 'Y' })

  const filedA = (await onA.requestList()).requests[0]
  await host.resolveRequestAndNotify(filedA.id, 'declined')

  const tagged = []
  for (const [lib, c] of [[host.libraryId, onA], [hostB.libraryId, onB]]) {
    for (const r of (await c.requestList()).requests) tagged.push({ ...r, libraryId: lib })
  }
  assert.deepEqual(merge.answeredElsewhere(merge.collapseRequests(tagged)), [], 'a decline does not travel')
  assert.equal((await hostB.userState.listRequests()).find(r => r.id === filedB.id).status, 'pending')
})

// --- stream cancel (proposal 2026-08-31-stream-cancel) -----------------------

test('stream cancel: the host stops at the scrub, and the channel stays healthy', async (t) => {
  const { testnet, host } = await scaffold(t)
  const { client } = await pairAndConnect(testnet, host)
  t.after(() => client.close())

  const { items } = await client.list({ type: 'tracks' })
  const id = items[0].id

  // Cancel a quarter of the way in - the scrub. The promise RESOLVES with the
  // marker (never rejects: failover keys on stream failure, and a player hanging
  // up is the opposite of a host dying).
  let received = 0
  const p = client.stream({ trackId: id }, (chunk) => {
    received += chunk.length
    if (received > 256 * 1024) p.cancel()
  })
  const out = await withTimeout(p, 5000)
  assert.equal(out.cancelled, true)
  assert.ok(received < TRACK_BYTES, `the stream must not have completed (got ${received} of ${TRACK_BYTES})`)

  // The host forgot the pipe, and late chunks (if any raced the cancel) were
  // dropped without a pending entry to corrupt. A settle beat, then prove the
  // count stopped moving.
  const at = received
  await new Promise((resolve) => setTimeout(resolve, 500))
  assert.equal(received, at, 'no chunks after the cancel settled')

  // The same channel serves the next request in full - a cancel is one request
  // hanging up, not the connection.
  const whole = await withTimeout(client.stream({ trackId: id }), 15000)
  assert.equal(whole.length, TRACK_BYTES, 'a fresh stream on the same channel completes intact')

  // Cancelling a request that already finished is a harmless no-op.
  const done = client.stream({ trackId: id })
  await withTimeout(done, 15000)
  assert.equal(done.cancel(), false)
})

test('stream cancel: a cancel racing the open kills the stream at birth', async (t) => {
  const { testnet, host } = await scaffold(t)
  const { client } = await pairAndConnect(testnet, host)
  t.after(() => client.close())

  const { items } = await client.list({ type: 'tracks' })
  const id = items[0].id

  // The id the NEXT request will use, cancelled before the request exists - the
  // host must remember it (bounded) and kill the stream as it opens. The client
  // side then hears nothing at all: no chunks, no end, no err.
  client.send.cancel.send({ id: client._nextId })
  let received = 0
  const p = client.stream({ trackId: id }, (c) => { received += c.length })
  await new Promise((resolve) => setTimeout(resolve, 1500))
  assert.equal(received, 0, 'a pre-cancelled stream delivers nothing')
  assert.equal(p.cancel(), true, 'the local pending entry is still ours to clean up')
  assert.deepEqual(await p, { cancelled: true })
})
