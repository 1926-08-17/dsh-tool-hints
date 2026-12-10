/**
 * probe.js unit tests — stub binaries on a fake PATH, no real tools needed.
 * Each case builds a temp directory of stub .cmd scripts and probes with
 * PATH overridden, so the tests run on any machine and never touch the
 * developer's real toolchain.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { probeEnvironment, NOT_INSTALLED, UNKNOWN } from '../probe.js'

/** Make a Windows stub that answers `--version` with the given first line. */
function stub(name, firstLine, { hang = false } = {}) {
  const body = hang
    ? '@echo off\r\nping -n 30 127.0.0.1 >nul\r\n'
    : `@echo off\r\necho ${firstLine}\r\n`
  writeFileSync(join(stub.dir, `${name}.cmd`), body)
}

/** Fresh temp dir REPLACING PATH for the test's probes: no real tool may
 *  shadow the stubs (on Windows, `spawn(name)` with shell:false resolves
 *  the real `<name>.exe` on PATH before any `<name>.cmd` stub, so merely
 *  prepending the stub dir is not enough). System32 stays reachable for
 *  `reg` (the proxy probe). */
function withStubs(fn) {
  return async () => {
    stub.dir = mkdtempSync(join(tmpdir(), 'probe-test-'))
    const oldPath = process.env.PATH
    const sysRoot = process.env.SystemRoot ?? 'C:\\Windows'
    process.env.PATH = `${stub.dir};${sysRoot}\\System32;${sysRoot}`
    probeEnvironment.clearCache()
    try {
      return await fn()
    } finally {
      process.env.PATH = oldPath
      rmSync(stub.dir, { recursive: true, force: true })
      probeEnvironment.clearCache()
    }
  }
}

test('probe: ENOENT resolves to not installed', withStubs(async () => {
  const { entries } = await probeEnvironment()
  const npm = entries.find(entry => entry.key === 'npm')
  assert.equal(npm.value, NOT_INSTALLED)
}))

test('probe: version parsing — name prefix and trailing parens stripped', withStubs(async () => {
  stub('uv', 'uv 0.9.21 (0dc9556ad 2025-12-30)')
  stub('gh', 'gh version 2.104.0 (2026-11-12)')
  const { entries } = await probeEnvironment()
  assert.equal(entries.find(e => e.key === 'uv').value, '0.9.21')
  assert.equal(entries.find(e => e.key === 'gh').value, '2.104.0')
}))

test('probe: TTL cache — second call inside ttl does not re-spawn', withStubs(async () => {
  // Count spawns via a canary stub: each probe of `uv` runs the stub once.
  stub('uv', 'uv 0.1.0')
  await probeEnvironment({ ttlMs: 60_000 })
  // Bump the stub output: if the cache is live, the second probe still
  // sees the FIRST result, proving no re-spawn happened.
  stub('uv', 'uv 9.9.9')
  const cached = await probeEnvironment()
  assert.equal(
    cached.entries.find(e => e.key === 'uv').value,
    '0.1.0',
    'cache must serve the first probe inside ttl',
  )
  // And after a forced refresh, the new stub content is visible.
  const refreshed = await probeEnvironment({ refresh: true })
  assert.equal(refreshed.entries.find(e => e.key === 'uv').value, '9.9.9')
}))

test('probe: TTL expiry — after ttl the probe re-runs', withStubs(async () => {
  stub('uv', 'uv 0.1.0')
  await probeEnvironment({ ttlMs: 1 })
  stub('uv', 'uv 9.9.9')
  // ttl=1ms is certainly expired by now; a small delay guarantees it.
  await new Promise(resolve => setTimeout(resolve, 5))
  const { entries } = await probeEnvironment()
  assert.equal(entries.find(e => e.key === 'uv').value, '9.9.9')
}))

test('probe: hung binary settles as unknown within the budget', withStubs(async () => {
  stub('cargo', '', { hang: true })
  const { entries } = await probeEnvironment({ timeoutMs: 500 })
  assert.equal(entries.find(e => e.key === 'cargo').value, UNKNOWN)
}))

test('probe: fixed entry order and the proxy entry present', withStubs(async () => {
  const { entries } = await probeEnvironment()
  assert.deepEqual(
    entries.map(entry => entry.key),
    ['node', 'npm', 'uv', 'cargo', 'fnm', 'gh', 'system proxy'],
  )
  // On win32 the proxy entry is a real probe (ON/OFF/unknown on this
  // machine); on other platforms it is `unknown`. Either way it is never
  // missing and never `not installed` (that wording is tool-only).
  const proxy = entries.find(entry => entry.key === 'system proxy')
  assert.notEqual(proxy.value, NOT_INSTALLED)
}))
