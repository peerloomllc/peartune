// The merged, deduped library index (multi-host step 2, proposal 2026-07-19). The dedup is
// LOSSY, so what's worth pinning: the SAME song on two hosts collapses to one entry keeping
// both copies (primary first), a genuine re-rip of a DIFFERENT length does NOT collapse, and a
// punctuation/"feat."/remaster variant of the same song DOES. Plus: sort by any field, the
// per-host filter, and best-connected-copy failover.

const test = require('node:test')
const assert = require('node:assert/strict')
const M = require('../worklet/merge')

// --- norm --------------------------------------------------------------------

test('norm folds case, punctuation, accents, leading "the", and feat/remaster tails', () => {
  assert.equal(M.norm('The Beatles'), 'beatles')
  assert.equal(M.norm('Beyoncé'), 'beyonce')
  assert.equal(M.norm('Sgt. Pepper’s!'), 'sgt pepper s')
  assert.equal(M.norm('OK Computer (2011 Remaster)'), 'ok computer')
  assert.equal(M.norm('Umbrella (feat. Jay-Z)'), 'umbrella')
  assert.equal(M.norm('  Radiohead  '), 'radiohead')
  assert.equal(M.norm(null), '')
})

// --- track dedup keying ------------------------------------------------------

const trk = (o) => ({ title: 'X', artist: 'A', album: 'B', track: 1, durationMs: 200000, ...o })

test('the same song matches across punctuation / feat / accent / remaster variants', () => {
  const a = trk({ artist: 'Beyoncé', album: 'Lemonade', title: 'Sorry' })
  const b = trk({ artist: 'Beyonce', album: 'Lemonade (Deluxe Edition)', title: 'Sorry (feat. someone)' })
  assert.equal(M.trackKey(a), M.trackKey(b))
})

test('a duration difference within the bucket still matches; a real re-rip of different length does NOT', () => {
  assert.equal(M.trackKey(trk({ durationMs: 200000 })), M.trackKey(trk({ durationMs: 201500 })))
  assert.notEqual(M.trackKey(trk({ durationMs: 200000 })), M.trackKey(trk({ durationMs: 240000 })))
})

test('different track numbers or albums keep distinct keys', () => {
  assert.notEqual(M.trackKey(trk({ track: 1 })), M.trackKey(trk({ track: 2 })))
  assert.notEqual(M.trackKey(trk({ album: 'B' })), M.trackKey(trk({ album: 'C' })))
})

// --- buildIndex: the merge ---------------------------------------------------

const umbrel = {
  libraryId: 'libU',
  artists: [{ id: 'u-ar', name: 'Radiohead', coverId: 'uc0', albumCount: 5 }],
  albums: [
    { id: 'u-al1', name: 'OK Computer', artist: 'Radiohead', year: 1997, coverId: 'uc1', songCount: 12 },
    { id: 'u-al2', name: 'Kid A', artist: 'Radiohead', year: 2000, coverId: 'uc2', songCount: 10 }
  ],
  tracks: [
    { id: 'u-t1', title: 'Airbag', artist: 'Radiohead', album: 'OK Computer', track: 1, year: 1997, durationMs: 284000, coverId: 'uc1', suffix: 'mp3', size: 6800000 }
  ],
  genres: [{ id: 'u-g1', name: 'Rock', coverId: 'uc1' }]
}
const mac = {
  libraryId: 'libM',
  artists: [{ id: 'm-ar', name: 'The Radiohead', coverId: 'mc0', albumCount: 1 }], // "The " folds -> same artist
  albums: [
    // Same album as Umbrel's OK Computer, remaster-tagged + more complete -> should merge, Mac
    // primary (more songs). (A qualifier norm strips: "(2011 Remaster)". A NON-standard suffix
    // like "(OKNOTOK)" is a genuinely different reissue and deliberately does NOT merge.)
    { id: 'm-al1', name: 'OK Computer (2011 Remaster)', artist: 'radiohead', year: 1997, coverId: 'mc1', songCount: 15 }
  ],
  tracks: [
    // Same Airbag, lossless -> merges with Umbrel's, Mac becomes primary (lossless)
    { id: 'm-t1', title: 'Airbag', artist: 'Radiohead', album: 'OK Computer', track: 1, year: 1997, durationMs: 285000, coverId: 'mc1', suffix: 'flac', size: 30000000 }
  ],
  genres: [{ id: 'm-g1', name: 'rock', coverId: 'mc1' }]
}

