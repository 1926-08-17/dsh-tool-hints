/**
 * dsh-tool-hints — DSH host half.
 *
 * Publishes ONE durable user-message snapshot of the machine's tool versions
 * and system proxy state through `agent/pre-step`, committed to the session
 * log (fork/resume/replay correct, unlike a volatile system-prompt context).
 *
 * Publication rules mirror the official skill-catalog plugin
 * (`@deepseek-ai/dsh-tool-skill`, the reference implementation this plugin
 * is aligned with):
 *
 *   1. first publish        — the initial template;
 *   2. evicted re-publish   — digest unchanged but the last snapshot left
 *                              the model-visible surface (compaction,
 *                              truncation): re-publish the same facts with
 *                              the replacement template, so the model never
 *                              loses sight of the environment;
 *   3. changed re-send      — a fact (or the incomplete flag) changed:
 *                              publish a FULL replacement snapshot with a
 *                              one-line change anchor;
 *   4. failure explicit     — any probe that resolved `unknown` marks the
 *                              snapshot `incomplete: true`, renders an
 *                              explicit warning, and participates in the
 *                              digest, so recovery publishes exactly one
 *                              further replacement.
 *
 * A digest over the structured facts (never the rendered prose) decides
 * whether to send; templates are fixed prose so wording iterations never
 * resend. The session history — not a WeakMap — is the single source of
 * "what was already published": the structured entries ride on the message
 * `source`, so resume and fork inherit them for free.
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

const UNKNOWN = 'unknown'

/** The `source` recorded on every published snapshot message. */
function snapshotSource(entries, incomplete, update) {
  return {
    kind: 'tool-hints',
    form: 'snapshot',
    ...update ? { update: true } : {},
    entries: entries.map(entry => ({ key: entry.key, value: entry.value })),
    ...incomplete ? { incomplete: true } : {},
  }
}

/**
 * Entries of one durable snapshot's `source`, or undefined when the record
 * is not a usable snapshot.
 *
 * `agent.session` may contain a resumed, forked, or externally written seed,
 * and seed validation only guarantees a source object with a non-empty
 * `kind`; no per-kind field is checked there. An unreadable record is
 * therefore treated as "not this plugin's snapshot" — the same posture the
 * official skill-catalog's `readCatalogEntries` takes — rather than
 * throwing inside the step listener, which would fail every subsequent
 * turn of that session.
 *
 * @param {unknown} source
 * @returns {{key: string, value: string}[] | undefined}
 */
function readSnapshotEntries(source) {
  const entries = source?.entries
  if (!Array.isArray(entries)) return undefined
  const readable = []
  for (const entry of entries) {
    if (typeof entry !== 'object' || entry === null) return undefined
    if (typeof entry.key !== 'string' || entry.key === '') return undefined
    if (typeof entry.value !== 'string') return undefined
    readable.push({ key: entry.key, value: entry.value })
  }
  return readable
}

/**
 * Walk the session history backward for published snapshots.
 *
 * Mirrors the official `catalogHistory`: the scan keeps going past a
 * snapshot that left the model-visible surface, so `visibleDigest` is the
 * digest of the most recent STILL-VISIBLE snapshot — if an older one with
 * the same digest is visible, no re-publish is needed even after the
 * newest was evicted. The most recent snapshot (visible or not) also
 * supplies the diff baseline for the change anchor.
 *
 * @returns {{
 *   published: boolean,
 *   entries?: {key: string, value: string}[],
 *   incomplete?: boolean,
 *   visibleDigest?: string,
 * }} `published` is true when any snapshot was found; `visibleDigest` is
 * set only when some published snapshot is still on the model-visible
 * surface.
 */
function snapshotHistory(agent) {
  const session = agent?.session
  if (!session || typeof session.eventAt !== 'function') return { published: false }
  const visible = new Set(Array.isArray(session.surface?.nodes) ? session.surface.nodes : [])
  const history = { published: false }
  for (let index = session.seq - 1; index >= 0; index -= 1) {
    // A hole below the current length cannot happen on the contiguous log
    // contract; treat one defensively as the end of history rather than
    // throwing inside a step listener (the official catalogHistory throws,
    // but a step listener must never fail the step).
    const event = session.eventAt(index)
    if (event === undefined) break
    if (event.type !== 'user/message') continue
    const source = event.data?.source
    if (source?.kind !== 'tool-hints') continue
    const entries = readSnapshotEntries(source)
    if (entries === undefined) continue
    const incomplete = source.incomplete === true
    if (!history.published) {
      history.published = true
      history.entries = entries
      history.incomplete = incomplete
    }
    if (visible.has(event.seq)) {
      history.visibleDigest = digestEntries(entries, incomplete)
      return history
    }
  }
  return history
}

/** The snapshot message already injected into this step's batch, if any. */
function injectedSnapshot(messages) {
  for (const message of messages) {
    const source = message?.source
    if (source?.kind !== 'tool-hints') continue
    const entries = readSnapshotEntries(source)
    if (entries !== undefined) {
      return { message, entries, incomplete: source.incomplete === true }
    }
  }
  return undefined
}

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
      signal.throwIfAborted()

      // A probe that could not read a fact settles it as `unknown`; the
      // snapshot then says so explicitly instead of silently implying the
      // facts are trustworthy. The flag rides the digest, so a later
      // recovery re-sends exactly once (failure explicit, recovery visible).
      const incomplete = data.entries.some(entry => entry.value === UNKNOWN)
      const digest = digestEntries(data.entries, incomplete)

      const history = snapshotHistory(agent)
      const existing = injectedSnapshot(decision.messages)
      // The visible snapshot already carries these facts: silence — and
      // drop any stale in-batch duplicate left by an earlier listener,
      // exactly like the official catalog listener does.
      if (history.visibleDigest === digest) {
        return existing === undefined
          ? decision
          : {
              ...decision,
              messages: decision.messages.filter(message => message !== existing.message),
            }
      }
      // An identical snapshot already injected into this step's batch
      // (by an earlier listener or a replayed decision): keep it, drop ours.
      if (existing !== undefined && digestEntries(existing.entries, existing.incomplete) === digest) {
        return decision
      }

      const text = history.published
        // The change anchor is data derived at render time, never part of
        // the digest: `previous` is the last *published* entries, read off
        // the session history, so fork/resume inherit the diff baseline.
        ? renderReplacement(data.entries, diffEntries(history.entries ?? [], data.entries), { incomplete })
        : renderInitial(data.entries, { incomplete })
      // NEVER push a bare { role, content } object. A user/message event
      // must carry a stable `id` and a `source` with a non-empty `kind`:
      // the append path accepts a bare message, but session resume runs
      // assertMessageEventShape() on every seeded event and rejects the
      // WHOLE log ("lacks an identified message" / "invalid source"),
      // bricking the session. A randomUUID id + producer kind makes the
      // event replay-safe and lets UI consumers identify the producer.
      const snapshot = {
        role: 'user',
        id: randomUUID(),
        content: [{ type: 'text', text }],
        source: snapshotSource(data.entries, incomplete, history.published),
      }
      if (existing === undefined) {
        decision.messages.push(snapshot)
        return decision
      }
      return {
        ...decision,
        messages: decision.messages.map(message => message === existing.message ? snapshot : message),
      }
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
