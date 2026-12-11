/**
 * dsh-tool-hints — ZCode host half.
 *
 * ZCode plugins have no `agent/pre-step` event. The nearest hook is
 * `SessionStart`: ZCode spawns this script once per session (startup /
 * resume / clear / compact) and, if stdout is a JSON object of the shape
 * below, appends `additionalContext` to the model's context before the
 * first model step.
 *
 *   {"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"…"}}
 *
 * The text is a live environment snapshot rendered by the shared
 * probe/render modules, the same INITIAL template the DSH
 * `agent/pre-step` publication uses — one probe, one template set, two
 * hosts. A ZCode session only ever gets the INITIAL template, because
 * the hook has no per-step re-run to observe changes with (a mid-session
 * change lands on the next session start instead).
 *
 * `DSH_TOOL_HINTS_PROBE=0` skips the snapshot entirely (empty stdout, the
 * documented "success, no side effect" outcome). On any probe failure the
 * stdout also stays empty and diagnostics go to stderr — a broken probe
 * must never break session start.
 *
 * History note (v3 → v4): this hook originally prepended an editable
 * hints.md to the snapshot. The hints file and its reader were removed in
 * v4.0.0; only the environment snapshot is contributed.
 */

const EVENT = 'SessionStart'

/** Render the environment snapshot; any failure is non-fatal. */
async function collectText() {
  const { probeEnvironment } = await import('../probe.js')
  const { renderInitial } = await import('../render.js')
  const { entries } = await probeEnvironment({})
  return renderInitial(entries)
}

let text = ''
try {
  text = await collectText()
} catch (error) {
  console.error(`[tool-hints] environment snapshot skipped: ${error?.message ?? error}`)
}

if (process.env.DSH_TOOL_HINTS_PROBE === '0') text = ''

if (text) {
  process.stdout.write(
    JSON.stringify({ hookSpecificOutput: { hookEventName: EVENT, additionalContext: text } }),
  )
}
