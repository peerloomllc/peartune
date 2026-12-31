// Patched Expo modules must be built FROM SOURCE, or the patch is inert.
//
// This is the guard for a bug that cost a working app: Expo SDK 54 ships PREBUILT
// Android AARs for its own modules and links those by default (autolinking prints
// them with a 📦). patch-package rewrites the Kotlin in node_modules, which that
// build never compiles - so `patches/expo-audio+1.1.1.patch` applied cleanly, the
// build was green, and the app called native methods that did not exist:
// "undefined is not a function", every time you pressed Play.
//
// The opt-out is `expo.autolinking.android.buildFromSource` in package.json. Nothing
// else fails when it is missing, which is exactly why it needs a test: the failure is
// silent at build time and only shows up on a device.

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')

const ROOT = path.join(__dirname, '..')
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))

// `<name>+<version>.patch`, where the name may itself contain '+'-free scopes.
function patchedPackages () {
  const dir = path.join(ROOT, 'patches')
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir)
    .filter(f => f.endsWith('.patch'))
    .map(f => ({ file: f, name: f.slice(0, f.lastIndexOf('+')), body: fs.readFileSync(path.join(dir, f), 'utf8') }))
}

test('every PATCHED expo-* module is opted out of prebuilt binaries (or the patch is inert)', () => {
  const fromSource = pkg.expo?.autolinking?.android?.buildFromSource ?? []
  const needed = patchedPackages().filter(p => p.name.startsWith('expo-') && /\/android\//.test(p.body))

  for (const p of needed) {
    assert.ok(
      fromSource.includes(p.name),
      `${p.file} patches ${p.name}'s ANDROID source, so "${p.name}" must be listed in ` +
      'package.json expo.autolinking.android.buildFromSource - otherwise the build links ' +
      'the prebuilt AAR and the patch does nothing on device.'
    )
  }
})

test('the buildFromSource list only names packages we actually patch', () => {
  const fromSource = pkg.expo?.autolinking?.android?.buildFromSource ?? []
  const patched = new Set(patchedPackages().map(p => p.name))

  for (const name of fromSource) {
    assert.ok(
      patched.has(name),
      `package.json opts ${name} out of prebuilt Expo modules, but nothing in patches/ patches it. ` +
      'Building from source is slower, so drop it if the patch is gone.'
    )
  }
})

// Route loss must pause playback (Tim, 2026-08-29: a Bluetooth car dropping left the music
// playing on the phone speaker about 30% of the time - the other 70% were cars that sent an
// AVRCP pause before cutting the link). Nothing in the stack listened for
// AUDIO_BECOMING_NOISY and ExoPlayer defaults its own handler to off, so the patch turns it
// on. The second half: the shell's stall watchdog used to press play on a PAUSED player that
// was still buffering, so the patch exposes playWhenReady and the shell gates the clock on it.
test('the expo-audio patch turns on pause-on-noisy and exposes playWhenReady', () => {
  const patch = fs.readFileSync(path.join(__dirname, '..', 'patches', 'expo-audio+1.1.1.patch'), 'utf8')
  assert.match(patch, /^\+\s+\.setHandleAudioBecomingNoisy\(true\)/m, 'the ExoPlayer builder must handle becoming-noisy')
  assert.match(patch, /^\+\s+"playWhenReady" to ref\.playWhenReady/m, 'the status must carry playWhenReady')
  // And the installed module matches the patch, or the build would silently ship the default.
  const kt = fs.readFileSync(path.join(__dirname, '..', 'node_modules', 'expo-audio', 'android', 'src', 'main', 'java', 'expo', 'modules', 'audio', 'AudioPlayer.kt'), 'utf8')
  assert.match(kt, /\.setHandleAudioBecomingNoisy\(true\)/)
  assert.match(kt, /"playWhenReady" to ref\.playWhenReady/)
})

// Issue #438: a Pixel on Android 17 stopped playing ~30 s after the app was backgrounded. The
// player reads a localhost shim, but the bytes behind it cross the network, so it must hold a
// Wi-Fi lock and a wake lock while playing or a screen-off Wi-Fi power save starves the buffer.
test('the expo-audio patch keeps Wi-Fi and the CPU awake while playing', () => {
  const patch = fs.readFileSync(path.join(__dirname, '..', 'patches', 'expo-audio+1.1.1.patch'), 'utf8')
  assert.match(patch, /^\+\s+\.setWakeMode\(C\.WAKE_MODE_NETWORK\)/m, 'the ExoPlayer builder must use WAKE_MODE_NETWORK')
  const kt = fs.readFileSync(path.join(__dirname, '..', 'node_modules', 'expo-audio', 'android', 'src', 'main', 'java', 'expo', 'modules', 'audio', 'AudioPlayer.kt'), 'utf8')
  assert.match(kt, /\.setWakeMode\(C\.WAKE_MODE_NETWORK\)/)
  const manifest = fs.readFileSync(path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'AndroidManifest.xml'), 'utf8')
  assert.match(manifest, /android\.permission\.WAKE_LOCK/, 'WAKE_MODE_NETWORK needs WAKE_LOCK or ExoPlayer skips the locks')
})

