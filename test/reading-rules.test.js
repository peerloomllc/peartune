// ../DESIGN-RULES.md: text that can be read, zoomed and tapped, on the phone page and the dashboard.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8')
const PHONE = read('src/ui/styles.css')
const DASH = read('host/ui/app/styles.css')

const lum = (hex) => {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
const contrast = (a, b) => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p)
  return (x + 0.05) / (y + 0.05)
}
// The tokens of one theme: the block that starts at `at`.
const tokens = (css, at) => {
  const i = css.indexOf(at)
  assert.notEqual(i, -1, `no ${at}`)
  return Object.fromEntries([...css.slice(i, css.indexOf('\n}', i)).matchAll(/--([a-z0-9-]+): (#[0-9a-f]{6})/g)].map(m => [m[1], m[2]]))
}

test('text and field edges stand out in both themes', () => {
  for (const at of [':root, :root[data-theme="dark"]', ':root[data-theme="light"]']) {
    const p = tokens(PHONE, at)
    for (const t of ['primary', 'error', 'warn', 'success', 'text-primary', 'text-secondary', 'text-muted']) {
      for (const s of ['base', 'card', 'elevated']) {
        const c = contrast(p['color-' + t], p['color-surface-' + s])
        assert.ok(c >= 4.5, `phone ${at}: ${t} on ${s} is ${c.toFixed(2)}`)
      }
    }
    assert.ok(contrast(p['color-text-on-primary'], p['color-primary']) >= 4.5, `phone ${at}: letters on the main button`)
    assert.ok(contrast(p['color-edge'], p['color-surface-input']) >= 3, `phone ${at}: field edge`)

    const d = tokens(DASH, at)
    for (const t of ['primary', 'bad', 'warn', 'good', 'text', 'muted', 'subtle']) {
      for (const s of ['bg', 'surface', 'surface-2']) {
        const c = contrast(d[t], d[s])
        assert.ok(c >= 4.5, `dashboard ${at}: ${t} on ${s} is ${c.toFixed(2)}`)
      }
    }
    assert.ok(contrast(d['on-bad'], d.bad) >= 4.5, `dashboard ${at}: letters on a red button`)
    assert.ok(contrast(d.edge, d['surface-2']) >= 3, `dashboard ${at}: field edge`)
  }
})

test('no text under 12px, except number badges', () => {
  for (const [name, css] of [['phone', PHONE], ['dashboard', DASH]]) {
    for (const [, selector, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const m = body.match(/font-size: ([\d.]+)(px|rem)/)
      if (!m) continue
      const px = m[2] === 'rem' ? m[1] * 16 : +m[1]
      const min = /badge\s*$/.test(selector) ? 11 : 12
      assert.ok(px >= min, `${name}: ${selector.trim().split('\n').pop()} is ${px}px`)
    }
  }
})

test('two fingers zoom, also where one finger drags', () => {
  assert.doesNotMatch(read('scripts/build-ui.mjs'), /maximum-scale|user-scalable/)
  assert.doesNotMatch(PHONE, /touch-action: none/)
})

test('the page follows the text size of the phone, up to 140%', () => {
  const shell = read('app/index.tsx')
  assert.match(shell, /const MAX_TEXT = 1\.4/)
  assert.match(shell, /textZoom=\{textSize\}/)
  assert.match(read('src/ui/main.jsx'), /window\.__pearText\(Number\(window\.__pearTextSize\) \|\| 100\)/)
})
