'use strict'

// The verifiable core of "Update now" (slice 1 of
// proposals/2026-07-31-desktop-update-apply.md). Nothing here installs anything -
// this is the part that decides whether we are about to execute the RIGHT FILE.
//
// So the tests are about picking wrong and about refusing, not about the happy path.

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')

const { selectAsset, planApply, downloadAndVerify, VerifyError } =
  require('../host/update-apply')
const { signedDigest, SIGNING_KEY } = require('../host/update-verify')

// A key of our own to sign with. The real private key is in no repo.
const KEYS = crypto.generateKeyPairSync('ed25519')
const signingKey = KEYS.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
const sign = (text) => crypto.sign(null, Buffer.from(text), KEYS.privateKey).toString('base64')
// What scripts/release.sh writes beside an artifact: `<hex>  <name>` and its signature.
const sidecarFor = (name, body) => `${crypto.createHash('sha256').update(body).digest('hex')}  ${name}\n`

// A release shaped like the one scripts/release.sh actually publishes: every
// desktop artifact, both phone builds, and a .sha256 and its signature beside each.
const NAMES = [
  'PearTune-1.1.0.AppImage',
  'peartune-desktop_1.1.0_amd64.deb',
  'PearTune-Setup-1.1.0.exe',
  'PearTune-1.1.0.dmg',
  'PearTune-1.1.0-arm64.dmg',
  'peartune-v1.1.0.apk',
  'peartune-v1.1.0.aab'
]
const ASSETS = NAMES.flatMap(name => ([
  { name, browser_download_url: `https://example.test/${name}` },
  { name: name + '.sha256', browser_download_url: `https://example.test/${name}.sha256` },
  { name: name + '.sha256.sig', browser_download_url: `https://example.test/${name}.sha256.sig` }
]))

const UPDATE = { available: true, latest: '1.1.0', current: '1.0.0' }

test('each platform gets its own artifact, and never a phone build', () => {
  assert.equal(selectAsset(ASSETS, { platform: 'win32' }).name, 'PearTune-Setup-1.1.0.exe')
  assert.equal(selectAsset(ASSETS, { platform: 'linux', appImage: '/home/x/PearTune.AppImage' }).name, 'PearTune-1.1.0.AppImage')
  assert.equal(selectAsset(ASSETS, { platform: 'linux', appImage: '' }).name, 'peartune-desktop_1.1.0_amd64.deb')
  for (const p of ['win32', 'linux', 'darwin']) {
    const picked = selectAsset(ASSETS, { platform: p, arch: 'x64', appImage: '' })
    assert.ok(!/\.(apk|aab)$/.test(picked.name), `${p} must never be handed a phone build`)
  }
})

test('an Intel Mac does not get the arm64 build', () => {
  // The trap: /\.dmg$/ matches "PearTune-1.1.0-arm64.dmg" too, and it happens to
  // come later in the list - so a naive find can hand an Apple Silicon build to an
  // Intel Mac, which fails at launch rather than at download.
  assert.equal(selectAsset(ASSETS, { platform: 'darwin', arch: 'x64' }).name, 'PearTune-1.1.0.dmg')
  assert.equal(selectAsset(ASSETS, { platform: 'darwin', arch: 'arm64' }).name, 'PearTune-1.1.0-arm64.dmg')
})

test('Linux picks by what is RUNNING, not by a guess', () => {
  // The same machine can be running either package. $APPIMAGE is set by the
  // AppImage runtime itself, so it is the honest answer; guessing would offer a
  // .deb to an AppImage user and install a second copy alongside the first.
  assert.match(selectAsset(ASSETS, { platform: 'linux', appImage: '/opt/PearTune.AppImage' }).name, /\.AppImage$/)
  assert.match(selectAsset(ASSETS, { platform: 'linux', appImage: undefined }).name, /\.deb$/)
})

test('NO SIDECAR MEANS NO APPLY', () => {
  // An unverifiable download is not something to execute. This is the whole trust
  // boundary: the artifacts are otherwise unsigned, and macOS cannot even be
  // notarized without breaking LAN pairing.
  const noSidecar = ASSETS.filter(a => !a.name.endsWith('.sha256'))
  assert.throws(() => planApply(UPDATE, noSidecar, { platform: 'win32' }),
    (e) => e instanceof VerifyError && /sha256 sidecar/.test(e.message))
})

test('NO SIGNATURE MEANS NO APPLY', () => {
  const unsigned = ASSETS.filter(a => !a.name.endsWith('.sig'))
  for (const platform of ['win32', 'linux', 'darwin']) {
    assert.throws(() => planApply(UPDATE, unsigned, { platform, arch: 'x64', appImage: '' }),
      (e) => e instanceof VerifyError && /not signed/.test(e.message))
  }
})

