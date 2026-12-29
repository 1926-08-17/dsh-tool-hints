/**
 * index.js publication-rule tests — a fake agent drives the real
 * `agent/pre-step` listener through the rules: first publish, silence,
 * eviction re-publish, changed re-send, failure explicit, empty-catalog
 * skip, and legacy (v4 snapshot) history. Plain node:test; no cordis, no
 * network: the probe seam is the probeEnvironment TTL cache, pre-seeded per
 * scenario with RAW probe facts (the catalog shaping happens downstream).
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { apply, name } from '../index.js'
import { probeEnvironment } from '../probe.js'
import { digestEntries } from '../render.js'

assert.equal(name, 'tool-hints')

/** Deep-clone helper: the pushed messages must be independent objects. */
const clone = value => structuredClone(value)

const PROBE_A = [
  { key: 'node', value: 'v24.22.2' },
  { key: 'uv', value: 'not installed' },
  { key: 'system proxy', value: 'ON 127.0.0.1:7897' },
]
const PROBE_B = [
  { key: 'node', value: 'v25.0.0' },
  { key: 'uv', value: 'not installed' },
  { key: 'system proxy', value: 'ON 127.0.0.1:7897' },
]
const CATALOG_A = [
  { name: 'node', description: 'v24.22.2' },
  { name: 'system proxy', description: 'ON 127.0.0.1:7897' },
]

/**
 * Fake session: an event log plus a visible-node window. `eventAt` mimics
 * the real Session (contiguous array, seq === length); `surface.nodes` is
 * the model-visible window — dropping the snapshot's seq from it simulates
 * compaction evicting the message.
 */
class FakeSession {
  constructor() {
    this.log = []
    this.hidden = new Set()
  }

  get seq() { return this.log.length }

  get surface() {
    return { nodes: this.log.filter(event => !this.hidden.has(event.seq)).map(event => event.seq) }
  }

  eventAt(seq) { return this.log[seq] }

  /** Append one event the way the agent loop commits an injected message. */
  commit(message) {
    this.log.push({ type: 'user/message', seq: this.seq, data: clone(message) })
  }

  /** Hide the event at `seq` from the model-visible surface (compaction). */
  evict(seq) { this.hidden.add(seq) }
}

/** Build the plugin's listener harness: one apply() ctx, per-agent sessions. */
async function harness(probeResult) {
  const listenerCall = new Promise(resolve => {
    const ctx = {
      logger: { info() {}, warn() {} },
      on(event, fn) { resolve({ event, fn }) },
    }
    apply(ctx, { probeTtlMs: 60_000 }).then(() => {}, () => {})
  })
  const { event, fn } = await listenerCall
  assert.equal(event, 'agent/pre-step')

  // The probe seam: index.js calls probeEnvironment({ttlMs}), which serves
  // probeEnvironment.cache first. Pre-seed the cache per scenario; every
  // swap changes the "probed" entries.
  const seed = () => {
    probeEnvironment.cache = { data: probeResult.value, expiresAt: Date.now() + 60_000 }
  }
  seed()

  /** Run the listener for one step of one agent. */
  const run = agent => {
    const signal = new AbortController().signal
    return fn({ agent, signal }, async () => ({ kind: 'enter', messages: [] }))
  }
  return { fn, run, seed, restore: () => { probeEnvironment.cache = undefined } }
}

/** The durable shape every published message must carry. */
function assertCatalogMessage(message, entries, { update = false, incomplete = false } = {}) {
  assert.equal(message.role, 'user')
  assert.equal(typeof message.id, 'string')
  assert.equal(message.source.kind, 'tool-hints')
  assert.equal(message.source.form, 'catalog', 'the durable form is catalog')
  assert.deepEqual(message.source.entries, entries)
  assert.equal(message.source.update, update ? true : undefined)
  assert.equal(message.source.incomplete, incomplete ? true : undefined)
}

