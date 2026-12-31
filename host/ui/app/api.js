// The dashboard's data layer: the same JSON endpoints the old string-page talked
// to, plus a clipboard helper that survives a non-secure origin.

export const NO_ANSWER = 'The server did not answer. Check that PearTune is still running.'

export async function api (path, body) {
  let res
  try {
    res = await fetch(path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
  } catch (e) {
    // A change somebody asked for: say why it did not happen. A poll just tries again.
    if (body === undefined) throw e
    return { ok: false, error: NO_ANSWER }
  }
  // A logged-out session answers the API with 401 (host/ui/auth.js). Reload so the
  // server hands back the login page instead of leaving the dashboard spinning.
  if (res.status === 401) { location.reload(); return {} }
  return res.json().catch(() => ({}))
}

// The dashboard is served over plain http (Umbrel's app_proxy, a LAN address).
// navigator.clipboard only exists on a SECURE origin, so a copy button would
// silently do nothing there. Fall back to the old execCommand path - the same
// trick the PearCircle seeder uses for exactly this reason.
export async function copyText (text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {}
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.focus(); ta.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    return ok
  } catch {
    return false
  }
}

export function ago (ts) {
  if (!ts) return 'never'
  const s = Math.floor((Date.now() - ts) / 1000)
  if (s < 60) return s + 's ago'
  if (s < 3600) return Math.floor(s / 60) + 'm ago'
  if (s < 86400) return Math.floor(s / 3600) + 'h ago'
  return Math.floor(s / 86400) + 'd ago'
}

// How long UNTIL a future timestamp, coarse ("3h", "2d"). '' once it is past.
export function until (ts) {
  if (!ts) return ''
  const s = Math.floor((ts - Date.now()) / 1000)
  if (s <= 0) return ''
  if (s < 3600) return Math.max(1, Math.floor(s / 60)) + 'm'
  if (s < 86400) return Math.floor(s / 3600) + 'h'
  return Math.floor(s / 86400) + 'd'
}

// A device's platform as a friendly label for the access list. Unknown/absent -> null
// (the caller then renders no chip). The value comes from the device hello at pairing.
export function platformLabel (p) {
  const k = String(p || '').toLowerCase()
  if (k === 'android') return 'Android'
  if (k === 'ios' || k === 'ipados') return 'iOS'
  return p ? p[0].toUpperCase() + p.slice(1) : null
}

// A device's public key, abbreviated for display. The key is the device's REAL identity - the
// one thing it cannot lie about, since Noise proves it on every connection - while labels and
// claimed names are only what the device said. So when two rows look alike, this is what tells
// them apart for certain. Shown short because 52 z32 characters would swamp a row; the full key
// stays in the title attribute and on the copy button (Tim, 2026-07-26).
export function shortKey (k) {
  const s = String(k || '')
  return s.length > 14 ? s.slice(0, 6) + '…' + s.slice(-4) : s
}

// A guest-pass DURATION in ms as coarse words, for the pairing modal.
export function fmtDur (ms) {
  const d = Math.round(ms / 86400000)
  if (d >= 1) return d === 1 ? '24 hours' : d + ' days'
  const h = Math.round(ms / 3600000)
  if (h >= 1) return h === 1 ? '1 hour' : h + ' hours'
  return Math.max(1, Math.round(ms / 60000)) + ' minutes'
}

// Suite donation config, the same addresses the phone app's About tab uses
// (src/ui/App.jsx). Rendered entirely client-side: no tracking, no phone-home.
export const DONATE = {
  lightning: 'peerloomllc@strike.me',
  strikeUrl: 'https://strike.me/peerloomllc/',
  onchain: 'bc1q0kksenz3j4u9ppe6f4krclvzwxk7sjy00cc9cf',
  bmcUrl: 'https://buymeacoffee.com/peerloomllc'
}
