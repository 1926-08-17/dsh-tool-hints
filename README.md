# dsh-tool-hints

Injects **two lines of global system-prompt reminder** about the tools installed on this machine:

1. **Python — mandatory.** Always go through `uv run` / `uvx`; never call bare `python`, `python3`, or `pip`. The `python` on this machine's PATH resolves to the Microsoft Store stub app-alias, which opens the Store or fails outright instead of running an interpreter.
2. **GitHub — advisory.** Prefer the `gh` CLI over hand-rolled HTTP, fall back to the Clash proxy (`127.0.0.1:7897`) when direct access fails, and check the size before cloning or downloading so a huge repo does not eat the time budget.

The prompt text is **not** compiled into the JavaScript. It lives in [`hints.md`](./hints.md) beside the plugin, and the plugin re-reads it at run time, so **editing that file changes what the model sees — no reinstall.**

**One package, two hosts.** The same repository is both a DSH (DeepSeek Harness) plugin and a ZCode plugin, and both read the same `hints.md` through the same reader:

| | DSH | ZCode |
|---|---|---|
| Entry point | `index.js` (`apply`, registered by `cordis.patch.yml`) | `.zcode-plugin/plugin.json` + `hooks/hooks.json` |
| How it injects | `systemPrompt.context` — a dynamic context contribution | `SessionStart` hook — `scripts/session-start.mjs` prints `additionalContext` |
| When `hints.md` is re-read | every model step | every session start (startup / resume / clear / compact) |
| Config knob | row config `hintsPath` / `order` in `cordis.patch.yml` | — (env override only) |
| Shared override | `DSH_TOOL_HINTS_FILE` | `DSH_TOOL_HINTS_FILE` |

Everything below about the text, its size and its failure behaviour applies to both hosts.

## Edit the hints

Open `hints.md` in the installed package and edit it.

DSH, for the `desktop` profile:

```
<profile root>\node_modules\dsh-tool-hints\hints.md
```

ZCode, per installed version:

```
~/.zcode/cli/plugins/cache/dsh-tool-hints/dsh-tool-hints/<version>/hints.md
```