test('rules: first publish, then silence, eviction re-publish, change re-send', async () => {
  const probeResult = { value: { entries: clone(PROBE_A), probedAt: Date.now() } }
  const { run, seed, restore } = await harness(probeResult)
  try {
    const agent = { session: new FakeSession() }

    // 1. First publish: initial template, catalog form, only confirmed
    //    tools (uv is `not installed` and must not appear anywhere).
    let decision = await run(agent)
    assert.equal(decision.messages.length, 1)
    const text = decision.messages[0].content[0].text
    assert.match(text, /CLI tools are available on this machine/)
    assert.match(text, /<available_cli>/)
    assert.doesNotMatch(text, /replaces/)
    assert.doesNotMatch(text, /not installed/)
    assert.doesNotMatch(text, /\buv\b/)
    assertCatalogMessage(decision.messages[0], CATALOG_A)
    agent.session.commit(decision.messages[0])

    // 2. Unchanged and visible: no new message.
    decision = await run(agent)
    assert.equal(decision.messages.length, 0)

    // 3. Evicted: digest unchanged but invisible → re-publish. The old
    //    catalog stays in history (compaction only narrows the visible
    //    window), so the re-publish renders the replacement template with
    //    a zero-change anchor and the update flag on the source.
    agent.session.evict(0)
    decision = await run(agent)
    assert.equal(decision.messages.length, 1)
    assert.match(decision.messages[0].content[0].text, /The available CLI catalog changed\. This complete catalog replaces every earlier CLI list in this\nsession:/)
    assert.match(decision.messages[0].content[0].text, /- `node`: v24\.22\.2/)
    assertCatalogMessage(decision.messages[0], CATALOG_A, { update: true })
    agent.session.commit(decision.messages[0])

    // 4. Changed: full replacement with the change anchor.
    probeResult.value = { entries: clone(PROBE_B), probedAt: Date.now() }
    seed()
    decision = await run(agent)
    assert.equal(decision.messages.length, 1)
    assert.match(decision.messages[0].content[0].text, /node updated: v24\.22\.2 → v25\.0\.0/)
    assert.match(decision.messages[0].content[0].text, /replaces every earlier CLI list/)
    assertCatalogMessage(decision.messages[0], [
      { name: 'node', description: 'v25.0.0' },
      { name: 'system proxy', description: 'ON 127.0.0.1:7897' },
    ], { update: true })
    agent.session.commit(decision.messages[0])

    // 5. Changed back: anchor derives from the LAST published entries (B),
    //    not from a stale WeakMap.
    probeResult.value = { entries: clone(PROBE_A), probedAt: Date.now() }
    seed()
    decision = await run(agent)
    assert.equal(decision.messages.length, 1)
    assert.match(decision.messages[0].content[0].text, /node updated: v25\.0\.0 → v24\.22\.2/)
  } finally {
    restore()
  }
})

