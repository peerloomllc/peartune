// Opening the desktop app while its service is still starting (seen in the Windows VM 2026-12-31).
// The service has the library open but does not answer yet, so the app tried to open the library
// too and ended with an error. These run the app's own functions from desktop/src/main/index.js,
// which itself needs Electron.

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const Corestore = require('corestore')
const { PearTuneHost } = require('../host/server')

const MAIN = fs.readFileSync(path.join(__dirname, '..', 'desktop', 'src', 'main', 'index.js'), 'utf8')

function source (name) {
  const i = MAIN.search(new RegExp(`\\n(async )?function ${name} \\(`))
  assert.notEqual(i, -1, `no function ${name} in the desktop app - renamed?`)
  return MAIN.slice(i, MAIN.indexOf('\n}\n', i) + 3)
}

const libraryInUse = new Function(source('libraryInUse') + '\nreturn libraryInUse')()

test('a library another process has open is told apart from other errors', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'peartune-start-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const service = new Corestore(path.join(dir, 'store'))
  await service.ready()
  const host = new PearTuneHost({ dataDir: dir, musicDir: dir, libraryName: 'My Library', subsonic: null, log: () => {} })
  await assert.rejects(host.ready(), (e) => libraryInUse(e), 'the app has to recognise the real error')
  await host.close()
  await service.close()
  assert.equal(libraryInUse(new Error('ENOSPC: no space left on device')), false)
  assert.equal(libraryInUse(undefined), false)
})

test('the app waits for a service that is still starting, and not for ever', async () => {
  const wait = (answers) => {
    let asked = 0
    const comesUp = new Function('PORT', 'dashboardAlreadyServing', source('serviceComesUp') + '\nreturn serviceComesUp')(
      8741, async () => ++asked > answers)
    return comesUp(50, 1).then((up) => [up, asked])
  }
  assert.deepEqual(await wait(0), [true, 1])
  assert.deepEqual(await wait(3), [true, 4])
  assert.equal((await wait(Infinity))[0], false)
})

test('only a library in use waits, and then runs as a client', () => {
  const main = source('main')
  assert.match(main, /if \(libraryInUse\(e\)\) \{[^}]*\} catch \{\}\s+host = null\s+if \(await serviceComesUp\(\)\) return runAsClient\(\)/)
  assert.match(main, /if \(await dashboardAlreadyServing\(PORT\)\) return runAsClient\(\)/)
})
