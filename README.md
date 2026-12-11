# dsh-tool-hints

Publishes **one durable environment snapshot** of this machine to the model: the versions of the tools on `PATH` (`node`, `npm`, `uv`, `cargo`, `fnm`, `gh`) and the system proxy state. The snapshot rides as a `user` message committed to the session log — it survives fork/resume/replay, unlike a volatile system-prompt context.

**One package, two hosts:**

| | DSH | ZCode |
|---|---|---|
| Entry point | `index.js` (`apply`, registered by `cordis.patch.yml`) | `.zcode-plugin/plugin.json` + `hooks/hooks.json` |
| How it injects | `agent/pre-step` event → durable `user/message` pushed into the step decision | `SessionStart` hook — `scripts/session-start.mjs` prints `additionalContext` |
| When the snapshot publishes | first step of every agent, then only when a fact changes | every session start (startup / resume / clear / compact), initial template only |
| Config knob | row config `probe: false` / `probeTtlMs` in `cordis.patch.yml` | env `DSH_TOOL_HINTS_PROBE=0` |

Both halves share `probe.js` (the probes) and `render.js` (digest, diff, templates). `index.js` never imports cordis — it must stay loadable by plain `node`.

## What the snapshot contains

- **Tool versions**: `node`, `npm`, `uv`, `cargo`, `fnm`, `gh` — each `<name> --version`, parsed to the bare version (`uv 0.9.21 (0dc9556ad 2025-12-30)` → `0.9.21`).
- **System proxy** (Windows): the `ProxyEnable`/`ProxyServer` values under `HKCU\...\Internet Settings` — `ON 127.0.0.1:7897` / `OFF` / `unknown`. This is where the Windows system proxy actually lives; environment variables are NOT consulted.

Each fact reads as a version string, or `not installed` (command missing), or `unknown` (probe failed or timed out — 5 s per probe). Seven probes run in parallel, so the whole probe settles within about 5 s even when a tool hangs. On DSH the result is cached for 10 minutes (`probeTtlMs` row config); the ZCode hook is a one-shot process and probes on every session start, under a 10 s hook budget (`timeoutMs` in `hooks/hooks.json`).

## How it publishes

A digest over the structured facts (never over rendered prose) decides whether to send. The first step of an agent gets the initial template; a later step only gets a message when a fact actually changed, and that message is a full replacement snapshot with a one-line change anchor (`uv updated: 0.9.21 → 0.9.22`). Wording edits to the templates never trigger a resend.

The publication rules mirror the official skill-catalog plugin (`@deepseek-ai/dsh-tool-skill`):

| Situation | Behaviour |
|---|---|
| First publish | initial template, one durable `user/message` |
| Unchanged facts, still visible | silence (the digest matches the visible snapshot) |
| Snapshot evicted from the model-visible window (compaction / truncation) | re-publish the full snapshot — the model never loses the environment facts |
| A fact changed | full replacement with the change anchor and a "replaces every earlier snapshot" declaration |
| Any probe failed (a value is `unknown`) | the snapshot is marked `incomplete`, renders an explicit warning, and the flag participates in the digest — recovery publishes exactly one further replacement |

The ZCode half appends the initial-template snapshot to the `SessionStart` `additionalContext`; being a one-shot hook it cannot observe mid-session changes — those land on the next session start.

**Turning it off / tuning.** Row config `probe: false` (or `probeTtlMs`) in `cordis.patch.yml` on DSH; `DSH_TOOL_HINTS_PROBE=0` on either host. A failed probe never breaks a step or a session start: the snapshot just goes missing.

Tests: `node --test test/probe.test.mjs test/render.test.mjs test/package.test.mjs test/history.test.mjs` — stub-binary probes for parsing/ENOENT/timeout/TTL, digest/diff/template unit tests, the four publication rules driven through a fake agent/session, and packaging checks (hook registration, `files` entries, version agreement).

Developer handover: [notes/zcode-plugin-integration.md](./notes/zcode-plugin-integration.md) documents the ZCode-side integration contract, the no-breakage checklist, and copy-paste verification recipes.

## History (v3 → v4)

The plugin originally injected an editable `hints.md` into the global system prompt via `systemPrompt.context`. That feature — the hints file, its reader, and the system-prompt registration — was removed in v4.0.0; only the environment snapshot remains. Upgrade paths that referenced `hints.md`, `DSH_TOOL_HINTS_FILE`, or the `hintsPath`/`order` row config keys should be dropped together with this upgrade.

## Install on ZCode

The repository root is also a single-plugin marketplace ([`marketplace.json`](./marketplace.json) lists the plugin with `"source": "."`). Requirements: `node` on `PATH` for the hook.

1. **Plugin Marketplace → Add → Add Plugin Marketplace**, paste the Git URL:

   ```
   https://github.com/1926-08-17/dsh-tool-hints.git
   ```

   Use the **HTTPS** URL. ZCode classifies `ssh://` as unsupported, and the short `user@host:path` form is not accepted either. The HTTPS URL authenticates through the credentials already stored in Git Credential Manager.

2. **Personal → dsh-tool-hints → Environment snapshot → Install.** New plugins are enabled by default; **Settings → Plugins** manages it afterwards.

3. Create a new task and confirm the model sees the environment snapshot.

Without network access to GitHub, add a local checkout instead: paste the directory of a `git clone` of this repository as the marketplace source. The installed plugin is a copy of that checkout; `git pull` in it and then refresh the market.

### Updating the ZCode plugin

ZCode tracks the version in `.zcode-plugin/plugin.json`. Any change to a file that ships in the plugin needs a version bump in **both** `package.json` and `.zcode-plugin/plugin.json` (they must match), then:

1. **Marketplace Sources** (gear on the marketplace page) → **Refresh this marketplace** on `dsh-tool-hints`.
2. **Personal → dsh-tool-hints** → plugin details → **Update**.
3. New task to verify.

Docs and test changes alone do not need a bump.

## Failure behaviour

| Situation | DSH | ZCode |
|---|---|---|
| A probe fails or times out | Logs one warning, step proceeds without the snapshot | stderr note, empty stdout, exit 0 |
| Probe disabled (`probe: false` / `DSH_TOOL_HINTS_PROBE=0`) | No snapshot published, plugin otherwise inert | Prints nothing, exit 0 |
| Any exception in the hook | — | stderr note, exit 0, session starts normally |

A broken probe never breaks a model step (DSH) or session start (ZCode), and never takes the plugin down.

## Scope

Global: every agent and every session in the profile, main agent and delegated subagents alike. There is no per-agent switch. Turn the plugin off in **Plugins** (DSH) or **Settings → Plugins** (ZCode) to remove the snapshot entirely.

## Verification

- DSH: `Plugins` shows the row **Environment snapshot** / **环境快照** as active.
- ZCode: **Settings → Hooks** lists a read-only `SessionStart` entry pointing at `scripts/session-start.mjs` under the installed plugin.
- Either host: start a new session and confirm the model sees the `<environment_snapshot>` block.
- Either host: run `node --test test/probe.test.mjs test/render.test.mjs test/package.test.mjs` from the package root.

## License

MIT
