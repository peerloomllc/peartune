// "Update now" - the verifiable core (slice 1 of
// proposals/2026-07-31-desktop-update-apply.md).
//
// This file downloads and PROVES an update artifact. It does not install anything;
// the per-platform appliers land in later slices. Keeping the proving separate is
// deliberate - it is the part that decides whether we are about to execute the
// right file, and it is the part that can be tested without a machine per platform.
//
// THE TRUST BOUNDARY is our signature over the published `.sha256` (update-verify.js).
// scripts/release.sh signs one for every desktop artifact. An update without a good
// signature is refused, and the dashboard offers the download page instead.
//
// A LESSON FROM THE WINDOWS SERVICE SLICE, which is why verification here is by
// digest of the file actually on disk rather than by "the download did not throw":
// three separate times that week a green-looking check proved the easy claim
// instead of the one that mattered. A download that returned 200 is not the claim.

const fs = require('fs')
const os = require('os')
const path = require('path')

const { VerifyError, sha256File, verifyFile } = require('./update-verify')

// Which asset does THIS machine need? The release carries every platform's, plus the
// phone builds, so picking wrong means downloading a verified artifact that is
// useless here - or worse, handing a .apk to an installer.
//
// The names come from scripts/release.sh step 5b:
//   PearTune-<v>.AppImage          peartune-desktop_<v>_amd64.deb
//   PearTune-Setup-<v>.exe         PearTune-<v>.dmg   PearTune-<v>-arm64.dmg
//
// Linux is the one that needs a question asked rather than a rule applied: the SAME
// machine can be running either package. $APPIMAGE is set by the AppImage's own
// runtime, so its presence is the honest answer to "which one am I?" - guessing
// would offer a .deb to someone running an AppImage, which installs a second copy.
function selectAsset (assets, { platform = process.platform, arch = process.arch, appImage = process.env.APPIMAGE } = {}) {
  const list = (assets || []).filter(a => a && typeof a.name === 'string')
  const by = (re) => list.find(a => re.test(a.name))

  let asset = null
  if (platform === 'win32') asset = by(/^PearTune-Setup-.*\.exe$/i)
  else if (platform === 'darwin') {
    // The arm64 build is named with the suffix; the x64 one is the bare .dmg. A
    // plain /\.dmg$/ would match the arm64 file first on an Intel Mac.
    asset = arch === 'arm64' ? by(/-arm64\.dmg$/i) : list.find(a => /\.dmg$/i.test(a.name) && !/-arm64\.dmg$/i.test(a.name))
  } else if (platform === 'linux') {
    asset = appImage ? by(/\.AppImage$/i) : by(/\.deb$/i)
  }
  if (!asset) return null

  // The sidecars are SEPARATE assets named "<artifact>.sha256" and
  // "<artifact>.sha256.sig". Without both, no apply - there would be nothing to verify
  // against, and an unverified download is not something to execute.
  const urlOf = (name) => list.find(a => a.name === name)?.browser_download_url || null
  return {
    name: asset.name,
    url: asset.browser_download_url || null,
    sha256Url: urlOf(asset.name + '.sha256'),
    sigUrl: urlOf(asset.name + '.sha256.sig')
  }
}

// The version baked into an artifact's filename, or null if there isn't one. Every
// name from release.sh step 5b carries it: PearTune-1.0.1.AppImage,
// peartune-desktop_1.0.1_amd64.deb, PearTune-Setup-1.0.1.exe, PearTune-1.0.1.dmg,
// PearTune-1.0.1-arm64.dmg. The `-arm64` suffix is not a version, hence the
// three-part match rather than anything looser.
function versionInName (name) {
  const m = String(name || '').match(/(\d+\.\d+\.\d+)/)
  return m ? m[1] : null
}

