// Pairing-link parsing.
//
// The cross-rejection tests are the point of this file. A loose parser here
// means a scanned QR from another app could aim a device at the wrong topic,
// and PearCircle already shipped a test like this for the same reason.

const test = require('node:test')
const assert = require('node:assert/strict')
const b4a = require('b4a')
const z32 = require('z32')
const hcrypto = require('hypercore-crypto')

const { encodeLink, parseLink, isPairLink } = require('../protocol/link')

const rv = hcrypto.randomBytes(32)
const hostKey = hcrypto.keyPair().publicKey

test('encode -> parse round-trips', () => {
  const link = encodeLink({ rv, hostKey, name: 'Tim\'s Library' })
  const parsed = parseLink(link)

  assert.equal(parsed.version, 1)
  assert.ok(b4a.equals(parsed.rv, rv))
  assert.ok(b4a.equals(parsed.hostKey, hostKey))
  assert.equal(parsed.name, 'Tim\'s Library')
})

test('name is optional', () => {
  const parsed = parseLink(encodeLink({ rv, hostKey }))
  assert.equal(parsed.name, null)
})

test('owner hint round-trips and defaults to false', () => {
  // A normal code has no owner flag.
  assert.equal(parseLink(encodeLink({ rv, hostKey })).owner, false)
  assert.equal(parseLink(encodeLink({ rv, hostKey, owner: false })).owner, false)
  // An owner window's code carries owner=1.
  const link = encodeLink({ rv, hostKey, name: 'Tim', owner: true })
  assert.match(link, /(^|&)owner=1(&|$)/)
  const parsed = parseLink(link)
  assert.equal(parsed.owner, true)
  // The rest still round-trips alongside it.
  assert.ok(b4a.equals(parsed.rv, rv))
  assert.equal(parsed.name, 'Tim')
})

test('a pre-owner-hint link (no owner param) still parses, as a normal code', () => {
  // Backwards compatible: an old link minted before the hint parses fine and reads owner=false.
  const old = `pear://peartune/pair?v=1&rv=${z32.encode(rv)}&host=${z32.encode(hostKey)}`
  assert.equal(parseLink(old).owner, false)
})

test('a name with & and = survives (url-encoded)', () => {
  const nasty = 'Rock & Roll = Life'
  const parsed = parseLink(encodeLink({ rv, hostKey, name: nasty }))
  assert.equal(parsed.name, nasty)
})

test('carries no secret material: only rv and a public key', () => {
  const link = encodeLink({ rv, hostKey, name: 'x' })
  // The seed must never appear in a link. This is a canary: if someone ever adds
  // it "for convenience", this fails.
  assert.ok(!link.includes('seed'))
  assert.ok(!link.includes('secret'))
  const parsed = parseLink(link)
  assert.deepEqual(Object.keys(parsed).sort(), ['hostKey', 'name', 'owner', 'rv', 'version'])
})

test('CROSS-REJECT: other apps\' links must not parse as PearTune pairing links', () => {
  const foreign = [
    'pear://pearcircle/join?circle=abc&key=def',
    'pear://pearcircle/seeder-pair?rv=' + z32.encode(rv),
    'pear://pearcal/join?cal=abc',
    'https://peerloomllc.com/circle/join?circle=abc',
    'pear://peartune/join?rv=' + z32.encode(rv), // right app, WRONG path
    'pear://peartunes/pair?rv=' + z32.encode(rv), // lookalike host
    'https://peerloomllc.com.example.com/peartune/pair#v=1&rv=' + z32.encode(rv),
    'https://example.com/peartune/pair#v=1&rv=' + z32.encode(rv),
    'https://peerloomllc.com/peartune/pairs#v=1&rv=' + z32.encode(rv),
    'https://peerloomllc.com/peartune/pair/more#v=1&rv=' + z32.encode(rv),
    'https://peerloomllc.com/pearlist/join#v=1&rv=' + z32.encode(rv),
    'https://peerloomllc.com/peartune/pair'
  ]

  for (const link of foreign) {
    assert.throws(() => parseLink(link), /invalid PearTune pairing link/, `should reject: ${link}`)
    assert.equal(isPairLink(link), false, `isPairLink should be false: ${link}`)
  }
})

test('the web form of a link says the same as the app form', () => {
  const link = encodeLink({ rv, hostKey, name: 'Rock & Roll', owner: true })
  const params = link.slice(link.indexOf('?') + 1)
  for (const web of [`#${params}`, `?${params}`, `/#${params}`, `?from=mail#${params}`]) {
    const url = 'https://peerloomllc.com/peartune/pair' + web
    assert.equal(isPairLink(url), true, web)
    assert.deepEqual(parseLink(url), parseLink(link), web)
  }
})

test('the host still shows the form every released phone reads', () => {
  assert.ok(encodeLink({ rv, hostKey }).startsWith('pear://peartune/pair?'))
})

test('rejects an unsupported version', () => {
  const link = encodeLink({ rv, hostKey }).replace('v=1', 'v=2')
  assert.throws(() => parseLink(link), /unsupported pairing link version/)
})

