const test = require('node:test')
const assert = require('node:assert/strict')
const { workletSleep } = require('../app/worklet-sleep')

const rule = (appState, suspended, timeControlStatus) => workletSleep({ appState, suspended, timeControlStatus })

test('music in the background wakes the worklet and keeps it awake', () => {
  assert.equal(rule('background', true, 'playing'), 'resume')
  assert.equal(rule('background', false, 'playing'), null)
})

test('waiting for bytes counts as playing: only the worklet can bring them', () => {
  assert.equal(rule('background', true, 'waitingToPlayAtSpecifiedRate'), 'resume')
})

test('a pause, or no player, lets it sleep', () => {
  assert.equal(rule('background', false, 'paused'), 'suspend')
  assert.equal(rule('background', false, undefined), 'suspend')
  assert.equal(rule('background', true, 'paused'), null)
})

test('on screen it is left alone', () => {
  assert.equal(rule('active', false, 'paused'), null)
  assert.equal(rule('inactive', false, undefined), null)
})
