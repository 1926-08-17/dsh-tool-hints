/**
 * index.js publication-rule tests — a fake agent drives the real
 * `agent/pre-step` listener through the four rules:
 * first publish, evicted re-publish, changed re-send, failure explicit.
 * Plain node:test; no cordis, no network: the probe seam is the
 * probeEnvironment TTL cache, pre-seeded per scenario.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { apply, name } from '../index.js'
import { probeEnvironment } from '../probe.js'
import { digestEntries, UNKNOWN } from '../render.js'

assert.equal(name, 'tool-hints')

/** Deep-clone helper: the pushed messages must be independent objects. */
const clone = value => structuredClone(value)

const ENTRIES_A = [
  { key: 'node', value: 'v24.22.2' },
  { key: 'system proxy', value: 'ON 127.0.0.1:7897' },
]
const ENTRIES_B = [
  { key: 'node', value: 'v25.0.0' },
  { key: 'system proxy', value: 'ON 127.0.0.1:7897' },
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
    return fn({ agent, signal }, async () => ({ kind: 'proceed', messages: [] }))
  }
  return { fn, run, seed, restore: () => { probeEnvironment.cache = undefined } }
}

/** One session-driven scenario per rule; the probe result can be swapped. */
test('rules: first publish, then silence, eviction re-publish, change re-send', async () => {
  const probeResult = { value: { entries: clone(ENTRIES_A), probedAt: Date.now() } }
  const { run, seed, restore } = await harness(probeResult)
  try {
    const agent = { session: new FakeSession() }

    // 1. First publish: initial template, no "replaces".
    let decision = await run(agent)
    assert.equal(decision.messages.length, 1)
    assert.match(decision.messages[0].content[0].text, /taken at session start/)
    assert.doesNotMatch(decision.messages[0].content[0].text, /replaces/)
    assert.equal(decision.messages[0].source.kind, 'tool-hints')
    agent.session.commit(decision.messages[0])

    // 2. Unchanged and visible: no new message.
    decision = await run(agent)
    assert.equal(decision.messages.length, 0)

    // 3. Evicted: digest unchanged but invisible → re-publish. The old
    //    snapshot stays in history (compaction only narrows the visible
    //    window), so the re-publish renders the replacement template with
    //    a zero-change anchor and the update flag on the source.
    agent.session.evict(0)
    decision = await run(agent)
    assert.equal(decision.messages.length, 1)
    assert.match(decision.messages[0].content[0].text, /Environment changed\. This snapshot replaces every earlier environment snapshot/)
    assert.match(decision.messages[0].content[0].text, /node: v24\.22\.2/)
    assert.equal(decision.messages[0].source.update, true)
    agent.session.commit(decision.messages[0])

    // 4. Changed: full replacement with the change anchor.
    probeResult.value = { entries: clone(ENTRIES_B), probedAt: Date.now() }
    seed()
    decision = await run(agent)
    assert.equal(decision.messages.length, 1)
    assert.match(decision.messages[0].content[0].text, /node updated: v24\.22\.2 → v25\.0\.0/)
    assert.match(decision.messages[0].content[0].text, /replaces every earlier environment snapshot/)
    assert.equal(decision.messages[0].source.update, true)
    agent.session.commit(decision.messages[0])

    // 5. Changed back: anchor derives from the LAST published entries (B),
    //    not from a stale WeakMap.
    probeResult.value = { entries: clone(ENTRIES_A), probedAt: Date.now() }
    seed()
    decision = await run(agent)
    assert.equal(decision.messages.length, 1)
    assert.match(decision.messages[0].content[0].text, /node updated: v25\.0\.0 → v24\.22\.2/)
  } finally {
    restore()
  }
})

test('rules: a failed probe is explicit and its recovery re-sends once', async () => {
  const failed = [
    { key: 'node', value: UNKNOWN },
    { key: 'system proxy', value: 'OFF' },
  ]
  const probeResult = { value: { entries: clone(failed), probedAt: Date.now() } }
  const { run, seed, restore } = await harness(probeResult)
  try {
    const agent = { session: new FakeSession() }

    // 1. First publish with a failed probe: incomplete warning rendered,
    //    flag recorded on the source.
    let decision = await run(agent)
    assert.equal(decision.messages.length, 1)
    assert.match(decision.messages[0].content[0].text, /incomplete/i)
    assert.equal(decision.messages[0].source.incomplete, true)
    const failedDigest = digestEntries(failed, true)
    agent.session.commit(decision.messages[0])

    // 2. Same failure again: unchanged digest → silence.
    decision = await run(agent)
    assert.equal(decision.messages.length, 0)

    // 3. Recovery: entries change (node readable now) AND incomplete flips
    //    off → exactly one replacement, warning gone.
    const recovered = [
      { key: 'node', value: 'v24.22.2' },
      { key: 'system proxy', value: 'OFF' },
    ]
    probeResult.value = { entries: clone(recovered), probedAt: Date.now() }
    seed()
    decision = await run(agent)
    assert.equal(decision.messages.length, 1)
    assert.doesNotMatch(decision.messages[0].content[0].text, /incomplete/i)
    assert.equal(decision.messages[0].source.incomplete, undefined)
    assert.notEqual(digestEntries(recovered, false), failedDigest)
    agent.session.commit(decision.messages[0])

    // 4. Stable again: silence.
    decision = await run(agent)
    assert.equal(decision.messages.length, 0)
  } finally {
    restore()
  }
})

test('rules: an older visible snapshot with the same digest suppresses re-publish', async () => {
  const probeResult = { value: { entries: clone(ENTRIES_A), probedAt: Date.now() } }
  const { run, restore } = await harness(probeResult)
  try {
    const agent = { session: new FakeSession() }

    // Publish, evict, re-publish: history now holds two identical
    // snapshots (seq 0 hidden, seq 1 visible).
    let decision = await run(agent)
    assert.equal(decision.messages.length, 1)
    agent.session.commit(decision.messages[0])
    agent.session.evict(0)
    decision = await run(agent)
    assert.equal(decision.messages.length, 1)
    agent.session.commit(decision.messages[0])

    // Simulate the window sliding back (or the hidden state clearing):
    // BOTH snapshots are visible again, newest at seq 1.
    agent.session.hidden.clear()

    // Evict ONLY the newest (seq 1): the older identical snapshot (seq 0)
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

test('rules: an unreadable historical snapshot record is ignored, not thrown', async () => {
  const probeResult = { value: { entries: clone(ENTRIES_A), probedAt: Date.now() } }
  const { run, restore } = await harness(probeResult)
  try {
    // A resume seed whose tool-hints record lost its entries: treated as
    // "not this plugin's snapshot" — the listener publishes fresh instead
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
    assert.match(decision.messages[0].content[0].text, /taken at session start/)
  } finally {
    restore()
  }
})
