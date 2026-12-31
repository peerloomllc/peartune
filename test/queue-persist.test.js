// The saved queue must survive a stop the user did not ask for (Tim, 2026-08-29).
//
// Repro on Jellyfin: artist -> Shuffle, screen off, pause, resume; when the song ended the
// queue was gone and the app came back empty. Two things stacked: shuffle never reached a
// freshly built player (the UI sends `shuffle` before `play`), so the array played IN ORDER
// from a random index and "ended" a few songs in; and every stop() - including the starve
// path when the idle link could not load the next track - deleted queue.json. Both are
// shell logic that no unit test can drive, so this pins the source the way
// track-menu.test.js does: the wiring, not the behaviour.

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')

const SHELL = fs.readFileSync(path.join(__dirname, '..', 'app', 'index.tsx'), 'utf8')
const BARE = fs.readFileSync(path.join(__dirname, '..', 'src', 'bare.js'), 'utf8')
const UI = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'App.jsx'), 'utf8')

// The body of a top-level `function name (` in the shell, up to the next blank-line-separated
// function. Crude, but the shell's functions are laid out that way.
function body (name) {
  const start = SHELL.indexOf(`\n  function ${name} (`)
  const alt = SHELL.indexOf(`\n  async function ${name} (`)
  const i = start === -1 ? alt : (alt === -1 ? start : Math.min(start, alt))
  assert.notEqual(i, -1, `no function ${name} in app/index.tsx - renamed?`)
  const next = SHELL.indexOf('\n  }\n', i)
  return SHELL.slice(i, next + 4)
}

test('stop() forgets the saved queue ONLY when told to', () => {
  const occurrences = SHELL.split("call('clearQueueState')").length - 1
  assert.equal(occurrences, 1, 'clearQueueState must be called from exactly one place, inside stop()')
  const stop = body('stop')
  assert.match(stop, /if \(forget\) call\('clearQueueState'\)/, 'the delete must be gated on { forget: true }')
})

test('the stops the user did not ask for keep the queue', () => {
  // The starve path and the end-of-playlist path must be plain stop() calls.
  assert.match(body('onStarved'), /\n    stop\(\)\n/, 'onStarved must not forget the queue')
  const ended = SHELL.slice(SHELL.indexOf('const playlistEnded ='), SHELL.indexOf('const playlistEnded =') + 650)
  assert.match(ended, /else \{ playOnOrStop\(\) \}/, 'the end of the playlist goes through playOnOrStop')
  assert.match(body('playOnOrStop'), /\{ stop\(\); return \}/, 'the end of the playlist must not forget the queue')
})

test('the deliberate discards still forget it', () => {
  for (const name of ['onHandedOff']) {
    assert.match(body(name), /stop\(\{ forget: true \}\)/, `${name} must forget the stale queue`)
  }
  assert.match(SHELL, /msg\.method === 'forget'\) stop\(\{ forget: true \}\)/, 'unpairing must forget the queue')
})

test('play() applies shuffle and repeat to the player it just built', () => {
  const play = body('play')
  assert.match(play, /ensurePlayer\(urls, index\)[\s\S]*px\(\)\?\.setShuffle\(shuffleRef\.current\)/, 'shuffle is not re-applied after ensurePlayer in play()')
  assert.match(play, /px\(\)\?\.setRepeatMode\(repeatRef\.current\)/, 'repeat is not re-applied in play()')
})

test('an empty snapshot never overwrites a saved queue, on either side', () => {
  const persist = body('persistQueue')
  assert.match(persist, /if \(!queueRef\.current\.length\) return/, 'the shell must not persist an empty queue')
  const i = BARE.indexOf('async saveQueueState (')
  const fn = BARE.slice(i, BARE.indexOf('\n  },', i))
  assert.match(fn, /if \(!items\.length\) return/, 'the worklet must refuse an empty snapshot')
})

test('the queue snapshot is written through a temp file and a rename', () => {
  const i = BARE.indexOf('async saveQueueState (')
  assert.notEqual(i, -1)
  const fn = BARE.slice(i, BARE.indexOf('\n  },', i))
  assert.match(fn, /queueFile\(\) \+ '\.tmp'/, 'no temp file')
  assert.match(fn, /fs\.renameSync\(tmp, queueFile\(\)\)/, 'no rename into place')
  assert.doesNotMatch(fn, /fs\.writeFileSync\(queueFile\(\)/, 'the final file must never be written directly')
})

test('the UI retries the restore when the host connects', () => {
  const i = UI.indexOf("on('host:connected'")
  const handler = UI.slice(i, UI.indexOf('\n      })', i))
  assert.match(handler, /call\('restore'\)/, 'host:connected must re-run restore')
})

// Seen on the TCL 2026-12-31 with several libraries: the UI asks for the queue at start and again
// for each library that connects. The runs overlapped, the first stopped before it told the page
// or went to the saved place, and the next one found a player and did neither.
test('restores that overlap still show the queue at its saved place', async () => {
  const handler = SHELL.match(/\n\s+restore: (\(\) => .*),\n/)[1]
  const src = (body('restoreQueue') + body('persistQueue')).replace(/: any|: string\[\]|: number \| null/g, '')
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

  async function run (startsMs, { failFirst = false } = {}) {
    const said = []
    const player = { current: null }
    let reads = 0
    const saved = { items: [{ id: 'a' }, { id: 'b' }], index: 1, positionMs: 42000 }
    const args = {
      player,
      restoring: { current: Promise.resolve() },
      indexRef: { current: 0 },
      queueRef: { current: [] },
      shuffleRef: { current: false },
      repeatRef: { current: 0 },
      mix: { current: null },
      playSeq: { current: 0 },
      lastPersist: { current: 0 },
      posRef: { current: 0 },
      switchDrain: { current: null },
      onHandedOff: () => {},
      call: async (method, a) => {
        if (method === 'saveQueueState') { said.push('saved ' + a.positionMs); return {} }
        await wait(3)
        if (method !== 'loadQueueState') return { url: 'u', port: 1 }
        if (failFirst && reads++ === 0) throw new Error('not reachable')
        return saved
      },
      ensurePlayer: async () => {
        await wait(20)
        player.current = { seekTo: (s) => said.push('at ' + s), pause: () => {} }
        setTimeout(() => persistQueue(), 0) // the player's first report, still at 0:00
        return player.current
      },
      px: () => null,
      announce: () => said.push('shown'),
      announceToUi: () => said.push('shown'),
      pushStatus: () => {},
      toWeb: () => {}
    }
    const [restore, persistQueue] = new Function(...Object.keys(args), src + '\nreturn [' + handler + ', persistQueue]')(...Object.values(args))
    await Promise.all(startsMs.map(async (ms) => { await wait(ms); return restore() }))
    await wait(5)
    return said
  }

  for (const starts of [[0], [0, 5], [0, 14], [0, 14, 28], [0, 5, 10, 15, 20, 25, 30]]) {
    const said = await run(starts)
    assert.ok(said.includes('shown'), `nobody told the page: ${starts}`)
    assert.equal(said.filter((x) => x === 'at 42').length, 1, `went to the saved place: ${starts}`)
    assert.ok(!said.includes('saved 0'), `the saved place was overwritten: ${starts}`)
  }
  assert.ok((await run([0, 1], { failFirst: true })).includes('at 42'), 'a failed run must not block the next')
})
