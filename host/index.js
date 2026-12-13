#!/usr/bin/env node
//
// PearTune host CLI.
//
// Runs the daemon and serves the operator dashboard. On an Umbrel this is the
// container entrypoint; on a desktop it is what the tray app wraps.
//
//   peartune-host --music /music --data /data
//
// The dashboard binds to localhost by default. In a container it must bind
// 0.0.0.0 so Umbrel's app_proxy can reach it on the Docker network - the proxy
// is what gates access behind the Umbrel login, which is why there is no
// separate auth here (same posture as the PearCircle seeder).

const path = require('path')

// A NATIVE INSTALL RUNS `npm ci` INSIDE host/, but protocol/ and client/ sit beside host/
// and resolve their packages from the repo root, where nothing is installed. The image and
// the desktop app put node_modules one level up and never hit this; a source install needs
// NODE_PATH pointing at host/node_modules (docs/host-linux.md, docs/host-macos-windows.md).
// Checked here so a missing NODE_PATH is one clear line instead of a stack trace from deep
// inside protocol/ids.js - which is how the documented install failed until 2026-09-17.
try {
  require.resolve('hypercore-crypto', { paths: [path.join(__dirname, '..', 'protocol')] })
} catch {
  console.error(
    'peartune-host: protocol/ cannot find its packages.\n' +
    `  From a source install, set NODE_PATH=${path.join(__dirname, 'node_modules')}\n` +
    '  (see docs/host-linux.md or docs/host-macos-windows.md).'
  )
  process.exit(1)
}

const qrcode = require('qrcode-terminal')
const z32 = require('z32')
const { writeStartosStats } = require('./startos-stats')

const { PearTuneHost } = require('./server')
const { startDashboard } = require('./ui/server')
const { requireSafeBind, resolveDashboardPassword, PASSWORD_FILE } = require('./ui/auth')

function parseArgs (argv) {
  const args = {
    music: process.env.PEARTUNE_MUSIC || '/music',
    data: process.env.PEARTUNE_DATA || '/data',
    name: process.env.PEARTUNE_NAME || 'My Library',
    // Pin the DHT's UDP port. Unset = today's behaviour (a random port per process).
    // Only needed where something outside the process forwards to it - a router
    // port-forward, or StartOS 0.4's bindPortRange, which cannot forward a moving
    // target. See proposals/2026-07-29-start9-bindportrange.md.
    dhtPort: process.env.PEARTUNE_DHT_PORT || null,
    host: process.env.PEARTUNE_HTTP_HOST || '127.0.0.1',
    // The lock on the control plane. Umbrel passes ${APP_PASSWORD}; unset means no
    // gate, which is why the server refuses to bind anything but loopback without
    // it (host/ui/auth.js, proposal 2026-07-14-dashboard-auth).
    password: process.env.PEARTUNE_PASSWORD || '',
    port: Number(process.env.PEARTUNE_HTTP_PORT || 8741),
    quiet: false,
    // Point at an existing Navidrome (or any Subsonic server) instead of a raw
    // folder. When set, it brings its own scan, tags, artwork and transcoding.
    navidromeUrl: process.env.PEARTUNE_NAVIDROME_URL || null,
    navidromeUser: process.env.PEARTUNE_NAVIDROME_USER || null,
    navidromePass: process.env.PEARTUNE_NAVIDROME_PASS || null
  }

  for (let i = 2; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--music' || a === '-m') args.music = argv[++i]
    else if (a === '--data' || a === '-d') args.data = argv[++i]
    else if (a === '--name' || a === '-n') args.name = argv[++i]
    else if (a === '--http-host') args.host = argv[++i]
    else if (a === '--password') args.password = argv[++i]
    else if (a === '--port' || a === '-p') args.port = Number(argv[++i])
    else if (a === '--quiet' || a === '-q') args.quiet = true
    else if (a === '--navidrome') args.navidromeUrl = argv[++i]
    else if (a === '--navidrome-user') args.navidromeUser = argv[++i]
    else if (a === '--navidrome-pass') args.navidromePass = argv[++i]
    else if (a === '--help' || a === '-h') {
      console.log(`
PearTune host - serve a self-hosted music library over P2P.

  --music, -m <dir>   music directory            (default: /music)
  --data,  -d <dir>   identity + grants          (default: /data)
  --name,  -n <name>  library name shown on pair (default: My Library)
  --http-host <addr>  dashboard bind address     (default: 127.0.0.1)
  --password <pw>     dashboard password         (env: PEARTUNE_PASSWORD)
                      Any non-loopback bind needs one. If you do not set it, the
                      host GENERATES one on first run, prints it, and saves it to
                      <data>/dashboard-password. Set this to choose your own.
  --port,  -p <port>  dashboard port             (default: 8741)
  --quiet, -q         suppress the event log
`)
      process.exit(0)
    }
  }
  return args
}

