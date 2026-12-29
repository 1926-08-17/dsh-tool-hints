# DSH 0.4.0-rc.1 兼容性诊断（2026-12-29）

结论：**当前不兼容**。已安装的 `dsh-tool-hints@4.1.0` 在 0.4.0-rc.1 启动时因
`engines.dsh` 不满足被拒绝装载（bundle 被 skip），功能实际未激活。
根因是版本声明过期，而不是 0.4.0 删掉了本插件用到的 API。

## 现场版本

| 对象 | 版本 / 值 |
|---|---|
| 运行中的 DSH | `0.4.0-rc.1`（`app.asar` 安装时间 2026-12-27 00:14） |
| profile 已安装插件 | `dsh-tool-hints@4.1.0`，pin `607c5d317b6f020d25d82d7a6b0543049e8ec832` |
| 仓库未提交 manifest | `4.1.1`（仅版本号等处改动，未 commit、未安装） |
| 插件声明 | `engines.dsh: ">=0.2.2-rc.1 <0.3.0"`，`engines.node: "^22.19.0 \|\| >=24.0.0"` |
| 版本豁免 | 无（`list_version_exemptions` 的 `exemptions` 为空） |

## 判定过程

1. `semver.satisfies('0.4.0-rc.1', '>=0.2.2-rc.1 <0.3.0', { includePrerelease: true }) === false`
   （不带 `includePrerelease` 也是 false）。DSH 的判定正是这个调用。
2. `dsh-app-boot/src/plugin-compatibility.ts`：`engines.dsh` 存在时**只**按它判定，
   忽略 `peerDependencies`；不满足时 `unmetRequirements` 返回
   `{"engines.dsh":">=0.2.2-rc.1 <0.3.0"}`。
3. `dsh-app-boot/lib/index.js` 的 `loadProfileDirectory` 对每个 bundle 调
   `evaluatePluginCompatibility`；`issue !== undefined && !issue.exempted` 就抛错并进入
   `skippedBundles`，启动时由 `reportSkippedBundles` 打印
   `skipping profile bundle "dsh-tool-hints": ...`。
4. 已安装插件目录下有 `.plugin-manager` 留痕：升级时的 pnpm 日志里出现
   `Plugin dsh-tool-hints@4.1.0 is incompatible with dsh 0.4.0-rc.1: requirements
   {"engines.dsh":">=0.2.2-rc.1 <0.3.0"} ... Exact-version exemption: not active.`
5. `list_bundles` 的 `enabled: true` 只是保存的用户选择，不代表兼容性判定通过。

## 行为证据（会话日志）

- 全量扫描 51 个 session，只有 10 个含 `source.kind === 'tool-hints'` 消息。
- 全局最后一条 tool-hints 消息：`2026-12-16T06:45:08.853Z`（`sn-mcp-lite`）。
- 升级（12-27 00:14）后**新建**的会话都没有 tool-hints：
  - `--C-project-clash-verge-rev--/session-588f...`：4 行事件，0 条；
  - `--C-project-dsh-codefree--/session-d41b...`：585 行事件，0 条。
- 本会话（`--C-project-dsh-tool-hints--/session-5a208df2-...`）里的 4 条 tool-hints
  全是 12-11 ~ 12-14 的历史消息（seq 13 / 292 / 2278 / 2463），12-29 打开后
  没有新增任何注入。

## 0.4.0-rc.1 下仍存在的 API（说明修 engines 后大体可行）

- `agent/pre-step` 事件在 `dsh-agent`、`dsh-agent-loop` 中仍存在；waterfall 默认
  decision 由 `proceed` 改为 `{ kind: "enter", messages }`。本插件 listener 只判
  `decision.kind === 'reject'`，其余分支沿用/修改 `decision.messages`，不受改名影响。
- Session API 仍在：`session.surface.nodes`、`session.eventAt(seq)`、`session.seq`。
  `eventAt` 标记 deprecated，但官方 `@deepseek-ai/dsh-tool-skill` 0.4.0 仍用它。
- `assertMessageEventShape` 仍只要求非空 `id`、正确 role、非空 `source.kind`、
  数组 `content`；本插件的 `user/message` 满足。

### 但有一个真实风险：`form: 'snapshot'` 缺 `sections`

0.4.0-rc.1 的 `dsh-llm/src/message.ts` 中 `ContextFormed` 规定：

```ts
| { readonly form: 'snapshot'; readonly sections: readonly ContextSnapshotSection[] }
```

官方 `@deepseek-ai/dsh-tool-skill` 0.4.0 的 `catalog` 形状与本插件 4.1.0 **完全一致**
（`kind/form/update/incomplete/entries`），可作有效插件对照。

本插件 4.1.0 的 source 是：

```json
{ "kind": "tool-hints", "form": "snapshot", "update": true?, "entries": [...], "incomplete": true? }
```

**没有 `sections`**，与 0.4.0 的类型要求不符。0.4.0 的
`dsh-agent-loop/src/runtime-context.ts` 用 `sectionsOf` 兼容读取缺失 `sections` 的旧消息
（`sections: undefined`），但那是针对**自己的** `runtime-context` kind。
`dsh-session-format-v0-to-v1/src/payload-validation.ts` 的旧格式校验里，
`form: 'snapshot'` 明确要求 `sections`；`dsh-agent/src/model-selection.ts` 也会读
`source.form === 'snapshot'` 来决定 context snapshot 排序位置。
目前**没有证明** 0.4.0 运行时会对本插件 live message 直接抛错（`assertMessageEventShape`
不校验 form/sections），但它是升到 0.4.x 后要核对的兼容风险，建议随 engines 一起自查。

## 升级指南核对

从 `docs/upgrade-guide/README.md` 读取 v0.3.0-rc.x 与 v0.4.0-* 目录：

- `Declare LLM map entries on @deepseek-ai/dsh-llm/types`：只影响 TS 类型声明，本插件纯 JS，无影响。
- `Create Agents through ctx.agents`：本插件未调用 `agentLoop.create()`，无影响。
- `ctx.on` 第三参 `prepend` 改为 options 对象：本插件只用两个参数，无影响。
- 其余条目未触及本插件使用面。

## 建议修复（用户要求修时才做）

1. 不修改 DSH 安装；改本插件 `engines.dsh` 覆盖 `0.4.0-rc.1`（参考 `dsh-version.md` 的
   "以运行版本为下界、原样带 prerelease 后缀"），或者声明 `>=0.2.2-rc.1 <0.5.0` 之类
   的实际兼容范围。
2. 同时决定 `form:'snapshot'` 是补 `sections`，还是改用 `catalog`（与官方对照），
   并确认旧会话历史（无 `sections` 的 4 条消息）resume 不会被拒。
3. 重新安装/启用并做一次新会话验收（是否出现新的 tool-hints 注入）。
4. 版本豁免（`dsh plugin allow-version`）只是风险接受，不是修复，不建议优先。

## 解决（v5.0.0，2026-12-29）

已按 `v5.0-catalog-spec.md` 落地：`engines.dsh` 改为 `>=0.2.2-rc.1 <0.5.0-0`
（DSH 自带 semver 核实接受 `0.4.0-rc.1`、拒绝 0.5.0 预发布）；发布形状改为官方
`catalog` 形态（`entries: [{name, description}]`），不再有 snapshot 缺 `sections`
的问题；只列实际检测到的 CLI（`not installed`/`unknown` 不列出，后者标
`incomplete`）。ZCode 半边协议不变。
