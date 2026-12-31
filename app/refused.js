'use strict'

// Songs held back because the relay is turned off for their library ("Not now" on the relay
// question). Pure, so it is tested without a phone.

// Is the player meant to be playing? An iPhone does not report playWhenReady, but there a song
// that cannot start is "waiting" and a paused one is "paused". Android calls both "paused".
function wantsToPlay (status) {
  return status?.playWhenReady === undefined
    ? status?.timeControlStatus !== 'paused'
    : !!status.playWhenReady
}

// The held-back song at this address, or null. An address ends with the song's id.
function heldBack (refused, url) {
  return (url && refused.get(url.slice(url.lastIndexOf('/') + 1))) || null
}

module.exports = { wantsToPlay, heldBack }
