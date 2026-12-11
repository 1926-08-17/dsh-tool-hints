/**
 * dsh-tool-hints — environment probe.
 *
 * Probes the FIXED set of machine facts the model benefits from knowing up
 * front: the versions of node / npm / uv / cargo / fnm / gh, and the
 * Windows-registry system-proxy configuration. Anything else the model can
 * discover with `which` on demand — the snapshot deliberately carries no
 * paths, only values.
 *
 * Pure Node, zero cordis imports: the DSH half (index.js) and the ZCode half
 * (scripts/session-start.mjs) share this module, so it must stay loadable by
 * plain `node` on any platform.
 *
 * Concurrency: all seven probes run in parallel, each with its own timeout.
 * A missing binary (ENOENT) resolves to `not installed`; a hung or failed
 * probe resolves to `unknown` — one flaky item never blocks the rest and
 * never breaks prompt assembly.
 *
 * Caching: probeEnvironment() memoizes for `ttlMs` (default 10 minutes).
 * The environment changes rarely; a 50-step session should pay the probe
 * cost (6 spawns + 1 reg query, < 1 s in parallel) at most a few times.
 *
 * @module probe.js
 */

import { spawn } from 'node:child_process'
import { platform } from 'node:process'

/** Probed value when the binary is not on PATH. */
export const NOT_INSTALLED = 'not installed'

/** Probed value when the probe itself failed (timeout, EACCES, …). */
export const UNKNOWN = 'unknown'

/** The fixed probe set: tool name → CLI to run. */
const TOOLS = [
  { key: 'node', name: 'node', args: ['--version'] },
  { key: 'npm', name: 'npm', args: ['--version'] },
  { key: 'uv', name: 'uv', args: ['--version'] },
  { key: 'cargo', name: 'cargo', args: ['--version'] },
  { key: 'fnm', name: 'fnm', args: ['--version'] },
  { key: 'gh', name: 'gh', args: ['--version'] },
]

/** Per-probe budget. A hung binary settles as `unknown`, never leaks.
 * Exported so the packaging tests can check the ZCode hook's own budget
 * against it. */
export const PROBE_TIMEOUT_MS = 5_000

/** Registry key holding the Windows per-user system proxy. */
const PROXY_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'

/** Cache lifetime, overridable per call site. */
const DEFAULT_TTL_MS = 10 * 60 * 1000

/** One probe: run `<name> --version`, keep the first line, strip the prefix. */
function probeTool({ name, args }, timeoutMs = PROBE_TIMEOUT_MS) {
  return new Promise(resolve => {
    let child
    try {
      // shell:true on Windows resolves .cmd/.bat shims (nvm-for-windows,
      // fnm, chocolatey) the same way an interactive shell would; with
      // shell:false only .exe files spawn and every shim tool would read
      // as `not installed`. The command is a hardcoded constant below —
      // no user input ever reaches this spawn, so shell:true is safe.
      child = spawn(
        // Single command string + shell:true: the command is a hardcoded
        // constant (TOOLS below) with no user input, so the DEP0190
        // args-with-shell injection caveat does not apply, and a single
        // string avoids Node's args-concat deprecation warning entirely.
        `${name} ${args.join(' ')}`,
        { stdio: ['ignore', 'pipe', 'ignore'], shell: true },
      )
    } catch {
      resolve(UNKNOWN)
      return
    }
    let out = ''
    let errOut = ''
    const timer = setTimeout(() => {
      child?.kill()
      resolve(UNKNOWN)
    }, timeoutMs)
    child.on('error', error => {
      clearTimeout(timer)
      // ENOENT is the common, expected answer for a tool not installed.
      resolve(error?.code === 'ENOENT' ? NOT_INSTALLED : UNKNOWN)
    })
    child.stdout?.on('data', chunk => { out += chunk })
    child.stderr?.on('data', chunk => { errOut += chunk })
    child.on('close', (code) => {
      clearTimeout(timer)
      const firstLine = out.trim().split(/\r?\n/)[0] ?? ''
      if (code === 0 && firstLine !== '') {
        // `node --version` → "v24.22.2"; `gh --version` → "gh version 2.104.0";
        // `uv --version` → "uv 0.9.21 (0dc9556ad 2025-12-30)". Keep the
        // semantic version alone: strip the "<name> [version]" prefix and
        // any trailing parenthetical (commit hash, date).
        const stripped = firstLine
          .replace(new RegExp(`^${name}\\s+(version\\s+)?`, 'i'), '')
          .replace(/\s*\(.*\)\s*$/, '')
          .trim()
        resolve(stripped === '' ? UNKNOWN : stripped)
        return
      }
      // shell:true turns a missing command into cmd.exe's localized
      // "'x' 不是内部或外部命令" / "'x' is not recognized" with exit
      // code 1 (not 9009) and EMPTY stdout — an 'error' event never
      // fires. The stderr text is code-page encoded (GBK etc.), so text
      // matching is unreliable: decide on stdout emptiness alone. A real
      // tool failing `--version` with zero stdout bytes is rare enough
      // that `not installed` is the better guess over `unknown` — the
      // actionable guidance is identical ("this tool is not usable").
      if (out.trim() === '') {
        resolve(NOT_INSTALLED)
        return
      }
      // A tool that exits non-zero with no usable output is as good as
      // unknown to the model; `not installed` would be a lie.
      resolve(UNKNOWN)
    })
  })
}