test('rejects malformed or wrong-length keys', () => {
  assert.throws(() => parseLink('pear://peartune/pair?v=1&rv=notz32!!&host=' + z32.encode(hostKey)), /malformed z32/)

  const shortRv = z32.encode(hcrypto.randomBytes(16))
  assert.throws(
    () => parseLink(`pear://peartune/pair?v=1&rv=${shortRv}&host=${z32.encode(hostKey)}`),
    /rv must be 32 bytes/
  )

  const shortHost = z32.encode(hcrypto.randomBytes(16))
  assert.throws(
    () => parseLink(`pear://peartune/pair?v=1&rv=${z32.encode(rv)}&host=${shortHost}`),
    /host key must be 32 bytes/
  )
})

test('rejects a link missing rv or host', () => {
  assert.throws(() => parseLink('pear://peartune/pair?v=1'), /missing rv or host/)
  assert.throws(() => parseLink(`pear://peartune/pair?v=1&rv=${z32.encode(rv)}`), /missing rv or host/)
})

test('rejects non-strings and junk', () => {
  assert.throws(() => parseLink(null), /must be a string/)
  assert.throws(() => parseLink(''), /invalid PearTune pairing link/)
  assert.throws(() => parseLink('pear://peartune/pair'), /invalid PearTune pairing link/)
})

test('Android offers PearTune for its own links only', () => {
  // android/ is generated from app.json, and prebuild adds schemes but never removes one.
  const manifest = require('fs').readFileSync(require('path').join(__dirname, '..', 'android/app/src/main/AndroidManifest.xml'), 'utf8')
  const pear = manifest.match(/<data android:scheme="pear"[^>]*>/g)
  assert.deepEqual(pear, ['<data android:scheme="pear" android:host="peartune" android:pathPrefix="/pair"/>'])
  assert.match(manifest, /android:autoVerify="true"[\s\S]*android:host="peerloomllc.com" android:pathPrefix="\/peartune\/pair"/)
})

test('remount after a warm pairing link does not replay the stale launch link', async () => {
  const vm = require('node:vm')
  const shell = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'app/index.tsx'), 'utf8')
  const vars = shell.match(/let pendingPairLink: string \| null = null[\s\S]*?let handledInitialUrl: string \| null = null/)
  const effect = shell.match(/const isPairLink = \(u: any\)[\s\S]*?useEffect\(\(\) => \{([\s\S]*?)\n  \}, \[\]\)/)
  assert.ok(vars && effect, 'deep-link handler block not found in app/index.tsx')

  const u1 = 'https://peerloomllc.com/peartune/pair#v=1&rv=' + z32.encode(rv) + '&host=' + z32.encode(hostKey) + '&name=One'
  const u2 = 'https://peerloomllc.com/peartune/pair#v=1&rv=' + z32.encode(rv) + '&host=' + z32.encode(hostKey) + '&name=Two'

  const makeHarness = (getInitialURL) => {
    const taken = []
    let onUrl = null
    const ctx = vm.createContext({
      Linking: {
        getInitialURL,
        addEventListener: (_e, cb) => { onUrl = cb; return { remove: () => {} } }
      },
      toWeb: (name) => { if (name === 'link:pending') taken.push(ctx.readPending()) },
      console: { warn: () => {} }
    })
    const varsJs = vars[0].replace(/: string \| null/g, '')
    const bodyJs = effect[0]
      .replace('(u: any)', '(u)')
      .replace('(url: string, how: string)', '(url, how)')
      .replace('u as string', 'u')
      .replace(/^[\s\S]*?useEffect\(\(\) => \{/, 'globalThis.mount = () => {')
      .replace(/\n  \}, \[\]\)$/, '\n}')
    const isPairLinkJs = effect[0].slice('const isPairLink = '.length, effect[0].indexOf('\n  useEffect')).replace('(u: any)', '(u)')
    vm.runInContext(`${varsJs}\nglobalThis.readPending = () => pendingPairLink\nconst isPairLink = ${isPairLinkJs}\n${bodyJs}`, ctx)
    return {
      mount: () => ctx.mount(),
      emit: (url) => onUrl({ url }),
      pending: () => ctx.readPending(),
      taken
    }
  }

  // Cold start with u1, then warm u2 triggers a remount
  const h1 = makeHarness(() => Promise.resolve(u1))
  const unmount1 = h1.mount()
  await Promise.resolve()
  assert.equal(h1.pending(), u1)
  h1.emit(u2)
  unmount1()
  h1.mount()
  await Promise.resolve()
  assert.equal(h1.pending(), u2)
  assert.deepEqual(h1.taken, [u1, u2])

  // Warm u2 arrives before the first getInitialURL resolves u1
  let resolveLaunch
  const h2 = makeHarness(() => new Promise((r) => { resolveLaunch = r }))
  h2.mount()
  h2.emit(u2)
  resolveLaunch(u1)
  await Promise.resolve()
  assert.equal(h2.pending(), u2)
  assert.deepEqual(h2.taken, [u2])

  // Launcher start (null), then warm u2
  const h3 = makeHarness(() => Promise.resolve(null))
  h3.mount()
  await Promise.resolve()
  assert.equal(h3.pending(), null)
  h3.emit(u2)
  assert.equal(h3.pending(), u2)
})
