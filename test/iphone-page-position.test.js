// Two display faults on the iPhone (2026-12-31): room for the status bar was left twice, and the
// page stayed moved up after a sheet with a text field had closed.

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { buildSync } = require('esbuild')

const ROOT = path.join(__dirname, '..')

test('the app has its own root layout, without the one that leaves room for the status bar again', () => {
  const layout = fs.readFileSync(path.join(ROOT, 'app', '_layout.tsx'), 'utf8')
  assert.match(layout, /return <Slot \/>/)
  assert.match(fs.readFileSync(path.join(ROOT, 'app', 'index.tsx'), 'utf8'), /paddingTop: insets\.top/)
})

// The real useOverPage, with just enough React and page around it to open and close it once.
function openSheet (win) {
  const code = buildSync({
    entryPoints: [path.join(ROOT, 'src', 'ui', 'Popup.jsx')],
    bundle: true, write: false, format: 'cjs', jsx: 'automatic', external: ['react', 'react/jsx-runtime']
  }).outputFiles[0].text
  let effect
  const react = { useRef: (current) => ({ current }), useId: () => 'id', useEffect: (fn) => { effect = fn } }
  const body = {}
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', 'window', 'document', code)(
    (name) => (name === 'react' ? react : {}), mod, mod.exports,
    { addEventListener () {}, get scrollY () { return win.y }, scrollTo: (x, y) => { win.y = y } },
    { activeElement: body, body })
  const box = mod.exports.useOverPage(() => {})
  box.current = { contains: () => true, focus () {} }
  return effect() // closes it
}

test('closing a sheet puts the page back where it was before the keyboard moved it', () => {
  const win = { y: 120 }
  const close = openSheet(win)
  win.y = 585
  close()
  assert.equal(win.y, 120)
})

test('a page opened from the sheet stays at its top', () => {
  const win = { y: 120 }
  const close = openSheet(win)
  win.y = 0
  close()
  assert.equal(win.y, 0)
})
