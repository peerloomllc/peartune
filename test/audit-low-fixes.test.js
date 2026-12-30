const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { Speakers } = require('../host/speakers')
const { parseRange } = require('../worklet/shim')
const { UpdateApplier } = require('../host/update-apply')

test('Speakers.save clears voiceToken when passed null and keeps it when empty string', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-spk-'))
  try {
    const spk = new Speakers({ dataDir: dir })
    spk.save({ voiceEnabled: true, voiceToken: 'tok123' })
    assert.equal(spk.config.voiceToken, 'tok123')
    spk.save({ voiceEnabled: true, voiceToken: '' })
    assert.equal(spk.config.voiceToken, 'tok123')
    spk.save({ voiceEnabled: false, voiceToken: null })
    assert.equal(spk.config.voiceToken, '')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('parseRange handles HTTP suffix ranges (bytes=-N) and rejects empty bytes=-', () => {
  assert.deepEqual(parseRange('bytes=-500', 1000), { start: 500, end: 999, partial: true })
  assert.deepEqual(parseRange('bytes=-2000', 1000), { start: 0, end: 999, partial: true })
  assert.equal(parseRange('bytes=-', 1000), null)
  assert.equal(parseRange('bytes=-0', 1000), null)
})

test('UpdateApplier.apply preserves running state if update.available flips false mid-run', async () => {
  let available = true
  let releaseFetch
  const applier = new UpdateApplier({
    getUpdate: () => available
      ? {
          available: true,
          latest: '1.2.0',
          assets: [
            { name: 'peartune-host-1.2.0-x86_64.AppImage', browser_download_url: 'http://x/a' },
            { name: 'peartune-host-1.2.0-x86_64.AppImage.sha256', browser_download_url: 'http://x/a.sha256' },
            { name: 'peartune-host-1.2.0-x86_64.AppImage.sha256.sig', browser_download_url: 'http://x/a.sha256.sig' }
          ]
        }
      : { available: false },
    platform: 'linux',
    arch: 'x64',
    target: '/tmp/app.AppImage',
    fetchImpl: () => new Promise((_resolve, reject) => { releaseFetch = () => reject(new Error('abort')) })
  })
  const first = applier.apply()
  available = false
  const second = await applier.apply()
  assert.equal(second.status, 'running')
  releaseFetch()
  await first
})