Keep it short. The entire file enters the system prompt of **every** model call in **every** session, so a 40 KB hint file is 40 KB of cost on every step. The plugin truncates anything over 64 KiB and appends a `… (truncated)` marker (ZCode additionally caps a hook's stdout at 32 KiB by default, so stay well under that).

The file is plain markdown with no required structure — a couple of bolded lines is enough, and `<!-- -->` HTML comments stay out of the injected prompt, so you can keep edit notes inline for free. Anything you write is literal prose; nothing is interpolated. Line endings are normalised, so a CRLF checkout is fine.

An edit to the **installed** copy is live on the next step (DSH) or next session (ZCode), but the next plugin update overwrites it. To make an edit durable, change `hints.md` in this repository, bump the version (see [Updating the ZCode plugin](#updating-the-zcode-plugin)), and update the plugin — or keep one file outside both install locations and point both hosts at it with `DSH_TOOL_HINTS_FILE`.

### Reading the hints from somewhere else

Two overrides, in precedence order:

1. Row config `hintsPath` in the profile's `cordis.patch.yml` — an absolute path, or a path relative to the package root (DSH only):

   ```yaml
   - id: tool-hints
     name: dsh-tool-hints
     config:
       hintsPath: C:/path/to/my-hints.md
       order: 130
   ```

2. The `DSH_TOOL_HINTS_FILE` environment variable (both hosts; set it where the host process will see it).

Otherwise the plugin reads `<installed package>/hints.md`.

## How it registers

### DSH

`systemPrompt.context({ name: 'tool-hints:hints', order: 130, text })` — an ordered dynamic context contribution, read freshly on every assembly. Order 130 sits after the official context orders 110/115/120, beside the free 125/126 slots other plugins use, so it adds no noise when the file is empty: the plugin returns `''`, and empty context contributions are dropped at assembly.

`order` is overridable through the row config for the rare case of colliding with another plugin's slot.

### ZCode

The standard `hooks/hooks.json` is auto-discovered, so the manifest does not declare it. It registers one `process` hook on `SessionStart` with no matcher (all sources):

```
node ${ZCODE_PLUGIN_ROOT}/scripts/session-start.mjs
```

The script imports `resolveHintsPath` / `createHintReader` from `../index.js` — the exact functions the DSH half uses — reads the text once, and prints:

```json
{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"<contents of hints.md>"}}
```

That is the whole contract: stdout carries only this object (diagnostics go to stderr), and when there is no text stdout stays empty, which ZCode treats as "success, no side effect". `index.js` therefore must never import cordis — it has to stay loadable by plain `node`.

The installed copy is the plugin root, so `hints.md`, `index.js` and `scripts/` always travel together. **Enabling a plugin is granting it code execution**; this hook runs `node` on one file that reads one file and prints it.

## Install on ZCode

The repository root is also a single-plugin marketplace ([`marketplace.json`](./marketplace.json) lists the plugin with `"source": "."`). Requirements: `node` on `PATH` for the hook.

1. **Plugin Marketplace → Add → Add Plugin Marketplace**, paste the Git URL:

   ```
   https://github.com/1926-08-17/dsh-tool-hints.git
   ```

   Use the **HTTPS** URL. ZCode classifies `ssh://` as unsupported, and the short `user@host:path` form is not accepted either. The HTTPS URL authenticates through the credentials already stored in Git Credential Manager.

2. **Personal → dsh-tool-hints → Tool usage hints → Install.** New plugins are enabled by default; **Settings → Plugins** manages it afterwards.

3. Create a new task and ask what the tool hints say about `python`; a correct answer says to use `uv run`/`uvx` and mentions the Microsoft Store stub.

Without network access to GitHub, add a local checkout instead: paste the directory of a `git clone` of this repository as the marketplace source. The installed plugin is a copy of that checkout; `git pull` in it and then refresh the market.

### Updating the ZCode plugin

ZCode tracks the version in `.zcode-plugin/plugin.json`. Any change to a file that ships in the plugin needs a version bump in **both** `package.json` and `.zcode-plugin/plugin.json` (they must match), then:

1. **Marketplace Sources** (gear on the marketplace page) → **Refresh this marketplace** on `dsh-tool-hints`.
2. **Personal → dsh-tool-hints** → plugin details → **Update**.
3. New task to verify.

Docs and test changes alone do not need a bump.

## Environment snapshot (v3.0)

Besides the editable hints, the plugin now probes fixed environment facts once and publishes them to the model:

- **Tool versions**: `node`, `npm`, `uv`, `cargo`, `fnm`, `gh` — each `<name> --version`, parsed to the bare version (`uv 0.9.21 (0dc9556ad 2025-12-30)` → `0.9.21`).
- **System proxy** (Windows): the `ProxyEnable`/`ProxyServer` values under `HKCU\...\Internet Settings` — `ON 127.0.0.1:7897` / `OFF` / `unknown`. This is where the Windows system proxy actually lives; environment variables are NOT consulted.

Each fact reads as a version string, or `not installed` (command missing), or `unknown` (probe failed or timed out — 5 s per probe). Seven probes run in parallel and the result is cached for 10 minutes (`probeTtlMs` row config on DSH, `DSH_TOOL_HINTS_PROBE_TTL_MS` on either host).

**How it publishes.** The DSH half listens on `agent/pre-step` and pushes the snapshot as a durable user message committed to the session log — unlike a system-prompt context it survives fork/resume/replay. A digest over the structured facts (never over rendered prose) decides whether to send: the first step of an agent gets the initial template; a later step only gets a message when a fact actually changed, and that message is a full replacement snapshot with a one-line change anchor (`uv updated: 0.9.21 → 0.9.22`). Wording edits to the templates never trigger a resend. The ZCode half appends the initial-template snapshot to the `SessionStart` `additionalContext`; being a one-shot hook it cannot observe mid-session changes — those land on the next session start.

**Turning it off / tuning.** Row config `probe: false` (or `probeTtlMs`) in `cordis.patch.yml` on DSH; `DSH_TOOL_HINTS_PROBE=0` on either host. A failed probe never breaks a step: the hint text still ships, the snapshot just goes missing.

Tests: `node --test test/probe.test.mjs test/render.test.mjs` — stub-binary probes for parsing/ENOENT/timeout/TTL, and digest/diff/template unit tests.

## Failure behaviour

| Situation | DSH | ZCode |
|---|---|---|
| `hints.md` missing | Contributes `''`, logs one warning per path, plugin stays active | Prints nothing, exit 0, one warning on stderr |
| File unreadable (locked mid-save) | Keeps serving the last successfully read text | Prints nothing, exit 0 (one-shot process, nothing to fall back on) |
| File over 64 KiB | Truncated with a `… (truncated)` marker | same |
| File empty | Contributes `''` (dropped at assembly), no error | Prints nothing, exit 0 |
| Service absent / script fails | `systemPrompt` absent: stays inactive instead of throwing | Any exception: stderr note, exit 0, session starts normally |

A bad hint file never breaks prompt assembly (DSH) or session start (ZCode), and never takes the plugin down.

## Scope

Global: every agent and every session in the profile, main agent and delegated subagents alike. There is no per-agent switch. Turn the plugin off in **Plugins** (DSH) or **Settings → Plugins** (ZCode) to remove the directive entirely.

## Verification

- DSH: `Plugins` shows the row **Tool usage hints** / **工具使用提醒** as active.
- ZCode: **Settings → Hooks** lists a read-only `SessionStart` entry pointing at `scripts/session-start.mjs` under the installed plugin.
- Either host: start a new session and ask what the tool hints say about `python`; the answer uses `uv run`/`uvx` and mentions the Microsoft Store stub.
- Either host: run `node .test/test-hints.mjs` from the package root — it exercises the reader for both halves, including the hook's stdout contract.

## License

MIT
