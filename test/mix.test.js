const test = require('node:test')
const assert = require('node:assert/strict')
const { pickRandom } = require('../worklet/mix')

const lib = (n) => Array.from({ length: n }, (_, i) => ({ id: 't' + i }))
const at = (list) => async (i) => list[i] || null
const ids = (songs) => songs.map((t) => t.id)

test('picks the number asked for, each song once', async () => {
  const songs = await pickRandom({ total: 1000, limit: 50, at: at(lib(1000)) })
  assert.equal(songs.length, 50)
  assert.equal(new Set(ids(songs)).size, 50)
})

test('leaves out what is already queued, and books', async () => {
  const list = lib(20)
  list[3].kind = 'book'
  const songs = await pickRandom({ total: 20, limit: 50, exclude: ['t0', 't1'], at: at(list) })
  assert.equal(songs.length, 17)
  for (const id of ['t0', 't1', 't3']) assert.equal(ids(songs).includes(id), false)
})

test('a total that is too high still finds every song', async () => {
  const songs = await pickRandom({ total: 5000, limit: 10, at: at(lib(10)) })
  assert.equal(songs.length, 10)
})

test('an empty library gives nothing', async () => {
  assert.equal((await pickRandom({ total: 0, limit: 10, at: at([]) })).length, 0)
  assert.equal((await pickRandom({ total: 300, limit: 10, at: at([]) })).length, 0)
})