test('buildIndex merges the same album across hosts, keeping both copies (primary = most complete)', () => {
  const ix = M.buildIndex([umbrel, mac])
  const ok = ix.albums.filter((a) => M.norm(a.name).startsWith('ok computer'))
  assert.equal(ok.length, 1, 'OK Computer appears once, not twice')
  const merged = ok[0]
  assert.equal(merged.libraryId, 'libM', 'the more-complete (Mac) copy is primary')
  assert.equal(merged.songCount, 15, 'songCount is the max across copies')
  assert.deepEqual(merged.copies.map((c) => c.libraryId), ['libM', 'libU'], 'both copies kept, primary first')
})

test('buildIndex merges a track across hosts, primary = lossless, both copies retained', () => {
  const ix = M.buildIndex([umbrel, mac])
  const airbags = ix.tracks.filter((t) => t.title === 'Airbag')
  assert.equal(airbags.length, 1)
  const t = airbags[0]
  assert.equal(t.libraryId, 'libM', 'lossless (Mac flac) is primary')
  assert.deepEqual(t.copies.map((c) => c.libraryId), ['libM', 'libU'])
  assert.equal(t.copies[0].suffix, 'flac')
})

test('buildIndex folds "The Radiohead" into "Radiohead" and recomputes albumCount from merged albums', () => {
  const ix = M.buildIndex([umbrel, mac])
  const radios = ix.artists.filter((a) => M.norm(a.name) === 'radiohead')
  assert.equal(radios.length, 1, 'one Radiohead, not two')
  // merged albums under Radiohead: OK Computer (merged) + Kid A = 2
  assert.equal(radios[0].albumCount, 2, 'albumCount reflects the deduped album set')
  assert.deepEqual(radios[0].copies.map((c) => c.libraryId), ['libU', 'libM'])
})

test('buildIndex keeps the genre of a track, for Keep playing', () => {
  const tracks = [{ id: 't1', title: 'A', artist: 'B', album: 'C', genre: 'Rock' }, { id: 't2', title: 'D', artist: 'B', album: 'C', track: 2 }]
  const ix = M.buildIndex([{ libraryId: 'libA', tracks }])
  assert.deepEqual(ix.tracks.map((t) => t.genre), ['Rock', null])
})

test('buildIndex merges genres case-insensitively', () => {
  const ix = M.buildIndex([umbrel, mac])
  assert.equal(ix.genres.filter((g) => M.norm(g.name) === 'rock').length, 1)
})

test('buildIndex tolerates a host with missing lists and an empty catalog set', () => {
  assert.deepEqual(M.buildIndex([]), { artists: [], albums: [], tracks: [], genres: [] })
  const ix = M.buildIndex([{ libraryId: 'x', albums: [{ id: 'a', name: 'Solo', artist: 'Q', year: 0, songCount: 1 }] }])
  assert.equal(ix.albums.length, 1)
  assert.equal(ix.tracks.length, 0)
})

// --- sort / filter / bestCopy ------------------------------------------------

