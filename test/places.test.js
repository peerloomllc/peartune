// The place in a book has to be known on the PHONE too (issue #449). The host holds it, and the
// lookup answered 0 whenever the host could not be reached: the part started from the top and the
// next save wrote that over the real place. These load the real worklet with no reachable host.

const test = require('node:test')
const assert = require('node:assert/strict')
const Module = require('module')
const os = require('os')
const path = require('path')
const fs = require('fs')
const { EventEmitter } = require('events')
const z32 = require('z32')

const { mergePlaces, newestPlace, PLACES_MAX } = require('../worklet/places')

const MIN = 60000
const HOST = z32.encode(Buffer.alloc(32, 7))
const OTHER = z32.encode(Buffer.alloc(32, 8))

// A network with nobody on it, so no test here dials the real DHT.
class NoSwarm extends EventEmitter {
  constructor () {
    super()
    NoSwarm.last = this
    this.connections = new Set()
    this.peers = new Map()
    this.connecting = 0
  }

  join () { return { flushed: async () => {}, refresh: async () => {}, destroy: async () => {} } }
  leave () { return Promise.resolve() }
  flush () { return Promise.resolve() }
  joinPeer () {}
  leavePeer () {}
  destroy () { return Promise.resolve() }
}
class NoDHT extends EventEmitter {
  constructor () { super(); this.defaultKeyPair = null }
  connect () { throw new Error('no network in this test') }
  destroy () { return Promise.resolve() }
}

// The host's side, reduced to the resume rows it holds. A `silent` connection swallows a write,
// like a link that has died and not noticed yet.
const host = { rows: {} }
class FakeClient {
  constructor () {
    this.pending = []
    return new Proxy(this, { get: (o, k) => (k in o || k === 'then' ? o[k] : async () => null) })
  }

  attach (conn) { this.conn = conn; this.send = true }
  close () { for (const reject of this.pending.splice(0)) reject(new Error('client closed')) }
  resumeSet ({ trackId, positionMs }) {
    if (this.conn.silent) return new Promise((resolve, reject) => this.pending.push(reject))
    host.rows[trackId] = positionMs
    return Promise.resolve({ ok: true })
  }
}
function connectHost (key) {
  const conn = Object.assign(new EventEmitter(), { destroyed: false, silent: false, destroy () {} })
  NoSwarm.last.emit('connection', conn, { publicKey: z32.decode(key) })
  return conn
}

const fakeHttp = {
  createServer: () => ({
    once () {},
    on () {},
    listen (_port, _host, cb) { if (cb) setImmediate(cb) },
    address: () => ({ port: 45997 }),
    close (cb) { if (cb) cb() }
  })
}

function loadWorklet (t, dir) {
  const sent = []
  let onData = null
  const prev = { Bare: global.Bare, BareKit: global.BareKit, load: Module._load }
  global.Bare = { argv: [dir, 'android'] }
  global.BareKit = { IPC: { on: (e, fn) => { if (e === 'data') onData = fn }, write: (b) => sent.push(String(b)) } }
  Module._load = function (request, ...rest) {
    if (request === 'bare-fs') return fs
    if (request === 'bare-path') return path
    if (request === 'bare-http1') return fakeHttp
    if (request === 'hyperswarm') return NoSwarm
    if (request === 'hyperdht') return NoDHT
    if (request === '../client') return { PearTuneClient: FakeClient }
    return prev.load.call(this, request, ...rest)
  }
  const entry = require.resolve('../src/bare.js')
  delete require.cache[entry]
  require('../src/bare.js')
  t.after(() => {
    Module._load = prev.load
    delete require.cache[entry]
    global.Bare = prev.Bare
    global.BareKit = prev.BareKit
  })
  let n = 0
  return (method, args = {}) => new Promise((resolve, reject) => {
    const id = 'pl-' + (++n)
    const started = Date.now()
    onData(Buffer.from(JSON.stringify({ id, method, args }) + '\n'))
    const poll = () => {
      for (const line of sent.join('').split('\n')) {
        let msg
        try { msg = JSON.parse(line) } catch { continue }
        if (msg.id === id) return msg.error ? reject(new Error(msg.error)) : resolve(msg.result)
      }
      // Well under the 20s connect wait: the place must not wait for a server to be found.
      if (Date.now() - started > 3000) return reject(new Error(`no reply to ${method}`))
      setTimeout(poll, 10)
    }
    poll()
  })
}