// Turn an update (from update-check.js) plus the release's assets into "what will
// happen". Pure, and it throws rather than returning something half-usable.
function planApply (update, assets, opts = {}) {
  if (!update || !update.available) throw new Error('no update available to apply')
  const picked = selectAsset(assets, opts)
  if (!picked) throw new Error(`no asset for this platform (${opts.platform || process.platform}/${opts.arch || process.arch})`)
  if (!picked.url) throw new Error(`asset ${picked.name} has no download url`)
  if (!picked.sha256Url) throw new VerifyError(`asset ${picked.name} has no .sha256 sidecar - refusing to apply an unverifiable download`)
  if (!picked.sigUrl) throw new VerifyError(`asset ${picked.name} is not signed - refusing to apply it`)

  // DOES THE ARTIFACT ACTUALLY CARRY THE VERSION WE ARE CLAIMING TO INSTALL?
  // selectAsset matches on SHAPE (/\.AppImage$/ and friends) and knows nothing
  // about versions, so a release that tags a new version while carrying the old
  // desktop artifacts makes it return the build you are already running.
  //
  // Not hypothetical - it is the state of the published releases right now. v1.0.1
  // (2026-08-17) bumped only the Android artifacts and re-attached the SAME
  // PearTune-1.0.0.AppImage, .dmg, .exe and .deb. Checked against the real asset
  // list, every one of the five platform/arch combinations planned an apply that
  // announced "1.0.1" and handed back a 1.0.0 file. The user would be told the
  // update succeeded, still be on 1.0.0, and be offered 1.0.1 again on the next
  // check - forever, with the bytes verifying perfectly every time, because the
  // sha256 of the wrong artifact is still the sha256 of that artifact.
  //
  // So refuse. A release with no build for this platform is a normal thing to say
  // out loud; silently reinstalling the current version and calling it an upgrade
  // is not.
  const assetVersion = versionInName(picked.name)
  if (update.latest && assetVersion && assetVersion !== update.latest) {
    throw new NeedsManualError(
      `release ${update.latest} has no build for this platform - its ${picked.name} is still ${assetVersion}. ` +
      'Applying it would reinstall the version you are already running.'
    )
  }

  const platform = opts.platform || process.platform
  const applier = platform === 'win32' ? 'windows'
    : platform === 'darwin' ? 'macapp'
      : /\.AppImage$/i.test(picked.name) ? 'appimage' : 'deb'

  return { applier, version: update.latest, ...picked }
}

async function download (url, dest, { fetchImpl } = {}) {
  const doFetch = fetchImpl || globalThis.fetch
  const res = await doFetch(url, { redirect: 'follow', headers: { 'user-agent': 'peartune-host' }, signal: AbortSignal.timeout(300000) })
  if (!res.ok) throw new Error(`download http ${res.status}`)
  await fs.promises.writeFile(dest, Buffer.from(await res.arrayBuffer()))
  return dest
}

// Download the artifact and its two sidecars, and prove the bytes on disk are what
// PeerLoom signed. Otherwise the file is REMOVED - leaving a rejected artifact lying
// around invites something later to pick it up. The sidecars stay beside the file: the
// .deb helper and the Windows update task check them again before they install.
async function downloadAndVerify (plan, { workDir, fetchImpl, signingKey } = {}) {
  const dir = workDir || fs.mkdtempSync(path.join(os.tmpdir(), 'peartune-update-'))
  const file = path.join(dir, plan.name)

  await download(plan.url, file, { fetchImpl })

  try {
    await download(plan.sha256Url, file + '.sha256', { fetchImpl })
    await download(plan.sigUrl, file + '.sha256.sig', { fetchImpl })
    return { file, digest: await verifyFile(file, { signingKey }), dir }
  } catch (e) {
    try { await fs.promises.unlink(file) } catch {}
    throw e
  }
}

// ---------------------------------------------------------------------------
// Applying it (slice 2: the two paths that need no root)
// ---------------------------------------------------------------------------

const UNIT = 'peartune-host.service'
const WIN_SERVICE = 'PearTuneHost'
// The one task the Windows service may start. It runs as SYSTEM, checks our signature
// again and installs. Registered by desktop/src/main/windows.js.
const WIN_UPDATE_TASK = 'PearTuneUpdate'
// The macOS daemon, mirroring desktop/src/main/service.js (the source of truth for
// installing it). World-readable, root-owned, so a check for it needs no privilege.
const MAC_DAEMON_PLIST = '/Library/LaunchDaemons/com.peerloom.peartune.plist'
// What the daemon's ProgramArguments look like in `ps`: the Electron binary invoked
// with the host entry. The TRAY has no such argument, so this matches the daemon and
// only the daemon.
const MAC_HOST_ARGV = 'PearTune.app/Contents/Resources/app.asar/vendor/host'
const DEB_HELPER = '/opt/PearTune/updater-helper.sh'

// The Apple Developer Team that signs PearTune's macOS build. Verified from the
// mac-mini's own keychain (2026-08-01): the identity desktop/package.json pins,
// 22F9540D…, is "Developer ID Application: Timothy Hudgins (G79ALD29NA)". The same
// team signs the iOS build (scripts/ios-appstore.sh).
const APPLE_TEAM_ID = 'G79ALD29NA'