test('mergeAlbums keeps the NEWEST addedAt across copies, and sortItems orders by it', () => {
  const a = [
    { id: 'u', libraryId: 'libU', name: 'OK Computer', artist: 'Radiohead', year: 1997, songCount: 12, addedAt: 1000 },
    { id: 'm', libraryId: 'libM', name: 'OK Computer', artist: 'Radiohead', year: 1997, songCount: 12, addedAt: 5000 }, // newer copy
    { id: 'k', libraryId: 'libU', name: 'Kid A', artist: 'Radiohead', year: 2000, songCount: 10, addedAt: 9000 }
  ]
  const merged = M.mergeAlbums(a)
  const ok = merged.find((x) => M.norm(x.name).startsWith('ok computer'))
  assert.equal(ok.addedAt, 5000, 'the newer copy\'s addedAt wins')
  // Recently-added order (desc): Kid A (9000) before OK Computer (5000)
  assert.deepEqual(M.sortItems(merged, 'added', 'desc').map((x) => x.name), ['Kid A', 'OK Computer'])
})

test('mergeAlbums addedAt is null when no copy has one', () => {
  const merged = M.mergeAlbums([{ id: 'x', libraryId: 'libU', name: 'Solo', artist: 'Q', year: 0, songCount: 1 }])
  assert.equal(merged[0].addedAt, null)
})

test('sortItems sorts by any field, both directions, using normalized text', () => {
  const albums = [
    { name: 'Kid A', year: 2000 },
    { name: 'The Bends', year: 1995 },
    { name: 'Amnesiac', year: 2001 }
  ]
  assert.deepEqual(M.sortItems(albums, 'name', 'asc').map((a) => a.name), ['Amnesiac', 'The Bends', 'Kid A']) // "the" folded
  assert.deepEqual(M.sortItems(albums, 'year', 'desc').map((a) => a.year), [2001, 2000, 1995])
})

test('filterByLibrary narrows to a host, and _all/none returns everything', () => {
  const ix = M.buildIndex([umbrel, mac])
  const onlyMac = M.filterByLibrary(ix.albums, 'libM')
  assert.ok(onlyMac.every((a) => a.copies.some((c) => c.libraryId === 'libM')))
  // Kid A is only on Umbrel, so it's excluded from the Mac filter
  assert.ok(!onlyMac.some((a) => a.name === 'Kid A'))
  assert.equal(M.filterByLibrary(ix.albums, '_all').length, ix.albums.length)
  assert.equal(M.filterByLibrary(ix.albums, null).length, ix.albums.length)
})

test('bestCopy prefers a connected host, falls back in order, and defaults to primary', () => {
  const ix = M.buildIndex([umbrel, mac])
  const airbag = ix.tracks.find((t) => t.title === 'Airbag') // copies: [libM(primary), libU]
  assert.equal(M.bestCopy(airbag, new Set(['libM', 'libU'])).libraryId, 'libM', 'primary when online')
  assert.equal(M.bestCopy(airbag, new Set(['libU'])).libraryId, 'libU', 'fails over when primary offline')
  assert.equal(M.bestCopy(airbag, new Set()).libraryId, 'libM', 'none online -> primary (caller handles the error)')
  assert.equal(M.bestCopy(airbag).libraryId, 'libM', 'no connected set -> primary')
  assert.equal(M.bestCopy(null), null)
})

// The switcher is a SOURCE control, not just a view filter (Tim, 2026-07-28). Filtering to a
// library used to narrow the list while playback still came from the primary copy - so on a setup
// where one library's music is a subset of another's, "switch to the Mac and play" streamed from
// the Umbrel and the now-playing row correctly named a library the person had not picked.
test('bestCopy honours a preferred library, but never at the cost of playability', () => {
  const ix = M.buildIndex([umbrel, mac])
  const airbag = ix.tracks.find((t) => t.title === 'Airbag') // copies: [libM(primary), libU]
  const both = new Set(['libM', 'libU'])

  // The whole point: the non-primary copy wins when the person asked for that library.
  assert.equal(M.bestCopy(airbag, both, 'libU').libraryId, 'libU', 'preferred beats primary')
  assert.equal(M.bestCopy(airbag, both, 'libM').libraryId, 'libM', 'preferring the primary is a no-op')

  // A PREFERENCE, not a rule. Every one of these must still return something playable, or the
  // filter would turn an offline host into silence instead of a fallback.
  assert.equal(M.bestCopy(airbag, new Set(['libM']), 'libU').libraryId, 'libM',
    'preferred host offline -> normal order, not null')
  assert.equal(M.bestCopy(airbag, both, 'libNOPE').libraryId, 'libM',
    'preferring a library that does not hold this track -> normal order')
  assert.equal(M.bestCopy(airbag, both, null).libraryId, 'libM', 'no preference -> unchanged')
  assert.equal(M.bestCopy(airbag, new Set(), 'libU').libraryId, 'libM',
    'nothing online -> primary, preference cannot conjure a connection')
})

