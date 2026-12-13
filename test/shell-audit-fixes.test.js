const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const src = fs.readFileSync(path.join(__dirname, '..', 'app', 'index.tsx'), 'utf8')

function sliceFn (signature, len = 1800) {
  const idx = src.indexOf(signature)
  assert.ok(idx >= 0, `expected ${signature} in app/index.tsx`)
  return src.slice(idx, idx + len)
}

test('queueMove, queueRemove and queueClearKeepCurrent keep urlsRef in sync', () => {
  assert.match(sliceFn('function queueMove'), /urlsRef\.current\.splice/)
  const rm = sliceFn('function queueRemove')
  assert.match(rm, /urlsRef\.current\.splice/)
  assert.match(rm, /baseOffsetMs\.current = 0/)
  assert.match(rm, /recoverRef\.current\.tries = 0/)
  assert.match(sliceFn('function queueClearKeepCurrent'), /urlsRef\.current = keepUrl/)
})

test('play, restoreQueue, loadQueueOnPlayer and playSession use playSeq guard', () => {
  assert.match(sliceFn('async function play ('), /const seq = \+\+playSeq\.current/)
  assert.match(sliceFn('async function restoreQueue'), /const seq = \+\+playSeq\.current/)
  assert.match(sliceFn('async function loadQueueOnPlayer'), /const seq = \+\+playSeq\.current/)
  assert.match(sliceFn('async function playSession'), /const seq = \+\+playSeq\.current/)
})

test('playlistEnded flushes natural resume and returns before play:status', () => {
  const block = sliceFn('if (playlistEnded)', 600)
  assert.match(block, /leftTrackArgs\(resumeSeen\.current, true\)/)
  assert.match(block, /\breturn\b/)
})

test('deadCause gates idle/error recovery on playWhenReady !== false', () => {
  const block = sliceFn('const deadCause =', 300)
  assert.match(block, /s\.playWhenReady !== false/)
})

test('stop resets castMode/castEntity/urlsRef and stopKeepQueue clears sleep', () => {
  const stopBlock = sliceFn('function stop (', 800)
  assert.match(stopBlock, /castMode\.current = false/)
  assert.match(stopBlock, /castEntity\.current = null/)
  assert.match(stopBlock, /urlsRef\.current = \[\]/)

  const keepBlock = sliceFn('function stopKeepQueue', 500)
  assert.match(keepBlock, /clearSleep\(\)/)
  assert.doesNotMatch(keepBlock, /posRef\.current = 0/)
})

test('playIndex announces when re-selecting current track without lock screen', () => {
  const block = sliceFn('playIndex: () =>', 600)
  assert.match(block, /if \(i === indexRef\.current && !lockScreenActive\.current\) announce\(i\)/)
})

test('unmount terminates cancelled worklet, clears sleep and rejects pending IPC calls', () => {
  assert.match(sliceFn('if (cancelled) {', 120), /worklet\.terminate\?\.\(\)/)
  const cleanup = sliceFn('return () => {\n      cancelled = true', 500)
  assert.match(cleanup, /clearSleep\(\)/)
  assert.match(cleanup, /pending\.current\.clear\(\)/)
})
