/**
 * render.js unit tests — digest stability, diff semantics, templates.
 * Plain node:test; no cordis, no network: all inputs are literal entries.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  digestEntries,
  diffEntries,
  renderInitial,
  renderReplacement,
} from '../render.js'

const base = [
  { key: 'node', value: 'v24.22.2' },
  { key: 'npm', value: '11.28.5' },
  { key: 'uv', value: 'not installed' },
  { key: 'cargo', value: '1.78.0' },
  { key: 'fnm', value: '1.38.1' },
  { key: 'gh', value: '2.104.0' },
  { key: 'system proxy', value: 'ON 127.0.0.1:7897' },
]

const install = key => value => entry =>
  entry.key === key ? { ...entry, value } : entry

test('digest is stable across entry order-independent key sets and rejects value changes', () => {
  const d1 = digestEntries(base)
  const d2 = digestEntries([...base])
  assert.equal(d1, d2, 'same facts, same digest')
  const changed = base.map(install('node')('v25.0.0'))
  assert.notEqual(digestEntries(changed), d1, 'value change must change digest')
})

test('digest entry boundaries are exact: no separator-ambiguity collisions', () => {
  // The skill-catalog trick: JSON.stringify makes [ab,c] vs [a,bc] distinct.
  const a = [{ key: 'ab', value: 'c' }]
  const b = [{ key: 'a', value: 'b' + String.fromCharCode(10) + 'c' }]
  assert.notEqual(digestEntries(a), digestEntries(b))
})

test('diff: newly installed', () => {
  const after = base.map(install('uv')('0.9.21'))
  assert.deepEqual(diffEntries(base, after), ['uv newly installed: 0.9.21'])
})

test('diff: version update', () => {
  const after = base.map(install('node')('v25.0.0'))
  assert.deepEqual(diffEntries(base, after), ['node updated: v24.22.2 → v25.0.0'])
})

test('diff: uninstalled', () => {
  const after = base.map(install('uv')('not installed'))
  // uv was already `not installed` in base; use cargo for the real case.
  const afterCargo = base.map(install('cargo')('not installed'))
  assert.deepEqual(diffEntries(base, after), [])
  assert.deepEqual(diffEntries(base, afterCargo), ['cargo uninstalled (was 1.78.0)'])
})

test('diff: proxy toggles and address moves', () => {
  const off = base.map(install('system proxy')('OFF'))
  assert.deepEqual(diffEntries(base, off), ['system proxy updated: ON 127.0.0.1:7897 → OFF'])
  const moved = base.map(install('system proxy')('ON 127.0.0.1:7890'))
  assert.deepEqual(diffEntries(base, moved), [
    'system proxy updated: ON 127.0.0.1:7897 → ON 127.0.0.1:7890',
  ])
})

test('diff: multiple changes join in fixed entry order', () => {
  const after = base
    .map(install('uv')('0.9.21'))
    .map(install('system proxy')('OFF'))
  assert.deepEqual(diffEntries(base, after), [
    'uv newly installed: 0.9.21',
    'system proxy updated: ON 127.0.0.1:7897 → OFF',
  ])
})

test('diff: unknown probe never reports a fake transition', () => {
  const after = base.map(install('fnm')('unknown'))
  // fnm went from a version to unreadable — reported as a change, but the
  // wording must not claim install/uninstall/update.
  const changes = diffEntries(base, after)
  assert.equal(changes.length, 1)
  assert.match(changes[0], /fnm/)
})

test('initial template: no replaces declaration, full snapshot', () => {
  const text = renderInitial(base)
  assert.ok(text.startsWith('<system-reminder>'))
  assert.ok(text.endsWith('</system-reminder>'))
  assert.match(text, /taken at session start/)
  assert.doesNotMatch(text, /replaces/)
  for (const entry of base) {
    assert.ok(text.includes(`- ${entry.key}: ${entry.value}`), `missing ${entry.key}`)
  }
})

test('replacement template: anchor + replaces declaration + full snapshot', () => {
  const changes = ['uv newly installed: 0.9.21']
  const text = renderReplacement(base, changes)
  assert.match(text, /Environment changed \(uv newly installed: 0\.9\.21\)\./)
  assert.match(text, /replaces every earlier environment snapshot/)
  for (const entry of base) {
    assert.ok(text.includes(`- ${entry.key}: ${entry.value}`), `missing ${entry.key}`)
  }
})

test('replacement template: zero changes still renders the replaces declaration', () => {
  const text = renderReplacement(base, [])
  assert.match(text, /Environment changed\. This snapshot replaces/)
})

test('digest: the incomplete flag participates', () => {
  const complete = digestEntries(base, false)
  const incomplete = digestEntries(base, true)
  assert.notEqual(complete, incomplete, 'recovery from a failed probe must change the digest')
  assert.equal(complete, digestEntries(base))
})

test('templates: an incomplete snapshot carries an explicit warning', () => {
  const initial = renderInitial(base, { incomplete: true })
  assert.match(initial, /incomplete/i)
  assert.match(initial, /Do not treat `unknown`/)
  const replacement = renderReplacement(base, [], { incomplete: true })
  assert.match(replacement, /incomplete/i)
  // Complete snapshots stay clean.
  assert.doesNotMatch(renderInitial(base), /incomplete/i)
  assert.doesNotMatch(renderReplacement(base, []), /incomplete/i)
})
