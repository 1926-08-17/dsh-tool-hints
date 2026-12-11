/**
 * dsh-tool-hints — DSH host half.
 *
 * Injects ONE global system-prompt context that reminds the model how to use
 * the tools installed on this machine (uv/uvx for Python, gh for GitHub, and
 * whatever else the user writes down). The contribution is a
 * `systemPrompt.context` (order 130 by default — after the official context
 * orders 110/115/120), so it rides on every model step in every session
 * without touching per-agent inbox or tool policy.
 *
 * THE TEXT LIVES IN A MARKDOWN FILE, NOT IN THIS MODULE. `hints.md` ships
 * beside this file and is re-read on every assembly, so editing it changes
 * what the model sees on the NEXT step — no restart, no reinstall. That is the
 * whole point of this plugin: the directive is user-editable prose, and the
 * code here only decides where to read it from and how to survive a bad file.
 *
 * The same package is also a ZCode plugin (`.zcode-plugin/plugin.json`). ZCode
 * has no `systemPrompt` service, so its half is a SessionStart hook,
 * `scripts/session-start.mjs`, that imports `resolveHintsPath` and
 * `createHintReader` from here: one hints.md, one parsing and failure policy,
 * two hosts. Nothing below may import cordis — this module must stay loadable
 * by plain `node`.
 *
 * Failure policy: a missing, unreadable, or oversized file must NEVER break
 * prompt assembly. The context returns '' instead (empty context contributions
 * are dropped at assembly, the same trick dsh-gitbash-shell uses for its
 * dialect switch) and the reason is logged once per path.
 *
 * @module index.js
 */

import { readFileSync, statSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { probeEnvironment } from './probe.js'
import { digestEntries, diffEntries, renderInitial, renderReplacement } from './render.js'

export const name = 'tool-hints'

/** systemPrompt is the only service we touch; declare it so a profile
 *  without it stays inactive instead of throwing. */
export const inject = ['systemPrompt']

/** Directory of this module, i.e. the installed package root. */
const PKG_DIR = dirname(fileURLToPath(import.meta.url))

/** Hard cap so a runaway file cannot bloat every prompt. */
const MAX_BYTES = 64 * 1024

const DEFAULT_ORDER = 130
const TRUNCATED_MARK = '\n\n… (truncated: dsh-tool-hints hint file exceeds 64 KiB)'

/**
 * Resolve which file to read.
 *
 * Precedence:
 *  1. row config `hintsPath` (absolute, or relative to the package root)
 *  2. `DSH_TOOL_HINTS_FILE` environment variable
 *  3. `<package>/hints.md`
 *
 * Row config only exists on the DSH side; the ZCode hook passes `undefined`
 * and therefore shares overrides 2 and 3 (its "package" is the installed
 * plugin directory, i.e. ZCODE_PLUGIN_ROOT).
 *
 * @param {unknown} config
 * @returns {string} absolute path
 */
export function resolveHintsPath(config) {
  const fromConfig = config && typeof config === 'object' ? config.hintsPath : undefined
  if (typeof fromConfig === 'string' && fromConfig.trim() !== '') {
    const value = fromConfig.trim()
    return isAbsolute(value) ? value : resolve(PKG_DIR, value)
  }
  const fromEnv = process.env.DSH_TOOL_HINTS_FILE
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') {
    const value = fromEnv.trim()
    return isAbsolute(value) ? value : resolve(process.cwd(), value)
  }
  return join(PKG_DIR, 'hints.md')
}

/**
 * Read the hint file, caching by (mtime, size).
 *
 * The stat cost is one syscall per model step on a file of a few KB, which is
 * far cheaper than re-reading and re-decoding it. When a read fails after a
 * previous success we keep serving the last good text: a transient lock (an
 * editor mid-save on Windows) should not silently drop the directive.
 *
 * @param {string} path
 * @param {{ warn: (message: string) => void }} logger
 */
export function createHintReader(path, logger) {
  /** @type {{ key: string, text: string } | null} */
  let cached = null
  /** @type {string | null} */
  let reportedFailure = null

  const reportOnce = (reason) => {
    if (reportedFailure === reason) return
    reportedFailure = reason
    logger.warn(`[tool-hints] cannot read hints from ${path}: ${reason}`)
  }

  return function read() {
    let key
    try {
      const stat = statSync(path)
      key = `${stat.mtimeMs}:${stat.size}`
    } catch (error) {
      reportOnce(error && error.message ? error.message : String(error))
      return cached ? cached.text : ''
    }

    if (cached && cached.key === key) return cached.text

    let text
    try {
      text = readFileSync(path, 'utf8')
    } catch (error) {
      reportOnce(error && error.message ? error.message : String(error))
      return cached ? cached.text : ''
    }

    // Strip a UTF-8 BOM: it would otherwise render as a stray glyph at the
    // very start of the prompt section.
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)

    // Normalize line endings: the file reaches us through whatever checkout
    // the host did (DSH profile install, ZCode marketplace clone), and a
    // CRLF checkout on Windows must not leak \r into the prompt.
    text = text.replace(/\r\n?/g, '\n')

    if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) {
      text = text.slice(0, MAX_BYTES) + TRUNCATED_MARK
    }

    const trimmed = text.trim()
    cached = { key, text: trimmed }
    reportedFailure = null
    return trimmed
  }
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ hintsPath?: string, order?: number, probeTtlMs?: number, probe?: boolean }} [config]
 */
export async function apply(ctx, config) {
  const logger = ctx.logger ?? console
  const tag = '[tool-hints]'

  const hintsPath = resolveHintsPath(config)
  const configuredOrder = config && typeof config === 'object' ? Number(config.order) : NaN
  const order = Number.isFinite(configuredOrder) ? configuredOrder : DEFAULT_ORDER

  const read = createHintReader(hintsPath, logger)

  // ctx.inject waits for systemPrompt to be available before running the
  // callback, and the callback's own effect is torn down with the plugin.
  ctx.inject(['systemPrompt'], (pctx) => {
    try {
      pctx.effect(
        () =>
          pctx.systemPrompt.context({
            name: 'tool-hints:hints',
            order,
            // Called on every assembly, which is what makes editing the file
            // take effect on the next model step.
            text: () => {
              try {
                return read()
              } catch {
                return ''
              }
            },
          }),
        'dsh-tool-hints: global tool usage hints',
      )
      logger.info?.(`${tag} hints active (systemPrompt.context, order ${order}) <- ${hintsPath}`)
    } catch (error) {
      logger.warn?.(`${tag} context registration failed: ${error?.message ?? error}`)
    }
  })

  // ---- Environment snapshot (v3.0) ------------------------------------
  // A second, independent contribution: a durable user-message snapshot of
  // the machine's tool versions and system proxy, published through
  // `agent/pre-step` and committed to the session log (fork/resume/replay
  // correct, unlike a volatile system-prompt context). The shape follows
  // the skill-catalog pattern: digest over structured facts decides
  // whether to send; the message is a FULL snapshot with a one-line change
  // anchor; templates are fixed prose so wording iterations never resend.
  const probeEnabled = config?.probe !== false
  const probeTtlMs = Number.isFinite(Number(config?.probeTtlMs)) ? Number(config.probeTtlMs) : undefined

  if (probeEnabled) {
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

      ctx.on('agent/pre-step', listener, 'dsh-tool-hints: environment snapshot')
      logger.info?.(`${tag} environment snapshot active (agent/pre-step, ttl ${probeTtlMs ?? '10min'})`)
    } catch (error) {
      logger.warn?.(`${tag} snapshot registration failed: ${error?.message ?? error}`)
    }
  }
}
