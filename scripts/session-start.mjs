/**
 * dsh-tool-hints — ZCode host half.
 *
 * ZCode plugins have no `systemPrompt` service to register a context on. The
 * nearest hook is `SessionStart`: ZCode spawns this script once per session
 * (startup / resume / clear / compact) and, if stdout is a JSON object of the
 * shape below, appends `additionalContext` to the model's context before the
 * first model step.
 *
 *   {"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"…"}}
 *
 * The text is what `hints.md` holds (read through the very same
 * `resolveHintsPath` / `createHintReader` the DSH half uses) followed by a
 * live environment snapshot rendered by the shared probe/render modules, so
 * the two hosts cannot drift apart in what they read or how they treat a bad
 * file. The snapshot half mirrors the DSH `agent/pre-step` publication:
 * same probes, same templates, same full-replacement semantics — except a
 * ZCode session only ever gets the INITIAL template, because the hook has
 * no per-step re-run to observe changes with (a mid-session change lands
 * on the next session start instead).
 *
 * `DSH_TOOL_HINTS_PROBE=0` skips the snapshot; `DSH_TOOL_HINTS_PROBE_TTL_MS`
 * overrides the probe cache lifetime. On any probe failure the hints text
 * still ships alone — a broken probe must never cost the hints.
 *
 * What differs from DSH is only the granularity, by construction of the hook
 * model: DSH re-reads the file on every model step, ZCode once per session.
 * Edits to hints.md therefore land on the next session here, not the next
 * step. The file itself is the *installed* copy (this script lives beside
 * it), the same "installed package" default DSH uses; `DSH_TOOL_HINTS_FILE`
 * overrides both.
 *
 * Failure policy, same as DSH: a bad hint file must never break session
 * start. Diagnostics go to stderr; stdout carries the protocol object and
 * nothing else. If there is no text to contribute, stdout stays empty (the
 * documented "success, no side effect" outcome) and the exit code is 0.
 */

const EVENT = 'SessionStart'

/** Collect hints text and the environment snapshot; every failure is
 *  non-fatal and only narrows what the session gets. */
async function collectText() {
  const parts = []

  try {
    const { createHintReader, resolveHintsPath } = await import('../index.js')
    const hints = createHintReader(resolveHintsPath(undefined), console)()
    if (hints) parts.push(hints)
  } catch (error) {
    console.error(`[tool-hints] hints read skipped: ${error?.message ?? error}`)
  }

  if (process.env.DSH_TOOL_HINTS_PROBE !== '0') {
    try {
      const { probeEnvironment } = await import('../probe.js')
      const { renderInitial } = await import('../render.js')
      const ttlMs = Number(process.env.DSH_TOOL_HINTS_PROBE_TTL_MS)
      const { entries } = await probeEnvironment({
        ttlMs: Number.isFinite(ttlMs) ? ttlMs : undefined,
      })
      parts.push(renderInitial(entries))
    } catch (error) {
      console.error(`[tool-hints] environment snapshot skipped: ${error?.message ?? error}`)
    }
  }

  return parts.join('\n\n')
}

const text = await collectText()

if (text) {
  process.stdout.write(
    JSON.stringify({ hookSpecificOutput: { hookEventName: EVENT, additionalContext: text } }),
  )
}
