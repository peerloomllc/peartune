// Per-library relay-audio consent (proposal 2026-07-29-relay-audio-consent).
//
// Three things are pinned here, and each one is a silent failure if it regresses:
//
//   1. the policy itself - what plays, what asks, what is refused
//   2. that AUDIO ONLY is gated. Decision 1 (Tim, 2026-07-29) allows browse, search and
//      artwork over the relay without a prompt, DISCLOSED on the privacy page. A later
//      "let's tighten this up" that routes art or metadata through the gate would make
//      that page inaccurate, which is worse than the looser behavior.
//   3. that patches/hyperswarm+*.patch is applied. Without it Hyperswarm never hands our
//      relayThrough callback a peerInfo, so nothing is ever recorded as relayed, so
//      NOTHING IS EVER GATED - and every test above still passes. That is the whole
//      reason this third block exists: the gate fails OPEN, quietly, on a dependency bump.

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')

const { relayAudioDecision } = require('../protocol/relay')
const hostList = require('../worklet/hosts')
const { wantsToPlay, heldBack } = require('../app/refused')

const ROOT = path.join(__dirname, '..')

// --- 1. the policy -----------------------------------------------------------

test('a DIRECT library always plays, whatever the consent says', () => {
  // Nothing of PeerLoom's is in the path, so there is nothing to consent to. This is the
  // overwhelmingly common case: on cellular both hosts punched directly (DECISIONS
  // 2026-07-23 phase 3) and the relay stayed out entirely.
  for (const consent of ['ask', 'allow', 'deny', undefined]) {
    assert.equal(relayAudioDecision({ relayed: false, consent }), 'play', `consent=${consent}`)
  }
})

test('a relayed library asks the first time', () => {
  assert.equal(relayAudioDecision({ relayed: true, consent: 'ask' }), 'ask')
})

test('a library never asked before (no stored field) asks', () => {
  // worklet/hosts.js stores the field only when it is allow/deny, so "never asked" is an
  // ABSENT field, not the string 'ask'. Both must read the same way.
  assert.equal(relayAudioDecision({ relayed: true, consent: undefined }), 'ask')
  assert.equal(relayAudioDecision({ relayed: true, consent: '' }), 'ask')
})

test('allow plays without asking again', () => {
  assert.equal(relayAudioDecision({ relayed: true, consent: 'allow' }), 'play')
})

test('deny is REFUSE, not ask - a standing no does not nag (decision 3)', () => {
  assert.equal(relayAudioDecision({ relayed: true, consent: 'deny' }), 'refuse')
})

// --- 2. audio only -----------------------------------------------------------

test('the shim gates the TRACK path and NOT the art path (decision 1)', () => {
  const shim = fs.readFileSync(path.join(ROOT, 'worklet/shim.js'), 'utf8')

  const gateAt = shim.indexOf('audioGate({')
  assert.ok(gateAt > 0, 'the shim calls audioGate somewhere')

  // Anchor on the art HANDLER, not on a line inside it: an earlier version of this test
  // pinned the exact `if (artStore && (localOnly` condition and broke the moment that branch
  // was reordered for an unrelated reason (memory-before-disk, 2026-07-29). The function
  // boundary is what actually matters here and it does not move.
  const artAt = shim.indexOf('async function serveArt')
  assert.ok(artAt > 0, 'found the art handler')
  assert.ok(gateAt < artAt,
    'audioGate is called at or after the art branch - artwork must NOT be gated (decision 1). ' +
    'If art is now meant to require consent, website/peartune/privacy.html has to change first.')

  assert.equal(shim.split('audioGate(').length - 1, 1,
    'audioGate is called more than once. Only the audio path may be gated; adding a second ' +
    'call site means metadata or art is now gated too, which contradicts the privacy page.')
})

test('a cache hit is served BEFORE the gate, so a pinned album still plays when refused', () => {
  const shim = fs.readFileSync(path.join(ROOT, 'worklet/shim.js'), 'utf8')
  const cacheAt = shim.indexOf('return serveFromCache(trackId, req, res)')
  const gateAt = shim.indexOf('audioGate({')
  assert.ok(cacheAt > 0 && gateAt > 0)
  assert.ok(cacheAt < gateAt,
    'the gate now runs before the cache hit, so declining the relay would also black out ' +
    'downloaded albums. They need no connection at all - keep the cache path first.')
})

// --- 3. the store -----------------------------------------------------------