test('the checksum counts only with our signature, and only for its own file', () => {
  const name = 'PearTune-Setup-1.1.0.exe'
  const sidecar = sidecarFor(name, 'bytes')
  assert.equal(signedDigest({ name, sidecar, signature: sign(sidecar), signingKey }), sidecar.slice(0, 64))
  assert.throws(() => signedDigest({ name, sidecar, signature: sign(sidecar) }), /not signed by PeerLoom/, 'signed with another key')
  assert.throws(() => signedDigest({ name, sidecar: sidecarFor(name, 'other'), signature: sign(sidecar), signingKey }), /not signed/)
  assert.throws(() => signedDigest({ name: 'PearTune-Setup-1.2.0.exe', sidecar, signature: sign(sidecar), signingKey }), /not for/)
})

test('the key is the one scripts/release.sh signs with', () => {
  // The shared release script refuses to sign with any other key.
  const lib = path.join(__dirname, '..', '..', 'peerloom-release', 'release-lib.sh')
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'scripts', 'release.sh'), 'utf8'), /release_sign_checksum "\$_artifact"/)
  if (!fs.existsSync(lib)) return
  assert.ok(fs.readFileSync(lib, 'utf8').includes(`RELEASE_SIGNING_PUBLIC="${SIGNING_KEY}"`))
})

test('planning refuses rather than half-answering', () => {
  assert.throws(() => planApply({ available: false }, ASSETS), /no update available/)
  assert.throws(() => planApply(UPDATE, [], { platform: 'win32' }), /no asset for this platform/)
  assert.throws(() => planApply(UPDATE, ASSETS, { platform: 'sunos' }), /no asset for this platform/)
})

test('the plan names the applier the artifact implies', () => {
  assert.equal(planApply(UPDATE, ASSETS, { platform: 'win32' }).applier, 'windows')
  assert.equal(planApply(UPDATE, ASSETS, { platform: 'darwin', arch: 'arm64' }).applier, 'macapp')
  assert.equal(planApply(UPDATE, ASSETS, { platform: 'linux', appImage: '/x.AppImage' }).applier, 'appimage')
  assert.equal(planApply(UPDATE, ASSETS, { platform: 'linux', appImage: '' }).applier, 'deb')
})

// --- download + verify, against a stubbed fetch --------------------------------

function stubFetch (bodyByUrl) {
  return async (url) => {
    const v = bodyByUrl[url]
    if (v === undefined) return { ok: false, status: 404 }
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () => Buffer.from(v),
      text: async () => String(v)
    }
  }
}

const PLAN = { name: 'PearTune-Setup-1.1.0.exe', url: 'u://a', sha256Url: 'u://a.sha256', sigUrl: 'u://a.sig' }

async function verifyWith (bodies) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-dl-'))
  try {
    const r = await downloadAndVerify(PLAN, { workDir, signingKey, fetchImpl: stubFetch(bodies) })
    return { ...r, left: fs.readdirSync(workDir) }
  } catch (e) {
    e.kept = fs.existsSync(path.join(workDir, PLAN.name))
    throw e
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true })
  }
}

test('a good download verifies and is kept, with its two sidecars', async () => {
  const sidecar = sidecarFor(PLAN.name, 'pretend installer bytes')
  const r = await verifyWith({ 'u://a': 'pretend installer bytes', 'u://a.sha256': sidecar, 'u://a.sig': sign(sidecar) })
  assert.equal(r.digest, sidecar.slice(0, 64))
  // The .deb helper and the Windows update task check these again.
  assert.deepEqual(r.left.sort(), [PLAN.name, PLAN.name + '.sha256', PLAN.name + '.sha256.sig'])
})

test('A TAMPERED DOWNLOAD IS REJECTED AND DELETED', async () => {
  // The one that matters. It must not merely report a problem - it must leave
  // nothing behind for something later to pick up and run.
  const sidecar = sidecarFor(PLAN.name, 'what we EXPECTED')
  await assert.rejects(verifyWith({ 'u://a': 'TAMPERED BYTES', 'u://a.sha256': sidecar, 'u://a.sig': sign(sidecar) }),
    (e) => e.code === 'VERIFY_FAILED' && /mismatch/.test(e.message) && !e.kept)
})

test('a checksum that fits the download but is not signed by us is rejected and deleted', async () => {
  const sidecar = sidecarFor(PLAN.name, 'bytes')
  const other = crypto.generateKeyPairSync('ed25519').privateKey
  for (const sig of [crypto.sign(null, Buffer.from(sidecar), other).toString('base64'), 'nonsense', '']) {
    await assert.rejects(verifyWith({ 'u://a': 'bytes', 'u://a.sha256': sidecar, 'u://a.sig': sig }),
      (e) => e.code === 'VERIFY_FAILED' && !e.kept)
  }
})

test('a missing sidecar or signature refuses, it does not skip verification', async () => {
  const sidecar = sidecarFor(PLAN.name, 'bytes')
  await assert.rejects(verifyWith({ 'u://a': 'bytes' }), (e) => /http 404/.test(e.message) && !e.kept)
  await assert.rejects(verifyWith({ 'u://a': 'bytes', 'u://a.sha256': sidecar }), (e) => /http 404/.test(e.message) && !e.kept)
})

// --- slice 2: the two appliers that need no root -------------------------------