function pairedDir (t, keys) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-places-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.writeFileSync(path.join(dir, 'hosts.json'), JSON.stringify({
    version: 2,
    activeHostKey: keys[0],
    hosts: keys.map((k, i) => ({ hostKey: k, libraryId: 'lib' + i, libraryName: 'Library ' + i, addedAt: 1 }))
  }))
  return dir
}

for (const [name, keys] of [['one library', [HOST]], ['two libraries', [HOST, OTHER]]]) {
  test(`${name}, server unreachable: a book continues where it was`, async (t) => {
    const dir = pairedDir(t, keys)
    let call = loadWorklet(t, dir)
    await call('init')
    await call('resumeSave', { trackId: 'p1', positionMs: 0, durationMs: 60 * MIN })
    await call('resumeSave', { trackId: 'p2', positionMs: 20 * MIN, durationMs: 60 * MIN })

    // The next day: a fresh process over the same data.
    call = loadWorklet(t, dir)
    await call('init')
    assert.equal((await call('resumeGet', { trackId: 'p2' })).positionMs, 20 * MIN)
    assert.equal((await call('resumeGet', { trackId: 'p1' })).positionMs, 0, 'a part that played out starts fresh')
    assert.equal((await call('bookPlace', { trackIds: ['p1', 'p2', 'p3'] })).trackId, 'p2')
    assert.equal(await call('bookPlace', { trackIds: ['x'] }), null)
  })
}

test('a save that got stuck on a dying link does not move the place back later', async (t) => {
  const call = loadWorklet(t, pairedDir(t, [HOST]))
  await call('init')
  const first = connectHost(HOST)
  first.silent = true
  const stuck = call('resumeSave', { trackId: 'p1', positionMs: 20 * MIN, durationMs: 60 * MIN })
  await new Promise((resolve) => setTimeout(resolve, 20))

  connectHost(HOST) // wifi -> mobile data: the new link replaces the dead one
  await stuck
  await call('resumeSave', { trackId: 'p1', positionMs: 30 * MIN, durationMs: 60 * MIN })
  assert.equal(host.rows.p1, 30 * MIN)

  connectHost(HOST) // the next connection sends whatever is still queued
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(host.rows.p1, 30 * MIN)
})

test('the newer place wins, whichever side it came from', () => {
  let p = mergePlaces({}, [{ trackId: 'a', positionMs: 5, playedAt: 10 }])
  p = mergePlaces(p, [{ trackId: 'a', positionMs: 1, playedAt: 9 }])
  assert.equal(p.a.positionMs, 5)
  p = mergePlaces(p, [{ trackId: 'a', positionMs: 8, playedAt: 11 }])
  assert.equal(p.a.positionMs, 8)
})

test('a finished part is not a place to continue, and an older row does not bring it back', () => {
  let p = mergePlaces({}, [{ trackId: 'a', positionMs: 0, playedAt: 10 }, { trackId: 'b', positionMs: 3, playedAt: 5 }])
  p = mergePlaces(p, [{ trackId: 'a', positionMs: 7, playedAt: 9 }])
  assert.equal(newestPlace(p, ['a', 'b']).trackId, 'b')
})

test('only the newest places are kept', () => {
  const rows = Array.from({ length: PLACES_MAX + 20 }, (_, i) => ({ trackId: 't' + i, positionMs: 1, playedAt: i + 1 }))
  const p = mergePlaces({}, rows)
  assert.equal(Object.keys(p).length, PLACES_MAX)
  assert.ok(!p.t0 && p['t' + (PLACES_MAX + 19)])
})
