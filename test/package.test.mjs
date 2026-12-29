/**
 * Packaging contract tests — the shipped tree must stay a loadable plugin on
 * BOTH hosts. These guard what the probe/render unit tests cannot see: a hook
 * file dropped from the tree (the ZCode half goes silently inert), a `files`
 * entry pointing at nothing, and versions drifting apart between manifest,
 * package and marketplace listing.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { PROBE_TIMEOUT_MS } from '../probe.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const readJson = (...parts) => JSON.parse(readFileSync(join(ROOT, ...parts), 'utf8'))

const pkg = readJson('package.json')
const manifest = readJson('.zcode-plugin', 'plugin.json')
const market = readJson('marketplace.json')
const listing = market.plugins.find(entry => entry.name === manifest.name)

/** Resolve `${ZCODE_PLUGIN_ROOT}` the way the ZCode hook loader does. */
const inPlugin = value => value.replace('${ZCODE_PLUGIN_ROOT}', ROOT)

test('manifest: valid name, shared with the package and the marketplace listing', () => {
  assert.match(manifest.name, /^[a-z0-9][a-z0-9._-]{0,127}$/)
  assert.equal(manifest.name, pkg.name)
  assert.ok(listing, 'marketplace.json has no entry for the manifest name')
})

test('versions agree across package.json, manifest and marketplace listing', () => {
  assert.equal(manifest.version, pkg.version)
  assert.equal(listing.version, pkg.version)
})

test('engines.dsh accepts the running 0.4.x line and stops before 0.5.0 prereleases', () => {
  // Pinned literally: the range is matched by DSH's own semver with
  // includePrerelease. `<0.5.0-0` is semver's caret upper bound for 0.x and
  // excludes 0.5.0 prereleases, which `<0.5.0` alone would let through.
  assert.equal(pkg.engines.dsh, '>=0.2.2-rc.1 <0.5.0-0')
})

test('package.json `files` lists only paths that exist', () => {
  for (const file of pkg.files) {
    assert.ok(existsSync(join(ROOT, file)), `files entry is missing on disk: ${file}`)
  }
})

test('ZCode half: hooks/hooks.json registers one SessionStart process hook', () => {
  const { hooks } = readJson('hooks', 'hooks.json')
  assert.deepEqual(Object.keys(hooks), ['SessionStart'], 'only SessionStart is registered')
  const [group] = hooks.SessionStart
  assert.equal(group.matcher, undefined, 'no matcher: every session-start source matches')
  const [hook] = group.hooks
  assert.equal(hook.type, 'process')
  assert.equal(hook.command, 'node')
  assert.deepEqual(
    Object.keys(hook).sort(),
    ['args', 'command', 'timeoutMs', 'type'],
    'a process hook accepts command, args and timeoutMs only',
  )
  assert.deepEqual(hook.args, ['${ZCODE_PLUGIN_ROOT}/scripts/session-start.mjs'])
  for (const arg of hook.args) {
    const target = inPlugin(arg)
    if (arg.includes('${ZCODE_PLUGIN_ROOT}')) {
      assert.ok(existsSync(target), `hook target is missing: ${arg}`)
    }
  }
})

test('ZCode half: the hook budget outlives the probe budget', () => {
  // The hook waits for the probes inline at session start. If its budget were
  // the probes' worst case or less, a hung tool would turn a snapshot of
  // `unknown`s into a timed-out hook with no snapshot at all.
  const [{ hooks: [hook] }] = readJson('hooks', 'hooks.json').hooks.SessionStart
  assert.ok(hook.timeoutMs > PROBE_TIMEOUT_MS, `${hook.timeoutMs}ms must exceed the ${PROBE_TIMEOUT_MS}ms probe budget`)
})

test('ZCode half: the manifest does not re-declare the auto-discovered hooks file', () => {
  // ZCode loads <root>/hooks/hooks.json by itself; a manifest `hooks` entry
  // resolving to that same file is reported as a duplicate.
  const declared = manifest.hooks === undefined ? [] : [].concat(manifest.hooks)
  for (const entry of declared.filter(item => typeof item === 'string')) {
    assert.notEqual(resolve(ROOT, entry), resolve(ROOT, 'hooks', 'hooks.json'))
  }
})

test('DSH half: the bundle patch inserts this package, and package.json points at it', () => {
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml')
  const patch = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8')
  assert.ok(patch.includes('insert:'), 'patch must be an insert operation')
  assert.ok(patch.includes(`name: ${pkg.name}`), 'inserted row must load this package by name')
  assert.equal(pkg.exports['.'], './index.js')
  assert.ok(existsSync(join(ROOT, 'index.js')))
})
