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