test('rules: a failed probe drops the tool, is explicit, and its recovery re-sends once', async () => {
  const failed = [
    { key: 'node', value: 'unknown' },
    { key: 'system proxy', value: 'OFF' },
  ]
  const probeResult = { value: { entries: clone(failed), probedAt: Date.now() } }
  const { run, seed, restore } = await harness(probeResult)
  try {
    const agent = { session: new FakeSession() }

    // 1. First publish with a failed probe: the tool is NOT listed, the
    //    incomplete warning is rendered without naming it, and the flag is
    //    recorded on the source.
    let decision = await run(agent)
    assert.equal(decision.messages.length, 1)
    const text = decision.messages[0].content[0].text
    assert.match(text, /CLI discovery is incomplete/)
    assert.doesNotMatch(text, /- `node`/, 'a failed probe must not be listed as available')
    assert.doesNotMatch(text, /\bunknown\b/)
    assertCatalogMessage(decision.messages[0], [{ name: 'system proxy', description: 'OFF' }], { incomplete: true })
    const failedDigest = digestEntries([{ name: 'system proxy', description: 'OFF' }], true)
    agent.session.commit(decision.messages[0])

    // 2. Same failure again: unchanged digest → silence.
    decision = await run(agent)
    assert.equal(decision.messages.length, 0)

    // 3. Recovery: node readable now AND incomplete flips off → exactly
    //    one replacement, warning gone, anchor worded as a recovered read
    //    rather than a new install.
    const recovered = [
      { key: 'node', value: 'v24.22.2' },
      { key: 'system proxy', value: 'OFF' },
    ]
    probeResult.value = { entries: clone(recovered), probedAt: Date.now() }
    seed()
    decision = await run(agent)
    assert.equal(decision.messages.length, 1)
    const recoveryText = decision.messages[0].content[0].text
    assert.doesNotMatch(recoveryText, /incomplete/i)
    assert.match(recoveryText, /node now listed: v24\.22\.2/)
    assert.doesNotMatch(recoveryText, /newly installed/)
    assert.equal(decision.messages[0].source.incomplete, undefined)
    assert.notEqual(digestEntries(decision.messages[0].source.entries, false), failedDigest)
    agent.session.commit(decision.messages[0])

    // 4. The probe fails again mid-session: the tool drops out and the
    //    anchor must not claim it was uninstalled.
    probeResult.value = { entries: clone(failed), probedAt: Date.now() }
    seed()
    decision = await run(agent)
    assert.equal(decision.messages.length, 1)
    assert.match(decision.messages[0].content[0].text, /node not confirmed \(was v24\.22\.2\)/)
    assert.doesNotMatch(decision.messages[0].content[0].text, /uninstalled/)
    assertCatalogMessage(decision.messages[0], [{ name: 'system proxy', description: 'OFF' }], { update: true, incomplete: true })

    // 5. Stable again: silence.
    agent.session.commit(decision.messages[0])
    decision = await run(agent)
    assert.equal(decision.messages.length, 0)
  } finally {
    restore()
  }
})

test('rules: a genuine uninstall between complete catalogs is reported as such', async () => {
  const before = [
    { key: 'gh', value: '2.104.0' },
    { key: 'system proxy', value: 'OFF' },
  ]
  const after = [
    { key: 'gh', value: 'not installed' },
    { key: 'system proxy', value: 'OFF' },
  ]
  const probeResult = { value: { entries: clone(before), probedAt: Date.now() } }
  const { run, seed, restore } = await harness(probeResult)
  try {
    const agent = { session: new FakeSession() }
    let decision = await run(agent)
    agent.session.commit(decision.messages[0])
    probeResult.value = { entries: clone(after), probedAt: Date.now() }
    seed()
    decision = await run(agent)
    assert.equal(decision.messages.length, 1)
    assert.match(decision.messages[0].content[0].text, /gh uninstalled \(was 2\.104\.0\)/)
    assert.deepEqual(decision.messages[0].source.entries, [{ name: 'system proxy', description: 'OFF' }])
    assert.equal(decision.messages[0].source.incomplete, undefined)
  } finally {
    restore()
  }
})

test('rules: an empty, complete first catalog is not published; an empty replacement is', async () => {
  const nothing = [
    { key: 'node', value: 'not installed' },
    { key: 'system proxy', value: 'not installed' },
  ]
  const probeResult = { value: { entries: clone(nothing), probedAt: Date.now() } }
  const { run, seed, restore } = await harness(probeResult)
  try {
    const agent = { session: new FakeSession() }
    // Nothing confirmed, nothing failed: silence.
    let decision = await run(agent)
    assert.equal(decision.messages.length, 0)

    // Publish a real catalog, then lose every tool: the empty replacement
    // IS published — it retires every earlier name.
    probeResult.value = { entries: clone(PROBE_A), probedAt: Date.now() }
    seed()
    decision = await run(agent)
    assert.equal(decision.messages.length, 1)
    agent.session.commit(decision.messages[0])
    probeResult.value = { entries: clone(nothing), probedAt: Date.now() }
    seed()
    decision = await run(agent)
    assert.equal(decision.messages.length, 1)
    assert.deepEqual(decision.messages[0].source.entries, [])
    assert.equal(decision.messages[0].source.update, true)
    assert.match(decision.messages[0].content[0].text, /The available CLI catalog changed \(node uninstalled \(was v24\.22\.2\); system proxy uninstalled \(was ON 127\.0\.0\.1:7897\)\)\./)
  } finally {
    restore()
  }
})

