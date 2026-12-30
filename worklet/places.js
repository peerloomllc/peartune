'use strict'

// The last place heard in each track, as this phone knows it (issue #449).
//
// The host owns resume positions, but it is not always reachable when somebody presses play: a
// downloaded or cached book starts at once. Without a copy here the lookup answered 0, the part
// started from the top, and the next save wrote that over the real place.
//
// Pure, like worklet/outbox.js: bare.js owns the file. Shape: { [trackId]: { positionMs,
// durationMs, playedAt } }. A finished track keeps a row at 0, so an older row from a host that
// has not heard yet cannot bring its place back.

const PLACES_MAX = 500

// Fold rows in. The one listened to last wins, wherever it came from.
function mergePlaces (places, rows) {
  const next = { ...places }
  for (const r of rows || []) {
    if (!r || !r.trackId) continue
    const playedAt = Number(r.playedAt) || 0
    if (next[r.trackId] && next[r.trackId].playedAt > playedAt) continue
    next[r.trackId] = { positionMs: Number(r.positionMs) || 0, durationMs: r.durationMs || null, playedAt }
  }
  const ids = Object.keys(next)
  if (ids.length <= PLACES_MAX) return next
  ids.sort((a, b) => next[b].playedAt - next[a].playedAt)
  return Object.fromEntries(ids.slice(0, PLACES_MAX).map((id) => [id, next[id]]))
}

// The most recent place among these tracks, or null: which part of a book to continue.
function newestPlace (places, trackIds) {
  let best = null
  for (const trackId of trackIds || []) {
    const p = places[trackId]
    if (p && p.positionMs > 0 && (!best || p.playedAt > best.playedAt)) best = { trackId, ...p }
  }
  return best
}

module.exports = { mergePlaces, newestPlace, PLACES_MAX }
