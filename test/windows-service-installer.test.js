'use strict'

// The NSIS fragment that registers the Windows service. It cannot be executed on
// Linux, so what is tested here is the handful of things that would be silently
// wrong in it - each one produces an installer that "succeeds" and leaves the user
// worse off than before.

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const NSH = fs.readFileSync(
  path.join(__dirname, '..', 'desktop', 'installer', 'windows', 'installer.nsh'), 'utf8')
const PKG = require('../desktop/package.json')

test('the service runs the Electron binary AS NODE', () => {
  // Without ELECTRON_RUN_AS_NODE, Windows launches a GUI app as a service, in
  // session 0 where it can never draw anything, and it does nothing useful. The
  // service would look "running" and serve nothing.
  assert.match(NSH, /AppEnvironmentExtra[^\n]*ELECTRON_RUN_AS_NODE=1/,
    'the service must run the binary in Node mode or it is a GUI app in session 0')
})

test('data and music are passed as ENV, because the service has a profile of its own', () => {
  // %USERPROFILE% inside the service is its own account's profile, not the
  // person's - so a host relying on it looks for music in the wrong place and
  // opens the wrong data dir.
  assert.match(NSH, /PEARTUNE_DATA=\$2/, 'the library path must be handed to the service explicitly')
  assert.match(NSH, /PEARTUNE_MUSIC=\$5/, 'the music path must be handed over explicitly too')

  // ProgramData still carries the service LOG, and MUST be expanded at RUN time.
  // NSIS's $%VAR% form is expanded at COMPILE time, so it would bake in the build
  // machine's environment - which on our Linux cross-build is empty. That is not a
  // subtle failure in the build (the compiler rejects it), but it would be a silent
  // one if the build ever ran on Windows.
  assert.match(NSH, /ExpandEnvStrings \$1 "%ProgramData%"/,
    'ProgramData must be resolved on the target machine, not at build time')
  // Statements only. A comment DESCRIBING the old bug is not the old bug - the
  // first version of this failed on exactly that, same trap as the RMDir check.
  const stmts = NSH.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith(';'))
  for (const l of stmts) {
    assert.ok(!/\$%ProgramData%/.test(l), `the compile-time form must not come back:\n    ${l}`)
  }
})