async function main () {
  const args = parseArgs(process.argv)

  // BEFORE ANYTHING LISTENS OR ANNOUNCES.
  //
  // This used to run inside startDashboard, which meant the DHT server was already
  // up and announcing on the network before the process refused to start. Nothing
  // was exposed (the P2P gate is separate), but a refusal that happens after you
  // have joined the DHT is a refusal that happened too late. Check the config
  // first, then build things.
  //
  // Resolve the password first: on a bare non-loopback install with nothing set,
  // this MINTS one (persisted to the data dir) rather than letting requireSafeBind
  // refuse to start - an Umbrel/Start9 has ${APP_PASSWORD}, a NAS `docker run` does
  // not. An explicit password still wins; loopback stays password-free. See the
  // proposal 2026-07-18 host-platform-expansion.
  const dataDir = path.resolve(args.data)
  const pw = resolveDashboardPassword({ password: args.password, bind: args.host, dataDir })
  args.password = pw.password
  requireSafeBind(args.host, args.password)

  if (pw.source === 'generated') {
    console.log(`
  ┌─ DASHBOARD PASSWORD ──────────────────────────────────────
  │  No password was set for a non-loopback bind (${args.host}),
  │  so one was generated for you:
  │
  │      ${args.password}
  │
  │  Saved to ${path.join(dataDir, PASSWORD_FILE)} (0600).
  │  Set PEARTUNE_PASSWORD (or --password) to choose your own.
  └───────────────────────────────────────────────────────────
`)
  } else if (pw.source === 'file') {
    console.log(`  dashboard password: using the generated one in ${path.join(dataDir, PASSWORD_FILE)}`)
  }

  const log = args.quiet
    ? () => {}
    : (msg, data) => console.log(`[${new Date().toISOString()}] ${msg}`, data ? JSON.stringify(data) : '')

  // The --navidrome / PEARTUNE_NAVIDROME_* credential blob. It builds a 'subsonic'
  // source now (our adapter speaks to any Subsonic server); the flag/env names are
  // kept because existing deployments set them.
  const subsonic = args.navidromeUrl
    ? { url: args.navidromeUrl, username: args.navidromeUser, password: args.navidromePass }
    : null

  if (subsonic && (!subsonic.username || !subsonic.password)) {
    console.error('fatal: --navidrome needs --navidrome-user and --navidrome-pass')
    process.exit(1)
  }

  const host = new PearTuneHost({
    dataDir,
    musicDir: path.resolve(args.music),
    libraryName: args.name,
    subsonic,
    dhtPort: args.dhtPort,
    log
  })

  await host.ready()

  const stats = await host.adapter.stats().catch(() => ({ source: host.adapter.kind, tracks: 0 }))
  // "A new PearTune is out" - notify only, and OFF inside a container, where the image
  // and the app store own updates (see host/update-check.js). Nothing here can fail in a
  // way that reaches the dashboard: a null checker just means the route says disabled.
  const { createUpdateChecker } = require('./update-check')
  const upd = createUpdateChecker({ log })
  if (!upd.checker) log('update:disabled', { reason: upd.reason })

  // "Update now". Only where there is a check to act on - a container has neither,
  // because the image and the app store own updates there. No onRelaunch: this
  // process is either supervised (systemd restarts it) or started by hand, and a
  // plain Node process cannot re-exec a binary it does not own.
  const { UpdateApplier } = require('./update-apply')
  const applier = upd.checker
    ? new UpdateApplier({ getUpdate: () => upd.checker.get(), log })
    : null

  const dashboard = await startDashboard({
    host, bind: args.host, port: args.port, password: args.password, passwordSource: pw.source,
    version: upd.version, updateChecker: upd.checker, applier
  })

  // StartOS Properties: surface the generated dashboard password in the service's
  // Properties page so a Start9 user is not digging through service logs for it.
  // Gated on PEARTUNE_STATS (the s9pk entrypoint sets it) so we only write StartOS's
  // stats.yaml on StartOS. Written once at startup with the CURRENT password; a
  // later in-dashboard change updates the file the operator already knows, not this.
  if (process.env.PEARTUNE_STATS && args.password) {
    writeStartosStats(process.env.PEARTUNE_STATS, args.password, pw.source)
  }

  const where = host.source.url || host.source.root || args.music

  console.log(`
  PearTune host

  library    ${args.name}
  source     ${stats.source} @ ${where}  (${stats.tracks} tracks)${host.sourceError ? '\n  PROBLEM    ' + host.sourceError : ''}
  host key   ${z32.encode(host.publicKey)}
  dashboard  http://${args.host === '0.0.0.0' ? 'localhost' : args.host}:${args.port}

  Open the dashboard to pair a device.
`)

  // A pairing QR in the terminal, for the headless / SSH case where nobody has a
  // browser pointed at the box.
  if (process.env.PEARTUNE_PAIR_ON_START === '1') {
    const link = host.startPairing()
    console.log('  Scan to pair (valid 5 minutes):\n')
    qrcode.generate(link, { small: true })
    console.log(`\n  ${link}\n`)
  }

  let shuttingDown = false
  const shutdown = async (sig) => {
    if (shuttingDown) return
    shuttingDown = true
    console.log(`\n${sig}, shutting down...`)
    try { upd.checker?.stop?.() } catch {}
    try {
      await dashboard.close().catch(() => {})
      await host.close().catch(() => {})
    } finally {
      process.exit(0)
    }
  }
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
}

main().catch((e) => {
  console.error('fatal:', e.message)
  process.exit(1)
})