test('consent round-trips per library and is ABSENT until set (no migration)', () => {
  const base = {
    version: 2,
    activeHostKey: 'k1',
    hosts: [
      { hostKey: 'k1', libraryId: 'lib1', libraryName: 'Mine', addedAt: 1 },
      { hostKey: 'k2', libraryId: 'lib2', libraryName: 'A friend', addedAt: 2 }
    ]
  }

  // Untouched: no field at all, so an older build reads the file exactly as it did before
  // this change existed.
  assert.equal('relayAudio' in hostList.normalize(base).hosts[0], false)
  assert.equal(hostList.relayAudioFor(base, 'lib1'), 'ask')

  const denied = hostList.setRelayAudio(base, 'k1', 'deny')
  assert.equal(hostList.relayAudioFor(denied, 'lib1'), 'deny')
  // PER LIBRARY: the other one is untouched. This is the point of the whole change - the
  // old global useRelay switch could not express "yes to my Umbrel, no to my friend's".
  assert.equal(hostList.relayAudioFor(denied, 'lib2'), 'ask')

  const allowed = hostList.setRelayAudio(denied, 'k1', 'allow')
  assert.equal(hostList.relayAudioFor(allowed, 'lib1'), 'allow')

  // Anything else clears it back to "ask me again".
  assert.equal(hostList.relayAudioFor(hostList.setRelayAudio(allowed, 'k1', 'ask'), 'lib1'), 'ask')
  assert.equal('relayAudio' in hostList.setRelayAudio(allowed, 'k1', 'ask').hosts[0], false)
})

test('a garbage stored value reads as ask, never as allow', () => {
  // Fail SAFE: a hand-edited or corrupted file must not silently grant the relay.
  for (const bad of ['ALLOW', 'yes', 'true', 1, {}, null]) {
    const f = { version: 2, activeHostKey: 'k1', hosts: [{ hostKey: 'k1', libraryId: 'lib1', libraryName: 'x', addedAt: 1, relayAudio: bad }] }
    assert.equal(hostList.relayAudioFor(f, 'lib1'), 'ask', `stored ${JSON.stringify(bad)}`)
  }
})

// --- 4. the patch that makes any of this work --------------------------------

test('the hyperswarm patch is present and forwards peerInfo', () => {
  const dir = path.join(ROOT, 'patches')
  const patch = fs.readdirSync(dir).find((f) => /^hyperswarm\+.*\.patch$/.test(f))
  assert.ok(patch,
    'patches/hyperswarm+<version>.patch is GONE. Hyperswarm calls relayThrough(force, swarm) ' +
    'without it, so src/bare.js records nothing as relayed and the consent gate silently ' +
    'never fires. Regenerate it: edit node_modules/hyperswarm/index.js to pass peerInfo ' +
    'through _maybeRelayConnection, then `npx patch-package hyperswarm`.')

  const body = fs.readFileSync(path.join(dir, patch), 'utf8')
  assert.match(body, /_maybeRelayConnection\(force, peerInfo\)/, 'the patch still widens the signature')
  assert.match(body, /this\.relayThrough\(force, this, peerInfo\)/, 'the patch still forwards peerInfo to our callback')
  assert.match(body, /_maybeRelayConnection\(peerInfo\.forceRelaying, peerInfo\)/, 'the patch still passes peerInfo at the connect site')
})

test('the installed hyperswarm actually has the patch applied', () => {
  // The patch FILE existing is not the same as it having been applied - a fresh clone that
  // skipped postinstall, or a bumped hyperswarm the patch no longer applies to, both leave
  // the file in place and the gate dead. Check the installed code.
  const installed = path.join(ROOT, 'node_modules/hyperswarm/index.js')
  if (!fs.existsSync(installed)) return // no install here; the patch-file test above still ran
  const src = fs.readFileSync(installed, 'utf8')
  assert.match(src, /this\.relayThrough\(force, this, peerInfo\)/,
    'node_modules/hyperswarm is NOT patched, so relayThrough never receives peerInfo and the ' +
    'relay-consent gate is inert. Run `npx patch-package` (npm postinstall does this).')
})

// --- 5. the pairing-path regression ------------------------------------------

test('relayed-ness is derived per request, NOT cached by onSwarmConnection', () => {
  // WHAT THIS PINS, and what it does not claim.
  //
  // The first implementation cached relayed-ness per library in onSwarmConnection. That
  // handler EARLY-RETURNS on the pairing path - the host is not in hosts.json yet, so its
  // connection is handed to the in-flight pair handshake - and the app then keeps using
  // that very connection. So a library's first session after pairing would record nothing,
  // the gate would read "not relayed", and audio would stream over the relay unasked.
  // That is the UNSAFE direction, and pairing is precisely when a user is most likely to
  // be on the network that needs the relay.
  //
  // This is a code-path argument, NOT a reproduced failure: the 2026-07-29 TCL run could
  // not distinguish it, because that Mac mini connection was genuinely direct (a LAN
  // punch, logged relayed:false), so playing without a prompt was correct there. Deriving
  // from the recorded per-HOST decision makes the gate independent of which path the
  // connection took, so the case cannot arise either way.
  const src = fs.readFileSync(path.join(ROOT, 'src/bare.js'), 'utf8')

  assert.match(src, /function libraryRelayed \(libraryId\)/,
    'libraryRelayed() is gone - the gate must derive relayed-ness, not read a cache')
  assert.doesNotMatch(src, /relayedLibs/,
    'a per-library relayed cache is back. onSwarmConnection cannot be the place that ' +
    'records it: it early-returns on the pairing path, so the first session after ' +
    'pairing would relay audio without asking.')

  // The gate must consult the derivation, not a map lookup.
  const gate = src.slice(src.indexOf('function relayAudioGate'), src.indexOf('function setRelayAudioConsent'))
  assert.match(gate, /libraryRelayed\(lib\)/, 'relayAudioGate no longer calls libraryRelayed')
})

