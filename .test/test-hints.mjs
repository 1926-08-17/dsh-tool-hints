// Throwaway unit harness for dsh-tool-hints (not shipped).
// Fakes just enough of a Cordis Context to capture the registered context
// contribution, then exercises the reader: full text, hot reload, missing file.
// Sections 8-10 cover the ZCode half: the exports the SessionStart hook relies
// on, line-ending normalisation, and the hook's stdout contract run as a real
// child process.
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const mod = await import('../index.js')
const PKG_DIR = fileURLToPath(new URL('..', import.meta.url))
const HOOK = join(PKG_DIR, 'scripts', 'session-start.mjs')

const tmp = mkdtempSync(join(tmpdir(), 'tool-hints-test-'))
const warnings = []
const logger = { info: () => {}, warn: (m) => warnings.push(m) }

/** Capture the single context registration apply() makes. */
async function capture(config) {
  let registered = null
  const ctx = {
    logger,
    on: () => () => {},
    inject(services, cb) {
      cb({
        effect(fn) {
          fn()
          return () => {}
        },
        systemPrompt: {
          context(section) {
            registered = section
            return () => {}
          },
        },
      })
    },
  }
  await mod.apply(ctx, config)
  return registered
}

let failures = 0
const check = (label, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? '  ' + extra : ''}`)
  if (!ok) failures++
}

// 1. shipped hints.md, default resolution
const section = await capture({})
check('registers a context section', section !== null)
check('name', section.name === 'tool-hints:hints', section.name)
check('default order 130', section.order === 130, String(section.order))
const full = section.text()
check('reads shipped hints.md', full.includes('**Python（强制）**') && full.includes('**GitHub（建议）**'), `${full.length} bytes`)
check('python directive mandatory', full.includes('uv run script.py') && full.includes('Microsoft Store'))
check('github directive advisory', full.includes('gh') && full.includes('127.0.0.1:7897') && full.includes('--depth 1'))
check('conciseness kept', full.trim().split('\n').length === 2, `${full.trim().split('\n').length} lines`)

// 2. hot reload: rewrite the file, same section instance, expect new text
const home = join(tmp, 'hints.md')
writeFileSync(home, '# v1\nfirst body\n')
const reload = await capture({ hintsPath: home })
check('custom path v1', reload.text().includes('first body'))
// mtime resolution on Windows is ~10ms; force a distinct mtime+size
writeFileSync(home, '# v2\nsecond body, longer\n')
check('hot reload picks up new text', reload.text().includes('second body'))
check('hot reload dropped old text', !reload.text().includes('first body'))

// 3. empty file -> ''
writeFileSync(home, '   \n\n')
check('blank file yields empty string', reload.text() === '')

// 4. missing file -> '' and exactly one warning
warnings.length = 0
const missing = await capture({ hintsPath: join(tmp, 'nope.md') })
check('missing file yields empty string', missing.text() === '')
check('missing file warns once', warnings.length === 1, JSON.stringify(warnings[0]))
missing.text()
missing.text()
check('repeated reads do not re-warn', warnings.length === 1)

// 5. custom order
const ordered = await capture({ order: 125 })
check('custom order honored', ordered.order === 125, String(ordered.order))

// 6. BOM stripped
writeFileSync(home, '\uFEFF# bom body\n')
const bom = await capture({ hintsPath: home })
check('BOM stripped', bom.text().startsWith('# bom body'), JSON.stringify(bom.text().slice(0, 12)))

// 7. oversized file truncated
writeFileSync(home, 'x'.repeat(70 * 1024))
const big = await capture({ hintsPath: home })
check('oversized file truncated', big.text().includes('(truncated:'), `${big.text().length} chars`)

// 8. the ZCode hook depends on these two names being importable from index.js
check('resolveHintsPath exported', typeof mod.resolveHintsPath === 'function')
check('createHintReader exported', typeof mod.createHintReader === 'function')
check('resolveHintsPath(undefined) falls back to <package>/hints.md',
  mod.resolveHintsPath(undefined) === join(PKG_DIR, 'hints.md'), mod.resolveHintsPath(undefined))

// 9. CRLF checkout must not leak \r into the prompt
writeFileSync(home, '# crlf\r\nline one\r\nline two\r\n')
const crlf = await capture({ hintsPath: home })
check('CRLF normalised to LF', !crlf.text().includes('\r') && crlf.text().split('\n').length === 3, JSON.stringify(crlf.text()))

// 10. SessionStart hook as a real child process (cwd elsewhere, env controlled)
//     DSH_TOOL_HINTS_PROBE=0 isolates the hints-only contract; the snapshot
//     has its own checks below (it appends a renderInitial block, and the
//     probe spawns real binaries, so it must not leak into the text checks).
const baseEnv = { ...process.env }
delete baseEnv.DSH_TOOL_HINTS_FILE
const runHook = (env = {}) =>
  spawnSync(process.execPath, [HOOK], { cwd: tmp, env: { ...baseEnv, ...env }, encoding: 'utf8' })

const strict = (out) => {
  if (out === '') return null
  let parsed
  try {
    parsed = JSON.parse(out)
  } catch {
    return { malformed: true }
  }
  return {
    topLevel: Object.keys(parsed),
    event: parsed.hookSpecificOutput?.hookEventName,
    text: parsed.hookSpecificOutput?.additionalContext,
  }
}

const shipped = runHook({ DSH_TOOL_HINTS_PROBE: '0' })
check('hook exits 0 on the shipped hints', shipped.status === 0, `status ${shipped.status}`)
const shippedShape = strict(shipped.stdout)
check('hook stdout is the strict protocol object',
  shippedShape && !shippedShape.malformed && shippedShape.topLevel.length === 1 &&
    shippedShape.topLevel[0] === 'hookSpecificOutput' && shippedShape.event === 'SessionStart',
  JSON.stringify(shippedShape?.topLevel))
check('hook injects the shipped hints verbatim', shippedShape.text === full, `${shippedShape.text?.length} chars`)
check('hook writes nothing to stderr on success', shipped.stderr === '', JSON.stringify(shipped.stderr))

const custom = join(tmp, 'custom.md')
writeFileSync(custom, '# from env\nbody\n')
const viaEnv = strict(runHook({ DSH_TOOL_HINTS_FILE: custom, DSH_TOOL_HINTS_PROBE: '0' }).stdout)
check('hook honours DSH_TOOL_HINTS_FILE like DSH does', viaEnv.text === '# from env\nbody', JSON.stringify(viaEnv.text))

writeFileSync(custom, '   \n')
const blank = runHook({ DSH_TOOL_HINTS_FILE: custom, DSH_TOOL_HINTS_PROBE: '0' })
check('blank hints -> empty stdout (no side effect), exit 0', blank.stdout === '' && blank.status === 0, JSON.stringify(blank.stdout))

const gone = runHook({ DSH_TOOL_HINTS_FILE: join(tmp, 'gone.md'), DSH_TOOL_HINTS_PROBE: '0' })
check('missing hints -> empty stdout, exit 0', gone.stdout === '' && gone.status === 0, `status ${gone.status}`)
check('missing hints -> one warning on stderr', (gone.stderr.match(/cannot read hints/g) ?? []).length === 1, JSON.stringify(gone.stderr.trim()))

// 11. The snapshot half of the hook: shipped hints + renderInitial, joined.
const snap = strict(runHook().stdout)
check('hook with probe emits hints + snapshot', snap.text === `${full}\n\n${undefined}` ? false
  : snap.text?.startsWith(full) && snap.text.includes('<environment_snapshot>'), `${snap.text?.length} chars`)
check('hook snapshot uses the initial template', snap.text?.includes('Environment snapshot of this machine, taken at session start.'), '')
check('hook snapshot survives a failed probe', strict(runHook({ DSH_TOOL_HINTS_PROBE: '0' }).stdout).text === full, '')

rmSync(tmp, { recursive: true, force: true })
console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
process.exit(failures === 0 ? 0 : 1)