test('rules: an older visible catalog with the same digest suppresses re-publish', async () => {
  const probeResult = { value: { entries: clone(PROBE_A), probedAt: Date.now() } }
  const { run, restore } = await harness(probeResult)
  try {
    const agent = { session: new FakeSession() }

    // Publish, evict, re-publish: history now holds two identical
    // catalogs (seq 0 hidden, seq 1 visible).
    let decision = await run(agent)
    assert.equal(decision.messages.length, 1)
    agent.session.commit(decision.messages[0])
    agent.session.evict(0)
    decision = await run(agent)
    assert.equal(decision.messages.length, 1)
    agent.session.commit(decision.messages[0])

    // Simulate the window sliding back (or the hidden state clearing):
    // BOTH catalogs are visible again, newest at seq 1.
    agent.session.hidden.clear()

    // Evict ONLY the newest (seq 1): the older identical catalog (seq 0)
    // is still visible with the same digest — the official rule is
    // silence, no re-publish.
    agent.session.evict(1)
    decision = await run(agent)
    assert.equal(decision.messages.length, 0)

    // Evict the older one too: nothing visible now — re-publish.
    agent.session.evict(0)
    decision = await run(agent)
    assert.equal(decision.messages.length, 1)
  } finally {
    restore()
  }
})

test('rules: an unreadable historical record is ignored, not thrown', async () => {
  const probeResult = { value: { entries: clone(PROBE_A), probedAt: Date.now() } }
  const { run, restore } = await harness(probeResult)
  try {
    // A resume seed whose tool-hints record lost its entries: treated as
    // "not this plugin's catalog" — the listener publishes fresh instead
    // of failing the step.
    const session = new FakeSession()
    session.log.push({
      type: 'user/message',
      seq: 0,
      data: { role: 'user', id: 'seed', content: [{ type: 'text', text: 'x' }], source: { kind: 'tool-hints' } },
    })
    const agent = { session }
    const decision = await run(agent)
    assert.equal(decision.messages.length, 1)
    assert.match(decision.messages[0].content[0].text, /CLI tools are available on this machine/)
    assert.equal(decision.messages[0].source.update, undefined, 'a legacy record is not a previous catalog')
  } finally {
    restore()
  }
})

test('rules: a legacy v4 snapshot in history is not this plugin\'s catalog; a fresh initial one follows', async () => {
  const probeResult = { value: { entries: clone(PROBE_A), probedAt: Date.now() } }
  const { run, restore } = await harness(probeResult)
  try {
    // v4.1.0 wrote `{ form: 'snapshot', entries: [{ key, value }] }`. The
    // catalog reader must not read it, must not throw, and must not treat
    // it as a published catalog — the session gets ONE initial catalog.
    const session = new FakeSession()
    session.log.push({
      type: 'user/message',
      seq: 0,
      data: {
        role: 'user',
        id: 'legacy',
        content: [{ type: 'text', text: 'Environment snapshot…' }],
        source: { kind: 'tool-hints', form: 'snapshot', entries: [{ key: 'node', value: 'v24.22.2' }] },
      },
    })
    const agent = { session }
    const decision = await run(agent)
    assert.equal(decision.messages.length, 1)
    const message = decision.messages[0]
    assert.match(message.content[0].text, /CLI tools are available on this machine/)
    assert.doesNotMatch(message.content[0].text, /replaces/)
    assertCatalogMessage(message, CATALOG_A)
  } finally {
    restore()
  }
})
