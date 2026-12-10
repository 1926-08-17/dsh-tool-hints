/**
 * dsh-tool-hints — snapshot digest, diff, and the two fixed templates.
 *
 * The message shape follows the skill-catalog pattern exactly:
 *   - `digestEntries` hashes the STRUCTURED facts (key/value pairs), never
 *     the rendered prose — wording iterations therefore never trigger a
 *     re-send, exactly like the skill catalog's digest over entries.
 *   - two hardcoded templates (initial / replacement); only the entries
 *     block and the one-line change anchor are data.
 *   - the change anchor ("uv newly installed: 0.9.7") is rendered data:
 *     it is derived from the diff at render time and is NOT part of the
 *     digest, so anchor wording never re-sends a snapshot either.
 *
 * Pure Node, zero cordis imports (shared with the ZCode half).
 *
 * @module render.js
 */

import { createHash } from 'node:crypto'

/**
 * Stable digest over the structured facts. `JSON.stringify` on the plain
 * `[key, value]` arrays makes entry boundaries exact (the same trick the
 * skill catalog uses: quoting removes separator ambiguity).
 *
 * @param {Array<{key: string, value: string}>} entries
 * @returns {string} hex sha256
 */
export function digestEntries(entries) {
  const canonical = (entries ?? [])
    .map(entry => JSON.stringify([entry.key, entry.value]))
    .join('\n')
  return createHash('sha256').update(canonical).digest('hex')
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
const UNKNOWN = 'unknown'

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

/** Render the entries block, one line per fact, fixed order preserved. */
function renderEntries(entries) {
  return (entries ?? []).map(entry => `- ${entry.key}: ${entry.value}`).join('\n')
}

/**
 * The INITIAL template: first snapshot of a session. No "replaces"
 * declaration — there is nothing earlier to replace.
 *
 * @param {Array<{key: string, value: string}>} entries
 * @returns {string}
 */
export function renderInitial(entries) {
  return [
    '<system-reminder>',
    'Environment snapshot of this machine, taken at session start.',
    'It stays valid until a replacement snapshot appears:',
    '',
    '<environment_snapshot>',
    renderEntries(entries),
    '</environment_snapshot>',
    '',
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
 * @returns {string}
 */
export function renderReplacement(entries, changes = []) {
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
    'Treat these as the current facts about the tools and network on this',
    'machine; prefer them over assumptions from training data. If you need a',
    "tool's location, discover it with `which <name>` — do not guess.",
    '</system-reminder>',
  ].join('\n')
}
