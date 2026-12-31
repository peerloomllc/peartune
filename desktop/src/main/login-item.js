// START AT LOGIN. The first start of a new installation turns it on, because a library
// that is only there while somebody remembers to open it is not much of one. After that it
// belongs to the person: the tray menu shows and changes it, and so do the system's own
// settings. No later start and no update touches it.
//
// Linux has no login item here. The .deb installs a service instead.

const fs = require('fs')

// Windows compares the arguments too. --hidden tells a start at login from one by hand.
const ITEM = { args: ['--hidden'] }

function loginItem (app, platform = process.platform) {
  const offered = app.isPackaged && (platform === 'darwin' || platform === 'win32')
  const set = (on) => { try { app.setLoginItemSettings({ openAtLogin: on, ...ITEM }) } catch {} }
  return {
    offered,
    set,
    // Windows can keep the entry and switch it off, in its Task Manager for example.
    on () {
      try {
        const now = app.getLoginItemSettings(ITEM)
        return platform === 'win32' ? now.executableWillLaunchAtLogin : now.openAtLogin
      } catch { return false }
    },
    // Call this before the server makes its data folder.
    firstStart (dataDir) {
      if (offered && !fs.existsSync(dataDir)) set(true)
    }
  }
}

module.exports = { loginItem }
