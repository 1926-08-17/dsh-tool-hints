/**
 * dsh-tool-hints — catalog shaping, digest, diff, and the fixed templates.
 *
 * The plugin publishes an "available CLI" CATALOG, not a snapshot: only the
 * tools whose version was actually read are listed. A tool that is absent
 * from PATH (`not installed`) or whose probe failed (`unknown`) is simply
 * not an entry — the catalog never lists a tool it could not confirm.
 * A failed probe is still made explicit through the `incomplete` flag.
 *
 * The system proxy is the one non-CLI entry. It rides in the same durable
 * catalog (so digest, eviction and diff treat it like any other entry), but
 * the model-facing text gives it its own `<system_proxy>` tag:
 * `<available_cli>` lists CLI tools only.
 *
 * The message shape follows the official skill-catalog pattern exactly
 * (`@deepseek-ai/dsh-tool-skill`, the reference implementation this plugin
 * is aligned with):
 *   - `toCatalog` turns the raw probe facts into `{ name, description }`
 *     entries — the shape the DSH chat UI's `catalogEntries()` reads.
 *   - `digestEntries` hashes the STRUCTURED entries plus the incomplete
 *     flag, never the rendered prose — wording iterations therefore never
 *     trigger a re-send, exactly like the skill catalog's digest.
 *   - hardcoded templates (initial / replacement); only the entries block
 *     and the one-line change anchor are data.
 *   - the change anchor is rendered data derived from the diff at render
 *     time and is NOT part of the digest.
 *   - `incomplete: true` marks a catalog taken while at least one probe
 *     failed; it adds an explicit warning (naming no tool) and participates
 *     in the digest, so recovery publishes exactly one further replacement.
 *
 * Pure Node, zero cordis imports (shared with the ZCode half).
 *
 * @module render.js
 */

import { createHash } from 'node:crypto'

/** Value of a fact whose binary is not on PATH. */
export const NOT_INSTALLED = 'not installed'

/** Value of a fact whose probe failed (timeout, non-zero exit, EACCES…). */
export const UNKNOWN = 'unknown'

/**
 * Shape the raw probe facts into the published catalog.
 *
 * Only confirmed facts become entries: `not installed` and `unknown` are
 * dropped, so the catalog is exactly "the CLI tools this machine was seen to
 * have". The system proxy entry rides along as an ordinary entry whenever its
 * registry read succeeded. `incomplete` records that something was dropped
 * because it could not be read (never because it was absent).
 *
 * @param {Array<{key: string, value: string}>} probeEntries raw probe facts
 * @returns {{ entries: Array<{name: string, description: string}>, incomplete: boolean }}
 */
export function toCatalog(probeEntries) {
  const entries = []
  let incomplete = false
  for (const entry of probeEntries ?? []) {
    if (entry.value === UNKNOWN) incomplete = true
    if (entry.value === NOT_INSTALLED || entry.value === UNKNOWN) continue
    entries.push({ name: entry.key, description: entry.value })
  }
  return { entries, incomplete }
}

/**
 * Stable digest over the structured entries. `JSON.stringify` on the plain
 * `[name, description]` arrays makes entry boundaries exact (the same trick
 * the skill catalog uses: quoting removes separator ambiguity). The incomplete
 * flag prefixes the hash so a recovery from a failed probe changes the digest
 * even when the readable entries are identical.
 *
 * @param {Array<{name: string, description: string}>} entries
 * @param {boolean} [incomplete] any probe failed in this catalog
 * @returns {string} hex sha256
 */
export function digestEntries(entries, incomplete = false) {
  const canonical = (entries ?? [])
    .map(entry => JSON.stringify([entry.name, entry.description]))
    .join('\n')
  return createHash('sha256')
    .update(incomplete ? 'incomplete\n' : '')
    .update(canonical)
    .digest('hex')
}

/**
 * Diff two catalogs into human change descriptions.
 *
 * A name that appears or disappears while either side is `incomplete` is
 * worded as a readability change, not an install/uninstall: a dropped entry
 * may be a failed probe, and an added one may be a recovered probe. Only a
 * complete-to-complete transition claims the tool was installed or removed.
 *
 * @param {Array<{name: string, description: string}>} before
 * @param {Array<{name: string, description: string}>} after
 * @param {{ beforeIncomplete?: boolean, afterIncomplete?: boolean }} [options]
 * @returns {string[]} zero or more one-line change descriptions
 */