test('src/bare.js records the decision from peerInfo, and tolerates it being absent', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/bare.js'), 'utf8')
  assert.match(src, /relayThrough: \(force, s, peerInfo\)/,
    'the relayThrough callback no longer takes peerInfo')
  assert.match(src, /if \(peerInfo && peerInfo\.publicKey\) relayOffered\.set/,
    'the peerInfo guard is gone. hyperdht calls the SERVER-side relayThrough with no ' +
    'arguments at all, so an unguarded read throws on every inbound connection.')
})

// The shell's own function, run with a stand-in player: a yes starts the song the relay
// question held back. One that was paused is loaded again and stays paused.
test('a yes starts the refused song, and loads a paused one again', async () => {
  const shell = fs.readFileSync(path.join(ROOT, 'app/index.tsx'), 'utf8')
  const i = shell.indexOf('  async function playRefused () {')
  assert.notEqual(i, -1, 'no function playRefused in app/index.tsx - renamed?')
  const src = shell.slice(i, shell.indexOf('\n  }\n', i) + 4)
  const after = async (player, cast = false, held = false) => {
    let did = 'nothing'
    const ref = (current) => ({ current })
    await new Function('player', 'castMode', 'queueRef', 'indexRef', 'mix', 'call', 'play', 'loadQueueOnPlayer', 'wantsToPlay', 'held', src + '\nreturn playRefused()')(
      ref(player), ref(cast), ref([]), ref(0), ref(null), async () => ({ items: [] }),
      () => { did = 'plays' }, (saved, start) => { did = start ? 'plays' : 'loaded, paused' }, wantsToPlay, ref(held))
    return did
  }
  const status = (s, playing = false) => ({ playing, currentStatus: s })
  const waiting = 'waitingToPlayAtSpecifiedRate'
  assert.equal(await after(status({ playWhenReady: true, timeControlStatus: 'paused' })), 'plays', 'Android, refused')
  assert.equal(await after(status({ playWhenReady: false, timeControlStatus: 'paused' })), 'loaded, paused', 'Android, paused')
  assert.equal(await after(status({ timeControlStatus: waiting })), 'plays', 'iPhone, refused')
  assert.equal(await after(status({ timeControlStatus: 'paused' })), 'loaded, paused', 'iPhone, paused')
  assert.equal(await after(status({ playWhenReady: false, timeControlStatus: 'paused' }), false, true), 'plays', 'we paused it to hold it back')
  assert.equal(await after(status({ timeControlStatus: 'playing' }, true)), 'nothing', 'something else plays by now')
  assert.equal(await after(status({ playWhenReady: true }), true), 'nothing', 'casting to a speaker')
  assert.equal(await after(null), 'nothing', 'no player')
})

// --- after a "Not now" --------------------------------------------------------

const cut = (file, start) => {
  const src = fs.readFileSync(path.join(ROOT, file), 'utf8')
  const i = src.indexOf(start)
  assert.notEqual(i, -1, `no "${start}" in ${file} - renamed?`)
  return src.slice(i, src.indexOf(start.startsWith(' ') ? '\n  }\n' : '\n}\n', i) + 4)
}

test('the gate says which song a standing no held back, and asks nothing', () => {
  const gate = (consent) => {
    const sent = []
    const decision = new Function('defaultLibraryId', 'relayAudioDecision', 'libraryRelayed', 'relaySession', 'hostList', 'loadHostsFile', 'relayAsked', 'labelFor', 'emit',
      cut('src/bare.js', 'function relayAudioGate') + '\nreturn relayAudioGate({ libraryId: "lib1", trackId: "song" })')(
      'lib1', relayAudioDecision, () => true, new Map(), { relayAudioFor: () => consent },
      () => ({ hosts: [{ libraryId: 'lib1', libraryName: 'Home' }] }), new Set(), (id, name) => name, (event, data) => sent.push([event, data]))
    return { decision, sent }
  }
  const song = { libraryId: 'lib1', libraryName: 'Home', trackId: 'song' }
  assert.deepEqual(gate('deny'), { decision: 'refuse', sent: [['relay:refused', song]] })
  assert.deepEqual(gate('ask'), { decision: 'ask', sent: [['relay:consent-needed', song]] })
  assert.deepEqual(gate('allow'), { decision: 'play', sent: [] })
})

