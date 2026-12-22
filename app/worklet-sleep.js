// When an iPhone's worklet may sleep (src/iosSleep.js). bare-kit asks it to as
// soon as the app is left, music or not, so the shell wakes it again while
// something plays. A pause in the background lets it sleep, and play on the
// lock screen wakes it.
//
// "Waiting to play" counts as playing: the player is waiting for bytes only the
// worklet can give it. No player means nothing plays.
//
// -> 'resume', 'suspend' or null (leave it as it is)
function workletSleep ({ appState, suspended, timeControlStatus }) {
  if (appState !== 'background') return null // bare-kit wakes it on return
  const music = !!timeControlStatus && timeControlStatus !== 'paused'
  if (music === !suspended) return null
  return music ? 'resume' : 'suspend'
}

module.exports = { workletSleep }
