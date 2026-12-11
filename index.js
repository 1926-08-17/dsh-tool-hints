/**
 * dsh-tool-hints — DSH host half.
 *
 * Publishes ONE durable user-message snapshot of the machine's tool versions
 * and system proxy state through `agent/pre-step`, committed to the session
 * log (fork/resume/replay correct, unlike a volatile system-prompt context).
 * The shape follows the skill-catalog pattern: a digest over structured facts
 * decides whether to send; the message is a FULL snapshot with a one-line
 * change anchor; templates are fixed prose so wording iterations never resend.
 *
 * The same package is also a ZCode plugin (`.zcode-plugin/plugin.json`).
 * ZCode has no `agent/pre-step` event, so its half is a SessionStart hook,
 * `scripts/session-start.mjs`, that renders the same INITIAL snapshot through
 * the shared probe/render modules: one probe, one template set, two hosts.
 * Nothing below may import cordis — this module must stay loadable by plain
 * `node`.
 *
 * History note (v3 → v4): the plugin originally also injected an editable
 * hints.md into the global system prompt via `systemPrompt.context`. That
 * feature was removed in v4.0.0 — the hints file, its reader, and the
 * system-prompt registration are gone; only the environment snapshot remains.
 *
 * @module index.js
 */

import { randomUUID } from 'node:crypto'

import { probeEnvironment } from './probe.js'
import { digestEntries, diffEntries, renderInitial, renderReplacement } from './render.js'

export const name = 'tool-hints'

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ probeTtlMs?: number, probe?: boolean }} [config]
 */
export async function apply(ctx, config) {
  const logger = ctx.logger ?? console
  const tag = '[tool-hints]'

  // ---- Environment snapshot ---------------------------------------------
  const probeEnabled = config?.probe !== false
  const probeTtlMs = Number.isFinite(Number(config?.probeTtlMs)) ? Number(config.probeTtlMs) : undefined

  if (!probeEnabled) {
    logger.info?.(`${tag} probe disabled by config; no snapshot will be published`)
    return
  }

  try {
    // NOTE: registered on ctx directly, NOT behind ctx.inject(['agent']).
    // No cordis service named 'agent' exists (the real ones are 'agents'
    // and 'agentLoop'); a ctx.inject(['agent'], …) fiber stays PENDING
    // forever and the listener below never registers — which is exactly
    // why v3.0.0 never published a snapshot. 'agent/pre-step' is an
    // agent-scoped event: the scope filter delivers it per agent, so a
    // top-level registration serves every agent without a service dep.
    /** Last digest this plugin published per agent. */
    const lastPublished = new WeakMap()
    /** Previous per-agent entries, for the change anchor diff. */
    const previousEntries = new WeakMap()
    const listener = async ({ agent, signal }, next) => {
      const decision = await next()
      if (decision.kind === 'reject') return decision
      signal.throwIfAborted()

      let data
      try {
        data = await probeEnvironment({ ttlMs: probeTtlMs })
      } catch (error) {
        // A failed probe must never break the step.
        logger.warn?.(`${tag} environment probe failed: ${error?.message ?? error}`)
        return decision
      }

      const digest = digestEntries(data.entries)
      const previousDigest = lastPublished.get(agent)
      if (previousDigest === digest) return decision
      lastPublished.set(agent, digest)

      // The change anchor is data derived at render time, never part
      // of the digest: `previous` lives on the last *sent* entries.
      const previous = previousEntries.get(agent)
      previousEntries.set(agent, data.entries)

      const text = previous === undefined
        ? renderInitial(data.entries)
        : renderReplacement(data.entries, diffEntries(previous, data.entries))

      // NEVER push a bare { role, content } object. A user/message event
      // must carry a stable `id` and a `source` with a non-empty `kind`:
      // the append path accepts a bare message, but session resume runs
      // assertMessageEventShape() on every seeded event and rejects the
      // WHOLE log ("lacks an identified message" / "invalid source"),
      // bricking the session. A randomUUID id + producer kind makes the
      // event replay-safe and lets UI consumers identify the producer.
      decision.messages.push({
        role: 'user',
        id: randomUUID(),
        content: [{ type: 'text', text }],
        source: { kind: 'tool-hints' },
      })
      return decision
    }

    // Two arguments only: cordis `on(name, listener, options?)` takes listener
    // options in third position (`boolean | { prepend?, global? }`), not a
    // label. A string there is not an object, so it becomes
    // `{ prepend: <string> }` — truthy, which silently moves this listener to
    // the FRONT of the waterfall.
    ctx.on('agent/pre-step', listener)
    logger.info?.(`${tag} environment snapshot active (agent/pre-step, ttl ${probeTtlMs ?? '10min'})`)
  } catch (error) {
    logger.warn?.(`${tag} snapshot registration failed: ${error?.message ?? error}`)
  }
}