test('a held-back song is paused and the screen hears why, but only when somebody wants to hear it', () => {
  const src = cut('app/index.tsx', '  function holdSong (s: any) {').replace('(s: any)', '(s)')
  const ref = (current) => ({ current })
  const did = ({ status, playing = false, cast = false, song = true, asked = false, times = 1 }) => {
    const out = []
    const hold = new Function('currentHeld', 'castMode', 'held', 'player', 'toWeb', 'wantsToPlay', src + '\nreturn holdSong')(
      () => song && { libraryName: 'Home', asked }, ref(cast), ref(false),
      ref({ pause: () => out.push('pause') }), (event) => out.push(event), wantsToPlay)
    for (let i = 0; i < times; i++) hold({ ...status, playing })
    return out
  }
  const wants = { playWhenReady: true, timeControlStatus: 'paused' }
  const paused = { playWhenReady: false, timeControlStatus: 'paused' }
  assert.deepEqual(did({ status: wants, times: 3 }), ['pause', 'play:refused'], 'Android, once')
  assert.deepEqual(did({ status: { timeControlStatus: 'waitingToPlayAtSpecifiedRate' } }), ['pause', 'play:refused'], 'iPhone')
  assert.deepEqual(did({ status: wants, asked: true }), ['pause'], 'the question says it already')
  assert.deepEqual(did({ status: paused }), [], 'a paused song when the app opens')
  assert.deepEqual(did({ status: { timeControlStatus: 'paused' } }), [], 'the same on an iPhone')
  assert.deepEqual(did({ status: wants, playing: true }), [], 'the next song is held back, this one plays')
  assert.deepEqual(did({ status: wants, song: false }), [], 'another song is held back')
  assert.deepEqual(did({ status: wants, cast: true }), [], 'casting to a speaker')
})

test('the page still hears the question, and nothing of a single refused request', () => {
  const src = fs.readFileSync(path.join(ROOT, 'app/index.tsx'), 'utf8')
  assert.match(src, /if \(!asked\) continue/)
})

test('a held-back song is found by its address, in one library or several', () => {
  const refused = new Map([['nd:12', 'yes']])
  assert.equal(heldBack(refused, 'http://127.0.0.1:4000/t/nd:12'), 'yes')
  assert.equal(heldBack(refused, 'http://127.0.0.1:4000/t/lib1/nd:12'), 'yes')
  assert.equal(heldBack(refused, 'http://127.0.0.1:4000/t/lib1/nd:1'), null)
  assert.equal(heldBack(refused, undefined), null)
})

test('Play loads a held-back song again, and pauses or plays any other', async () => {
  const src = cut('app/index.tsx', '  function toggle () {').replace('(saved: any)', '(saved)')
  const press = async ({ playing, held }) => {
    const did = []
    const player = { playing, play: () => did.push('play'), pause: () => did.push('pause') }
    const ref = (current) => ({ current })
    new Function('player', 'castMode', 'currentHeld', 'persistQueue', 'call', 'loadQueueOnPlayer', src + '\ntoggle()')(
      ref(player), ref(false), () => held ? {} : null, () => {}, async () => ({}), (saved, start) => did.push(start ? 'load and play' : 'load'))
    await new Promise((resolve) => setImmediate(resolve))
    return did
  }
  assert.deepEqual(await press({ playing: false, held: true }), ['load and play'])
  assert.deepEqual(await press({ playing: false, held: false }), ['play'])
  assert.deepEqual(await press({ playing: true, held: true }), ['pause'], 'the buffer still plays')
  assert.deepEqual(await press({ playing: true, held: false }), ['pause'])
})

test('Next, Previous and a tap in the queue load it again at the new song, only from a held-back one', () => {
  const src = cut('app/index.tsx', '  function leaveHeld (index: number) {').replace('(index: number)', '(index)')
  const leave = (index, { held = true, playing = false, cast = false } = {}) => {
    let at = null
    const ref = (current) => ({ current })
    const left = new Function('currentHeld', 'castMode', 'player', 'queueRef', 'mix', 'play', src + '\nreturn leaveHeld')(
      () => held ? {} : null, ref(cast), ref({ playing }), ref([1, 2, 3]), ref(null), (o) => { at = o.index })(index)
    return left ? at : 'the player'
  }
  assert.equal(leave(1), 1)
  assert.equal(leave(3), 2, 'after the last song')
  assert.equal(leave(-1), 0, 'before the first')
  assert.equal(leave(1, { held: false }), 'the player')
  assert.equal(leave(1, { playing: true }), 'the player', 'the buffer still plays')
  assert.equal(leave(1, { cast: true }), 'the player')
})
