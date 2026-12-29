/**
 * dsh-tool-hints — DSH host half.
 *
 * Publishes ONE durable user-message CATALOG of the CLI tools available on
 * this machine through `agent/pre-step`, committed to the session log
 * (fork/resume/replay correct, unlike a volatile system-prompt context).
 * Only tools whose version was actually read are listed; a tool that is
 * absent or could not be probed is simply not an entry.
 *
 * Publication rules mirror the official skill-catalog plugin
 * (`@deepseek-ai/dsh-tool-skill`, the reference implementation this plugin
 * is aligned with):
 *
 *   1. first publish        — the initial template (an empty, complete
 *                              first catalog is not published at all);
 *   2. evicted re-publish   — digest unchanged but the last catalog left
 *                              the model-visible surface (compaction,
 *                              truncation): re-publish the same entries with
 *                              the replacement template, so the model never
 *                              loses sight of the available tools;
 *   3. changed re-send      — an entry (or the incomplete flag) changed:
 *                              publish a FULL replacement catalog with a
 *                              one-line change anchor;
 *   4. failure explicit     — any probe that resolved `unknown` drops that
 *                              tool from the catalog, marks it
 *                              `incomplete: true`, renders an explicit
 *                              warning, and participates in the digest, so
 *                              recovery publishes exactly one further
 *                              replacement.
 *
 * A digest over the structured entries (never the rendered prose) decides
 * whether to send; templates are fixed prose so wording iterations never
 * resend. The session history — not a WeakMap — is the single source of
 * "what was already published": the structured entries ride on the message
 * `source`, so resume and fork inherit them for free.
 *
 * The durable shape is the official `catalog` form: `{ kind, form:
 * 'catalog', update?, entries: [{ name, description }], incomplete? }` —
 * exactly what the DSH chat UI's catalog body reads. Catalogs published by
 * v4 (`form: 'snapshot'`, `entries: [{ key, value }]`) are unreadable to
 * this reader and therefore treated as "not this plugin's catalog": a
 * resumed legacy session gets one fresh initial catalog.
 *
 * The same package is also a ZCode plugin (`.zcode-plugin/plugin.json`).
 * ZCode has no `agent/pre-step` event, so its half is a SessionStart hook,
 * `scripts/session-start.mjs`, that renders the same INITIAL template through
 * the shared probe/render modules: one probe, one template set, two hosts.
 * Nothing below may import cordis — this module must stay loadable by plain
 * `node`.
 *
 * History note (v3 → v4 → v5): the plugin originally injected an editable
 * hints.md into the global system prompt (removed in v4.0.0), then
 * published an environment *snapshot* that listed every probed fact
 * including `not installed` (v4). v5.0.0 publishes an available-CLI
 * *catalog* that lists only confirmed tools.
 *
 * @module index.js
 */

import { randomUUID } from 'node:crypto'

import { probeEnvironment } from './probe.js'
import { digestEntries, diffEntries, renderInitial, renderReplacement, toCatalog } from './render.js'

export const name = 'tool-hints'

/** The `source` recorded on every published catalog message. */
function catalogSource(entries, incomplete, update) {
  return {
    kind: 'tool-hints',
    form: 'catalog',
    ...update ? { update: true } : {},
    entries: entries.map(entry => ({ name: entry.name, description: entry.description })),
    ...incomplete ? { incomplete: true } : {},
  }
}

/**
 * Entries of one durable catalog's `source`, or undefined when the record
 * is not a usable catalog.
 *
 * `agent.session` may contain a resumed, forked, or externally written seed,
 * and seed validation only guarantees a source object with a non-empty
 * `kind`; no per-kind field is checked there. An unreadable record —
 * including a v4 snapshot (`entries: [{ key, value }]`) — is therefore
 * treated as "not this plugin's catalog", the same posture the official
 * skill-catalog's `readCatalogEntries` takes, rather than throwing inside
 * the step listener, which would fail every subsequent turn of that session.
 *
 * @param {unknown} source
 * @returns {{name: string, description: string}[] | undefined}
 */
function readCatalogEntries(source) {
  const entries = source?.entries
  if (!Array.isArray(entries)) return undefined
  const readable = []
  for (const entry of entries) {
    if (typeof entry !== 'object' || entry === null) return undefined
    if (typeof entry.name !== 'string' || entry.name === '') return undefined
    if (typeof entry.description !== 'string') return undefined
    readable.push({ name: entry.name, description: entry.description })
  }
  return readable
}

