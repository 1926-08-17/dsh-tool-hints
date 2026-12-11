/**
 * dsh-tool-hints — snapshot digest, diff, and the fixed templates.
 *
 * The message shape follows the skill-catalog pattern exactly:
 *   - `digestEntries` hashes the STRUCTURED facts (key/value pairs plus the
 *     incomplete flag), never the rendered prose — wording iterations
 *     therefore never trigger a re-send, exactly like the skill catalog's
 *     digest over entries + incomplete.
 *   - hardcoded templates (initial / replacement); only the entries block
 *     and the one-line change anchor are data.
 *   - the change anchor ("uv newly installed: 0.9.7") is rendered data:
 *     it is derived from the diff at render time and is NOT part of the
 *     digest, so anchor wording never re-sends a snapshot either.
 *   - `incomplete: true` marks a snapshot taken while at least one probe
 *     failed (`unknown`); it adds an explicit warning line and participates
 *     in the digest, so recovery from a failed probe triggers exactly one
 *     replacement message (the same trick as the official catalog's
 *     incomplete flag).
 *
 * Pure Node, zero cordis imports (shared with the ZCode half).
 *
 * @module render.js
 */

import { createHash } from 'node:crypto'

/** Value of a fact whose probe failed (timeout, non-zero exit, EACCES…). */
export const UNKNOWN = 'unknown'

/**
 * Stable digest over the structured facts. `JSON.stringify` on the plain
 * `[key, value]` arrays makes entry boundaries exact (the same trick the
 * skill catalog uses: quoting removes separator ambiguity). The incomplete
 * flag prefixes the hash so a recovery from a failed probe changes the
 * digest even when the readable entries are identical.
 *
 * @param {Array<{key: string, value: string}>} entries
 * @param {boolean} [incomplete] any probe failed in this snapshot
 * @returns {string} hex sha256
 */
export function digestEntries(entries, incomplete = false) {
  const canonical = (entries ?? [])
    .map(entry => JSON.stringify([entry.key, entry.value]))
    .join('\n')
  return createHash('sha256')
    .update(incomplete ? 'incomplete\n' : '')
    .update(canonical)
    .digest('hex')
}

/**
 * Diff two entry sets into human change descriptions.
 *
 * @param {Array<{key: string, value: string}>} before
 * @param {Array<{key: string, value: string}>} after
 * @returns {string[]} zero or more one-line change descriptions
 */
export function diffEntries(before = [], after = []) {
  const beforeMap = new Map(before.map(entry => [entry.key, entry.value]))
  const afterMap = new Map(after.map(entry => [entry.key, entry.value]))
  const changes = []
  for (const [key, value] of afterMap) {
    const old = beforeMap.get(key)
    if (old === value) continue
    changes.push(describeChange(key, old, value))
  }
  return changes
}

const NOT_INSTALLED = 'not installed'

/** One change, in the model-facing vocabulary established during design. */
function describeChange(key, old, now) {
  if (old === undefined || old === UNKNOWN) {
    // First sighting of this key is not a "change" the model can act on;
    // an unknown previous state is not a transition. Only a genuine
    // not-installed → installed crossing says "newly installed".
    if (old === undefined) return `${key}: ${now}`
    return now === NOT_INSTALLED ? `${key} is no longer readable (${now})` : `${key}: ${now}`
  }
  if (old === NOT_INSTALLED && now !== NOT_INSTALLED && now !== UNKNOWN) {
    return `${key} newly installed: ${now}`
  }
  if (now === NOT_INSTALLED && old !== NOT_INSTALLED && old !== UNKNOWN) {
    return `${key} uninstalled (was ${old})`
  }
  return `${key} updated: ${old} → ${now}`
}

/** The warning line appended to an incomplete snapshot. */
const INCOMPLETE_NOTICE =
  'Environment discovery is incomplete: at least one fact could not be probed and reads `unknown`. Do not treat `unknown` as "not installed"; the probe will be retried and a replacement snapshot follows when it recovers.'

/** Render the entries block, one line per fact, fixed order preserved. */
function renderEntries(entries) {
  return (entries ?? []).map(entry => `- ${entry.key}: ${entry.value}`).join('\n')
}

/**
 * The INITIAL template: first snapshot of a session. No "replaces"
 * declaration — there is nothing earlier to replace.
 *
 * @param {Array<{key: string, value: string}>} entries
 * @param {{incomplete?: boolean}} [options]
 * @returns {string}
 */
export function renderInitial(entries, { incomplete = false } = {}) {
  return [
    '<system-reminder>',
    'Environment snapshot of this machine, taken at session start.',
    'It stays valid until a replacement snapshot appears:',
    '',
    '<environment_snapshot>',
    renderEntries(entries),
    '</environment_snapshot>',
    '',
    ...incomplete ? [INCOMPLETE_NOTICE, ''] : [],
    'Treat these as the current facts about the tools and network on this',
    'machine; prefer them over assumptions from training data. If you need a',
    "tool's location, discover it with `which <name>` — do not guess.",
    '</system-reminder>',
  ].join('\n')
}

/**
 * The REPLACEMENT template: the environment changed mid-session. The change
 * anchor names what changed; the snapshot is still FULL — the model never
 * has to merge deltas by hand.
 *
 * @param {Array<{key: string, value: string}>} entries
 * @param {string[]} changes zero or more one-line change descriptions
 * @param {{incomplete?: boolean}} [options]
 * @returns {string}
 */
export function renderReplacement(entries, changes = [], { incomplete = false } = {}) {
  const anchor = changes.length === 0
    ? 'Environment changed.'
    : `Environment changed (${changes.join('; ')}).`
  return [
    '<system-reminder>',
    `${anchor} This snapshot replaces every earlier environment snapshot`,
    'in this session:',
    '',
    '<environment_snapshot>',
    renderEntries(entries),
    '</environment_snapshot>',
    '',
    ...incomplete ? [INCOMPLETE_NOTICE, ''] : [],
    'Treat these as the current facts about the tools and network on this',
    'machine; prefer them over assumptions from training data. If you need a',
    "tool's location, discover it with `which <name>` — do not guess.",
    '</system-reminder>',
  ].join('\n')
}
