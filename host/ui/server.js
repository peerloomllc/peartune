// The operator dashboard.
//
// Deliberately small: one HTML page, a handful of JSON endpoints, no build step
// and no framework. Its whole job in milestone 1 is to show a pairing QR and put
// a revoke button next to every device.
//
// AUTH: off by default, REQUIRED the moment this is not on loopback.
//
// It used to have none at all, on the theory that Umbrel's app_proxy gated it. That
// theory died when we measured (twice) that the host needs network_mode: host to
// holepunch at all - and a host-networked service cannot be fronted by the proxy.
// So the dashboard now owns its own lock, and the server REFUSES TO START if it
// would serve this page on anything but loopback without one. See
// proposals/2026-07-14-dashboard-auth.md.
//
// What is behind the lock: revoke any device instantly, mid-song; open a pairing
// window that grants a stranger the whole library; rename people.

const http = require('http')
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const { Readable } = require('stream')
const QRCode = require('qrcode')
const z32 = require('z32')

// The dashboard is a BUILT React app (host/ui/app/, bundled by
// scripts/build-dashboard.mjs into one self-contained HTML string). It replaced
// host/ui/page.js, a 700-line hand-written template literal that was the control
// plane and had produced a stored XSS and two syntax-in-a-string bugs. React
// escapes by default, so that class of bug is gone. Read once at startup - the
// file is committed and copied into the image, so this never touches disk per
// request. The login page is still a small hand-written string (host/ui/login.js).
const PAGE = fs.readFileSync(path.join(__dirname, 'dashboard.html'), 'utf8')
const LOGIN_PAGE = require('./login')

// Sent with every answer. Both pages carry their script inline, so it is allowed by its
// hash. Styles stay 'unsafe-inline': the pages use style tags and attributes.
const scriptHashes = [PAGE, LOGIN_PAGE].flatMap(page =>
  [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m =>
    `'sha256-${crypto.createHash('sha256').update(m[1]).digest('base64')}'`))
const PAGE_HEADERS = {
  'content-security-policy': [
    "default-src 'none'",
    `script-src ${scriptHashes.join(' ')}`,
    "style-src 'unsafe-inline'",
    "img-src 'self' data:",
    'font-src data:',
    "connect-src 'self'",
    "form-action 'self'",
    "base-uri 'none'",
    "frame-ancestors 'none'"
  ].join('; '),
  'x-frame-options': 'DENY',
  'x-content-type-options': 'nosniff'
}
const { createAuth, requireSafeBind, PASSWORD_FILE } = require('./auth')
const { browse } = require('../browse')
const { inContainer } = require('../adapters/folder')
const { detectSources } = require('../detect')
const { castHostIsFixed } = require('../cast')
const { addresses } = require('../lan-address')
const { writeStartosStats } = require('../startos-stats')

function json (res, code, body) {
  const buf = Buffer.from(JSON.stringify(body))
  res.writeHead(code, {
    'content-type': 'application/json',
    'content-length': buf.length,
    'cache-control': 'no-store'
  })
  res.end(buf)
}

async function readBody (req) {
  const chunks = []
  for await (const c of req) chunks.push(c)
  if (!chunks.length) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString())
  } catch {
    return {}
  }
}

// WHO IS ALLOWED TO ASK, when there is no password to ask for.
//
// Found 2026-08-31 by an audit of PearCinema (proposal-free T2 fix, their PR #238) and
// VERIFIED present here. The desktop tray app starts this dashboard with no password
// (loopback bind, so that was reasonable) - and with no password there is no session
// cookie, so SameSite=Strict guards nothing. Two attacks follow, and each header stops
// a different one:
//
//   - ORIGIN closes plain CSRF, where a page Tim visits blind-POSTs here. readBody
//     above accepts any content-type, so it is a CORS "simple" request with no
//     preflight, and the Host header on it is OURS - Host alone would never see it. The
//     page cannot read the answer, but /api/source, /api/pair/start and /api/revoke all
//     do their damage on the way IN.
//   - HOST closes DNS rebinding, where evil.example re-resolves to 127.0.0.1 so the
//     browser believes the page and the dashboard are one origin and hands the answers
//     over - a pairing window opened and its link read is full library access. There
//     Origin says evil.example and looks legitimate to a same-origin check, while the
//     Host header still carries the attacker's name.
//
// ONLY WHEN THERE IS NO PASSWORD, deliberately. With one, the session cookie is
// SameSite=Strict, which is the control for both cases: a cross-site request never
// carries it, and a rebound page is a DIFFERENT origin from the one it was set on, so
// it does not carry it either. And a password means the dashboard may be on a LAN,
// where the legitimate name is umbrel.local or a bare IP and nothing here can know it.
// Refusing those would break the Umbrel install to fix the desktop one.
const LOOPBACK_NAMES = new Set(['localhost', '::1', '[::1]', '0000:0000:0000:0000:0000:0000:0000:0001'])