/**
 * Walk the session history backward for published catalogs.
 *
 * Mirrors the official `catalogHistory`: the scan keeps going past a
 * catalog that left the model-visible surface, so `visibleDigest` is the
 * digest of the most recent STILL-VISIBLE catalog — if an older one with
 * the same digest is visible, no re-publish is needed even after the
 * newest was evicted. The most recent catalog (visible or not) also
 * supplies the diff baseline for the change anchor.
 *
 * @returns {{
 *   published: boolean,
 *   entries?: {name: string, description: string}[],
 *   incomplete?: boolean,
 *   visibleDigest?: string,
 * }} `published` is true when any catalog was found; `visibleDigest` is
 * set only when some published catalog is still on the model-visible
 * surface.
 */
function catalogHistory(agent) {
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
    const entries = readCatalogEntries(source)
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

/** The catalog message already injected into this step's batch, if any. */
function injectedCatalog(messages) {
  for (const message of messages) {
    const source = message?.source
    if (source?.kind !== 'tool-hints') continue
    const entries = readCatalogEntries(source)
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

  // ---- Available-CLI catalog ---------------------------------------------
  const probeEnabled = config?.probe !== false
  const probeTtlMs = Number.isFinite(Number(config?.probeTtlMs)) ? Number(config.probeTtlMs) : undefined

  if (!probeEnabled) {
    logger.info?.(`${tag} probe disabled by config; no catalog will be published`)
    return
  }

  try {
    // NOTE: registered on ctx directly, NOT behind ctx.inject(['agent']).
    // No cordis service named 'agent' exists (the real ones are 'agents'
    // and 'agentLoop'); a ctx.inject(['agent'], …) fiber stays PENDING
    // forever and the listener below never registers — which is exactly
    // why v3.0.0 never published anything. 'agent/pre-step' is an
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

      // Only confirmed tools become entries. A probe that could not read a
      // fact drops that tool and flags the catalog `incomplete`, so the
      // catalog says explicitly that it may be short instead of silently
      // implying the list is complete. The flag rides the digest, so a
      // later recovery re-sends exactly once (failure explicit, recovery
      // visible).
      const { entries, incomplete } = toCatalog(data.entries)
      const digest = digestEntries(entries, incomplete)

      const history = catalogHistory(agent)
      const existing = injectedCatalog(decision.messages)
      // The visible catalog already carries these entries: silence — and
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
      // An identical catalog already injected into this step's batch
      // (by an earlier listener or a replayed decision): keep it, drop ours.
      if (existing !== undefined && digestEntries(existing.entries, existing.incomplete) === digest) {
        return decision
      }
      // Nothing confirmed and nothing failed: an empty first catalog says
      // nothing the model can act on, so it is not published (the official
      // rule). An empty REPLACEMENT is published — it retires every
      // earlier name.
      if (!history.published && entries.length === 0 && !incomplete) {
        return existing === undefined
          ? decision
          : {
              ...decision,
              messages: decision.messages.filter(message => message !== existing.message),
            }
      }

      const text = history.published
        // The change anchor is data derived at render time, never part of
        // the digest: `before` is the last *published* entries, read off
        // the session history, so fork/resume inherit the diff baseline.
        ? renderReplacement(entries, diffEntries(history.entries ?? [], entries, {
            beforeIncomplete: history.incomplete === true,
            afterIncomplete: incomplete,
          }), { incomplete })
        : renderInitial(entries, { incomplete })
      // NEVER push a bare { role, content } object. A user/message event
      // must carry a stable `id` and a `source` with a non-empty `kind`:
      // the append path accepts a bare message, but session resume runs
      // assertMessageEventShape() on every seeded event and rejects the
      // WHOLE log ("lacks an identified message" / "invalid source"),
      // bricking the session. A randomUUID id + producer kind makes the
      // event replay-safe and lets UI consumers identify the producer.
      const catalog = {
        role: 'user',
        id: randomUUID(),
        content: [{ type: 'text', text }],
        source: catalogSource(entries, incomplete, history.published),
      }
      if (existing === undefined) {
        decision.messages.push(catalog)
        return decision
      }
      return {
        ...decision,
        messages: decision.messages.map(message => message === existing.message ? catalog : message),
      }
    }

    // Two arguments only: cordis `on(name, listener, options?)` takes listener
    // options in third position (`boolean | { prepend?, global? }`), not a
    // label. A string there is not an object, so it becomes
    // `{ prepend: <string> }` — truthy, which silently moves this listener to
    // the FRONT of the waterfall.
    ctx.on('agent/pre-step', listener)
    logger.info?.(`${tag} available-CLI catalog active (agent/pre-step, ttl ${probeTtlMs ?? '10min'})`)
  } catch (error) {
    logger.warn?.(`${tag} catalog registration failed: ${error?.message ?? error}`)
  }
}
