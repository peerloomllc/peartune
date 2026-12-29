const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const read = (...p) => fs.readFileSync(path.join(__dirname, '..', ...p), 'utf8')
const APP = read('src', 'ui', 'App.jsx')
const SPEAKERS = read('host', 'ui', 'app', 'SpeakersPanel.jsx')
const DASH_APP = read('host', 'ui', 'app', 'App.jsx')
const SOURCE = read('host', 'ui', 'app', 'SourcePanel.jsx')
const BOOKS = read('host', 'ui', 'app', 'BooksPanel.jsx')
const PAIR = read('host', 'ui', 'app', 'Pair.jsx')

test('SpeakersPanel save includes ledStyle and haConfigDir and clears busy in finally', () => {
  assert.match(SPEAKERS, /const body = \{ enabled: cfg\.enabled, baseUrl: cfg\.baseUrl, ledStyle: cfg\.ledStyle, haConfigDir: cfg\.haConfigDir, castAddress: cfg\.castAddress \}/)
  assert.match(SPEAKERS, /finally \{\s*setBusy\(null\)\s*\}/)
})

test('PendingCard offers New person when renamed with no existing holders', () => {
  assert.match(DASH_APP, /\{\(holders\.length > 0 \|\| renamed\) && <button className='ghost'/)
})

test('SourcePanel controls password and apiKey inputs and clears busy in finally', () => {
  assert.match(SOURCE, /type='password' value=\{c\.password \|\| ''\}/)
  assert.match(SOURCE, /type='password' value=\{c\.apiKey \|\| ''\}/)
  assert.match(SOURCE, /finally \{\s*setBusy\(null\)\s*\}/)
  assert.match(BOOKS, /finally \{\s*setBusy\(null\)\s*\}/)
  assert.match(PAIR, /finally \{\s*setBusy\(false\)\s*\}/)
})

test('App.jsx uses toast() instead of raw setNote(string) on failed favorite toggle', () => {
  assert.doesNotMatch(APP, /setNote\(favSupported/)
  assert.match(APP, /toast\(favSupported \? 'Could not update favorite' : 'Favorites need a server update', true\)/)
})

test('App.jsx syncs cellular and useRelay toggles back to state.settings', () => {
  assert.match(APP, /onToggleCellular=\{\(on\) => setState/)
  assert.match(APP, /onToggleRelay=\{\(on\) => setState/)
  assert.match(APP, /onToggleCellular\?\.\(on\)/)
  assert.match(APP, /onToggleRelay\?\.\(on\)/)
})

test('App.jsx PlaylistScreen removeAt reads latest plRef and clears timers on unmount', () => {
  const idx = APP.indexOf('function PlaylistScreen')
  const block = APP.slice(idx, idx + 2200)
  assert.match(block, /const plRef = useRef\(pl\)/)
  assert.match(block, /removeTimers\.current\.forEach\(clearTimeout\)/)
  assert.match(block, /const cur = plRef\.current/)
})

test('App.jsx guards loadAlbums, runSearch and loadOwnerDevices with sequence counters', () => {
  assert.match(APP, /const albumsSeq = useRef\(0\)/)
  assert.match(APP, /const searchSeq = useRef\(0\)/)
  assert.match(APP, /const ownerDevSeq = useRef\(0\)/)
})

test('App.jsx handles Android Back for bottom sheets, refresh on genres and guarded moreBooks', () => {
  const backBlock = APP.slice(APP.indexOf('const navRef = useRef({})'), APP.indexOf('const navRef = useRef({})') + 2600)
  for (const name of ['display', 'addingTo', 'naming', 'relayAsk', 'speakerOpen', 'speedOpen', 'bookmarksOpen', 'chaptersOpen', 'lyricsOpen', 'sleepOpen']) {
    assert.match(backBlock, new RegExp(`if \\(n\\.${name}\\)`), `expected Back handler for ${name}`)
  }
  assert.match(APP, /if \(browse === 'genres'\) return showGenres\(true\)/)
  assert.match(APP, /const moreBooksBusy = useRef\(false\)/)
})

test('App.jsx castToggle reverts to captured prev state on error', () => {
  const idx = APP.indexOf('async function castToggle')
  const block = APP.slice(idx, idx + 450)
  assert.match(block, /const prev = castPausedRef\.current/)
  assert.match(block, /if \(!r\?\.ok\) setCastPaused\(prev\)/)
})

test('QueueScreen declares dragRef before its empty-queue early return', () => {
  const idx = APP.indexOf('function QueueScreen')
  const block = APP.slice(idx, idx + 500)
  const refPos = block.indexOf('const dragRef = useRef(null)')
  const retPos = block.indexOf('if (!items.length)')
  assert.ok(refPos >= 0 && retPos >= 0 && refPos < retPos, 'dragRef must run before early return')
})