test('every PearTune.exe invocation that runs a .js sets ELECTRON_RUN_AS_NODE', () => {
  // THE BUG THIS EXISTS FOR, found by a real silent install on Windows (2026-08-01):
  // `PearTune.exe migrate-data.js` without ELECTRON_RUN_AS_NODE does not run a script.
  // It LAUNCHES THE TRAY APP with an argument it ignores, and nsExec waits for that
  // app to exit. A tray app never exits, so the installer hangs forever - no
  // migration, no service, and no error, because it hung rather than failed. /S made
  // it invisible. The service's own env was set correctly; this one call was missed.
  const lines = NSH.split('\n').filter(l => !l.trim().startsWith(';'))
  // The installer sets it for itself around the call, and clears it after: with it still
  // set, "Run PearTune" on the last page would start Node instead of the app.
  const at = (re, from = 0) => lines.findIndex((l, i) => i >= from && re.test(l))
  const runs = lines.map((l, i) => [l, i]).filter(([l]) => /PearTune\.exe"?\s+"?\$INSTDIR[^']*\.js/.test(l) && !/AppParameters/.test(l))
  assert.equal(runs.length, 1, 'the account setup')
  for (const [l, i] of runs) {
    const set = at(/SetEnvironmentVariable\(t "ELECTRON_RUN_AS_NODE", t "1"\)/)
    const cleared = at(/SetEnvironmentVariable\(t "ELECTRON_RUN_AS_NODE", p 0\)/, i)
    assert.ok(set !== -1 && set < i && cleared !== -1, `this launches the GUI app and hangs the installer forever:\n    ${l.trim()}`)
  }
})

test('dialogs have a silent-mode default, or /S hangs on them', () => {
  // Same failure shape as the bug above: something waiting for a human on a machine
  // where, by definition, nobody is looking.
  for (const l of NSH.split('\n').filter(l => /^\s*MessageBox\b/.test(l))) {
    assert.match(l, /\/SD\s+ID\w+/, `MessageBox without /SD hangs a silent install:\n    ${l.trim()}`)
  }
})

test('the service is POINTED at the existing library, never given a copy', () => {
  // Copying was built, byte-verified, and did not work - found by installing it on
  // real Windows (2026-08-01). hypercore-storage stamps store\CORESTORE via the
  // `device-file` package, which records the file's INODE and re-checks it on open;
  // any copy changes the inode, so a digest-perfect copy still refuses to open with
  // `fatal: Invalid device file, was modified`. The guard is deliberate.
  //
  // THE LESSON THIS TEST PINS DOWN: verifying by digest proves the BYTES arrived,
  // not that the STORE OPENS. So the installer must not copy the store at all.
  assert.match(NSH, /ExpandEnvStrings \$3 "%APPDATA%"/,
    'the roaming folder must come from the ENVIRONMENT at run time')
  assert.match(NSH, /StrCpy \$2 "\$3\\peartune-desktop\\data"/,
    'the service must use the tray app\'s existing library directory')
  assert.match(NSH, /PEARTUNE_DATA=\$2/)

  // NSIS's own $APPDATA IS NOT THE USER'S ROAMING FOLDER under a perMachine
  // install: electron-builder sets SetShellVarContext all, so it resolves to
  // C:\ProgramData. Using it pointed the service at C:\ProgramData\peartune-desktop
  // \data, where it created a BRAND NEW EMPTY LIBRARY and served it - running,
  // healthy, zero tracks, real library untouched elsewhere. Found on hardware
  // 2026-08-01. Nothing looked wrong; the screen just showed an empty library.
  const statements = NSH.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith(';'))
  for (const l of statements) {
    // $APPDATA -> C:\ProgramData and $MUSIC -> C:\Users\Public\Music under a
    // perMachine install. Both shipped wrong once. Neither may come back.
    assert.ok(!/\$APPDATA\b/.test(l),
      `bare $APPDATA means C:\\ProgramData in a perMachine install:\n    ${l}`)
    assert.ok(!/\$MUSIC\b/.test(l),
      `bare $MUSIC means C:\\Users\\Public\\Music in a perMachine install:\n    ${l}`)
    assert.ok(!/\b(CopyFiles|migrate-data)\b/i.test(l),
      `the installer must never copy the library:\n    ${l}`)
  }
})

test('the service is stopped BEFORE any file is deleted, or upgrades do nothing', () => {
  // electron-builder inserts customUnInstall at the END of the uninstaller section,
  // after it has already tried to delete the installed files. On an upgrade the old
  // uninstaller runs first, and a running service holds PearTune.exe open - so the
  // deletion fails, the new files are never written, and the installer still reports
  // success. EVERY UPGRADE SILENTLY DID NOTHING; found on hardware 2026-08-01 after an
  // installer "worked" four times without the app's timestamp ever moving.
  assert.match(NSH, /!macro customUnInit/,
    'stopping the service must happen in customUnInit - customUnInstall is too late')
  const init = NSH.slice(NSH.indexOf('!macro customUnInit'), NSH.indexOf('!macroend', NSH.indexOf('!macro customUnInit')))
  assert.match(init, /sc\.exe stop \$\{SVC_NAME\}/, 'the service must be stopped there')
  assert.match(init, /Sleep \d+/,
    'sc.exe returns when the stop is ACCEPTED, not when the lock is released')
})

test('UNINSTALL NEVER DELETES THE LIBRARY', () => {
  // host.seed is the identity every paired phone knows; store/ is the grant list.
  // Uninstalling PearTune must not cost someone their library and all their
  // pairings, so the uninstall macro stops the service and stops there.
  const un = NSH.slice(NSH.indexOf('!macro customUnInstall'))
  assert.match(un, /remove \$\{SVC_NAME\} confirm/, 'the service itself must go')

  // Check STATEMENTS, not prose. The first version of this test matched the comment
  // that says the library is never deleted, which is the funniest possible way for a
  // safety test to pass or fail for the wrong reason - so strip `;` comments and
  // DetailPrint strings before looking for a real RMDir/Delete.
  const statements = un.split('\n')
    .map(l => l.trim())
    .filter(l => l && !l.startsWith(';'))
    .filter(l => !/^DetailPrint\b/i.test(l))
    .join('\n')
  assert.ok(!/^\s*(RMDir|Delete)\b/im.test(statements),
    'the uninstaller must never remove the data directory')
})

test('the build config actually ships what the installer calls, and elevates', () => {
  const shipped = (PKG.build.win.extraResources || []).map(r => r.to)
  assert.ok(shipped.includes('nssm.exe'), 'nssm.exe must be packaged or the install silently does nothing')
  assert.equal(PKG.build.nsis.include, 'installer/windows/installer.nsh')
  // perMachine is not a preference: a service cannot be registered from a per-user
  // install. It also means the Windows install is now elevated, which is why the
  // update-apply proposal needed amending.
  assert.equal(PKG.build.nsis.perMachine, true, 'registering a service requires an elevated, per-machine install')
})

test('AN UPDATE KEEPS THE FOLDERS THE SERVICE ALREADY USES', () => {
  // The dashboard's update runs the installer as SYSTEM, whose %APPDATA% is not the
  // person's, and the old uninstaller removes the service before customInstall runs. So
  // the folders are read in customInit and win over the defaults.
  const init = NSH.slice(NSH.indexOf('!macro customInit'), NSH.indexOf('!macroend', NSH.indexOf('!macro customInit')))
  assert.match(init, /AppEnvironmentExtra/)
  assert.match(init, /ReadRegStr \$svcData/)
  assert.match(init, /ReadRegStr \$svcMusic/)
  const install = NSH.slice(NSH.indexOf('!macro customInstall'))
  assert.ok(install.indexOf('StrCpy $2 $svcData') > install.indexOf('StrCpy $2 "$3\\peartune-desktop\\data"'))
  assert.ok(install.indexOf('StrCpy $2 $svcData') < install.indexOf('PEARTUNE_DATA=$2'))
})

test('the service gets its own account only after its folders are open to it', () => {
  const install = NSH.slice(NSH.indexOf('!macro customInstall'))
  const setup = install.indexOf('windows.js" setup "$2" "$5"')
  const account = install.indexOf('obj= "NT SERVICE\\${SVC_NAME}"')
  assert.ok(setup > 0 && account > setup)
  assert.match(install.slice(setup, account), /\$\{If\} \$0 == 0/, 'a failed setup must leave the service running as before')
  assert.ok(account < install.indexOf('nssm.exe" start'))
})

// --- desktop/src/main/windows.js and windows-update.js, with the commands recorded ---

const os = require('node:os')
const crypto = require('node:crypto')
const Module = require('node:module')

// desktop/vendor/ is a build-time copy of host/ (desktop/scripts/prepack.js), so read the source.
const HOST = path.join(__dirname, '..', 'host')
const resolve = Module._resolveFilename
Module._resolveFilename = function (id, ...rest) {
  return resolve.call(this, id.startsWith('../../vendor/host/') ? path.join(HOST, id.slice('../../vendor/host/'.length)) : id, ...rest)
}
const win = require('../desktop/src/main/windows')
const { stageUpdate } = require('../desktop/src/main/windows-update')
Module._resolveFilename = resolve

test('the account id is the one Windows makes from the service name', () => {
  // `sc.exe showsid TrustedInstaller`, the same on every Windows.
  assert.equal(win.serviceSid('TrustedInstaller'), 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
})

function setupIn (dir, { source, exec, ...over } = {}) {
  const dataDir = path.join(dir, 'data')
  fs.mkdirSync(dataDir, { recursive: true })
  if (source) fs.writeFileSync(path.join(dataDir, 'source.json'), JSON.stringify(source))
  const calls = []
  win.setup({
    dataDir,
    musicDir: 'C:\\Users\\A\\Music',
    programData: path.join(dir, 'pd'),
    programFiles: 'C:\\Program Files',
    exe: 'C:\\Program Files\\PearTune\\PearTune.exe',
    exec: (cmd, args, opts) => { calls.push([cmd, ...args].join(' ')); if (exec) exec(cmd, args, opts) },
    log: () => {},
    ...over
  })
  return calls
}

test('setup opens the library to the service, and every music folder in use for reading only', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-win-'))
  const calls = setupIn(dir, { source: { version: 2, active: 'folder', sources: { folder: { roots: ['D:\\Songs', 'E:\\Books'] } } } })
  const grants = calls.filter(c => c.startsWith('icacls.exe'))
  assert.match(grants[0], /data \/grant \*S-1-5-80-[\d-]+:\(OI\)\(CI\)M /)
  for (const folder of ['C:\\Users\\A\\Music', 'D:\\Songs', 'E:\\Books']) {
    assert.ok(grants.some(c => c.startsWith(`icacls.exe ${folder} /grant *${win.SID}:(OI)(CI)RX`)), folder)
  }
  assert.equal(calls.filter(c => c.startsWith('powershell.exe')).length, 1, 'the update task')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a music folder that cannot be opened does not stop the setup, the library folder does', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-win-'))
  const calls = setupIn(dir, { exec: (cmd, args) => { if (/Music$/.test(args[0])) throw new Error('Access is denied.') } })
  assert.ok(calls.some(c => c.startsWith('powershell.exe')))
  assert.throws(() => setupIn(dir, { exec: (cmd, args) => { if (/data$/.test(args[0])) throw new Error('Access is denied.') } }), /denied/)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('no update task for a PearTune outside Program Files', () => {
  const programFiles = 'C:\\Program Files'
  const register = (exe) => win.registerUpdateTask({ exe, script: 's.js', programFiles, exec: () => {} })
  register('C:\\Program Files\\PearTune\\PearTune.exe')
  for (const exe of ['D:\\Apps\\PearTune\\PearTune.exe', 'C:\\Program Files2\\PearTune.exe', 'C:\\Program Files\\..\\Apps\\PearTune.exe']) {
    assert.throws(() => register(exe), /outside Program Files/)
  }
})

test('the update task installs only a newer setup that we signed, from a copy', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-win-'))
  const from = path.join(dir, 'update'); const stage = path.join(dir, 'stage')
  const keys = crypto.generateKeyPairSync('ed25519')
  const signingKey = keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  const leave = (name, body, signed = body) => {
    fs.rmSync(from, { recursive: true, force: true })
    fs.mkdirSync(from)
    const sidecar = `${crypto.createHash('sha256').update(signed).digest('hex')}  ${name}\n`
    fs.writeFileSync(path.join(from, name), body)
    fs.writeFileSync(path.join(from, name + '.sha256'), sidecar)
    fs.writeFileSync(path.join(from, name + '.sha256.sig'), crypto.sign(null, Buffer.from(sidecar), keys.privateKey).toString('base64'))
  }
  const run = () => stageUpdate({ from, stage, current: '1.1.17', signingKey, exec: () => {} })
  const ready = () => fs.existsSync(path.join(stage, 'setup.exe'))

  leave('PearTune-Setup-1.1.18.exe', 'new')
  await run()
  assert.equal(fs.readFileSync(path.join(stage, 'setup.exe'), 'utf8'), 'new')

  leave('PearTune-Setup-1.1.18.exe', 'changed', 'new')
  await assert.rejects(run(), /mismatch/)
  assert.equal(ready(), false)

  leave('PearTune-Setup-1.1.17.exe', 'same version')
  await assert.rejects(run(), /not newer/)
  assert.equal(ready(), false)

  leave('something.exe', 'x')
  await assert.rejects(run(), /no setup/)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('the installer lets PearTune through the Windows firewall, and the uninstaller takes that back', () => {
  const del = NSH.indexOf('firewall delete rule name=all dir=in program="$INSTDIR\\PearTune.exe"')
  const add = NSH.indexOf('firewall add rule name="PearTune" dir=in action=allow program="$INSTDIR\\PearTune.exe"')
  assert.ok(del > 0 && add > del, 'Block rules go first: Windows prefers a Block over an Allow')
  assert.match(NSH.slice(NSH.indexOf('!macro customUnInstall')), /firewall delete rule name=all dir=in program="\$INSTDIR\\PearTune\.exe"/)
})