// --- collapseRequests (blended-library requests, P1) ------------------------
// In a blend a request is filed with every connected host, so the requester's "Your
// requests" would show the same ask N times. collapseRequests folds them to one row with
// the BEST status (added > pending > declined) and which libraries.

test('collapseRequests folds the same ask across hosts into one row', () => {
  const rows = [
    { id: 'a', kind: 'album', name: 'In Rainbows', artist: 'Radiohead', status: 'pending', createdAt: 100, libraryId: 'libU', libraryName: 'Umbrel' },
    { id: 'b', kind: 'album', name: 'in rainbows', artist: 'radiohead!', status: 'pending', createdAt: 90, libraryId: 'libM', libraryName: 'Mac' }
  ]
  const out = M.collapseRequests(rows)
  assert.equal(out.length, 1)
  assert.deepEqual(out[0].libraries.sort(), ['Mac', 'Umbrel'])
  // refs carry every per-host (libraryId, id), so REMOVE can delete on all of them
  assert.deepEqual(out[0].refs.map(x => x.id).sort(), ['a', 'b'])
  assert.deepEqual(out[0].refs.map(x => x.libraryId).sort(), ['libM', 'libU'])
})

test('collapseRequests shows the BEST status - if any host added it, the music is coming', () => {
  const rows = [
    { kind: 'album', name: 'X', artist: 'Y', status: 'pending', createdAt: 1, libraryName: 'A' },
    { kind: 'album', name: 'X', artist: 'Y', status: 'added', createdAt: 2, libraryName: 'B' },
    { kind: 'album', name: 'X', artist: 'Y', status: 'declined', createdAt: 3, libraryName: 'C' }
  ]
  assert.equal(M.collapseRequests(rows)[0].status, 'added')
  // pending beats declined when nothing is added
  const noAdd = rows.filter((r) => r.status !== 'added')
  assert.equal(M.collapseRequests(noAdd)[0].status, 'pending')
  // all declined -> declined
  assert.equal(M.collapseRequests(rows.filter((r) => r.status === 'declined'))[0].status, 'declined')
})

test('collapseRequests keeps DIFFERENT asks separate and sorts newest first', () => {
  const rows = [
    { kind: 'album', name: 'Old', artist: 'Z', status: 'pending', createdAt: 10, libraryName: 'A' },
    { kind: 'album', name: 'New', artist: 'Z', status: 'pending', createdAt: 20, libraryName: 'A' },
    { kind: 'track', name: 'Old', artist: 'Z', status: 'pending', createdAt: 15, libraryName: 'A' } // kind differs
  ]
  const out = M.collapseRequests(rows)
  assert.equal(out.length, 3)
  assert.equal(out[0].name, 'New') // newest first
})

test('collapseRequests handles empty / null safely', () => {
  assert.deepEqual(M.collapseRequests([]), [])
  assert.deepEqual(M.collapseRequests(null), [])
  assert.deepEqual(M.collapseRequests([null, undefined]), [])
})

// --- the OWNER's side of the same fold (2026-07-25) -------------------------
// You > Manage folds the queue across every library the owner holds, so one resolve can clear
// every copy of a fanned-out ask. That view is a to-do list, so its ranking is inverted: still
// pending anywhere = still work.