/** Read one registry value via `reg query`; resolves the raw string or null. */
function regQuery(valueName) {
  return new Promise(resolve => {
    let child
    try {
      child = spawn('reg', ['query', PROXY_KEY, '/v', valueName], {
        stdio: ['ignore', 'pipe', 'ignore'],
        shell: false,
      })
    } catch {
      resolve(null)
      return
    }
    let out = ''
    const timer = setTimeout(() => {
      child?.kill()
      resolve(null)
    }, PROBE_TIMEOUT_MS)
    child.on('error', () => { clearTimeout(timer); resolve(null) })
    child.stdout?.on('data', chunk => { out += chunk })
    child.on('close', () => {
      clearTimeout(timer)
      // `reg query` output (CP437/CP936 code pages aside, values are ASCII):
      //   ProxyEnable    REG_DWORD    0x1
      //   ProxyServer    REG_SZ    127.0.0.1:7897
      const match = out.match(new RegExp(`${valueName}\\s+REG_\\w+\\s+(\\S+)`))
      resolve(match ? match[1] : null)
    })
  })
}

/**
 * Probe the system proxy off the Windows registry. Only the per-user
 * `Internet Settings` key is read — the same configuration the Settings app
 * and Clash's "system proxy" toggle write. Non-Windows platforms resolve
 * `unknown` (registry does not exist there).
 *
 * @returns {Promise<{key: 'system proxy', value: 'ON <server>' | 'OFF' | 'unknown', server?: string}>}
 */
async function probeProxy() {
  if (platform !== 'win32') return { key: 'system proxy', value: UNKNOWN }
  const [enable, server] = await Promise.all([regQuery('ProxyEnable'), regQuery('ProxyServer')])
  if (enable === null) return { key: 'system proxy', value: UNKNOWN }
  const on = enable === '0x1'
  return {
    key: 'system proxy',
    value: on ? `ON ${server ?? '(no server)'}` : 'OFF',
    ...(server ? { server } : {}),
  }
}

/**
 * Run the full environment probe.
 *
 * @param {{ ttlMs?: number, timeoutMs?: number, refresh?: boolean }} [options]
 *   `ttlMs` overrides the cache lifetime for THIS call's write (default
 *   10 min); `refresh: true` bypasses the cache read and re-probes.
 * @returns {Promise<{ entries: Array<{key: string, value: string}>, probedAt: number }>}
 *   entries order is fixed: node, npm, uv, cargo, fnm, gh, system proxy.
 */
export async function probeEnvironment(options = {}) {
  const ttlMs = Number.isFinite(options.ttlMs) ? options.ttlMs : DEFAULT_TTL_MS
  const now = Date.now()
  if (!options.refresh && probeEnvironment.cache && probeEnvironment.cache.expiresAt > now) {
    return probeEnvironment.cache.data
  }

  // Tools and proxy probe run together: the ZCode SessionStart hook waits
  // for this call inline under a fixed budget, so the worst case is ONE
  // probe timeout, not one per phase.
  const [toolEntries, proxyEntry] = await Promise.all([
    Promise.all(TOOLS.map(async tool => ({ key: tool.key, value: await probeTool(tool, options.timeoutMs) }))),
    probeProxy(),
  ])
  const data = { entries: [...toolEntries, proxyEntry], probedAt: now }
  probeEnvironment.cache = { data, expiresAt: now + Math.max(0, ttlMs) }
  return data
}

/** Test hook: drop the memoized probe result. */
probeEnvironment.clearCache = function clearCache() {
  probeEnvironment.cache = undefined
}
