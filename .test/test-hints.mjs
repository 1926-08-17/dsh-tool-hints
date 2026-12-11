// Throwaway unit harness for dsh-tool-hints (not shipped).
// Exercises the DSH half (apply with a faked Cordis Context) and the ZCode
// half (the SessionStart hook run as a real child process).
import { mkdtempSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const mod = await import('../index.js')
const PKG_DIR = fileURLToPath(new URL('..', import.meta.url))
const HOOK = join(PKG_DIR, 'scripts', 'session-start.mjs')

const tmp = mkdtempSync(join(tmpdir(), 'tool-hints-test-'))

let failures = 0
const check = (label, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? '  ' + extra : ''}`)
  if (!ok) failures++
}

// 1. apply() registers the agent/pre-step listener and nothing else.
{
  const registered = []
  const logs = []
  const ctx = {
    logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
    on: (...args) => {
      registered.push({ event: args[0], listener: args[1], options: args[2] })
      return () => {}
    },
  }
  await mod.apply(ctx, {})
  check('apply registers one listener', registered.length === 1, JSON.stringify(registered.map(r => r.event)))
  check('listener on agent/pre-step', registered[0]?.event === 'agent/pre-step')
  // cordis `on(name, listener, options?)`: a third argument is listener
  // options (`boolean | { prepend?, global? }`), NOT a label — a string there
  // is coerced to `{ prepend: <string> }` and silently prepends the listener.
  check('listener registered without options', registered[0]?.options === undefined, String(registered[0]?.options))
  check('apply logs activation', logs.some((m) => String(m).includes('environment snapshot active')), JSON.stringify(logs))
}

// 1b. The listener, driven with the payload dsh-agent-loop really dispatches:
// { messages, turn, step, signal, modelSelection } fused with `agent` by the
// agent-scoped dispatcher, plus the waterfall's `next`.
{
  let listener
  const ctx = {
    logger: { info: () => {}, warn: () => {} },
    on: (event, fn) => { listener = fn; return () => {} },
  }
  await mod.apply(ctx, {})
  const signal = new AbortController().signal
  // Minimal fake of the session contract snapshotHistory() reads (v4.1.0):
  // a contiguous event log, a current length, and the visible-window seq set.
  // `commit` plays the host: a pushed tool-hints message is appended as a
  // user/message event whose seq lands in surface.nodes (still visible).
  const makeAgent = () => {
    const session = {
      seq: 0,
      events: [],
      eventAt(index) { return this.events[index] },
      surface: { nodes: [] },
    }
    return { session }
  }
  const commit = (agent, decision) => {
    for (const message of decision.messages ?? []) {
      if (message.source?.kind !== 'tool-hints') continue
      const seq = agent.session.seq++
      agent.session.events.push({ type: 'user/message', seq, data: { source: message.source } })
      agent.session.surface.nodes.push(seq)
    }
  }
  const step = (agent, n) => listener({ agent, messages: [], signal, turn: 1, step: n, modelSelection: {} }, async () => ({ kind: 'enter', messages: [] }))
  const stepAndCommit = async (agent, n) => {
    const decision = await step(agent, n)
    if (decision.kind !== 'reject') commit(agent, decision)
    return decision
  }
  const agent = makeAgent()
  const first = await stepAndCommit(agent, 1)
  const pushed = first.messages.filter((message) => message.source?.kind === 'tool-hints')
  check('first step publishes one snapshot', first.kind === 'enter' && pushed.length === 1, `${pushed.length} snapshot(s)`)
  // Resume safety (dsh-session assertMessageEventShape): non-empty string id,
  // role user, non-empty source.kind, array content.
  check('snapshot message is resume-safe', typeof pushed[0]?.id === 'string' && pushed[0].id !== '' && pushed[0].role === 'user' && Array.isArray(pushed[0].content), JSON.stringify(Object.keys(pushed[0] ?? {})))
  check('snapshot text is the initial template', pushed[0]?.content?.[0]?.text?.includes('Environment snapshot of this machine, taken at session start.') ?? false)
  const same = await stepAndCommit(agent, 2)
  check('unchanged facts do not re-publish', same.messages.length === 0, `${same.messages.length} message(s)`)
  const other = await stepAndCommit(makeAgent(), 1)
  check('digest is tracked per agent', other.messages.length === 1, `${other.messages.length} message(s)`)
  const rejected = await listener({ agent, messages: [], signal, turn: 1, step: 3, modelSelection: {} }, async () => ({ kind: 'reject' }))
  check('a rejected step passes through untouched', rejected.kind === 'reject' && rejected.messages === undefined, JSON.stringify(rejected))
}

// 2. probe: false disables registration entirely.
{
  const registered = []
  const ctx = {
    logger: { info: () => {}, warn: () => {} },
    on: (event, listener, tag) => {
      registered.push({ event, tag })
      return () => {}
    },
  }
  await mod.apply(ctx, { probe: false })
  check('probe:false registers nothing', registered.length === 0)
}

// 3. SessionStart hook as a real child process (cwd elsewhere, env controlled)
const baseEnv = { ...process.env }
delete baseEnv.DSH_TOOL_HINTS_PROBE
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

// 4. Hook emits the snapshot in the strict protocol shape.
const snap = strict(runHook().stdout)
check('hook stdout is the strict protocol object',
  snap && !snap.malformed && snap.topLevel.length === 1 &&
    snap.topLevel[0] === 'hookSpecificOutput' && snap.event === 'SessionStart',
  JSON.stringify(snap?.topLevel))
check('hook emits the initial snapshot template', snap.text?.includes('Environment snapshot of this machine, taken at session start.'), `${snap.text?.length} chars`)
check('hook snapshot names the facts', snap.text?.includes('<environment_snapshot>'), '')
check('hook writes nothing to stderr on success', runHook().stderr === '', '')

// 5. DSH_TOOL_HINTS_PROBE=0 -> empty stdout, exit 0 (documented no-op).
const off = runHook({ DSH_TOOL_HINTS_PROBE: '0' })
check('probe disabled -> empty stdout, exit 0', off.stdout === '' && off.status === 0, JSON.stringify(off.stdout))

// 6. A broken probe must never break session start.
const broken = runHook({ PATH: '' })
check('broken probe -> exit 0', broken.status === 0, `status ${broken.status}`)
check('broken probe -> empty or valid stdout', strict(broken.stdout) === null || strict(broken.stdout)?.event === 'SessionStart', JSON.stringify(broken.stdout.slice(0, 60)))

rmSync(tmp, { recursive: true, force: true })
console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
process.exit(failures === 0 ? 0 : 1)