// Pull the Team Identifier out of `codesign -dv --verbose=4` output, which prints
// `TeamIdentifier=XXXXXXXXXX` (or `TeamIdentifier=not set` for an ad-hoc or
// unsigned bundle - which must NOT be read as a match). Pure.
function parseCodesignTeam (output) {
  if (typeof output !== 'string') return null
  const m = output.match(/TeamIdentifier=([A-Z0-9]{10})\b/i)
  return m ? m[1].toUpperCase() : null
}

// Where is PearTune.app? From inside it, process.execPath is
// /Applications/PearTune.app/Contents/MacOS/PearTune - so the bundle root is three
// levels up. Returns null when that shape does not hold (an unpackaged dev run),
// because guessing a path we are about to `rm -rf` around is not acceptable.
function macAppRoot (execPath) {
  const m = String(execPath || '').match(/^(.*\.app)\/Contents\/MacOS\/[^/]+$/)
  return m ? m[1] : null
}

class NoPasswordError extends Error {
  constructor () { super('the password was not entered'); this.code = 'NO_PASSWORD' }
}

class NeedsManualError extends Error {
  constructor (why) { super(why); this.code = 'NEEDS_MANUAL' }
}

// IS SOMETHING SUPERVISING US? This changes the ending, not the middle.
//
// Supervised, the process that swapped the payload simply exits and the service
// manager starts a FRESH one from the new file. Unsupervised, the running process
// has to relaunch itself from a file it just overwrote - which is the case the
// proposal listed as an open question, and the case we now mostly avoid.
//
// It must be DETECTED rather than assumed, because the same AppImage runs both
// ways: as a supervised systemd user service, or as a plain tray app someone
// double-clicked.
async function detectSupervisor ({ platform = process.platform, exec, fsImpl } = {}) {
  if (!exec) return null
  try {
    if (platform === 'darwin') {
      // ADDED 2026-08-18, and it is a CORRECTION. This function had no darwin branch
      // and the macapp applier said "macOS has no supervisor - it is a login-item tray
      // app, measured". That was true when it was written and stopped being true on
      // 2026-08-08, when the system LaunchDaemon shipped.
      //
      // The consequence was measured on the mac-mini on 2026-08-18: KeepAlive restarts
      // the host from the bundle still on disk the instant the old one dies, so the
      // daemon came up at 10:01:09 and the new .app landed at 10:01:12 - three seconds
      // later. The new bundle then sat under a process running the OLD code, while the
      // UI reported the new version. Every check on the installed app passed. The
      // server was old.
      const ffs = fsImpl || fs
      return ffs.existsSync(MAC_DAEMON_PLIST) ? 'launchd' : null
    }
    if (platform === 'linux') {
      const out = await exec(['systemctl', '--user', 'is-active', UNIT])
      return String(out || '').trim() === 'active' ? 'systemd' : null
    }
    if (platform === 'win32') {
      const out = await exec(['sc.exe', 'query', WIN_SERVICE])
      return /RUNNING/i.test(String(out || '')) ? 'windows-service' : null
    }
  } catch {
    // A non-zero exit just means "no service". Never fatal: an update check that
    // cannot tell must not take the host down with it.
  }
  return null
}

