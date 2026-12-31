// Gives ffmpeg one upstream file at an address on this machine, so the login for the
// upstream server stays inside this process.
//
// ffmpeg needs an address and not a pipe here: a book's index is often at the END of an
// m4b, which it can only reach by seeking. So Range is passed through both ways. The
// address is random, serves this one file and is gone once `close` is called.

const crypto = require('crypto')
const http = require('http')
const { Readable } = require('stream')
const { spawnTranscode } = require('./transcode')

const PASS = ['content-type', 'content-length', 'content-range', 'accept-ranges']

// `open(range)` fetches the file, with an optional Range header value, and resolves a
// fetch() Response. Resolves { url, close }.
async function localSource (open) {
  const route = '/' + crypto.randomBytes(32).toString('base64url')
  const server = http.createServer(async (req, res) => {
    if (req.url !== route) { res.writeHead(404); return res.end() }
    try {
      const up = await open(req.headers.range)
      const headers = {}
      for (const name of PASS) if (up.headers.get(name)) headers[name] = up.headers.get(name)
      res.writeHead(up.status, headers)
      if (!up.body) return res.end()
      const body = Readable.fromWeb(up.body)
      body.on('error', () => res.destroy())
      res.on('close', () => body.destroy())
      body.pipe(res)
    } catch {
      if (!res.headersSent) res.writeHead(502)
      res.end()
    }
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return {
    url: `http://127.0.0.1:${server.address().port}${route}`,
    close () {
      server.close()
      server.closeAllConnections()
    }
  }
}

// Converts a song from a music server. An .m4a often has its index at the end, so ffmpeg reads
// it from an address. A server that cannot send parts of a file gets the pipe: from an address
// ffmpeg cannot start in the middle there. null when the server or ffmpeg gives nothing.
async function transcodeUpstream (open, opts) {
  const raw = await open()
  if (!raw || !raw.ok || !raw.body) return null
  if (raw.headers.get('accept-ranges') !== 'bytes') return spawnTranscode(Readable.fromWeb(raw.body), opts)
  await raw.body.cancel()
  const src = await localSource(open)
  const out = spawnTranscode(src.url, opts)
  if (out) out.once('close', src.close)
  else src.close()
  return out
}

module.exports = { localSource, transcodeUpstream }
