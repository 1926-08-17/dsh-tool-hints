/**
 * render.js unit tests — catalog shaping, digest stability, diff semantics,
 * templates. Plain node:test; no cordis, no network: all inputs are literal
 * probe facts.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  digestEntries,
  diffEntries,
  renderInitial,
  renderReplacement,
  toCatalog,
} from '../render.js'

/** Raw probe facts: one absent tool, one failed probe, five confirmed. */
const PROBE = [
  { key: 'node', value: 'v24.22.2' },
  { key: 'npm', value: '11.28.5' },
  { key: 'uv', value: 'not installed' },
  { key: 'cargo', value: '1.78.0' },
  { key: 'fnm', value: 'unknown' },
  { key: 'gh', value: '2.104.0' },
  { key: 'system proxy', value: 'ON 127.0.0.1:7897' },
]

const base = [
  { name: 'node', description: 'v24.22.2' },
  { name: 'npm', description: '11.28.5' },
  { name: 'cargo', description: '1.78.0' },
  { name: 'gh', description: '2.104.0' },
  { name: 'system proxy', description: 'ON 127.0.0.1:7897' },
]

const describe = (name, description) => entry =>
  entry.name === name ? { ...entry, description } : entry

test('toCatalog: drops not installed and unknown, keeps confirmed facts and the proxy', () => {
  const { entries, incomplete } = toCatalog(PROBE)
  assert.deepEqual(entries, base)
  assert.equal(incomplete, true, 'fnm read unknown → incomplete')
})

test('toCatalog: not installed alone is a complete catalog, not an incomplete one', () => {
  const { entries, incomplete } = toCatalog([
    { key: 'node', value: 'v24.22.2' },
    { key: 'uv', value: 'not installed' },
  ])
  assert.deepEqual(entries, [{ name: 'node', description: 'v24.22.2' }])
  assert.equal(incomplete, false)
})

test('toCatalog: an empty probe yields an empty complete catalog', () => {
  assert.deepEqual(toCatalog([]), { entries: [], incomplete: false })
  assert.deepEqual(toCatalog(undefined), { entries: [], incomplete: false })
})

test('digest is stable across entry order-independent key sets and rejects value changes', () => {
  const d1 = digestEntries(base)
  const d2 = digestEntries([...base])
  assert.equal(d1, d2, 'same facts, same digest')
  const changed = base.map(describe('node', 'v25.0.0'))
  assert.notEqual(digestEntries(changed), d1, 'value change must change digest')
})

test('digest entry boundaries are exact: no separator-ambiguity collisions', () => {
  // The skill-catalog trick: JSON.stringify makes [ab,c] vs [a,bc] distinct.
  const a = [{ name: 'ab', description: 'c' }]
  const b = [{ name: 'a', description: 'b' + String.fromCharCode(10) + 'c' }]
  assert.notEqual(digestEntries(a), digestEntries(b))
})

test('diff: newly installed between two complete catalogs', () => {
  const after = [...base, { name: 'uv', description: '0.9.21' }]
  assert.deepEqual(diffEntries(base, after), ['uv newly installed: 0.9.21'])
})

test('diff: version update', () => {
  const after = base.map(describe('node', 'v25.0.0'))
  assert.deepEqual(diffEntries(base, after), ['node updated: v24.22.2 → v25.0.0'])
})

test('diff: uninstalled — a name present before and absent after', () => {
  const after = base.filter(entry => entry.name !== 'cargo')
  assert.deepEqual(diffEntries(base, after), ['cargo uninstalled (was 1.78.0)'])
})

test('diff: an unconfirmed drop never claims an uninstall', () => {
  // cargo's probe failed in the new catalog: it is simply not listed, and
  // the anchor must not say it was uninstalled.
  const after = base.filter(entry => entry.name !== 'cargo')
  const changes = diffEntries(base, after, { afterIncomplete: true })
  assert.deepEqual(changes, ['cargo not confirmed (was 1.78.0)'])
})

test('diff: a recovered probe never claims a new install', () => {
  const before = base.filter(entry => entry.name !== 'cargo')
  const changes = diffEntries(before, base, { beforeIncomplete: true })
  assert.deepEqual(changes, ['cargo now listed: 1.78.0'])
})

test('diff: proxy toggles and address moves', () => {
  const off = base.map(describe('system proxy', 'OFF'))
  assert.deepEqual(diffEntries(base, off), ['system proxy updated: ON 127.0.0.1:7897 → OFF'])
  const moved = base.map(describe('system proxy', 'ON 127.0.0.1:7890'))
  assert.deepEqual(diffEntries(base, moved), [
    'system proxy updated: ON 127.0.0.1:7897 → ON 127.0.0.1:7890',
  ])
})

test('diff: multiple changes join in catalog order, removals last', () => {
  const after = [
    describe('node', 'v25.0.0')(base[0]),
    base[1],
    { name: 'uv', description: '0.9.21' },
    base[4],
  ]
  assert.deepEqual(diffEntries(base, after), [
    'node updated: v24.22.2 → v25.0.0',
    'uv newly installed: 0.9.21',
    'cargo uninstalled (was 1.78.0)',
    'gh uninstalled (was 2.104.0)',
  ])
})

test('initial template: available-CLI framing, only confirmed tools, no replaces', () => {
  const text = renderInitial(base)
  assert.ok(text.startsWith('<system-reminder>'))
  assert.ok(text.endsWith('</system-reminder>'))
  assert.match(text, /CLI tools are available on this machine/)
  assert.match(text, /<available_cli>/)
  assert.doesNotMatch(text, /replaces/)
  assert.match(text, /- `node`: v24\.22\.2/)
  assert.match(text, /- `system proxy`: ON 127\.0\.0\.1:7897/)
  assert.doesNotMatch(text, /not installed/)
  assert.doesNotMatch(text, /\bunknown\b/)
})

test('replacement template: anchor + replaces declaration + full catalog', () => {
  const changes = ['uv newly installed: 0.9.21']
  const text = renderReplacement(base, changes)
  assert.match(text, /The available CLI catalog changed \(uv newly installed: 0\.9\.21\)\./)
  assert.match(text, /replaces every earlier CLI list in this\nsession:/)
  for (const entry of base) {
    assert.ok(text.includes(`- \`${entry.name}\`: ${entry.description}`), `missing ${entry.name}`)
  }
})

test('replacement template: zero changes still renders the replaces declaration', () => {
  const text = renderReplacement(base, [])
  assert.match(text, /The available CLI catalog changed\. This complete catalog replaces/)
})

test('digest: the incomplete flag participates', () => {
  const complete = digestEntries(base, false)
  const incomplete = digestEntries(base, true)
  assert.notEqual(complete, incomplete, 'recovery from a failed probe must change the digest')
  assert.equal(complete, digestEntries(base))
})

test('templates: an incomplete catalog carries an explicit warning that names no tool', () => {
  const initial = renderInitial(base, { incomplete: true })
  assert.match(initial, /CLI discovery is incomplete/)
  assert.match(initial, /Do not conclude it is missing/)
  assert.doesNotMatch(initial, /fnm/, 'the warning must not name the failed tool')
  const replacement = renderReplacement(base, [], { incomplete: true })
  assert.match(replacement, /incomplete/i)
  // Complete catalogs stay clean.
  assert.doesNotMatch(renderInitial(base), /incomplete/i)
  assert.doesNotMatch(renderReplacement(base, []), /incomplete/i)
})
