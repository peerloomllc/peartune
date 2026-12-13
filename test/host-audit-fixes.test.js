const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const { Readable } = require('node:stream')

process.env.PEARTUNE_CAST_PORT = '0'

const { CastSessions } = require('../host/cast')
const { JellyfinAdapter } = require('../host/adapters/jellyfin')
const { spawnTranscode, hasFfmpeg } = require('../host/transcode')
const { startDashboard } = require('../host/ui/server')

function webStream (chunks) {
  let i = 0
  return new ReadableStream({
    pull (ctl) {
      if (i < chunks.length) ctl.enqueue(Buffer.from(chunks[i++]))
      else ctl.close()
    }
  })
}

test('CastSessions serves Web ReadableStream (Subsonic/Jellyfin/ABS) on GET and HEAD', async () => {
  const grants = { lookup: async () => ({ grant: { deviceKey: 'dev1', scope: 'owner', revokedAt: null, expiresAt: null }, person: null }) }
  const speakers = {
    play: async () => {},
    stop: async () => {},
    getState: async () => ({ state: 'playing' })
  }
  const casts = new CastSessions({
    speakers,
    grants,
    getAdapter: () => ({ stream: async () => webStream(['hello ', 'world']) })
  })
  const port = await casts.start()
  try {
    const token = 'web-stream-test-tok'
    casts.tokens.set(token, { deviceKey: 'dev1', trackId: 't1', entityId: 'e1', expiresAt: Date.now() + 60000 })

    const head = await fetch(`http://127.0.0.1:${port}/a/${token}`, { method: 'HEAD' })
    assert.equal(head.status, 200)

    const get = await fetch(`http://127.0.0.1:${port}/a/${token}`)
    assert.equal(get.status, 200)
    assert.equal(await get.text(), 'hello world')
  } finally {
    await casts.close()
  }
})

test('CastSessions concurrent start() calls return the same non-zero port', async () => {
  const casts = new CastSessions({
    speakers: { play: async () => {}, stop: async () => {}, getState: async () => null },
    grants: { lookup: async () => ({ grant: null }) },
    getAdapter: () => ({ stream: async () => null })
  })
  try {
    const [p1, p2] = await Promise.all([casts.start(), casts.start()])
    assert.ok(p1 > 0)
    assert.equal(p1, p2)
  } finally {
    await casts.close()
  }
})

test('CastSessions _voiceControl returns 500 instead of unhandled rejection when play fails', async () => {
  const speakers = {
    config: { voiceEnabled: true, voiceToken: 'secret', voiceKey: 'voice-key', voiceEntityId: 'media_player.k' },
    play: async () => { throw new Error('HA unreachable') },
    stop: async () => {},
    getState: async () => null
  }
  const casts = new CastSessions({
    speakers,
    grants: { lookup: async () => ({ grant: { deviceKey: 'voice-key', scope: 'owner', revokedAt: null, expiresAt: null }, person: null }) },
    getAdapter: () => ({ stream: async () => null })
  })
  const port = await casts.start()
  try {
    casts.queues.set('voice-key', { items: ['t1', 't2'], index: 0, label: 'Mix' })
    const res = await fetch(`http://127.0.0.1:${port}/voice/control`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'secret', action: 'next' })
    })
    assert.equal(res.status, 500)
    assert.equal(casts.queues.get('voice-key').index, 0)
  } finally {
    await casts.close()
  }
})

test('CastSessions _poll does not delete a newly started cast on the same entity', async () => {
  let releaseGetState
  const speakers = {
    play: async () => {},
    stop: async () => {},
    getState: () => new Promise(resolve => { releaseGetState = resolve })
  }
  const casts = new CastSessions({
    speakers,
    grants: { lookup: async () => ({ grant: { scope: 'full' } }) },
    getAdapter: () => ({ stream: async () => null })
  })
  const oldRow = { token: 'old', trackId: 't1', startedAt: Date.now(), sawPlaying: true }
  const newRow = { token: 'new', trackId: 't2', startedAt: Date.now(), sawPlaying: false }
  const set = new Map([['media_player.k', oldRow]])
  casts.byDevice.set('dev1', set)
  casts.tokens.set('old', { deviceKey: 'dev1', trackId: 't1', entityId: 'media_player.k', expiresAt: Date.now() + 60000 })
  casts.tokens.set('new', { deviceKey: 'dev1', trackId: 't2', entityId: 'media_player.k', expiresAt: Date.now() + 60000 })

  const p = casts._poll()
  // Replace the row while getState is in flight
  set.set('media_player.k', newRow)
  releaseGetState({ state: 'idle' })
  await p

  assert.equal(set.get('media_player.k'), newRow)
  assert.ok(casts.tokens.has('new'))
})

test('JellyfinAdapter rejects path traversal in id and coverId', async () => {
  const a = new JellyfinAdapter({ url: 'http://127.0.0.1:1', username: 'u', password: 'p', libraryId: 'lib' })
  a.userId = 'u1'
  a.token = 'tok'
  let called = 0
  a._call = async () => { called++; return {} }

  assert.equal(await a.get({ type: 'album', id: '../../../System/Info' }), null)
  assert.equal(await a.get({ type: 'playlist', id: 'a/b' }), null)
  assert.equal(await a.art({ coverId: '../../secret' }), null)
  assert.equal(called, 0)
})

test('JellyfinAdapter authenticates before list() when userId is null', async () => {
  const a = new JellyfinAdapter({ url: 'http://127.0.0.1:1', username: 'u', password: 'p', libraryId: 'lib' })
  let authCalls = 0
  a._auth = async () => { authCalls++; a.token = 'tok'; a.userId = 'u9'; return 'tok' }
  let seenUser = null
  a._call = async (_path, params) => { seenUser = params.userId; return { Items: [], TotalRecordCount: 0 } }

  await a.list({ type: 'albums' })
  assert.equal(authCalls, 1)
  assert.equal(seenUser, 'u9')
})

test('spawnTranscode destroys piped input when output closes', async (t) => {
  if (!await hasFfmpeg()) return t.skip('no ffmpeg')
  let destroyed = false
  const input = new Readable({
    read () {},
    destroy (err, cb) { destroyed = true; cb(err) }
  })
  const out = spawnTranscode(input, { format: 'mp3', bitrate: 128 })
  assert.ok(out)
  out.destroy()
  await new Promise(r => setTimeout(r, 50))
  assert.equal(destroyed, true)
})

test('dashboard server handles malformed URL without crashing and closes promptly', async () => {
  const host = {
    log: () => {},
    adapter: null,
    avatars: new Map()
  }
  const dash = await startDashboard({ host, port: 0, bind: '127.0.0.1', password: null })
  const port = dash.server.address().port
  try {
    const status = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        path: '/%E0%A4%A',
        headers: { host: `127.0.0.1:${port}` }
      }, (res) => { res.resume(); resolve(res.statusCode) })
      req.on('error', reject)
      req.end()
    })
    assert.ok(status >= 400 && status < 500)
  } finally {
    await dash.close()
  }
})
