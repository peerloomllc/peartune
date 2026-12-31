// Start at login: on for a new installation, and never touched again after that.

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { loginItem } = require('../desktop/src/main/login-item')

function fake ({ isPackaged = true, now = {} } = {}) {
  const calls = []
  return { calls, isPackaged, setLoginItemSettings: (s) => calls.push(s), getLoginItemSettings: () => now }
}

test('only the first start of a new installation turns it on', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'peartune-login-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const data = path.join(dir, 'data')
  for (const platform of ['darwin', 'win32']) {
    const app = fake()
    loginItem(app, platform).firstStart(data)
    assert.deepEqual(app.calls, [{ openAtLogin: true, args: ['--hidden'] }])
  }
  fs.mkdirSync(data)
  const app = fake()
  loginItem(app, 'darwin').firstStart(data)
  assert.deepEqual(app.calls, [], 'an update starts with the data folder already there')
})

test('not on Linux and not in a development run', () => {
  for (const [app, platform] of [[fake(), 'linux'], [fake({ isPackaged: false }), 'win32']]) {
    const item = loginItem(app, platform)
    assert.equal(item.offered, false)
    item.firstStart('/nowhere/at/all')
    assert.deepEqual(app.calls, [])
  }
})

test('the tick shows what the system will do', () => {
  assert.equal(loginItem(fake({ now: { openAtLogin: true, executableWillLaunchAtLogin: false } }), 'win32').on(), false, 'switched off in the Task Manager')
  assert.equal(loginItem(fake({ now: { openAtLogin: true } }), 'darwin').on(), true)
  assert.equal(loginItem(fake({ now: { openAtLogin: false } }), 'darwin').on(), false)
})