const { detectSupervisor, applyUpdate, NeedsManualError } = require('../host/update-apply')

// Records every command instead of running it, so the SEQUENCE can be asserted.
function recorder (answers = {}) {
  const calls = []
  const exec = async (argv) => {
    calls.push(argv.join(' '))
    for (const [match, out] of Object.entries(answers)) {
      if (argv.join(' ').includes(match)) return out
    }
    return ''
  }
  return { calls, exec }
}

test('a supervisor is DETECTED, never assumed - the same AppImage runs both ways', async () => {
  const active = recorder({ 'systemctl --user is-active': 'active\n' })
  assert.equal(await detectSupervisor({ platform: 'linux', exec: active.exec }), 'systemd')

  const inactive = recorder({ 'systemctl --user is-active': 'inactive\n' })
  assert.equal(await detectSupervisor({ platform: 'linux', exec: inactive.exec }), null)

  const win = recorder({ 'sc.exe query': 'STATE : 4  RUNNING' })
  assert.equal(await detectSupervisor({ platform: 'win32', exec: win.exec }), 'windows-service')

  // A throwing exec means "no service", never a crash. An update check must not be
  // able to take the host down.
  const boom = { exec: async () => { throw new Error('no systemctl') } }
  assert.equal(await detectSupervisor({ platform: 'linux', exec: boom.exec }), null)
})

// macOS was the platform with no supervisor branch, on the strength of a comment that
// said so - "it is a login-item tray app, measured". True when written, false from
// 2026-08-08 when the system LaunchDaemon shipped, and nobody re-read it.
//
// What it cost was measured on the mac-mini on 2026-08-18: KeepAlive restarts the host
// from the bundle still on disk the moment the old one dies, so the daemon came up at
// 10:01:09 and the new .app landed at 10:01:12. The new bundle then sat under a process
// running the OLD code while the UI reported the new version - so an update reported as
// applied had changed nothing about what was actually serving the library.
test('macOS detects the LaunchDaemon, so an update does not leave the old host running', async () => {
  const r = recorder()
  assert.equal(
    await detectSupervisor({ platform: 'darwin', exec: r.exec, fsImpl: { existsSync: () => true } }),
    'launchd',
    'the daemon plist is world-readable and root-owned, so this needs no privilege'
  )
  assert.equal(
    await detectSupervisor({ platform: 'darwin', exec: r.exec, fsImpl: { existsSync: () => false } }),
    null,
    'a plain tray install has no daemon and must still relaunch itself'
  )
})

// The applier verifies the signer before swapping, so every macapp test needs a
// signed-looking answer. (SIGNED is declared further down this file, after these.)
const TEAM_OK = 'TeamIdentifier=G79ALD29NA'

test('the .dmg swap ENDS the old daemon, so KeepAlive starts a fresh one from the new bundle', async () => {
  const r = recorder({ 'codesign -dv': TEAM_OK })
  const out = await applyUpdate({ applier: 'macapp', version: '1.1.0' }, {
    file: '/tmp/PearTune-1.1.0-arm64.dmg',
    target: '/Applications/PearTune.app',
    supervisor: 'launchd',
    mountDir: '/tmp/mnt',
    exec: r.exec
  })

  const swap = r.calls.findIndex((c) => c.startsWith('mv /Applications/PearTune.app.new'))
  const kill = r.calls.findIndex((c) => c.startsWith('pkill -f'))
  assert.ok(swap !== -1, 'the app should have been swapped into place')
  assert.ok(kill !== -1,
    'nothing ended the running daemon, so it keeps serving the OLD bundle by inode - ' +
    'forever, while the UI reports the new version')
  assert.ok(swap < kill,
    'the daemon must be ended AFTER the swap: kill it first and KeepAlive restarts it ' +
    'from the bundle that is still the old one, which is exactly the 2026-08-18 incident')
  assert.match(r.calls[kill], /vendor\/host/,
    'match the daemon by its host entry argv - the tray has no such argument, so this ' +
    'must not take the tray down with it')
  assert.equal(out.restarted, true)
  assert.equal(out.via, 'launchd')
})

test('a daemon that refuses to die is REPORTED, not papered over', async () => {
  // An install predating the run-as-user fix is root-owned, so pkill from the user is
  // refused. Claiming the update applied would leave the old host serving with nobody
  // any the wiser.
  const calls = []
  const exec = async (argv) => {
    calls.push(argv.join(' '))
    if (argv[0] === 'pkill') throw new Error('Operation not permitted')
    if (argv.join(' ').includes('codesign -dv')) return TEAM_OK
    return ''
  }
  const out = await applyUpdate({ applier: 'macapp', version: '1.1.0' }, {
    file: '/tmp/x.dmg', target: '/Applications/PearTune.app', supervisor: 'launchd', mountDir: '/tmp/mnt', exec
  })
  assert.equal(out.restarted, false, 'must not claim a restart that did not happen')
  assert.equal(out.staleDaemon, true, 'and must say WHY, so the UI can tell the user')
})

