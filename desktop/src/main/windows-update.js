// Gets a Windows update ready to install. Run by the PearTuneUpdate task as SYSTEM
// (windows.js registers it), after the service left a setup in the update folder.
//
// Copies the setup to a folder only administrators can open, checks there that PeerLoom
// signed it and that it is newer than this version, and names it setup.exe. Then this
// exits and the task runs it: the installer ends every PearTune.exe, this one too.

const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')
const { verifyFile } = require('../../vendor/host/update-verify')
const { versionInName } = require('../../vendor/host/update-apply')
const { isNewer } = require('../../vendor/host/update-check')

async function stageUpdate ({
  from = path.join(process.env.ProgramData, 'PearTune', 'update'),
  stage = path.join(process.env.ProgramFiles, 'PearTune Update'),
  current = require('../../package.json').version,
  signingKey,
  exec = execFileSync
} = {}) {
  const name = fs.readdirSync(from).find(n => /^PearTune-Setup-\d+\.\d+\.\d+\.exe$/.test(n))
  if (!name) throw new Error('no setup to install')

  fs.rmSync(stage, { recursive: true, force: true })
  fs.mkdirSync(stage)
  exec('icacls.exe', [stage, '/inheritance:r', '/grant:r', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F', '/Q'])

  const file = path.join(stage, name)
  for (const ext of ['', '.sha256', '.sha256.sig']) fs.copyFileSync(path.join(from, name + ext), file + ext)
  await verifyFile(file, { signingKey })
  if (!isNewer(versionInName(name), current)) throw new Error(`${name} is not newer than ${current}`)
  fs.renameSync(file, path.join(stage, 'setup.exe'))
}

module.exports = { stageUpdate }

if (require.main === module) {
  stageUpdate().catch((e) => { console.error(e.message); process.exit(1) })
}
