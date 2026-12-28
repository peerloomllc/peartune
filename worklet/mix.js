'use strict'

// Random songs for "Shuffle library" (GitHub #484), a few at a time. The whole library is
// never queued: the queue is saved and mirrored to the host every few seconds.
//
// `total` may be too high (it counts books, and a strict Subsonic server pages by album), so
// an empty position means the list ends before it.
//
// at(i) -> the song at that position of the library, or null/undefined past its end
async function pickRandom ({ total, limit, exclude = [], at, random = Math.random }) {
  const skip = new Set(exclude)
  const tried = new Set()
  const out = []
  let end = Math.max(0, Number(total) || 0)
  for (let round = 0; round < 20 && out.length < limit; round++) {
    let left = 0
    for (const i of tried) if (i < end) left++
    left = end - left
    const want = Math.min(limit - out.length, left)
    if (want <= 0) break
    const batch = []
    while (batch.length < want) {
      const i = Math.floor(random() * end)
      if (tried.has(i)) continue
      tried.add(i)
      batch.push(i)
    }
    const songs = await Promise.all(batch.map(at))
    songs.forEach((t, n) => {
      if (!t) { end = Math.min(end, batch[n]); return }
      if (t.kind === 'book' || skip.has(t.id)) return
      skip.add(t.id)
      out.push(t)
    })
  }
  return out
}

module.exports = { pickRandom }