function isLoopbackName (value) {
  const name = String(value || '').trim().toLowerCase()
  if (!name) return false
  // Strip the port. An IPv6 literal keeps its brackets, which is what the set holds.
  const hostname = name.startsWith('[') ? name.slice(0, name.indexOf(']') + 1) : name.split(':')[0]
  if (LOOPBACK_NAMES.has(hostname)) return true
  // The whole 127/8 block, not just 127.0.0.1 - a rebind to 127.0.0.2 is the same host.
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)
}

// True when the request may proceed. `origin` absent is normal and fine: a browser
// omits it on same-origin GETs and on <img src>, and a terminal (curl, a script, a
// test) sends neither header we would object to.
function sameHostRequest (req) {
  if (!isLoopbackName(req.headers.host)) return false

  const origin = req.headers.origin
  if (origin === undefined) return true
  // A sandboxed iframe and a file:// page both send "null". Neither is our dashboard.
  if (origin === 'null') return false
  try {
    return isLoopbackName(new URL(origin).hostname)
  } catch {
    return false
  }
}

async function startDashboard ({ host, bind = '127.0.0.1', port = 8741, password = '', passwordSource = 'none', version = null, updateChecker = null, applier = null }) {
  // Before anything listens. A control plane on a LAN with no password is not a
  // configuration we are willing to run, so this throws rather than warns.
  requireSafeBind(bind, password)

  const auth = createAuth(password)
  // Where the current password came from: 'explicit' (env/flag - the operator
  // cannot change it here, the platform owns it), 'generated'/'file' (a
  // dashboard-password file WE own - changeable), or 'none' (loopback, no gate).
  // A successful change makes it file-backed.
  let pwSource = passwordSource

  const server = http.createServer(async (req, res) => {
    for (const [name, value] of Object.entries(PAGE_HEADERS)) res.setHeader(name, value)
    try {
      let url
      try {
        url = new URL(req.url, 'http://localhost')
      } catch {
        return json(res, 400, { error: 'bad request' })
      }
      // sameHostRequest: without a password there is no cookie, so SameSite protects
      // nothing and a visited web page can drive this dashboard. See the note above.
      // Gated on !auth.enabled so a password-protected LAN install (the Umbrel) is
      // untouched - it answers 401 to a stranger, as it always has.
      if (!auth.enabled && !sameHostRequest(req)) {
        host.log('dashboard:foreign-request', { host: req.headers.host || null, origin: req.headers.origin || null, path: url.pathname })
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
        return res.end('reach this dashboard at http://127.0.0.1 or http://localhost\n')
      }

      // Login, logout, and the 401 for everything else. Returns true if it dealt
      // with the request itself.
      if (auth.enabled && auth.handle(req, res, url)) return

      // --- page ---
      if (req.method === 'GET' && url.pathname === '/') {
        // Logged out (or no session yet): the login form, not the control plane.
        const html = auth.enabled && !auth.guard(req) ? LOGIN_PAGE : PAGE
        const body = Buffer.from(html)
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': body.length })
        return res.end(body)
      }

      // --- album art (the now-playing thumbnails on People & devices) ---
      // Behind the same auth as everything else (auth.handle 401s the unauthenticated
      // above); an <img> carries the session cookie. Covers only - no track data.
      if (req.method === 'GET' && url.pathname === '/api/art') {
        const coverId = url.searchParams.get('id')
        const stream = coverId && host.adapter ? await host.adapter.art({ coverId }).catch(() => null) : null
        if (!stream) { res.writeHead(404); return res.end() }
        res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=300' })
        // The folder adapter hands back a Node stream, but the Subsonic and Jellyfin
        // adapters hand back fetch()'s WEB stream, which has no .pipe - calling it
        // threw after the 200 above was already written, and the json(500) in the
        // catch below then crashed the whole process (ERR_HTTP_HEADERS_SENT).
        const body = typeof stream.pipe === 'function' ? stream : Readable.fromWeb(stream)
        body.on('error', () => res.destroy())
        res.on('close', () => body.destroy?.())
        return body.pipe(res)
      }

      // --- device avatar (a photo the user set on that device) ---
      // Behind the same auth; an <img> carries the session cookie. Keyed by deviceKey.
      if (req.method === 'GET' && url.pathname === '/api/device/avatar') {
        const id = url.searchParams.get('id')
        const buf = id ? host.avatars.get(id) : null
        if (!buf) { res.writeHead(404); return res.end() }
        res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'private, no-cache' })
        return res.end(buf)
      }

      // --- update check ---
      // Its own route rather than a field on /api/state: /api/state is the hot path the
      // dashboard polls, and a GitHub-backed value has no business making that page's
      // shape depend on a third party's availability. Null checker (container install,
      // or PEARTUNE_NO_UPDATE_CHECK) answers `disabled` and the banner never renders.
      if (req.method === 'GET' && url.pathname === '/api/update') {
        if (!updateChecker) return json(res, 200, { disabled: true, current: version })
        return json(res, 200, { ...updateChecker.get(), apply: applier ? applier.getState() : null })
      }

      // OPERATOR-GATED, ALWAYS. One button, one machine, one click - never a
      // silent auto-apply, so a bad release cannot propagate unattended. The
      // route exists only when an applier was supplied; a container install or a
      // host with no update checker answers 404 rather than pretending.
      if (req.method === 'POST' && url.pathname === '/api/update/apply') {
        if (!applier) return json(res, 404, { error: 'updates are not applied on this install' })
        // Deliberately not awaited: applying downloads a ~130MB artifact and then
        // restarts this very process. Holding the request open would mean the
        // browser waits on a server that is about to go away, and the operator
        // would see a network error on a SUCCESSFUL update. State is polled.
        applier.apply().catch(() => {})
        return json(res, 202, applier.getState())
      }

      // --- state ---
      if (req.method === 'GET' && url.pathname === '/api/state') {
        // A BROKEN SOURCE MUST NOT BREAK THE DASHBOARD. stats() talks to the source,
        // so an unreachable Navidrome makes it throw - and a 500 here would blank the
        // one page the operator needs in order to fix the source. Answer zeroes and
        // let sourceError carry the news.
        const stats = await host.adapter.stats().catch(() => ({
          source: host.adapter.kind, tracks: 0, albums: 0, artists: 0, scannedAt: null
        }))
        const devices = await host.listDevices()
        // `label` is the name to SHOW: the plain name, or name + #suffix where two people share
        // one. Computed at the authority so the dashboard, the phone's "asked" lines and the
        // owner device list can never disagree about who is who. `name` stays the raw name -
        // it is the join key confirmClaim matches on, so it must not grow a suffix.
        const personLabel = await host.grants.personLabels()
        const persons = (await host.grants.listPersons())
          .map(p => ({ ...p, label: personLabel.get(p.id) || p.name }))
        // Music requests (proposal 2026-07-24, P1), enriched with WHO asked so the
        // operator sees a name, not an opaque ownerId. Riding /api/state keeps the
        // Requests panel + its badge on the existing 3s poll - personal scale, so the
        // whole (usually short) list is cheap to carry. Requester text is escaped by
        // React on render (the dashboard is JSX), and length-capped at the host writer.
        const reqName = (ownerId) => {
          if (ownerId?.startsWith('p:')) return persons.find(p => p.id === ownerId.slice(2))?.label || 'Someone'
          if (ownerId?.startsWith('d:')) return devices.find(d => d.deviceKey === ownerId.slice(2))?.label || 'A device'
          return 'Someone'
        }
        const requests = (await host.userState.listRequests()).map(r => ({ ...r, requesterName: reqName(r.requester) }))
        return json(res, 200, {
          persons,
          requests,
          source: host.sourceView,
          // The Audiobookshelf books source beside the music, or null (no secrets in it).
          books: typeof host.booksStatus === 'function' ? await host.booksStatus().catch(() => null) : null,
          // Whether the ACTIVE source can enforce per-person folders (folder: yes,
          // proxies: no). The People page offers the control only when true.
          canNarrow: !!(host.adapter && host.adapter.canNarrow),
          sourceError: host.sourceError || null,
          // How the folder step names and shows folders.
          container: inContainer(),
          platform: process.platform,
          libraryName: host.libraryName,
          libraryId: host.libraryId,
          hostKey: z32.encode(host.publicKey),
          // Scheduled auto-rescan cadence in minutes (0 = off). Drives the source
          // panel's Auto-rescan control.
          rescanIntervalMin: host.getRescanIntervalMin(),
          stats,
          pairing: host.pairing,
          // Drives the dashboard's password controls: 'generated'/'file' = the
          // operator can change it here; 'explicit' = set via PEARTUNE_PASSWORD, so
          // the UI tells them to change it there instead; 'none' = no gate (loopback).
          passwordSource: pwSource,
          devices: devices.map(d => ({
            deviceKey: d.deviceKey,
            label: d.label,
            personId: d.personId,
            // What the DEVICE says it is. Cosmetic until the operator confirms it
            // (proposal 2026-07-14) - the dashboard shows it with a Confirm button.
            claimedUser: d.claimedUser || null,
            claimedAt: d.claimedAt || null,
            // The claim the operator AGREED to (null on rows from before the field
            // existed). The page reads this instead of comparing names, so renaming
            // a person no longer touches what a device calls itself.
            confirmedUser: d.confirmedUser ?? null,
            // Chosen folders (proposal 2026-08-31): null = everything. The People page
            // derives a person's "Can hear" line from their devices' rows.
            paths: d.paths ?? null,
            // Who the device actually belongs to, disambiguated where two people share a name
            // (grants.personLabels). claimedUser above is only what the device SAID.
            belongsTo: d.belongsTo || null,
            platform: d.platform,
            scope: d.scope,
            grantedAt: d.grantedAt,
            grantedBy: d.grantedBy || null,
            // A time-limited GUEST grant (null = permanent). The dashboard shows the
            // countdown and an "expired" state off this.
            expiresAt: d.expiresAt || null,
            lastSeenAt: d.lastSeenAt,
            revokedAt: d.revokedAt,
            online: d.online,
            // What this device is playing RIGHT NOW, or null - { title, artist, playing, coverId }
            // and, when it came from what WE are streaming rather than from a play session,
            // `streaming: true` (see listDevices). coverId loads via /api/art.
            nowPlaying: d.nowPlaying || null,
            // The user set a photo on this device; it loads via /api/device/avatar.
            hasAvatar: !!d.hasAvatar,
            // WHEN that photo was last written. The dashboard puts it in the <img> URL:
            // without it the src is identical across polls, so the browser goes on showing
            // the previous picture until the page is reloaded. This field is the whole fix -
            // and it is why the check has to run through THIS whitelist, not just
            // listDevices(), which is where the first version of the test stopped.
            avatarAt: d.avatarAt || 0
          }))
        })
      }

      // --- where the music comes from -------------------------------------
      //
      // The operator picks the source in the dashboard, not by editing a compose
      // file. See host/source.js: without this, an app-store install lands on the
      // folder adapter, which has no tag reading, and the user gets a library of
      // filenames.
      if (req.method === 'POST' && url.pathname === '/api/source/test') {
        const cfg = await readBody(req)
        try {
          return json(res, 200, await host.testSource(cfg))
        } catch (e) {
          // The whole point of a Test button: fail HERE, with the reason, instead of
          // saving a broken source and wondering why the library went dark.
          return json(res, 400, { ok: false, error: e.message })
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/source') {
        const cfg = await readBody(req)
        try {
          const r = await host.setSource(cfg)
          return json(res, 200, { ok: true, ...r })
        } catch (e) {
          return json(res, 400, { ok: false, error: e.message })
        }
      }

      // --- Home Assistant speakers (proposal 2026-08-01) --------------------
      //
      // publicConfig() never returns the token - only a `tokenSet` boolean - so the
      // browser can render "configured" without ever being able to read it back.
      if (req.method === 'GET' && url.pathname === '/api/speakers') {
        let speakers = []
        if (host.speakers.enabled) speakers = await host.speakers.list().catch(() => [])
        // castPort is what the operator's configuration.yaml has to name, so it belongs in
        // the same payload as the rest of the setup rather than being something they have
        // to find. 0 = not listening yet.
        return json(res, 200, {
          config: host.speakers.publicConfig(),
          speakers,
          castPort: host.casts.port || 0,
          // What a speaker is told to fetch from, and the addresses to choose between. No
          // choice where PEARTUNE_CAST_HOST or PEARTUNE_CAST_BIND already decides it.
          castHost: await host.casts.host(),
          castAddresses: castHostIsFixed() ? [] : addresses()
        })
      }

      if (req.method === 'POST' && url.pathname === '/api/speakers') {
        const cfg = await readBody(req)
        try {
          return json(res, 200, { ok: true, config: host.speakers.save(cfg) })
        } catch (e) {
          // Where the loopback-only refusal surfaces: the operator learns at the moment
          // they ask, with the reason, rather than at play time.
          return json(res, 400, { ok: false, error: e.message })
        }
      }

      // Voice control (proposal 2026-08-02). Enabling MINTS the token and returns it ONCE -
      // publicConfig never carries it, so the operator copies it here or rotates for a new
      // one. Same rule as the HA token, for the same reason.
      if (req.method === 'POST' && url.pathname === '/api/speakers/voice') {
        const body = await readBody(req)
        try {
          if (body && body.enabled === false) return json(res, 200, await host.disableVoice())
          const r = await host.enableVoice({ entityId: body?.entityId || '' })
          return json(res, 200, r)
        } catch (e) {
          return json(res, 400, { ok: false, error: e.message })
        }
      }

      // Write the Home Assistant config for them (opt-in; see host.writeHaConfig). The
      // dashboard sends the exact YAML it is showing, so what lands on disk is what the
      // operator was looking at.
      if (req.method === 'POST' && url.pathname === '/api/speakers/ha-config') {
        const body = await readBody(req)
        try {
          return json(res, 200, await host.writeHaConfig({ yaml: body?.yaml, include: body?.include }))
        } catch (e) {
          return json(res, 400, { ok: false, error: e.message })
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/speakers/test') {
        try {
          return json(res, 200, await host.speakers.test())
        } catch (e) {
          return json(res, 400, { ok: false, error: e.message })
        }
      }

      // Change/reset the dashboard password. This handler only runs for an already-
      // authenticated request (auth.handle 401s everyone else), so the session is the
      // authorization - we do NOT re-ask for the current password, which would be
      // friction exactly in the case this exists for: a GENERATED password the
      // operator never memorised. Only for a password WE own (a dashboard-password
      // file); if PEARTUNE_PASSWORD is set the platform owns it and a change here would
      // be overwritten on the next restart (env wins in resolveDashboardPassword), so
      // we refuse and say where to change it.
      // SIGN OUT EVERY OTHER BROWSER. A session lives a week and survives a
      // password change on purpose, so a laptop left logged in elsewhere stayed
      // logged in with nothing short of a host restart to end it. This spares the
      // caller's own session, so pressing it does not log you out of the page you
      // pressed it on, and answers with the count so the page can say it plainly.
      if (req.method === 'POST' && url.pathname === '/api/sessions/logout-others') {
        if (!auth.enabled) return json(res, 400, { error: 'no dashboard password is set (loopback bind)' })
        const dropped = auth.logoutEverywhere(auth.sessionIdOf(req))
        host.log('dashboard:logout-others', { dropped })
        return json(res, 200, { ok: true, dropped })
      }

      if (req.method === 'POST' && url.pathname === '/api/password') {
        if (!auth.enabled) return json(res, 400, { error: 'no dashboard password is set (loopback bind)' })
        if (pwSource === 'explicit') {
          return json(res, 400, { error: 'this password is set by PEARTUNE_PASSWORD; change it there' })
        }
        const { next } = await readBody(req)
        const clean = String(next || '')
        if (clean.length < 6) return json(res, 400, { error: 'new password must be at least 6 characters' })
        try {
          fs.mkdirSync(host.dataDir, { recursive: true })
          fs.writeFileSync(path.join(host.dataDir, PASSWORD_FILE), clean + '\n', { mode: 0o600 })
        } catch (e) {
          return json(res, 500, { error: 'could not save the new password: ' + e.message })
        }
        auth.setPassword(clean)
        pwSource = 'file'
        // Keep StartOS's Properties display in step with the change (else it shows
        // the startup password until a restart). Best-effort, gated the same way the
        // startup write is (PEARTUNE_STATS, set by the s9pk entrypoint).
        if (process.env.PEARTUNE_STATS) writeStartosStats(process.env.PEARTUNE_STATS, clean, 'file')
        return json(res, 200, { ok: true })
      }

      // Rename the library. Persisted host-side (library.json); shown on the dashboard
      // and sent to a pairing device. The host sanitizes the name.
      if (req.method === 'POST' && url.pathname === '/api/library') {
        const { name } = await readBody(req)
        try {
          return json(res, 200, { ok: true, libraryName: host.setLibraryName(name) })
        } catch (e) {
          return json(res, 400, { ok: false, error: e.message })
        }
      }

      // Set the scheduled auto-rescan cadence (minutes; 0 = off). Persisted host-side;
      // the host clamps and re-arms its timer.
      if (req.method === 'POST' && url.pathname === '/api/rescan-interval') {
        const { minutes } = await readBody(req)
        try {
          return json(res, 200, { ok: true, rescanIntervalMin: host.setRescanIntervalMin(minutes) })
        } catch (e) {
          return json(res, 400, { ok: false, error: e.message })
        }
      }

      // Autodetect a music server running alongside the host (Jellyfin/Nextcloud/
      // Subsonic on this Start9 or Umbrel), so the operator does not have to know its
      // internal address (jellyfin.embassy:8096 etc.). Returns the reachable ones for
      // the dashboard to pre-fill. Behind the dashboard password like everything here.
      // --- the Audiobookshelf books source (proposal 2026-09-13) -----------------
      if (req.method === 'POST' && url.pathname === '/api/books/test') {
        try {
          return json(res, 200, await host.testBooks(await readBody(req)))
        } catch (e) {
          return json(res, 400, { ok: false, error: e.message })
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/books') {
        try {
          return json(res, 200, { ok: true, ...(await host.setBooks(await readBody(req))) })
        } catch (e) {
          return json(res, 400, { ok: false, error: e.message })
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/books/remove') {
        return json(res, 200, await host.removeBooks())
      }

      if (req.method === 'GET' && url.pathname === '/api/source/detect') {
        try {
          return json(res, 200, { sources: await detectSources() })
        } catch (e) {
          return json(res, 200, { sources: [], error: e.message })
        }
      }

      // A folder has no scanner watching it: copy an album onto the NAS and the host
      // does not know until somebody says so.
      if (req.method === 'POST' && url.pathname === '/api/source/rescan') {
        try {
          return json(res, 200, { ok: true, ...(await host.rescan()) })
        } catch (e) {
          return json(res, 400, { ok: false, error: e.message })
        }
      }

      // WHAT CAN THIS CONTAINER SEE?
      //
      // The folder path is a path INSIDE the container, and a text box the host
      // cannot verify is how an operator ends up typing their NAS's path, getting
      // zero tracks, and concluding the app is broken. So the dashboard offers the
      // directories that actually exist and lets them pick one.
      //
      // Directory NAMES only, never file contents, and behind the dashboard password
      // like everything else here. The operator owns this box; they are allowed to
      // see where their disks are mounted.
      if (req.method === 'GET' && url.pathname === '/api/source/folders') {
        try {
          return json(res, 200, await browse(url.searchParams.get('path') || '/'))
        } catch (e) {
          return json(res, 400, { error: e.message })
        }
      }

      // --- open a pairing window, and hand back a QR ---
      if (req.method === 'POST' && url.pathname === '/api/pair/start') {
        // expiresMs > 0 opens a GUEST window (time-limited access); absent = a normal
        // permanent window. The operator sets the duration here, host-side.
        const body = await readBody(req)
        const expiresMs = Number(body.expiresMs) > 0 ? Number(body.expiresMs) : null
        // owner:true opens an OWNER window (scope 'owner', proposal 2026-07-24 P2). Only the
        // dashboard - which is password-gated - can ask for it, so owner scope stays rooted in
        // dashboard access. startPairing enforces owner XOR guest.
        // paths: chosen folders for devices pairing through this window (proposal
        // 2026-08-31); null/absent = everything. startPairing refuses it on a source
        // that cannot enforce it, and on an owner window.
        let link
        try {
          link = host.startPairing({ expiresMs, owner: !!body.owner, paths: body.paths ?? null })
        } catch (e) {
          return json(res, 400, { error: e.message || 'could not open a pairing window' })
        }
        // margin 4 = the spec's full quiet zone, matching what the dashboard renders (App.jsx also
        // generates its own QR at margin 4). Nothing renders THIS svg today - the dashboard uses its
        // client-side one - but an API that hands out a harder-to-scan code than the UI shows is a
        // trap for whoever picks it up next.
        const svg = await QRCode.toString(link, { type: 'svg', margin: 4, errorCorrectionLevel: 'M' })
        return json(res, 200, {
          link, svg, ttlMs: host.pairSession.ttl,
          guest: !!host.pairSession.expiresMs,
          owner: !!host.pairSession.owner,
          expiresMs: host.pairSession.expiresMs || null
        })
      }

      if (req.method === 'POST' && url.pathname === '/api/pair/stop') {
        host.stopPairing()
        return json(res, 200, { ok: true })
      }

      // --- people ---
      //
      // There is deliberately NO "create a person" route. Every person is born from a device
      // claiming a name: pairing REQUIRES a user name (the app gates Continue on it), and
      // setIdentity mints the person outright when the name is free. A free-text Add box on the
      // dashboard added nothing to that flow and was the one path that could mint two live
      // people of the same name by accident - every other path refuses (renamePerson) or joins
      // (confirmClaim). Removed 2026-07-26 (Tim); duplicates now exist only when the operator
      // asks for one below, which is what makes the #suffix mean something.

      // Attach a device to a person, so revocation has a subject a human
      // recognises instead of a 52-character key.
      // The operator confirming a device's self-declared user. The ONLY path from
      // "claims to be Tim" to "is Tim" - see proposal 2026-07-14.
      // `asNew` mints a distinct person of the same name (two real Sams); `personId` picks WHICH
      // same-named person to join when more than one holds the name. Both operator-only - the
      // device does not get a say in which identity it lands on.
      if (req.method === 'POST' && url.pathname === '/api/person/confirm') {
        const { deviceKey, asNew, personId } = await readBody(req)
        if (!deviceKey) return json(res, 400, { error: 'deviceKey required' })
        let row
        try {
          row = await host.grants.confirmClaim(deviceKey, { asNew: !!asNew, personId: personId || null })
        } catch (e) {
          return json(res, 400, { error: e.message || 'could not confirm' })
        }
        if (!row) return json(res, 400, { error: 'no claim to confirm' })
        // Confirming ends in an assignment, so the same live-connection refresh and
        // push apply as for /api/assign - the phone's next state write must land
        // under the person it just became.
        host.refreshGrant(row)
        host.presence.notify(row.deviceKey, 'grant:changed', { libraryId: host.libraryId, personId: row.personId || null })
        const person = await host.grants.getPerson(row.personId)
        const labels = await host.grants.personLabels()
        return json(res, 200, { ok: true, person: { ...person, label: labels.get(person.id) || person.name } })
      }

      // "I have seen the new name, and this device is still whose it was." The way out
      // of Needs confirmation for a device that renamed ITSELF while already assigned.
      // It grants nothing - personId is untouched (grants.settleClaim).
      if (req.method === 'POST' && url.pathname === '/api/device/claim/keep') {
        const { deviceKey } = await readBody(req)
        if (!deviceKey) return json(res, 400, { error: 'deviceKey required' })
        const row = await host.grants.settleClaim(deviceKey)
        if (!row) return json(res, 404, { error: 'no such device, or it claims nothing' })
        return json(res, 200, { ok: true })
      }

      // The folder tree for the People page's sharing picker, one level per call
      // (proposal 2026-08-31). Answered from the adapter's in-memory catalog, so it
      // only ever names folders that actually hold audio. Empty + unsupported for
      // sources that cannot narrow - the page then never offers the control.
      if (req.method === 'POST' && url.pathname === '/api/sharing/folders') {
        const { root, rel } = await readBody(req)
        const adapter = host.adapter
        if (!adapter || !adapter.canNarrow || typeof adapter.rootsForSharing !== 'function') {
          return json(res, 200, { roots: [], folders: [], supported: false })
        }
        const roots = adapter.rootsForSharing()
        if (!root) return json(res, 200, { roots, folders: [], supported: true })
        return json(res, 200, { roots, folders: adapter.foldersUnder({ root: String(root), rel: String(rel || '') }), supported: true })
      }

      // Save the narrowing, for every device this person holds at once. null is
      // everything. Through the host, so every LIVE connection of theirs is narrowed
      // now rather than at its next reconnect - the same reason assign goes this way.
      if (req.method === 'POST' && url.pathname === '/api/sharing/set') {
        const { personId, paths } = await readBody(req)
        if (!personId) return json(res, 400, { error: 'personId required' })
        try {
          const out = await host.setPersonPaths(personId, paths ?? null)
          return json(res, 200, { ok: true, devices: out.grants.length, refreshed: out.refreshed })
        } catch (e) {
          return json(res, 400, { error: e.message })
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/assign') {
        const { deviceKey, personId } = await readBody(req)
        if (!deviceKey) return json(res, 400, { error: 'deviceKey required' })
        // Through the host, not the store: assignDevice also refreshes the device's
        // LIVE connections and pushes grant:changed, so the change is true now rather
        // than at its next reconnect (proposal 2026-08-31-grant-fixes-trio).
        let out
        try {
          out = await host.assignDevice(deviceKey, personId || null)
        } catch (e) {
          return json(res, 400, { error: e.message || 'could not assign' })
        }
        if (!out) return json(res, 404, { error: 'no such device' })
        // Picking a person answers the claim too: choosing who a device belongs to is
        // the operator deciding exactly what "Needs confirmation" asks, so it must not
        // leave the row sitting in that list. Detaching does the opposite - with
        // nobody to belong to there is nothing settled.
        if (personId) await host.grants.settleClaim(deviceKey)
        return json(res, 200, out.grant)
      }

      // Revoke a PERSON: every device they hold, in one action, with every live
      // connection destroyed. This is the case holesail structurally cannot
      // serve, and the reason we built the host ourselves.
      if (req.method === 'POST' && url.pathname === '/api/person/revoke') {
        const { personId } = await readBody(req)
        if (!personId) return json(res, 400, { error: 'personId required' })
        const { revoked, killed } = await host.revokePerson(personId)
        return json(res, 200, { ok: true, devices: revoked.length, killed })
      }

      // Delete an EMPTY person (one holding no un-revoked device) from the store, so
      // the People list does not fill with dead rows. Refused for a person who still
      // holds a live device - revoke them first. `purged` is how many user-state rows
      // (favorites, resume, counts, playlists, sessions) went with them.
      if (req.method === 'POST' && url.pathname === '/api/person/delete') {
        const { personId } = await readBody(req)
        if (!personId) return json(res, 400, { error: 'personId required' })
        const { deleted, purged } = await host.deletePerson(personId)
        if (!deleted) return json(res, 400, { error: 'can only delete a person with no active devices' })
        return json(res, 200, { ok: true, deleted: true, purged })
      }

      // Rename a person directly (the dashboard used to only reach a rename by
      // re-confirming a device's new claim). The host sanitizes the name, refuses a
      // collision with another live person, and keeps assigned devices' claims in step.
      if (req.method === 'POST' && url.pathname === '/api/person/rename') {
        const { personId, name } = await readBody(req)
        if (!personId) return json(res, 400, { error: 'personId required' })
        try {
          const person = await host.grants.renamePerson(personId, name)
          if (!person) return json(res, 404, { error: 'no such person' })
          return json(res, 200, { ok: true, person })
        } catch (e) {
          return json(res, 400, { error: e.message })
        }
      }

      // --- the teeth ---
      if (req.method === 'POST' && url.pathname === '/api/revoke') {
        const { deviceKey } = await readBody(req)
        if (!deviceKey) return json(res, 400, { error: 'deviceKey required' })
        const { grant, killed } = await host.revokeDevice(deviceKey)
        if (!grant) return json(res, 404, { error: 'no such device, or already revoked' })
        // `killed` is the number of live connections destroyed. The UI surfaces
        // it, because "revoked" and "revoked AND the music stopped" are different
        // claims and the operator deserves to know which one happened.
        return json(res, 200, { ok: true, killed })
      }

      // --- music requests (proposal 2026-07-24, P1) -----------------------
      // The operator resolves a request: 'added' (they put the music in - it appears
      // on the next source scan) or 'declined'. Delete removes a resolved row so the
      // panel does not grow forever. The dashboard is password-gated, so these need no
      // further auth - the operator is trusted here, as with revoke.
      if (req.method === 'POST' && url.pathname === '/api/requests/resolve') {
        const { id, status } = await readBody(req)
        if (!id || !['added', 'declined'].includes(status)) return json(res, 400, { error: 'id and status (added|declined) required' })
        // Resolve AND push request:resolved to the requester's live devices (P3). Same path the
        // owner phone uses, so the dashboard and the app behave identically.
        const row = await host.resolveRequestAndNotify(id, status)
        if (!row) return json(res, 404, { error: 'no such request' })
        return json(res, 200, { ok: true, status: row.status })
      }

      if (req.method === 'POST' && url.pathname === '/api/requests/delete') {
        const { id } = await readBody(req)
        if (!id) return json(res, 400, { error: 'id required' })
        const deleted = await host.userState.deleteRequest(id)
        if (!deleted) return json(res, 404, { error: 'no such request' })
        return json(res, 200, { ok: true })
      }

      // Cleanup for the teeth: remove a REVOKED device's tombstone row from the store,
      // so the Devices list does not grow forever. Refused for a live device (revoke
      // it first); deleting never re-admits - a deleted device must pair again to
      // return (see host.deleteDevice, gate.js fail-closed).
      if (req.method === 'POST' && url.pathname === '/api/device/delete') {
        const { deviceKey } = await readBody(req)
        if (!deviceKey) return json(res, 400, { error: 'deviceKey required' })
        const { deleted } = await host.deleteDevice(deviceKey)
        if (!deleted) return json(res, 400, { error: 'can only delete a revoked device' })
        return json(res, 200, { ok: true })
      }

      // Edit a device's guest expiry: expiresAt = a timestamp to (re)limit it, or null to
      // make it permanent. expiresMs (a duration) is accepted as a convenience and turned
      // into an absolute time here, on the host clock (the authority on expiry).
      if (req.method === 'POST' && url.pathname === '/api/device/expiry') {
        const { deviceKey, expiresAt, expiresMs } = await readBody(req)
        if (!deviceKey) return json(res, 400, { error: 'deviceKey required' })
        const at = Number(expiresMs) > 0 ? Date.now() + Number(expiresMs)
          : (Number(expiresAt) > 0 ? Number(expiresAt) : null)
        const { grant } = await host.setDeviceExpiry(deviceKey, at)
        if (!grant) return json(res, 400, { error: 'no such device, or it is revoked' })
        return json(res, 200, { ok: true, expiresAt: grant.expiresAt })
      }

      json(res, 404, { error: 'not found' })
    } catch (e) {
      // If a handler died AFTER starting its response, writing a 500 here throws
      // ERR_HTTP_HEADERS_SENT out of the request handler and takes down the whole
      // host process. Kill just this response instead.
      if (res.headersSent) { res.destroy(); return }
      json(res, 500, { error: e.message })
    }
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, bind, resolve)
  })

  return {
    server,
    port,
    close: () => new Promise(resolve => {
      server.close(resolve)
      server.closeAllConnections?.()
    })
  }
}

module.exports = { startDashboard }