const APPLIERS = {
  // Swap the AppImage payload in place, then let the supervisor restart us.
  //
  // `install -m 0755` rather than a copy: it replaces the file atomically enough
  // and keeps the executable bit, which a plain write would drop and leave the
  // user with an AppImage that will not launch.
  appimage: async ({ file, target, supervisor, exec }) => {
    if (!target) throw new NeedsManualError('no AppImage path to replace ($APPIMAGE is unset)')
    await exec(['install', '-m', '0755', file, target])
    if (supervisor === 'systemd') {
      // --no-block IS NOT OPTIONAL. A plain restart tears down this service's
      // cgroup, which kills the `systemctl` child - and us - before it returns 0.
      // That surfaces as an error on a SUCCESSFUL update. The seeder hit exactly
      // this and its comment is why we did not have to.
      await exec(['systemctl', '--user', 'restart', '--no-block', UNIT])
      return { restarted: true, via: 'systemd' }
    }
    // Unsupervised: the caller relaunches. It is the one case where a process
    // re-executes a file it just overwrote, so it is handled by the app, not here.
    return { restarted: false, needsRelaunch: true }
  },

  // Run the verified NSIS installer silently. Its own upgrade path stops the
  // service, replaces the payload, re-registers and starts it again - which is
  // what releases the lock that a plain file copy cannot.
  //
  // IT MUST NOT BE A CHILD OF THE SERVICE. NSSM reaps its service's whole process
  // tree on stop, and the installer STOPS THE SERVICE - so a child would be killed
  // half-way through replacing files. Win32_Process.Create re-parents it under
  // WmiPrvSE, which is the seeder's trick and the reason it works there.
  //
  // THE SERVICE ITSELF MAY NOT INSTALL ANYTHING: its account can only read the program
  // folder. It puts the setup and its two sidecars where the update task looks for them
  // and starts that task. No task means PearTune sits outside Program Files or the setup
  // could not register it, and the operator gets the download.
  windows: async ({ file, supervisor, exec, updateDir }) => {
    if (supervisor === 'windows-service') {
      const dir = updateDir || path.join(process.env.ProgramData, 'PearTune', 'update')
      try {
        for (const old of await fs.promises.readdir(dir)) await fs.promises.rm(path.join(dir, old), { recursive: true })
        for (const f of [file, file + '.sha256', file + '.sha256.sig']) {
          await fs.promises.copyFile(f, path.join(dir, path.basename(f)))
        }
        await exec(['schtasks.exe', '/Run', '/TN', WIN_UPDATE_TASK])
      } catch (e) {
        throw new NeedsManualError(`the update task could not be started: ${e.message}`)
      }
      return { restarted: true, via: 'task' }
    }
    const cmd = `"${file}" /S`.replace(/'/g, "''")
    await exec(['powershell', '-NoProfile', '-NonInteractive', '-Command',
      `Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine='${cmd}'} | Out-Null`])
    return { restarted: true, via: 'installer' }
  },

  // Mount the verified .dmg, check who signed the .app inside it, and swap it into
  // place - then, if a LaunchDaemon is supervising the host, make it restart.
  //
  // IT USED TO SAY "macOS has no supervisor - it is a login-item tray app, measured".
  // True when written, false since 2026-08-08 when the system LaunchDaemon shipped, and
  // the stale comment is exactly why nobody looked: an update swapped the .app while
  // KeepAlive kept the OLD host alive from the replaced bundle, indefinitely, with the
  // UI reporting the new version. See detectSupervisor for the measurement.
  //
  // THE SIGNATURE CHECK IS THE SECOND HALF OF THE TRUST BOUNDARY, and it is here
  // rather than on the other platforms because it is the only one available to us:
  // PearTune CANNOT be notarized (hardened runtime silently blocks HyperDHT's raw
  // UDP, so a notarized build breaks same-network pairing), which means Gatekeeper
  // will not vouch for this bundle and `spctl` would reject it. A Developer ID team
  // check DOES work un-notarized, and proves PeerLoom signed what we are about to
  // run. Gating on spctl instead would reject every legitimate update we ship.
  macapp: async ({ file, target, supervisor, exec, mountDir }) => {
    if (!target) throw new NeedsManualError('could not work out where PearTune.app is installed')
    const mount = mountDir || `/tmp/peartune-update-${Date.now()}`
    await exec(['hdiutil', 'attach', '-nobrowse', '-readonly', '-mountpoint', mount, file])
    try {
      const src = `${mount}/PearTune.app`
      // Is the signature intact? --deep --strict, because a bundle whose nested
      // code was swapped still passes a shallow check.
      await exec(['codesign', '--verify', '--deep', '--strict', src])
      const team = parseCodesignTeam(await exec(['codesign', '-dv', '--verbose=4', src]))
      if (team !== APPLE_TEAM_ID) {
        throw new VerifyError(`the .app is signed by team ${team || 'nobody'}, expected ${APPLE_TEAM_ID}`)
      }
      // Stage beside the target and swap, rather than deleting first: a failure
      // half-way through a delete leaves no app at all, and this is the only copy
      // of PearTune the user has.
      await exec(['ditto', src, `${target}.new`])
      await exec(['rm', '-rf', `${target}.old`])
      await exec(['mv', target, `${target}.old`])
      await exec(['mv', `${target}.new`, target])
      await exec(['rm', '-rf', `${target}.old`])
    } finally {
      // Always unmount, including after a rejected signature - a stray mounted
      // image is a confusing thing to leave on someone's desktop.
      await exec(['hdiutil', 'detach', mount, '-quiet']).catch(() => {})
    }

    // THE SWAP IS NOT THE UPDATE. A running daemon holds the old bundle open by inode
    // and keeps serving it forever, so the last step is to end that process and let
    // KeepAlive start a fresh one from what we just installed.
    //
    // A plain kill, NOT `launchctl kickstart`: kickstart on a system-domain job needs
    // root, and this runs as the user. The daemon's plist sets UserName to the console
    // user precisely so it does not run as root, which means the same user may signal
    // it - verified on the mac-mini, where killing it as the user had launchd bring it
    // straight back.
    //
    // pkill exits 1 when nothing matched, which is not an error here: it means no
    // daemon was running and the tray relaunch below is the whole story.
    if (supervisor === 'launchd') {
      let killed = true
      await exec(['pkill', '-f', MAC_HOST_ARGV]).catch(() => { killed = false })
      // Report honestly rather than optimistically. If the daemon predates the
      // run-as-user fix it is root-owned, the kill is refused, and the user needs to be
      // told to restart it rather than left believing the update took.
      if (killed) return { restarted: true, needsRelaunch: true, via: 'launchd' }
      return { restarted: false, needsRelaunch: true, via: 'dmg-swap', staleDaemon: true }
    }
    return { restarted: false, needsRelaunch: true, via: 'dmg-swap' }
  },

  // The systemd USER service is unprivileged and `dpkg -i` needs root, so this is
  // the one path that crosses a privilege line. The .deb installs a root-owned
  // helper, and pkexec asks for the computer's password before it runs it. The helper
  // checks our signature again on copies only root can change.
  //
  // A missing helper is an OLD BUILD, not an error: it throws NEEDS_MANUAL and the
  // operator gets the verified download, exactly as before this feature existed.
  deb: async ({ file, digest, user, helperPath, exec, fsImpl }) => {
    const helper = helperPath || DEB_HELPER
    const ffs = fsImpl || fs
    if (!ffs.existsSync(helper)) {
      throw new NeedsManualError('this install has no privileged updater helper - update from the download instead')
    }
    try {
      await exec(['pkexec', helper, file, digest, user || os.userInfo().username, ''])
    } catch (e) {
      // pkexec's own codes: 126 is a cancelled password window, 127 is a wrong password
      // or no screen to ask on. ENOENT: pkexec is not installed. Any other code comes from
      // the helper.
      if (e.code === 126 || e.code === 127 || e.code === 'ENOENT') throw new NoPasswordError()
      throw e
    }
    // The helper restarts the unit itself, LAST, so the cgroup teardown cannot
    // interrupt an in-flight dpkg.
    return { restarted: true, via: 'pkexec' }
  }
}

async function applyUpdate (plan, { file, digest, supervisor, target = process.env.APPIMAGE, exec, user, helperPath, mountDir, updateDir, fsImpl, log = () => {} } = {}) {
  const applier = APPLIERS[plan.applier]
  if (!applier) throw new NeedsManualError(`no applier for ${plan.applier}`)
  log('update:applying', { version: plan.version, via: plan.applier })
  const r = await applier({ file, digest, target, supervisor, exec, user, helperPath, mountDir, updateDir, fsImpl })
  return { ...r, applier: plan.applier, version: plan.version }
}

// Run one command, resolving its stdout AND stderr as one string. Rejects on a
// non-zero exit, which is what detectSupervisor reads as "no service" and what an
// applier reads as a failure. Kept here so the daemon and the tray app cannot drift
// into different behaviour.
//
// STDERR IS NOT OPTIONAL. `codesign -dv --verbose=4` writes its whole report -
// including the `TeamIdentifier=` line the macOS applier gates on - to stderr and
// nothing to stdout. Until 2026-08-29 this resolved stdout alone, so on every real Mac
// the team check read an empty string, parsed "nobody" and refused the update, while
// the tests passed because their fake exec handed the parser the captured text
// directly. Found by clicking Update Now on the mac-mini against the real, correctly
// signed v1.0.3: "the .app is signed by team nobody, expected G79ALD29NA".
// test/update-apply.test.js now runs THIS function against a stderr-only command.
function defaultExec (argv) {
  const { execFile } = require('child_process')
  return new Promise((resolve, reject) => {
    execFile(argv[0], argv.slice(1), { encoding: 'utf8' }, (err, stdout, stderr) => {
      if (err) reject(err)
      else resolve(`${stdout || ''}${stderr || ''}`)
    })
  })
}

// The stateful driver behind POST /api/update/apply. One in-flight apply at a
// time, and every outcome is a state the dashboard can render - including the
// ones where we did nothing, because "nothing happened" must never look like
// "it worked".
class UpdateApplier {
  // fsImpl is injectable for the same reason exec is: detectSupervisor asks whether the
  // macOS daemon plist exists, and a test must be able to answer that without one.
  constructor ({ getUpdate, platform = process.platform, arch = process.arch, target = process.env.APPIMAGE, exec = defaultExec, fetchImpl, fsImpl = fs, signingKey, onRelaunch = null, log = () => {} } = {}) {
    this._getUpdate = getUpdate
    this._platform = platform
    this._arch = arch
    this._target = target
    this._exec = exec
    this._fetchImpl = fetchImpl
    this._fs = fsImpl
    this._signingKey = signingKey // only a test passes one
    this._onRelaunch = onRelaunch
    this._log = log
    this._state = { status: 'idle' }
  }

  getState () { return { ...this._state } }

  async apply () {
    // One at a time. A second click while a 130MB download is in flight must not
    // start a second download over the top of the first or clobber running state.
    if (this._state.status === 'running') return this.getState()
    const update = typeof this._getUpdate === 'function' ? this._getUpdate() : null
    if (!update || !update.available) {
      this._state = { status: 'no-update' }
      return this.getState()
    }
    this._state = { status: 'running', version: update.latest }

    // Every failure below lands here: the operator is offered the release page,
    // which is exactly what the banner did before this feature existed. Falling
    // back to "download it yourself" is always available and never wrong.
    const manual = { status: 'needs-manual', version: update.latest, htmlUrl: update.htmlUrl || null }

    let dlDir = null
    try {
      const plan = planApply(update, update.assets, { platform: this._platform, arch: this._arch, appImage: this._target })
      const { file, digest, dir } = await downloadAndVerify(plan, { fetchImpl: this._fetchImpl, signingKey: this._signingKey })
      dlDir = dir
      this._log('update:verified', { version: plan.version, digest: digest.slice(0, 12) })

      const supervisor = await detectSupervisor({ platform: this._platform, exec: this._exec, fsImpl: this._fs })
      // The target means different things per platform: the AppImage file to
      // replace on Linux, the .app bundle to swap on macOS, and nothing at all on
      // Windows (the installer knows where it lives).
      const target = this._platform === 'darwin' ? macAppRoot(process.execPath) : this._target
      const r = await applyUpdate(plan, { file, digest, supervisor, target, exec: this._exec, log: this._log })
      // Without the service, Windows launches an async installer from dlDir; every other applier already copied/installed it.
      if (r.via !== 'installer' && dlDir) {
        try { fs.rmSync(dlDir, { recursive: true, force: true }) } catch {}
        dlDir = null
      }

      if (r.needsRelaunch) {
        // staleDaemon means the swap landed but the OLD host is still serving and we
        // could not end it - a root-owned daemon from before the run-as-user fix. Say
        // so, because the alternative is reporting a successful update while the
        // library keeps being served by the version we just replaced.
        this._state = r.staleDaemon
          ? {
              status: 'restarting',
              version: plan.version,
              via: 'self',
              staleDaemon: true,
              warning: 'The update is installed, but the background service is still ' +
                'running the old version. Restart this Mac, or run: ' +
                'sudo launchctl kickstart -k system/com.peerloom.peartune'
            }
          : { status: 'restarting', version: plan.version, via: 'self' }
        if (this._onRelaunch) this._onRelaunch()
      } else {
        this._state = { status: 'restarting', version: plan.version, via: r.via || 'supervisor' }
      }
    } catch (e) {
      if (dlDir) { try { fs.rmSync(dlDir, { recursive: true, force: true }) } catch {} }
      // A verification failure is NOT the same as "not wired for this platform",
      // and the dashboard says so - one means something is wrong with the
      // download, the other means this platform simply cannot self-apply yet.
      this._state = e.code === 'NEEDS_MANUAL'
        ? { ...manual, reason: e.message }
        : { status: e.code === 'NO_PASSWORD' ? 'no-password' : 'error', version: update.latest, error: e.message, htmlUrl: update.htmlUrl || null }
      this._log('update:apply-failed', { error: e.message })
    }
    return this.getState()
  }
}

module.exports = {
  VerifyError, NeedsManualError, UpdateApplier, defaultExec, selectAsset, versionInName, planApply, downloadAndVerify,
  download, sha256File, detectSupervisor, applyUpdate, APPLIERS, UNIT, WIN_SERVICE, WIN_UPDATE_TASK, DEB_HELPER,
  MAC_DAEMON_PLIST, MAC_HOST_ARGV,
  parseCodesignTeam, macAppRoot, APPLE_TEAM_ID
}