export function diffEntries(before = [], after = [], { beforeIncomplete = false, afterIncomplete = false } = {}) {
  const beforeMap = new Map(before.map(entry => [entry.name, entry.description]))
  const afterMap = new Map(after.map(entry => [entry.name, entry.description]))
  const changes = []
  for (const [name, now] of afterMap) {
    const old = beforeMap.get(name)
    if (old === now) continue
    if (old === undefined) {
      changes.push(beforeIncomplete ? `${name} now listed: ${now}` : `${name} newly installed: ${now}`)
      continue
    }
    changes.push(`${name} updated: ${old} → ${now}`)
  }
  for (const [name, old] of beforeMap) {
    if (afterMap.has(name)) continue
    changes.push(afterIncomplete ? `${name} not confirmed (was ${old})` : `${name} uninstalled (was ${old})`)
  }
  return changes
}

/** The warning line appended to an incomplete catalog. It names no tool. */
const INCOMPLETE_NOTICE =
  'CLI discovery is incomplete: at least one probed tool could not be read and is therefore not listed. Do not conclude it is missing; the probe will be retried and a replacement catalog follows when it recovers.'

/**
 * The one catalog entry that is not a CLI tool: the OS system proxy. It is
 * an ordinary durable entry (digest, eviction and diff treat it like any
 * other), but the model-facing text gives it its own tag so
 * `<available_cli>` lists only CLI tools.
 */
export const PROXY_ENTRY = 'system proxy'

/** The `<available_cli>` block, or an explicit "none detected" line. */
function renderCli(entries) {
  const lines = (entries ?? [])
    .filter(entry => entry.name !== PROXY_ENTRY)
    .map(entry => `- \`${entry.name}\`: ${entry.description}`)
  if (lines.length === 0) return ['No probed CLI tool was detected on this machine.']
  return ['<available_cli>', ...lines, '</available_cli>']
}

/** The `<system_proxy>` block; nothing when the proxy could not be read. */
function renderProxy(entries) {
  const proxy = (entries ?? []).find(entry => entry.name === PROXY_ENTRY)
  if (proxy === undefined) return []
  return [
    '<system_proxy>',
    `System proxy (Windows Internet Settings): ${proxy.description}`,
    '"ON <server>" routes outbound requests through that server; "OFF" connects directly.',
    '</system_proxy>',
  ]
}

/** The body shared by both templates: CLI block, then proxy, then warning. */
function renderBody(entries, incomplete) {
  const parts = [renderCli(entries), renderProxy(entries), incomplete ? [INCOMPLETE_NOTICE] : []]
  return parts
    .filter(part => part.length > 0)
    .flatMap((part, index) => index === 0 ? part : ['', ...part])
}

/** The framing and guidance shared by both templates. */
const TAIL = [
  'Anything not listed was not detected on PATH (or could not be probed): do',
  'not assume it exists. If you need a tool\'s location, discover it with',
  '`which <name>` — do not guess.',
]

/**
 * The INITIAL template: first catalog of a session. No "replaces"
 * declaration — there is nothing earlier to replace.
 *
 * @param {Array<{name: string, description: string}>} entries
 * @param {{incomplete?: boolean}} [options]
 * @returns {string}
 */
export function renderInitial(entries, { incomplete = false } = {}) {
  return [
    '<system-reminder>',
    'The following CLI tools are available on this machine. Versions were probed',
    'at session start; this list stays valid until a replacement catalog appears:',
    '',
    ...renderBody(entries, incomplete),
    '',
    ...TAIL,
    '</system-reminder>',
  ].join('\n')
}

/**
 * The REPLACEMENT template: the catalog changed mid-session. The change
 * anchor names what changed; the catalog is still FULL — the model never
 * has to merge deltas by hand.
 *
 * @param {Array<{name: string, description: string}>} entries
 * @param {string[]} changes zero or more one-line change descriptions
 * @param {{incomplete?: boolean}} [options]
 * @returns {string}
 */
export function renderReplacement(entries, changes = [], { incomplete = false } = {}) {
  const anchor = changes.length === 0
    ? 'The available CLI catalog changed.'
    : `The available CLI catalog changed (${changes.join('; ')}).`
  return [
    '<system-reminder>',
    `${anchor} This complete catalog replaces every earlier CLI list in this`,
    'session:',
    '',
    ...renderBody(entries, incomplete),
    '',
    ...TAIL,
    '</system-reminder>',
  ].join('\n')
}
