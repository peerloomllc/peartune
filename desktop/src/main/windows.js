// What the Windows service may touch (installer/windows/installer.nsh installs it).
//
// The service runs as its own account, `NT SERVICE\PearTuneHost`, which can read the
// program folder and nothing of the person's. So the installer calls `setup` below to
// give it the library's data folder, the log folder and the music folders already in use,
// and the tray menu calls `allowRead` for a folder the person picks.
//
// Accounts are named by SID (`*S-1-...` for icacls), which is the same in every language
// of Windows.

const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')
const { WIN_SERVICE, WIN_UPDATE_TASK } = require('../../vendor/host/update-apply')
const { SourceStore } = require('../../vendor/host/source')

const SYSTEM = 'S-1-5-18'
const ADMINS = 'S-1-5-32-544'

// Windows derives a service account's SID from the service's name.
function serviceSid (name) {
  const h = crypto.createHash('sha1').update(name.toUpperCase(), 'utf16le').digest()
  return 'S-1-5-80-' + [0, 4, 8, 12, 16].map(i => h.readUInt32LE(i)).join('-')
}
const SID = serviceSid(WIN_SERVICE)

function run (cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: 'utf8', windowsHide: true, stdio: 'pipe', ...opts })
}

// (OI)(CI) hands the right on to every file and folder below. RX is read, M is change.
function allow (dir, right, exec = run) {
  exec('icacls.exe', [dir, '/grant', `*${SID}:(OI)(CI)${right}`, '/C', '/Q'])
}
const allowRead = (dir, exec) => allow(dir, 'RX', exec)

// Every music folder in use: the default one and those saved in the dashboard.
function musicFolders (dataDir, musicDir) {
  const saved = new SourceStore({ dataDir, musicDir }).configFor('folder').roots || []
  return [...new Set([musicDir, ...saved])]
}

// The update task. It runs as SYSTEM, checks our signature again (windows-update.js),
// installs and clears up. The service may read and start it, not change it.
//
// Only for an install inside Program Files, which only an administrator can change: a
// SYSTEM task must not run a program that others could replace.
const REGISTER_TASK = `
$ErrorActionPreference = 'Stop'
$a = New-ScheduledTaskAction -Execute "$env:SystemRoot\\System32\\cmd.exe" -Argument $env:PT_ARGS
$p = New-ScheduledTaskPrincipal -UserId '${SYSTEM}' -LogonType ServiceAccount -RunLevel Highest
$s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName '${WIN_UPDATE_TASK}' -Description 'Installs a PearTune update that was started in the dashboard.' -Action $a -Principal $p -Settings $s -Force | Out-Null
$c = New-Object -ComObject Schedule.Service
$c.Connect()
$c.GetFolder('\\').GetTask('${WIN_UPDATE_TASK}').SetSecurityDescriptor('D:(A;;FA;;;SY)(A;;FA;;;BA)(A;;GRGX;;;${SID})', 0)
`

function registerUpdateTask ({ exe, script, programFiles, exec = run }) {
  if (!path.win32.normalize(exe).toLowerCase().startsWith(programFiles.toLowerCase() + '\\')) {
    throw new Error('PearTune is outside Program Files, so updates are installed by hand')
  }
  const stage = `${programFiles}\\PearTune Update`
  const args = `/d /s /c "set "ELECTRON_RUN_AS_NODE=1"&&"${exe}" "${script}"&&start "" /wait "${stage}\\setup.exe" /S&rmdir /s /q "${stage}""`
  exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', REGISTER_TASK], { env: { ...process.env, PT_ARGS: args } })
}

// Called by the installer, as administrator, before it hands the service its account.
// Throws only when the data folder could not be opened up, because the library cannot run
// without it: the installer then leaves the service with the rights it had.
function setup ({ dataDir, musicDir, programData = process.env.ProgramData, programFiles = process.env.ProgramFiles, exe = process.execPath, exec = run, log = console.log }) {
  fs.mkdirSync(dataDir, { recursive: true })
  allow(dataDir, 'M', exec)

  const step = (what, fn) => { try { fn() } catch (e) { log(`PearTune: ${what}: ${String(e.stderr || e.message).trim()}`) } }

  const logs = path.join(programData, 'PearTune')
  const update = path.join(logs, 'update')
  fs.mkdirSync(update, { recursive: true })
  step('the log folder', () => allow(logs, 'M', exec))
  // Only the service and administrators may leave a setup here.
  step('the update folder', () => exec('icacls.exe', [update, '/inheritance:r', '/grant:r',
    `*${SYSTEM}:(OI)(CI)F`, `*${ADMINS}:(OI)(CI)F`, `*${SID}:(OI)(CI)M`, '/Q']))

  for (const dir of musicFolders(dataDir, musicDir)) step(dir, () => allowRead(dir, exec))
  step('the update task', () => registerUpdateTask({ exe, script: path.join(__dirname, 'windows-update.js'), programFiles, exec }))
}

module.exports = { SID, serviceSid, allowRead, musicFolders, registerUpdateTask, setup }

if (require.main === module) {
  const [, , cmd, dataDir, musicDir] = process.argv
  if (cmd !== 'setup') process.exit(2)
  try {
    setup({ dataDir, musicDir })
  } catch (e) {
    console.error(`PearTune: the data folder: ${String(e.stderr || e.message).trim()}`)
    process.exit(1)
  }
}