test('with no daemon installed, the .dmg swap still just relaunches the tray', async () => {
  const r = recorder({ 'codesign -dv': TEAM_OK })
  const out = await applyUpdate({ applier: 'macapp', version: '1.1.0' }, {
    file: '/tmp/x.dmg', target: '/Applications/PearTune.app', supervisor: null, mountDir: '/tmp/mnt', exec: r.exec
  })
  assert.ok(!r.calls.some((c) => c.startsWith('pkill')), 'nothing to kill on a plain tray install')
  assert.equal(out.needsRelaunch, true)
})

test('the AppImage swap keeps the executable bit, then hands off to systemd', async () => {
  const r = recorder()
  const out = await applyUpdate({ applier: 'appimage', version: '1.1.0' },
    { file: '/tmp/new.AppImage', target: '/home/tim/PearTune.AppImage', supervisor: 'systemd', exec: r.exec })

  assert.match(r.calls[0], /^install -m 0755 \/tmp\/new\.AppImage \/home\/tim\/PearTune\.AppImage$/,
    'a plain copy would drop the executable bit and leave an AppImage that will not launch')
  // --no-block or the restart tears down our own cgroup and kills the systemctl
  // child before it returns 0 - reporting an error on a SUCCESSFUL update.
  assert.match(r.calls[1], /systemctl --user restart --no-block peartune-host\.service/)
  assert.equal(out.restarted, true)
  assert.equal(out.via, 'systemd')
})

test('unsupervised, the swap happens but the RELAUNCH is left to the app', async () => {
  // The one case where a process must re-execute a file it just overwrote. It is
  // the app's problem, not this module's, and it must be reported rather than
  // silently skipped - otherwise the user is told it updated and it did not.
  const r = recorder()
  const out = await applyUpdate({ applier: 'appimage', version: '1.1.0' },
    { file: '/tmp/new.AppImage', target: '/home/tim/PearTune.AppImage', supervisor: null, exec: r.exec })
  assert.equal(r.calls.length, 1, 'no restart command when nothing is supervising')
  assert.equal(out.needsRelaunch, true)
  assert.equal(out.restarted, false)
})

test('no AppImage path means REFUSE, not swap something else', async () => {
  await assert.rejects(
    () => applyUpdate({ applier: 'appimage', version: '1.1.0' }, { file: '/tmp/new', target: '', exec: async () => '' }),
    (e) => e.code === 'NEEDS_MANUAL')
})

