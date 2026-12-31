// The shared transcoder (proposal 2026-08-16 slice 4): one ffmpeg wrapper serving
// three adapters. The piped-input path is what the Subsonic/Jellyfin adapters use to
// start an upstream ORIGINAL mid-song - the part their servers cannot be trusted to
// do. Skips cleanly where ffmpeg is not installed, so the gate stays green on a bare
// CI box.

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')

const { spawnTranscode, hasFfmpeg } = require('../host/transcode')

let HAS_FFMPEG = false
try { require('child_process').execSync('ffmpeg -hide_banner -version', { stdio: 'ignore' }); HAS_FFMPEG = true } catch {}

const FIXTURE = path.join(__dirname, 'fixtures', 'music', 'Led Zeppelin', 'IV')

function firstAudioFile () {
  const dir = fs.readdirSync(FIXTURE)
  const f = dir.find(n => /\.(flac|mp3|m4a|ogg)$/.test(n))
  return path.join(FIXTURE, f)
}

async function drain (stream) {
  const chunks = []
  for await (const c of stream) chunks.push(c)
  return Buffer.concat(chunks)
}

test('hasFfmpeg answers a boolean and memoizes', async () => {
  assert.equal(await hasFfmpeg(), HAS_FFMPEG)
  assert.equal(await hasFfmpeg(), HAS_FFMPEG)
})

test('a PIPED input transcodes, and an offset shortens it', { skip: !HAS_FFMPEG && 'ffmpeg not installed' }, async () => {
  const file = firstAudioFile()
  const full = await drain(spawnTranscode(fs.createReadStream(file), { format: 'mp3', bitrate: 128 }))
  const tail = await drain(spawnTranscode(fs.createReadStream(file), { format: 'mp3', bitrate: 128, timeOffsetMs: 500 }))
  assert.ok(full.length > 0, 'piped transcode produced audio')
  assert.ok(tail.length > 0, 'offset piped transcode produced audio')
  assert.ok(tail.length < full.length, `offset (${tail.length}b) shorter than full (${full.length}b)`)
  const head = tail.subarray(0, 3).toString('hex')
  assert.ok(head === '494433' || (tail[0] === 0xff && (tail[1] & 0xe0) === 0xe0), 'still a real MP3')
})

test('a FILE input with an offset matches the folder adapter contract', { skip: !HAS_FFMPEG && 'ffmpeg not installed' }, async () => {
  const file = firstAudioFile()
  const full = await drain(spawnTranscode(file, { format: 'mp3', bitrate: 128 }))
  const tail = await drain(spawnTranscode(file, { format: 'mp3', bitrate: 128, timeOffsetMs: 500 }))
  assert.ok(tail.length > 0 && tail.length < full.length)
})

// An Audiobookshelf file is behind a login, and a book's index is often at the END of its
// m4b, which ffmpeg can only reach by seeking. So it reads from an address on this machine
// (host/local-source.js), and the login stays in our process.
test('a file behind a login transcodes through a local address, seeks, and ffmpeg never gets the login', { skip: !HAS_FFMPEG && 'ffmpeg not installed' }, async (t) => {
  const http = require('http')
  const { execFileSync } = require('child_process')
  const { localSource } = require('../host/local-source')
  const m4b = fs.readFileSync(path.join(__dirname, 'fixtures', 'chapters', 'end-index.m4b'))
  const server = http.createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer secret-token') { res.writeHead(401); return res.end() }
    const r = (req.headers.range || '').match(/bytes=(\d+)-(\d*)/)
    if (!r) { res.writeHead(200, { 'content-type': 'audio/mp4', 'content-length': m4b.length, 'accept-ranges': 'bytes' }); return res.end(m4b) }
    const start = Number(r[1]); const end = r[2] ? Number(r[2]) : m4b.length - 1
    res.writeHead(206, { 'content-type': 'audio/mp4', 'content-range': `bytes ${start}-${end}/${m4b.length}`, 'content-length': end - start + 1, 'accept-ranges': 'bytes' })
    res.end(m4b.subarray(start, end + 1))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const upstream = `http://127.0.0.1:${server.address().port}/api/items/x/file/1`
  const open = (range) => fetch(upstream, { headers: { authorization: 'Bearer secret-token', ...(range ? { range } : {}) } })

  const src = await localSource(open)
  const run = spawnTranscode(src.url, { format: 'mp3', bitrate: 64 })
  // Our own children only: other programs on this machine are none of this test's business.
  const args = execFileSync('ps', ['-o', 'args=', '--ppid', String(process.pid)], { encoding: 'utf8' })
  assert.match(args, /ffmpeg/)
  assert.doesNotMatch(args, /secret-token/)
  const full = await drain(run)
  const tail = await drain(spawnTranscode(src.url, { format: 'mp3', bitrate: 64, timeOffsetMs: 2000 }))
  assert.ok(full.length > 0, 'nothing came out')
  assert.ok(tail.length > 0 && tail.length < full.length, `seek did not shorten it: ${tail.length} vs ${full.length}`)

  assert.equal((await fetch(new URL('/other', src.url))).status, 404, 'only the one address is served')
  src.close()
  await assert.rejects(fetch(src.url), 'and it is gone afterwards')
})

// Navidrome and Jellyfin (host/adapters): an .m4a with its index at the end gave no sound at
// all from a pipe. A server that cannot send parts of a file still gets one.
test('a song from a music server converts with its index at the end, and without Range support', { skip: !HAS_FFMPEG && 'ffmpeg not installed' }, async (t) => {
  const http = require('http')
  const { transcodeUpstream } = require('../host/local-source')
  const m4a = fs.readFileSync(path.join(__dirname, 'fixtures', 'chapters', 'end-index.m4b'))
  const other = fs.readFileSync(firstAudioFile())
  const server = http.createServer((req, res) => {
    if (req.url === '/gone') { res.writeHead(404); return res.end() }
    if (req.url === '/whole') { res.writeHead(200, { 'content-length': other.length }); return res.end(other) }
    const r = (req.headers.range || '').match(/bytes=(\d+)-(\d*)/)
    if (!r) { res.writeHead(200, { 'content-length': m4a.length, 'accept-ranges': 'bytes' }); return res.end(m4a) }
    const start = Number(r[1]); const end = r[2] ? Number(r[2]) : m4a.length - 1
    res.writeHead(206, { 'content-range': `bytes ${start}-${end}/${m4a.length}`, 'content-length': end - start + 1, 'accept-ranges': 'bytes' })
    res.end(m4a.subarray(start, end + 1))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const from = (route) => (range) => fetch(`http://127.0.0.1:${server.address().port}${route}`, { headers: range ? { range } : {} })

  for (const route of ['/parts', '/whole']) {
    const full = await drain(await transcodeUpstream(from(route), { format: 'mp3', bitrate: 64 }))
    const tail = await drain(await transcodeUpstream(from(route), { format: 'mp3', bitrate: 64, timeOffsetMs: 500 }))
    assert.ok(full.length > 0, `${route}: nothing came out`)
    assert.ok(tail.length > 0 && tail.length < full.length, `${route}: ${tail.length} from the middle, ${full.length} in full`)
  }
  assert.equal(await transcodeUpstream(from('/gone'), { format: 'mp3' }), null)
})
