// The list behind About > Open source licenses (scripts/licenses.mjs).
const test = require('node:test')
const assert = require('node:assert/strict')

test('every package in the app has a license text, build tools are left out', async () => {
  const { licenses } = await import('../scripts/licenses.mjs')
  const all = licenses().flatMap((g) => g.texts.flatMap((t) => t.packages.map((name) => ({ license: g.license, text: t.text, name }))))
  for (const p of all) assert.ok(p.license !== 'Unknown' && p.text.length > 300, p.name)
  const find = (start) => all.find((p) => p.name.startsWith(start))
  for (const name of ['react 19', 'react-native 0', 'hyperswarm 4', '@peerloom/host ', '@phosphor-icons/react ']) assert.ok(find(name), name)
  assert.equal(find('Manrope').license, 'OFL-1.1')
  assert.equal(find('metro '), undefined)
})