test('the Windows service hands the setup to the update task, sidecars included', async () => {
  // Its account can only read the program folder, so it installs nothing itself.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-win-'))
  const updateDir = path.join(dir, 'update')
  fs.mkdirSync(updateDir)
  fs.writeFileSync(path.join(updateDir, 'PearTune-Setup-1.0.9.exe'), 'left from last time')
  const file = path.join(dir, 'PearTune-Setup-1.1.0.exe')
  for (const ext of ['', '.sha256', '.sha256.sig']) fs.writeFileSync(file + ext, 'x' + ext)
  const r = recorder()
  const plan = { applier: 'windows', version: '1.1.0' }
  const out = await applyUpdate(plan, { file, supervisor: 'windows-service', updateDir, exec: r.exec })
  assert.deepEqual(r.calls, ['schtasks.exe /Run /TN PearTuneUpdate'])
  assert.deepEqual(fs.readdirSync(updateDir).sort(), ['', '.sha256', '.sha256.sig'].map(x => 'PearTune-Setup-1.1.0.exe' + x))
  assert.equal(out.via, 'task')

  // No task on this machine: the operator gets the download, not an error.
  const noTask = async () => { throw new Error('The system cannot find the file specified.') }
  await assert.rejects(applyUpdate(plan, { file, supervisor: 'windows-service', updateDir, exec: noTask }), (e) => e.code === 'NEEDS_MANUAL')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('the Windows installer is launched DETACHED, or it kills itself mid-swap', async () => {
  // NSSM reaps its service's whole process tree on stop, and the installer stops
  // the service. A child would be killed part-way through replacing files.
  // Win32_Process.Create re-parents it under WmiPrvSE.
  const r = recorder()
  const out = await applyUpdate({ applier: 'windows', version: '1.1.0' },
    { file: 'C:\\tmp\\PearTune-Setup-1.1.0.exe', exec: r.exec })
  assert.match(r.calls[0], /Win32_Process/, 'a plain spawn would be reaped when the installer stops the service')
  assert.match(r.calls[0], /\/S/, 'silent, or an unattended update waits on a wizard nobody can see')
  assert.equal(out.restarted, true)
})

test('the unwired platforms THROW rather than reporting a success they did not have', async () => {
  for (const applier of ['deb', 'macapp']) {
    await assert.rejects(
      () => applyUpdate({ applier, version: '1.1.0' }, { file: '/tmp/x', exec: async () => '' }),
      (e) => e.code === 'NEEDS_MANUAL', `${applier} must refuse, so the caller can offer the download`)
  }
})

// --- the driver behind POST /api/update/apply -----------------------------------

const { UpdateApplier } = require('../host/update-apply')

const RELEASE = { available: true, latest: '1.1.0', current: '1.0.0', htmlUrl: 'https://gh/releases/v1.1.0', assets: ASSETS }

// Every file of RELEASE by its url. `signedBody` is what the checksums were made from.
function releaseFiles (body, signedBody = body) {
  const urls = {}
  for (const name of NAMES) {
    const url = `https://example.test/${name}`
    const sidecar = sidecarFor(name, signedBody)
    Object.assign(urls, { [url]: body, [url + '.sha256']: sidecar, [url + '.sha256.sig']: sign(sidecar) })
  }
  return urls
}

function applierFor (over = {}) {
  const body = 'installer bytes'
  const urls = releaseFiles(body)
  const r = recorder({ 'systemctl --user is-active': 'active\n' })
  return {
    calls: r.calls,
    applier: new UpdateApplier({
      getUpdate: () => RELEASE,
      platform: 'linux',
      target: '/home/tim/PearTune.AppImage',
      exec: r.exec,
      fetchImpl: stubFetch(urls),
      signingKey,
      ...over
    })
  }
}

test('a full apply verifies, swaps, and reports restarting', async () => {
  const { applier, calls } = applierFor()
  assert.equal(applier.getState().status, 'idle')
  const s = await applier.apply()
  assert.equal(s.status, 'restarting')
  assert.equal(s.version, '1.1.0')
  assert.ok(calls.some(c => c.startsWith('install -m 0755')))
})

test('NOTHING HAPPENING MUST NEVER LOOK LIKE IT WORKED', async () => {
  // Every failure lands on a state that offers the release page - the same thing
  // the banner did before this feature existed. Falling back to "download it
  // yourself" is always available and never wrong.
  const { applier } = applierFor({ platform: 'darwin', arch: 'arm64' })
  const s = await applier.apply()
  assert.equal(s.status, 'needs-manual', 'macOS is not wired yet and must say so')
  assert.equal(s.htmlUrl, RELEASE.htmlUrl, 'the operator is always offered the download')
})

test('a tampered download reports ERROR, distinctly from not-wired', async () => {
  // These are different problems and the dashboard says so: one means the download
  // is wrong, the other means this platform cannot self-apply yet.
  const urls = releaseFiles('TAMPERED', 'what we signed')
  const r = recorder({ 'systemctl --user is-active': 'active\n' })
  const applier = new UpdateApplier({
    getUpdate: () => RELEASE, platform: 'linux', target: '/home/tim/PearTune.AppImage',
    exec: r.exec, fetchImpl: stubFetch(urls), signingKey
  })
  const s = await applier.apply()
  assert.equal(s.status, 'error')
  assert.match(s.error, /mismatch/)
  assert.ok(!r.calls.some(c => c.startsWith('install ')), 'nothing may be installed after a failed verify')
})

test('with no update there is nothing to apply', async () => {
  const applier = new UpdateApplier({ getUpdate: () => ({ available: false }) })
  assert.equal((await applier.apply()).status, 'no-update')
})

test('a second click does not start a second 130MB download', async () => {
  const { applier } = applierFor()
  applier._state = { status: 'running', version: '1.1.0' }
  assert.equal((await applier.apply()).status, 'running')
})

// --- slice 3: macOS, where the signature check is the only vouching we can do ----

const { parseCodesignTeam, macAppRoot, APPLE_TEAM_ID } = require('../host/update-apply')

const SIGNED = `Executable=/Volumes/x/PearTune.app/Contents/MacOS/PearTune
Identifier=com.peartune.desktop
TeamIdentifier=G79ALD29NA
Sealed Resources version=2`

test('the signing team is read, and "not set" is NOT a match', () => {
  // An ad-hoc or unsigned bundle prints `TeamIdentifier=not set`. Reading that as a
  // pass would accept anything at all - which is the whole check, since PearTune
  // cannot be notarized and Gatekeeper will never vouch for it.
  assert.equal(parseCodesignTeam(SIGNED), APPLE_TEAM_ID)
  assert.equal(parseCodesignTeam('TeamIdentifier=not set'), null)
  assert.equal(parseCodesignTeam(''), null)
  assert.equal(parseCodesignTeam(null), null)
})

test('the .app root is derived, never guessed', () => {
  // We are about to mv and rm -rf around this path. A wrong guess is catastrophic,
  // so a shape that does not match returns null and the apply refuses.
  assert.equal(macAppRoot('/Applications/PearTune.app/Contents/MacOS/PearTune'), '/Applications/PearTune.app')
  assert.equal(macAppRoot('/Users/tim/Desktop/PearTune.app/Contents/MacOS/PearTune'), '/Users/tim/Desktop/PearTune.app')
  assert.equal(macAppRoot('/usr/local/bin/node'), null, 'an unpackaged dev run must not resolve to a path we would delete')
  assert.equal(macAppRoot(''), null)
})

test('macOS mounts, VERIFIES THE SIGNER, swaps, and always unmounts', async () => {
  const r = recorder({ 'codesign -dv': SIGNED })
  const out = await applyUpdate({ applier: 'macapp', version: '1.1.0' },
    { file: '/tmp/PearTune-1.1.0.dmg', target: '/Applications/PearTune.app', exec: r.exec, mountDir: '/tmp/mnt' })

  const seq = r.calls.join('\n')
  assert.match(seq, /hdiutil attach -nobrowse -readonly/)
  // --deep --strict: a bundle whose NESTED code was swapped still passes a shallow check.
  assert.match(seq, /codesign --verify --deep --strict/)
  assert.match(seq, /codesign -dv --verbose=4/)
  // Staged beside the target and swapped, never deleted first - a failure part-way
  // through a delete would leave the user with no PearTune at all.
  const ditto = r.calls.findIndex(c => c.startsWith('ditto'))
  const mv = r.calls.findIndex(c => c.startsWith('mv /Applications/PearTune.app '))
  assert.ok(ditto >= 0 && mv > ditto, 'the new bundle must be staged before the old one moves')
  assert.match(r.calls[r.calls.length - 1], /hdiutil detach/)
  assert.equal(out.needsRelaunch, true, 'macOS has no supervisor - it always relaunches itself')
})

test('A BUNDLE SIGNED BY SOMEONE ELSE IS REFUSED, and still unmounted', async () => {
  // A real Team ID is exactly 10 characters - the first draft of this test used a
  // 9-char one, which the parser correctly refused to read at all. Both cases must
  // be rejected, so both are asserted.
  const r = recorder({ 'codesign -dv': 'TeamIdentifier=EVILTEAM99' })
  await assert.rejects(
    () => applyUpdate({ applier: 'macapp', version: '1.1.0' },
      { file: '/tmp/x.dmg', target: '/Applications/PearTune.app', exec: r.exec, mountDir: '/tmp/mnt' }),
    (e) => e.code === 'VERIFY_FAILED' && /EVILTEAM99/.test(e.message))

  // An unsigned or ad-hoc bundle reports no team at all, and must be refused too.
  const unsigned = recorder({ 'codesign -dv': 'TeamIdentifier=not set' })
  await assert.rejects(
    () => applyUpdate({ applier: 'macapp', version: '1.1.0' },
      { file: '/tmp/x.dmg', target: '/Applications/PearTune.app', exec: unsigned.exec, mountDir: '/tmp/mnt' }),
    (e) => e.code === 'VERIFY_FAILED' && /nobody/.test(e.message))
  assert.ok(!r.calls.some(c => c.startsWith('ditto')), 'nothing may be copied over the installed app')
  assert.match(r.calls[r.calls.length - 1], /hdiutil detach/,
    'a rejected image must still be unmounted, not left on the desktop')
})

test('macOS refuses when it cannot work out where the app lives', async () => {
  await assert.rejects(
    () => applyUpdate({ applier: 'macapp', version: '1.1.0' }, { file: '/tmp/x.dmg', target: null, exec: async () => '' }),
    (e) => e.code === 'NEEDS_MANUAL')
})

// --- slice 4: the .deb, the one path that crosses a privilege line ---------------

const { DEB_HELPER } = require('../host/update-apply')

test('the .deb applier hands the file to the privileged helper', async () => {
  const r = recorder()
  const out = await applyUpdate({ applier: 'deb', version: '1.1.0' }, {
    file: '/tmp/peartune-desktop_1.1.0_amd64.deb',
    digest: 'c'.repeat(64),
    user: 'tim',
    exec: r.exec,
    fsImpl: { existsSync: () => true }
  })
  assert.match(r.calls[0], /^pkexec \/opt\/PearTune\/updater-helper\.sh /)
  assert.match(r.calls[0], / tim /, 'the helper needs to know whose user unit to restart')
  assert.equal(out.restarted, true)
  assert.equal(out.via, 'pkexec')
})

test('NO HELPER IS AN OLD BUILD, NOT AN ERROR', async () => {
  // An install that predates slice 4 has no helper. That must degrade to the
  // verified download - exactly what the banner did before any of this existed -
  // rather than reporting a failure the operator can do nothing about.
  await assert.rejects(
    () => applyUpdate({ applier: 'deb', version: '1.1.0' }, {
      file: '/tmp/x.deb', digest: 'd'.repeat(64), exec: async () => '', fsImpl: { existsSync: () => false }
    }),
    (e) => e.code === 'NEEDS_MANUAL')
})

test('a password that was not entered is its own answer', async () => {
  // 126 and 127 are pkexec's own exit codes. A failure inside the helper keeps its code.
  const run = (code) => applyUpdate({ applier: 'deb', version: '1.1.0' }, {
    file: '/tmp/x.deb', digest: 'd'.repeat(64), fsImpl: { existsSync: () => true },
    exec: async () => { throw Object.assign(new Error('exit ' + code), { code }) }
  })
  await assert.rejects(() => run(126), (e) => e.code === 'NO_PASSWORD')
  await assert.rejects(() => run(127), (e) => e.code === 'NO_PASSWORD')
  await assert.rejects(() => run('ENOENT'), (e) => e.code === 'NO_PASSWORD', 'pkexec is not installed')
  await assert.rejects(() => run(1), (e) => e.code === 1)
})

test('the package ships no polkit rule and removes the one from earlier versions', () => {
  const dir = path.join(__dirname, '..', 'desktop', 'installer', 'linux')
  assert.ok(!fs.readdirSync(dir).some(f => /\.rules/.test(f)), 'the system default asks for the password')
  const pkg = fs.readFileSync(path.join(__dirname, '..', 'desktop', 'package.json'), 'utf8')
  assert.ok(!/\.rules/.test(pkg))
  const post = fs.readFileSync(path.join(dir, 'postinst.sh'), 'utf8')
  // Before the first early exit, so every update runs them. The package holds the helper
  // as 0644, so without the chmod the next update could not start it.
  for (const line of ['rm -f /etc/polkit-1/rules.d/49-peartune-updater.rules', 'chmod 0755 "$INSTALL_ROOT/updater-helper.sh"']) {
    const at = post.indexOf(line)
    assert.ok(at > 0 && at < post.indexOf('exit 0'), line)
  }
  assert.equal(DEB_HELPER, '/opt/PearTune/updater-helper.sh')
})

test('the helper RE-VERIFIES as root, and restarts LAST', () => {
  const h = fs.readFileSync(
    path.join(__dirname, '..', 'desktop', 'installer', 'linux', 'updater-helper.sh'), 'utf8')
  const copy = h.indexOf('cp "$f" "$WORK/"')
  const verify = h.indexOf('update-verify.js')
  const install = h.indexOf('dpkg -i')
  const restart = h.indexOf('systemctl --user restart')
  assert.ok(copy > 0 && verify > copy, 'what is checked must be a copy only root can change')
  assert.ok(install > verify, 'our signature must be checked BEFORE dpkg')
  assert.match(h, /Package\)" = peartune-desktop/)
  assert.match(h, /--compare-versions "\$VERSION" gt/)
  assert.ok(restart > install,
    'restarting tears down the cgroup this helper runs in - any earlier and it could interrupt dpkg')
  assert.match(h, /--no-block/, 'a blocking restart would have systemd kill the helper mid-call')
})

// --- the names the RELEASE SCRIPT actually produced (2026-08-11) ---------------
//
// Every fixture above is a name somebody typed. These are the twelve assets on the real
// v1.0.0 release, copied off the GitHub API, and they exist so this suite notices if
// scripts/release.sh ever renames an artifact out from under the picker.
//
// That failure is silent by construction: selectAsset returns null, planApply throws
// "no asset for this platform", and the person sees an update that will not install with
// no clue why. Checked against the live release on 2026-08-11 - all five platform/arch
// combinations picked correctly, and every artifact's .sha256 sidecar matched the digest
// GitHub itself reports for the file.
const REAL_V1_NAMES = [
  'PearTune-1.0.0-arm64.dmg',
  'PearTune-1.0.0.AppImage',
  'PearTune-1.0.0.dmg',
  'peartune-desktop_1.0.0_amd64.deb',
  'PearTune-Setup-1.0.0.exe',
  'peartune-v1.0.0.apk'
]
const REAL_ASSETS = REAL_V1_NAMES.flatMap(name => ([
  { name, browser_download_url: `https://github.test/${name}` },
  { name: name + '.sha256', browser_download_url: `https://github.test/${name}.sha256` },
  { name: name + '.sha256.sig', browser_download_url: `https://github.test/${name}.sha256.sig` }
]))

test('the picker handles the REAL release artifact names', () => {
  const update = { available: true, latest: '1.0.0', current: '0.9.9' }
  const cases = [
    [{ platform: 'linux', arch: 'x64', appImage: '' }, 'deb', 'peartune-desktop_1.0.0_amd64.deb'],
    [{ platform: 'linux', arch: 'x64', appImage: '/opt/PearTune.AppImage' }, 'appimage', 'PearTune-1.0.0.AppImage'],
    [{ platform: 'win32', arch: 'x64' }, 'windows', 'PearTune-Setup-1.0.0.exe'],
    [{ platform: 'darwin', arch: 'arm64' }, 'macapp', 'PearTune-1.0.0-arm64.dmg'],
    // The trap this release's naming actually contains: the Intel build is the BARE .dmg,
    // so a lazy /\.dmg$/ would hand an Intel Mac the arm64 file.
    [{ platform: 'darwin', arch: 'x64' }, 'macapp', 'PearTune-1.0.0.dmg']
  ]
  for (const [opts, applier, name] of cases) {
    const plan = planApply(update, REAL_ASSETS, opts)
    assert.equal(plan.name, name, `${opts.platform}/${opts.arch}`)
    assert.equal(plan.applier, applier)
    assert.ok(plan.sha256Url, 'every real artifact ships a sidecar; refusing without one is the rule')
  }
})

test('a release that carries STALE desktop artifacts is refused, not silently reinstalled', () => {
  // The exact shape of the published v1.0.1 (2026-08-17): the tag moved to 1.0.1 and the
  // Android artifacts were rebuilt, but the desktop ones are still the 1.0.0 files. Since
  // selectAsset matches on shape and not on version, it hands back the build the user is
  // ALREADY RUNNING. Without the guard every platform planned an apply announcing "1.0.1"
  // while downloading a 1.0.0 file - and it would verify perfectly, because the sha256 of
  // the wrong artifact is still the sha256 of that artifact. The user is told the update
  // worked, stays on 1.0.0, and gets offered 1.0.1 again forever.
  const update = { available: true, latest: '1.0.1', current: '1.0.0' }
  const stale = REAL_ASSETS.filter(a => !/\.(apk|aab)(\.sha256)?$/i.test(a.name))
  const cases = [
    { platform: 'linux', arch: 'x64', appImage: '' },
    { platform: 'linux', arch: 'x64', appImage: '/opt/PearTune.AppImage' },
    { platform: 'win32', arch: 'x64' },
    { platform: 'darwin', arch: 'arm64' },
    { platform: 'darwin', arch: 'x64' }
  ]
  for (const opts of cases) {
    assert.throws(
      () => planApply(update, stale, opts),
      (e) => e.code === 'NEEDS_MANUAL' && /still 1\.0\.0/.test(e.message),
      `${opts.platform}/${opts.arch} must refuse a 1.0.0 artifact offered as 1.0.1`
    )
  }
})

test('a release whose artifacts DO carry the new version still applies', () => {
  // The guard must not turn into a blanket refusal - that would break every real update.
  const update = { available: true, latest: '1.0.1', current: '1.0.0' }
  const assets = [
    { name: 'PearTune-1.0.1.AppImage', browser_download_url: 'https://x/a' },
    { name: 'PearTune-1.0.1.AppImage.sha256', browser_download_url: 'https://x/a.sha256' },
    { name: 'PearTune-1.0.1.AppImage.sha256.sig', browser_download_url: 'https://x/a.sig' }
  ]
  const plan = planApply(update, assets, { platform: 'linux', arch: 'x64', appImage: '/opt/PearTune.AppImage' })
  assert.equal(plan.name, 'PearTune-1.0.1.AppImage')
  assert.equal(plan.version, '1.0.1')
  assert.equal(plan.applier, 'appimage')
})

test('an artifact with no version in its name is allowed through', () => {
  // Only refuse on a version we can actually read AND that disagrees. An unparseable
  // name is not evidence of staleness, and treating it as such would block a rename.
  const update = { available: true, latest: '1.0.1', current: '1.0.0' }
  const assets = [
    { name: 'PearTune.AppImage', browser_download_url: 'https://x/a' },
    { name: 'PearTune.AppImage.sha256', browser_download_url: 'https://x/a.sha256' },
    { name: 'PearTune.AppImage.sha256.sig', browser_download_url: 'https://x/a.sig' }
  ]
  const plan = planApply(update, assets, { platform: 'linux', arch: 'x64', appImage: '/opt/PearTune.AppImage' })
  assert.equal(plan.name, 'PearTune.AppImage')
})

test('no real desktop artifact is ever a phone build', () => {
  const update = { available: true, latest: '1.0.0', current: '0.9.9' }
  for (const p of ['win32', 'linux', 'darwin']) {
    const plan = planApply(update, REAL_ASSETS, { platform: p, arch: 'x64', appImage: '' })
    assert.ok(!/\.(apk|aab)$/i.test(plan.name), `${p} was handed ${plan.name}`)
  }
})

// THE REAL EXEC, NOT A FAKE. Every test above hands parseCodesignTeam captured text
// through a recorder, which is how the stdout-only defaultExec passed for a month while
// every real Mac was refused: `codesign -dv --verbose=4` reports on STDERR and prints
// nothing to stdout. Found 2026-08-29 by clicking Update Now on the mac-mini against the
// correctly signed v1.0.3 ("signed by team nobody, expected G79ALD29NA"). These run the
// shipped defaultExec against a process that behaves like codesign.
test('THE 2026-08-29 MAC FAILURE: defaultExec must carry stderr, where codesign reports', async () => {
  const { defaultExec, parseCodesignTeam } = require('../host/update-apply')
  const out = await defaultExec([process.execPath, '-e', "console.error('Identifier=com.peartune.desktop\\nTeamIdentifier=G79ALD29NA')"])
  assert.equal(parseCodesignTeam(out), 'G79ALD29NA', 'a team printed on stderr must reach the parser')
})

test('defaultExec still carries stdout, which is where systemctl answers', async () => {
  const { defaultExec } = require('../host/update-apply')
  const out = await defaultExec([process.execPath, '-e', "console.log('active')"])
  assert.equal(String(out).trim(), 'active')
})

test('defaultExec still rejects on a non-zero exit, which is what "no service" and a failed verify look like', async () => {
  const { defaultExec } = require('../host/update-apply')
  await assert.rejects(defaultExec([process.execPath, '-e', 'process.exit(3)']))
})