// Issue #438, the actual cause: after 10 minutes paused, Media3 drops the service out of the
// foreground and Android destroys it. The shell's announce() is metadata-only once the session is
// built, so nothing started the service again and resumed playback ran with no foreground service:
// muted 5 s after leaving the screen, frozen a minute later. Reproduced on a Pixel, Android 17.
test('the expo-audio patch restarts the media service when playback resumes', () => {
  const patch = fs.readFileSync(path.join(__dirname, '..', 'patches', 'expo-audio+1.1.1.patch'), 'utf8')
  assert.match(patch, /^\+\s+if \(isPlaying\) restoreLockScreenService\(\)/m, 'starting playback must check the service')
  assert.match(patch, /^\+\s+if \(!isActiveForLockScreen \|\| AudioControlsService\.getInstance\(\) != null\) return/m)
  const kt = fs.readFileSync(path.join(__dirname, '..', 'node_modules', 'expo-audio', 'android', 'src', 'main', 'java', 'expo', 'modules', 'audio', 'AudioPlayer.kt'), 'utf8')
  assert.match(kt, /if \(isPlaying\) restoreLockScreenService\(\)/)
  // Clearing controls on a dead service must not start one that never calls startForeground.
  assert.match(kt, /if \(AudioControlsService\.getInstance\(\) == null\) \{\s+isActiveForLockScreen = false/)
})

test('the stall watchdog does not run on a paused player', () => {
  const shell = fs.readFileSync(path.join(__dirname, '..', 'app', 'index.tsx'), 'utf8')
  assert.match(shell, /dropped: s\.playWhenReady !== false,/, 'decideStarve must be gated on playWhenReady')
})

// Measured on the TCL 2026-12-31: Previous at 0:06 of a transcode went to the song before, and in
// the first song it did nothing. ExoPlayer takes a stream without a length for a live one. Both the
// app and the media session (lock screen, headsets) have to go through our own Previous.
test('the expo-audio patch restarts a transcode on Previous, also from the lock screen', () => {
  const dir = path.join(__dirname, '..', 'node_modules', 'expo-audio', 'android', 'src', 'main', 'java', 'expo', 'modules', 'audio')
  const patch = fs.readFileSync(path.join(__dirname, '..', 'patches', 'expo-audio+1.1.1.patch'), 'utf8')
  const own = /if \(ref\.currentPosition > ref\.maxSeekToPreviousPosition\) ref\.seekTo\(0L\) else ref\.seekToPrevious\(\)/
  const session = /override fun seekToPrevious\(\) = player\.skipToPrevious\(\)/
  assert.match(patch, own)
  assert.match(patch, session)
  assert.match(fs.readFileSync(path.join(dir, 'AudioPlayer.kt'), 'utf8'), own)
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'AudioModule.kt'), 'utf8'), /ref\.seekToPrevious\(\)/)
  const service = fs.readFileSync(path.join(dir, 'service', 'AudioControlsService.kt'), 'utf8')
  assert.match(service, session)
  // Without this a headset press in the first song never arrives.
  assert.match(service, /super\.getAvailableCommands\(\)\.buildUpon\(\)\.add\(Player\.COMMAND_SEEK_TO_PREVIOUS\)/)
  assert.match(service, /MediaSession\.Builder\(this, controlled\)/)
})