test('collapseRequests pendingWins keeps an ask visible while ANY library still has it pending', () => {
  const rows = [
    { id: 'a', kind: 'album', name: 'X', artist: 'Y', status: 'added', createdAt: 2, libraryId: 'libU', libraryName: 'Umbrel' },
    { id: 'b', kind: 'album', name: 'X', artist: 'Y', status: 'pending', createdAt: 1, libraryId: 'libM', libraryName: 'Mac' }
  ]
  // The requester sees the good news; the owner still sees work to do.
  assert.equal(M.collapseRequests(rows)[0].status, 'added')
  assert.equal(M.collapseRequests(rows, { pendingWins: true })[0].status, 'pending')
  // Fully resolved everywhere -> off the queue (added outranks declined, so it reads as handled).
  const done = rows.map((r) => ({ ...r, status: r.id === 'a' ? 'added' : 'declined' }))
  assert.equal(M.collapseRequests(done, { pendingWins: true })[0].status, 'added')
})

test('resolveTargets fans a resolve to every PENDING copy and no other', () => {
  const row = {
    id: 'a',
    refs: [
      { libraryId: 'libU', id: 'a', status: 'pending' },
      { libraryId: 'libM', id: 'b', status: 'pending' },
      { libraryId: 'libS', id: 'c', status: 'declined' } // already handled elsewhere - leave it
    ]
  }
  assert.deepEqual(M.resolveTargets(row, 'libU'), [{ libraryId: 'libU', id: 'a' }, { libraryId: 'libM', id: 'b' }])
  // No refs (single-host read / an older row shape): the row's own id on the active library.
  assert.deepEqual(M.resolveTargets({ id: 'z' }, 'libU'), [{ libraryId: 'libU', id: 'z' }])
  assert.deepEqual(M.resolveTargets({ id: 'z', libraryId: 'libM' }, 'libU'), [{ libraryId: 'libM', id: 'z' }])
  // Nothing resolvable: every copy settled, or no id at all.
  assert.deepEqual(M.resolveTargets({ refs: [{ libraryId: 'libU', id: 'a', status: 'added' }] }, 'libU'), [])
  assert.deepEqual(M.resolveTargets({}, 'libU'), [])
  assert.deepEqual(M.resolveTargets(undefined, null), [])
})

test('collapseRequests refs carry each copy status, so a resolve touches only the pending ones', () => {
  const rows = [
    { id: 'a', kind: 'track', name: 'Weird Fishes', artist: 'Radiohead', status: 'declined', createdAt: 2, libraryId: 'libU', libraryName: 'Umbrel' },
    { id: 'b', kind: 'track', name: 'weird fishes', artist: 'Radiohead', status: 'pending', createdAt: 1, libraryId: 'libM', libraryName: 'Mac' }
  ]
  const out = M.collapseRequests(rows, { pendingWins: true })
  assert.equal(out.length, 1)
  const pendingRefs = out[0].refs.filter((x) => x.status === 'pending')
  // An "added" fan-out must not rewrite the copy another owner already declined.
  assert.deepEqual(pendingRefs.map((x) => x.libraryId), ['libM'])
  assert.deepEqual(out[0].libraries.sort(), ['Mac', 'Umbrel'])
})

// --- a merged TRACK carries its date (2026-07-27) -----------------------------
//
// mergeAlbums has always kept addedAt; mergeTracks dropped it, so every merged track sorted as 0
// and a Songs "Recently added" order was impossible. Same rule as albums: the NEWEST across copies.

