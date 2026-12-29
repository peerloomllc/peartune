// Is this file an update PeerLoom signed?
//
// Next to every installer a release carries `<name>.sha256` (its checksum) and
// `<name>.sha256.sig` (our Ed25519 signature over that checksum file). The key that signs
// is not in any repo or build. The public half is below.
//
// Its own file, with nothing but Node's modules, because three places run it: the host
// before it applies an update (update-apply.js), the .deb helper as root
// (desktop/installer/linux/updater-helper.sh) and the Windows update task
// (desktop/src/main/windows-update.js). From a shell:
//
//   node update-verify.js <file>     exits 0 when <file> is signed, 1 when it is not

const crypto = require('crypto')
const fs = require('fs')
const path = require('path')

const SIGNING_KEY = 'MCowBQYDK2VwAyEA5zi+H7/urjWacBp9CSJCxa1urBXJbFLxtye771zJ+7Q='

class VerifyError extends Error {
  constructor (msg) { super(msg); this.code = 'VERIFY_FAILED' }
}

// The digest of `name` from its `<hex>  <filename>` sidecar, once the signature over that
// text is good (base64 Ed25519). The signed text carries the file name, and with it the
// app and version, so another file's checksum does not pass for this one.
function signedDigest ({ name, sidecar, signature, signingKey = SIGNING_KEY }) {
  const key = crypto.createPublicKey({ key: Buffer.from(signingKey, 'base64'), format: 'der', type: 'spki' })
  if (!crypto.verify(null, Buffer.from(sidecar), key, Buffer.from(signature, 'base64'))) {
    throw new VerifyError(`the checksum of ${name} is not signed by PeerLoom`)
  }
  const m = sidecar.match(/^([0-9a-f]{64})  (.+)\n?$/)
  if (!m || m[2] !== name) throw new VerifyError(`the signed checksum is not for ${name}`)
  return m[1]
}

function sha256File (file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    const s = fs.createReadStream(file)
    s.on('error', reject)
    s.on('data', (d) => hash.update(d))
    s.on('end', () => resolve(hash.digest('hex')))
  })
}

// Checks `file` against the two sidecars beside it. Resolves its digest.
async function verifyFile (file, { signingKey } = {}) {
  const expected = signedDigest({
    name: path.basename(file),
    sidecar: fs.readFileSync(file + '.sha256', 'utf8'),
    signature: fs.readFileSync(file + '.sha256.sig', 'utf8'),
    signingKey
  })
  const actual = await sha256File(file)
  if (actual !== expected) {
    throw new VerifyError(`sha256 mismatch (expected ${expected.slice(0, 12)}…, got ${actual.slice(0, 12)}…)`)
  }
  return actual
}

module.exports = { VerifyError, SIGNING_KEY, signedDigest, sha256File, verifyFile }

if (require.main === module) {
  verifyFile(process.argv[2]).then(
    () => process.exit(0),
    (e) => { console.error(e.message); process.exit(1) }
  )
}
