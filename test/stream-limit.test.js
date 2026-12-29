'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { PassThrough, Readable } = require('stream')

const { StreamLimit } = require('../host/stream-limit')

const open = async () => new PassThrough()
const closed = async (s) => { if (!s.closed) await new Promise(resolve => s.once('close', resolve)); await new Promise(resolve => setImmediate(resolve)) }

test('a device at its limit loses its oldest stream, another device loses nothing', async () => {
  const limit = new StreamLimit({ perDevice: 2, total: 10 })
  const other = await limit.run('b', open)
  const [one, two, three] = [await limit.run('a', open), await limit.run('a', open), await limit.run('a', open)]
  await closed(one)
  assert.equal(two.destroyed, false)
  assert.equal(three.destroyed, false)
  assert.equal(other.destroyed, false)
  assert.equal(limit.open, 3)
})

test('a full host refuses a new stream and keeps the ones it has', async () => {
  const limit = new StreamLimit({ perDevice: 2, total: 2 })
  const a = await limit.run('a', open)
  await limit.run('b', open)
  assert.equal(await limit.run('c', open), false)
  a.destroy()
  await closed(a)
  assert.ok(await limit.run('c', open), 'a freed place is used again')
})

test('requests that arrive together cannot get past the limit', async () => {
  const limit = new StreamLimit({ perDevice: 3, total: 100 })
  let running = 0
  const slow = async () => { await new Promise(resolve => setTimeout(resolve, 5)); running++; const s = new PassThrough(); s.once('close', () => running--); return s }
  const all = await Promise.all(Array.from({ length: 20 }, () => limit.run('a', slow)))
  await Promise.all(all.slice(0, 17).map(closed))
  assert.equal(running, 3)
  assert.equal(limit.open, 3)
})

test('a missing track and a failing source give the place back', async () => {
  const limit = new StreamLimit()
  assert.equal(await limit.run('a', async () => null), null)
  await assert.rejects(limit.run('a', async () => { throw new Error('gone') }), /gone/)
  assert.equal(limit.open, 0)
})

test('a web stream from another server is counted and closed like a file', async () => {
  const limit = new StreamLimit({ perDevice: 1, total: 5 })
  const web = async () => new Response('some bytes').body
  const s = await limit.run('a', web)
  const chunks = []
  for await (const c of s) chunks.push(Buffer.from(c))
  assert.equal(Buffer.concat(chunks).toString(), 'some bytes')
  await closed(s)
  assert.equal(limit.open, 0)
  assert.ok(s instanceof Readable)
})