test('a merged track takes the NEWEST addedAt across its copies', () => {
  const ix = M.buildIndex([
    { libraryId: 'libA', artists: [], albums: [], genres: [], tracks: [{ id: 'a1', libraryId: 'libA', title: 'Weird Fishes', artist: 'Radiohead', album: 'In Rainbows', addedAt: 1000 }] },
    { libraryId: 'libB', artists: [], albums: [], genres: [], tracks: [{ id: 'b1', libraryId: 'libB', title: 'weird fishes', artist: 'radiohead', album: 'in rainbows', addedAt: 5000 }] }
  ])
  assert.equal(ix.tracks.length, 1, 'the two copies deduped')
  assert.equal(ix.tracks[0].addedAt, 5000, 'the newer copy dates the merged track')
})

test('a merged track with no dated copy reports null, not 0', () => {
  // null is "we do not know"; 0 is a real 1970 timestamp. The shelf's age test treats both as
  // not-recent, but only one of them is honest.
  const ix = M.buildIndex([
    { libraryId: 'libA', artists: [], albums: [], genres: [], tracks: [{ id: 'a1', libraryId: 'libA', title: 'X', artist: 'Y', album: 'Z' }] }
  ])
  assert.equal(ix.tracks[0].addedAt, null)
})

test('sortItems orders tracks by added, both directions', () => {
  const rows = [
    { title: 'old', addedAt: 100 },
    { title: 'new', addedAt: 900 },
    { title: 'mid', addedAt: 500 }
  ]
  assert.deepEqual(M.sortItems(rows, 'added', 'desc').map(r => r.title), ['new', 'mid', 'old'])
  assert.deepEqual(M.sortItems(rows, 'added', 'asc').map(r => r.title), ['old', 'mid', 'new'])
})

// --- the requester closes the ask (proposal 2026-08-31) ----------------------

test('answeredElsewhere: an ask added on one library names its pending sibling copies', () => {
  const rows = M.collapseRequests([
    { kind: 'album', name: 'X', artist: 'Y', status: 'added', libraryId: 'libA', id: 'a1', createdAt: 2 },
    { kind: 'album', name: 'X', artist: 'Y', status: 'pending', libraryId: 'libB', id: 'b1', createdAt: 1 },
    { kind: 'album', name: 'X', artist: 'Y', status: 'pending', libraryId: 'libC', id: 'c1', createdAt: 1 }
  ])
  assert.deepEqual(M.answeredElsewhere(rows).sort((x, y) => x.id.localeCompare(y.id)), [
    { libraryId: 'libB', id: 'b1' },
    { libraryId: 'libC', id: 'c1' }
  ])
})

test('answeredElsewhere: a decline does NOT travel - another owner may still add it', () => {
  const rows = M.collapseRequests([
    { kind: 'album', name: 'X', artist: 'Y', status: 'declined', libraryId: 'libA', id: 'a1', createdAt: 2 },
    { kind: 'album', name: 'X', artist: 'Y', status: 'pending', libraryId: 'libB', id: 'b1', createdAt: 1 }
  ])
  assert.deepEqual(M.answeredElsewhere(rows), [])
})

test('answeredElsewhere: nothing to close when nothing is answered, or nothing is pending', () => {
  const allPending = M.collapseRequests([
    { kind: 'album', name: 'X', artist: 'Y', status: 'pending', libraryId: 'libA', id: 'a1' },
    { kind: 'album', name: 'X', artist: 'Y', status: 'pending', libraryId: 'libB', id: 'b1' }
  ])
  assert.deepEqual(M.answeredElsewhere(allPending), [])
  const allDone = M.collapseRequests([
    { kind: 'album', name: 'X', artist: 'Y', status: 'added', libraryId: 'libA', id: 'a1' },
    { kind: 'album', name: 'X', artist: 'Y', status: 'added', libraryId: 'libB', id: 'b1' }
  ])
  assert.deepEqual(M.answeredElsewhere(allDone), [])
  assert.deepEqual(M.answeredElsewhere([{ status: 'added' }]), [], 'a row with no refs closes nothing')
  assert.deepEqual(M.answeredElsewhere(null), [])
})
