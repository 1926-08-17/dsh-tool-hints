/**
 * ZCode half contract tests — the SessionStart hook must keep emitting the
 * exact JSON shape ZCode consumes, whatever the catalog content. The hook
 * is spawned as a real child process under a stub PATH so no real tool is
 * probed; the catalog it renders is therefore deterministic.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const HOOK = join(ROOT, 'scripts', 'session-start.mjs')

/** Run the hook with a stub `node` first on PATH; every other tool is absent. */
function runHook(extraEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'hook-test-'))
  // The stub answers `node --version`; `npm`/`uv`/… resolve to nothing and
  // read as `not installed`, which the catalog omits.
  writeFileSync(join(dir, 'node.cmd'), '@echo off\r\necho v99.0.0\r\n')
  const sysRoot = process.env.SystemRoot ?? 'C:\\Windows'
  const oldPath = process.env.PATH
  process.env.PATH = `${dir};${sysRoot}\\System32;${sysRoot}`
  try {
    return spawnSync(process.execPath, [HOOK], {
      env: { ...process.env, ...extraEnv },
      encoding: 'utf8',
      timeout: 15_000,
    })
  } finally {
    process.env.PATH = oldPath
    rmSync(dir, { recursive: true, force: true })
  }
}

test('ZCode hook: prints one SessionStart JSON object carrying the catalog', () => {
  const result = runHook()
  assert.equal(result.status, 0, `hook must exit 0; stderr: ${result.stderr}`)
  const parsed = JSON.parse(result.stdout)
  assert.deepEqual(Object.keys(parsed), ['hookSpecificOutput'])
  const { hookSpecificOutput } = parsed
  assert.equal(hookSpecificOutput.hookEventName, 'SessionStart')
  assert.equal(typeof hookSpecificOutput.additionalContext, 'string')
  const text = hookSpecificOutput.additionalContext
  assert.match(text, /<system-reminder>/)
  assert.match(text, /<available_cli>/)
  assert.match(text, /- `node`: v99\.0\.0/)
  // Absent tools are not listed, and nothing ever claims `not installed`.
  assert.doesNotMatch(text, /not installed/)
  for (const absent of ['npm', 'uv', 'cargo', 'fnm', 'gh']) {
    assert.doesNotMatch(text, new RegExp(`- \`${absent}\``), `${absent} must not be listed`)
  }
})

test('ZCode hook: DSH_TOOL_HINTS_PROBE=0 prints nothing and exits 0', () => {
  const result = runHook({ DSH_TOOL_HINTS_PROBE: '0' })
  assert.equal(result.status, 0)
  assert.equal(result.stdout, '')
})
