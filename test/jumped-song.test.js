// A jump in a transcode puts a source into the player that starts at the jump (seekTo in
// app/index.tsx). It used to stay there, so the song started at the jump when it came round
// again. Seen on the TCL 2026-12-31. These run the shell's own functions with a stand-in player.

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const { wantsToPlay } = require('../app/refused')

const SHELL = fs.readFileSync(path.join(__dirname, '..', 'app', 'index.tsx'), 'utf8')

function source (name) {
  const i = SHELL.search(new RegExp(`\\n  (async )?function ${name} \\(`))
  assert.notEqual(i, -1, `no function ${name} in app/index.tsx - renamed?`)
  return SHELL.slice(i, SHELL.indexOf('\n  }\n', i) + 4)
    .replace('(ms: number, { forcePlay = false }: { forcePlay?: boolean } = {})', '(ms, { forcePlay = false } = {})')
    .replace(/: (any|string)\b/g, '')
}

// A shell with three songs. `transcodes` false = the original file, which jumps by itself.
function shell ({ transcodes = true, playing = true } = {}) {
  const did = []
  const player = {
    current: {
      playing,
      currentStatus: { playWhenReady: playing },
      play: () => did.push('play'),
      pause: () => did.push('pause'),
      seekTo: (s) => did.push('to ' + s)
    }
  }
  const args = {
    player,
    wantsToPlay,
    baseOffsetMs: { current: 0 },
    jumped: { current: null },
    jumpClock: { current: null },
    seekSwap: { current: { busy: false, pending: null } },
    castMode: { current: false },
    manualNav: { current: 0 },
    queueRef: { current: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] },
    urlsRef: { current: ['/a', '/b', '/c'] },
    indexRef: { current: 1 },
    leaveHeldBy: () => false,
    call: async (_, { trackId, positionMs }) => ({ url: s.transcodes ? `/${trackId}?t=${positionMs}` : null }),
    px: () => ({
      swapQueueSources: (list, at) => did.push('load ' + list.map((x) => x.uri).join(' ') + ' at ' + at),
      skipToPrevious: () => did.push('previous')
    })
  }
  const names = ['seekTo', 'loadOwnSource', 'startedOver', 'prev']
  const s = {
    transcodes,
    did,
    ...args,
    ...new Function(...Object.keys(args), names.map(source).join('\n') + `\nreturn { ${names} }`)(...Object.values(args))
  }
  return s
}
const own = 'load /a /b /c at 1'

test('a jump in a transcode loads a source that starts there', async () => {
  const s = shell()
  await s.seekTo(60000)
  assert.deepEqual(s.did, ['load /a /b?t=60000 /c at 1', 'play'])
  assert.equal(s.baseOffsetMs.current, 60000)
  assert.equal(s.jumped.current, '/b')
})

test('Previous in a jumped song goes to its start, and to the song before from there', async () => {
  const s = shell()
  await s.seekTo(60000)
  s.did.length = 0
  s.prev()
  assert.deepEqual(s.did, [own, 'play'])
  assert.equal(s.baseOffsetMs.current, 0)
  s.prev()
  assert.equal(s.did.at(-1), 'previous')
})

test('a jumped song that is paused stays paused', async () => {
  const s = shell({ playing: false })
  await s.seekTo(60000)
  s.did.length = 0
  s.prev()
  assert.deepEqual(s.did, [own, 'pause'])
})

test('repeat one starts a jumped song from its beginning', async () => {
  const s = shell()
  await s.seekTo(60000)
  // The old source still reports 0:42 once, then the new one counts from 0 and ends at 0:30.
  for (const at of [42, 0, 0.5, 15, 30]) assert.equal(s.startedOver({ currentTime: at }), false, `at ${at}`)
  assert.equal(s.startedOver({ currentTime: 0.2 }), true)
  // In another song the clock may run back as it likes.
  s.indexRef.current = 2
  assert.equal(s.startedOver({ currentTime: 0 }), false)
})

test('coming back to a jumped song loads its own source', () => {
  // The status listener is no function of its own, so this pins the line.
  const i = SHELL.indexOf('indexRef.current = i\n')
  assert.match(SHELL.slice(i, i + 300), /if \(urlsRef\.current\[i\] === jumped\.current\) loadOwnSource\(\)/)
  assert.match(SHELL, /\n        if \(startedOver\(s\)\) loadOwnSource\(\)\n/)
})

test('a jump by the player itself never runs on a source that starts late', async () => {
  const s = shell()
  await s.seekTo(60000)
  s.did.length = 0
  s.transcodes = false // back on Wi-Fi: the original file from now on
  await s.seekTo(20000)
  assert.deepEqual(s.did, [own, 'play', 'to 20'])
  assert.equal(s.baseOffsetMs.current, 0)
})
