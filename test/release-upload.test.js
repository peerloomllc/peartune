// The GitHub upload's result files must be readable under `set -e`.
//
// Each parallel upload worker writes its result to a file and the parent reads it back.
// `read` returns 1 at end-of-file when the line has no trailing newline - it still fills the
// variables, but under set -e the script dies on the spot. That is how the 1.0.6 run
// (2026-08-29) ended right after "done: PearTune-1.0.6.dmg": the release was complete on
// GitHub and every step after it (Zapstore, Play, App Store, the community-store gate, the
// announcement) silently never ran.
//
// The upload moved to peerloom-release (release_upload_assets) in phase 2 of the shared
// release library. There each worker writes "<http code>\n" to <n>.code and the parent reads
// it with `cat`, which has no end-of-file failure. Both halves are pinned against that file.

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const { spawnSync } = require('child_process')

const SCRIPT = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'release.sh'), 'utf8')
const LIB = fs.readFileSync(path.join(__dirname, '..', '..', 'peerloom-release', 'release-lib.sh'), 'utf8')

test('the release uploads through the shared library', () => {
  assert.match(SCRIPT, /release_upload_assets "\$UPLOAD_URL"/)
})

test('the upload worker writes its result WITH a trailing newline', () => {
  assert.match(LIB, /printf '%s\\n' "\$code" > "\$dir\/\$1\.code"/)
})

test('the result reader cannot fail on a line with no newline', () => {
  // cat, not read: no end-of-file status for set -e to trip over.
  assert.match(LIB, /code=\$\(cat "\$dir\/\$i\.code" 2>\/dev\/null \|\| echo 000\)/)
  assert.doesNotMatch(LIB, /read -r[^\n]*< "\$dir\/\$\w+\.code"/)
})

test('the shape itself: read on a newline-less line exits 1, which set -e turns into a dead run', () => {
  // The reason the guard exists, demonstrated with bash rather than asserted from memory.
  const r = spawnSync('bash', ['-c', 'set -e; f=$(mktemp); printf "201 5.0 x.apk" > "$f"; read -r a b c < "$f"; echo "unreachable"'])
  assert.notEqual(r.status, 0, 'bash must have died on the read')
  assert.doesNotMatch(String(r.stdout), /unreachable/)
  const ok = spawnSync('bash', ['-c', 'set -e; f=$(mktemp); printf "201 5.0 x.apk" > "$f"; read -r a b c < "$f" || true; echo "$a $c"'])
  assert.equal(String(ok.stdout).trim(), '201 x.apk', 'the guarded read still fills the variables')
})
