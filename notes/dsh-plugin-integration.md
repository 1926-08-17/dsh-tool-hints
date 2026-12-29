# 本仓库如何对接 DSH 插件体系：方法与规范（交接文档）

日期：2026-12-11 · 依据：dsh-doc 技能（`plugin-development.md` / `host-plugin.md` / `practices.md` / `configuration.md` / `upgrading.md` / `locate-docs.md`）+ 本仓库开发史（v3 → v4.1.0）
读者：接手本仓库的 agent（例如 zcode）或人类开发者。
目标只有一个：**动手之前知道本仓库的哪些部位是 DSH 兼容面、动它会发生什么；动手之后知道用哪几条命令证明兼容没破。**

ZCode 侧接入契约另有专文：[zcode-plugin-integration.md](./zcode-plugin-integration.md)；
DSH 侧注入机制与事故史：[system-reminder-injection.md](./system-reminder-injection.md)；
v4.1.0 发布时机规格：[v4.1-spec.md](./v4.1-spec.md)。
本文只讲**对接 DSH 插件体系的方法和规范**。

---

## 1. 本仓库在 DSH 插件体系里的位置

本仓库是一个 **DSH bundle**（`package.json` 声明 `dsh.bundle.patch`），
同时是 ZCode 插件。一个包，两个宿主：

| | DSH（DeepSeek Harness） | ZCode |
|---|---|---|
| 入口 | `index.js` 的 `apply(ctx, config)`，由 `cordis.patch.yml` insert | `scripts/session-start.mjs`，由 `hooks/hooks.json` 注册 |
| 机制 | `agent/pre-step` 事件 → 持久 `user/message` | SessionStart 进程钩子 → stdout `additionalContext` |
| 触发 | 首发每 agent 第一步；事实变化重发；挤出补发；失败显式化 | 每次会话开始（只有初始模板） |
| 共享核心 | `probe.js`（探测）+ `render.js`（digest/diff/模板） | 同左 |

**`cordis.patch.yml`（DSH 侧的心脏）**：

```yaml
- insert:
    - id: tool-hints
      name: dsh-tool-hints
      config: {}
```

- `id` 是插件行 id，`name` 解析到 `package.json` 的 `name`。
- 这是**本包自己的 bundle patch**，不是用户的 profile patch；DSH 安装时把这一行
  合进 profile 的插件表。
- 修改 `id`/`name` = 换了一个插件身份：老行变孤儿、配置丢失、用户看到两个插件。
  **不要改。**
- `config: {}` 是该行的行内配置，会被用户在 `cordis.patch.yml` 里覆盖；
  插件可调参数应该走 `export const Config`（schema），让用户在 patch 里改。

## 2. DSH 插件体系的对接方法（按 dsh-doc 技能整理）

### 2.1 事实来源优先级（回答"DSH 怎么工作"类问题时）

1. **运行时 inspect**（`cordis_inspect_list` / `cordis_inspect_query`）：
   精确的 Service 方法、Event 模式、挂载插件的 Config schema 和 `packageDir`。
   确认 Service/Event 是否存在、`inject` 的 service 名是否拼对，**永远先查这里**。
2. **安装版本的文档与源码**（`locate-docs.md` 的方法）：
   - Desktop 安装：`DSH_INSTALL_DIR` 指向 `app.asar/dsh`，用 Host file-read 工具读
     （原生 `ls`/`cat`/node 无法穿透 asar）；
   - 版本事实：`DSH_INSTALL_DIR/package.json` 的 `version`；
   - 源码 checkout：`<root>/pnpm-workspace.yaml` + `@deepseek-ai/dsh-root` 标记。
3. **升级指南**：`DSH_INSTALL_DIR/docs/upgrade-guide/README.md` 按 `## v<T>` 分节；
   升级 DSH 时按相邻版本逐段读（见 §5）。

**教训背书**（v3.0.0 Bug 1）：`ctx.inject(['agent'])` 等待不存在的 service，
fiber 永远 PENDING，监听器从未注册，插件静默失效。**inject 的 service 名必须
逐一验证**；agent-scoped 事件（如 `agent/pre-step`）由 scope filter 按 agent
分发，**不需要 inject**，直接顶层 `ctx.on(...)` 即可。

### 2.2 发布/装载流程

- 插件改动 = bundle：在普通工作区文件里改，然后 `plugin_manager`
  `action: install_bundle` + 包目录绝对路径安装。改动影响 profile 里所有会话，
  重启后仍在。
- **不要手写 profile 的 `package.json` 或 `cordis.patch.yml`**、不要在
  `$DSH_HOME` 下建包、不要在 profile 目录跑 pnpm——`install_bundle` 全包了。
- 替换已安装包需要重启才加载新的模块代；新装 bundle 可经 HMR 生效。
- 环境变量：`DSH_PROFILE`（profile 名）、`DSH_PROFILE_DIR`（profile 目录）、
  `DSH_INSTALL_DIR`（安装锚点）在每个 profile 启动的 shell 里都有；
  `dsh --profile "$DSH_PROFILE" --dump-config` 打印组合后的 profile。

### 2.3 显示元数据（Plugin Manager / Settings）

Plugin Manager 读导出的 locale JSON 和 icon，**不激活插件**：

- `locale/en.json` / `locale/zh.json`：`meta.title` / `meta.description`
  （英文标题用 sentence case）。
- `icon.svg`：导出为 `./icon`，最大 256 KiB，必须留在包内。
- `exports` 必须导出 `./locale/*.json` 和 `./icon`；`files` 必须包含运行文件
  （`files` 是发布清单的单一事实，加文件必须同步加 `files`——
  `test/package.test.mjs` 有断言）。
- 详情页默认是包 README；`meta.detail` 可指向专门文档。

### 2.4 Host 插件导出形状（`index.js`）

两种之一，不要混：

- `export function apply(ctx, config) {}`（本仓库用这种；可选
  `export const inject = ['tools']` 和 `export const Config`）；
- service class 默认导出。

一切资源在 `apply` 内用 `ctx.effect` 或 `ctx.on` 注册并返回清理函数。
声明了 `Config` 的插件在激活时校验行配置。

### 2.5 扩展点选择（practices.md 原则，逐条对到本仓库）

1. **Session log 是唯一事实源**：模型看到的一切必须能从已提交的 session 事件
   重建；fork/resume/replay 都从 log 派生。本插件的快照消息持久化为
   `user/message` 事件而不是 volatile system-prompt 文本，正是这条原则的落地。
2. **注册归 context 所有**：插件卸载、agent 销毁、slot 塌缩会移除对应 context
   上注册的东西。选对 owning context。
3. **框架驱动，插件计算**：Session 投影、Conversation 组装、slot 渲染都自带
   订阅/缓存/发布；自己 subscribe/重扫/写 DOM 是绕过增量机制。
4. **扩展点共享，用最弱的够用机制**：弱到强
   `ctx.tools.restrict()` → `ctx.tools.guard()` → waterfall 监听器（可改写，
   依赖注册顺序）→ `system-prompt/assemble`（整体替换）。越强的机制要保护的
   其他插件贡献越多。
5. **别的插件和别的 Harness 版本会读你的数据**：未知事件类型、旧 reader、
   旧缓存都会遇到你写的东西；用 Harness 提供的信封字段和版本声明兼容性。
6. **插件 UI 是 Harness UI 的一部分**：用宿主主题 token（`--dsh-alias-*`）、
   locale、布局模式。

### 2.6 waterfall 监听器规范（本插件的核心机制）

`agent/pre-step` 是 waterfall 事件。不拥有 decision 的监听器必须 `return next()`；
要改写 decision 时**展开**（`{ ...decision, messages }`），让 `startsRequestSeries`
等字段存活。本仓库 `index.js` 的监听器遵守这些约定。

**`ctx.on` 三参陷阱**（v4.0.1 事故）：cordis 的 `on(name, listener, options?)`
第三参数是**监听器选项** `boolean | { prepend?, global? }`，不是 tag。
传字符串会变成 `{ prepend: <字符串> }`（truthy），把监听器悄悄挪到瀑布最前面。
**永远只传两参。**

**`append` 成功 ≠ resume 安全**（v3.0.0 Bug 2，最危险）：
- append 路径只查 seq 连续性，不查消息形状；
- seed/resume 路径的 `assertMessageEventShape` 对每条 `user/message` 要求
  非空字符串 `id` + 非空 `source.kind`；
- 裸 `{role, content}` push 平时畅通，resume 时整条日志被拒，**bricking 会话**。
- 一切经 `decision.messages` 注入的消息必须带
  `id: randomUUID()` + `source: {kind: '<producer>'}`。验证方法是杀会话再 resume，
  不是看注入是否出现。

## 3. 本仓库的 DSH 兼容面清单（动它之前看这里）

| 文件/部位 | 性质 | 动它的后果 |
|---|---|---|
| `cordis.patch.yml` | DSH bundle patch | 改 `id`/`name` = 插件身份变更，老配置变孤儿。**不要改。** |
| `package.json` `dsh.bundle.patch` | bundle 声明 | 删掉/改路径 = 不再是 bundle，`install_bundle` 拒绝 |
| `package.json` `exports` / `files` | 发布清单 | 漏加新运行文件 = 装机后缺文件；`files` 是打包事实源 |
| `package.json` `engines.dsh` | 版本范围 | 决定哪些 DSH 版本可装本包；见 §5 升级 |
| `index.js` `apply(ctx, config)` | DSH 入口 | 签名错误 = 激活失败；`ctx.on` 三参、消息形状、`next()` 约定见 §2.6 |
| `index.js` 零 cordis import | 可加载性契约 | import cordis 破坏 plain-node 可加载性（ZCode 钩子进程直接起不来） |
| `probe.js` / `render.js` | **两宿主共享面** | 改一处两个宿主同时变；ZCode 只用初始模板，DSH 还有替换模板 |
| `locale/en.json` `zh.json` `icon.svg` | DSH 显示元数据 | 标题/描述/图标；不随 Plugin Manager 激活 |
| 三处版本号 | 发布契约 | `package.json` / `.zcode-plugin/plugin.json` / `marketplace.json` 必须同步（测试强制）；随发布文件改动 bump |

## 4. 每次改动的验证配方（成本从低到高）

### 4.1 单元 + 打包契约测试（最低要求）

```bash
node --test test/probe.test.mjs test/render.test.mjs test/package.test.mjs test/history.test.mjs
```

- `test/package.test.mjs` 是**打包契约的机械防线**：名字规则、三处版本一致、
  `files` 存在性、hooks.json 形状、预算排序、DSH bundle patch 指向本包。
  **新增任何兼容不变量，先在这里加断言。**
- `test/history.test.mjs` 驱动真实 `agent/pre-step` 监听器走四个发布时机
  （首发/挤出补发/变更重发/失败显式化/恢复），fake agent + fake session。
- `test/render.test.mjs` 锁 digest 口径（含 incomplete）与模板锚点。
- `test/probe.test.mjs` 用 stub 二进制测探测（ENOENT/解析/超时/TTL）。

### 4.2 安装与激活（用户请求安装时才做）

```text
plugin_manager: action=install_bundle, target=<本仓库绝对路径>
```

- 读取安装结果：`application` 和 `warnings` 决定改动是否 live，
  不是日志/进程列表/启动 payload。
- `failed` 要诊断；`overridden` 是更高层赢；`restart-required` 是不 live。
- 替换已安装包要重启加载新模块代。

### 4.3 实机验收（DSH 侧）

新会话问：*"本机的 uv 和 gh 是什么版本？系统代理开着吗？"*
期望：模型**零工具调用**直接答出快照数字（uv 0.9.21 / gh 2.104.0 /
代理 ON 127.0.0.1:7897）。变更重发/挤出补发在长会话/压缩场景自然出现，
测试已用 fake session 验证等价路径。

### 4.4 resume 安全验证（防 bricking）

杀掉装了本插件的会话再 resume。快照消息必须带
`id` + `source.kind`（§2.6）；这条路径的失败只在 resume 时爆炸。

## 5. DSH 版本升级流程（upgrading.md 方法）

`engines.dsh: ">=0.2.2-rc.1 <0.5.0-0"`（v5.0.0 起）只是**候选范围**，不是起点版本。
上界用 `<0.5.0-0` 而不是 `<0.5.0`：DSH 用 `includePrerelease: true` 匹配，
`<0.5.0` 会放过 `0.5.0-alpha.1` 这类预发布版。
用户升级 DSH 时：

1. **目标版本**：运行安装的 `DSH_INSTALL_DIR/package.json` 版本。
2. **起点版本**：用户给的精确版本，或旧安装/lockfile/插件历史里的精确版本。
3. **受影响面**：本插件 import 或 patch 里提到的包；用到的配置字段、service、
   event、slot、存储数据（本仓库：`agent/pre-step`、session API、bundle patch、
   `engines.dsh`）。
4. **读升级指南**：`docs/upgrade-guide/v<T>/` 描述从 vT 到下一版的 break；
   从 vA 升到 vB，按相邻版本从 vA 读到 vB（不含 vB）。checkout/prerelease
   目标还要查 `vB/` 目录（vB 之后的 break 可能已含在目标里）。
5. **逐面核对**：`agent/pre-step` 的 decision 形状、session API
   （`surface.nodes`/`eventAt`/`seq`）、`assertMessageEventShape` 要求、
   bundle patch 语法是否变化。逐条对照本仓库代码。
6. **更新 `engines.dsh`**：确认兼容后收窄/移动范围；不兼容就修代码或拒装。

## 6. 高危回归点（每条都有真实事故背书）

| # | 禁止 | 后果 | 出处 |
|---|---|---|---|
| 1 | 消息不带 `id` + `source.kind` 就 push | resume 时整条日志被拒，**会话 bricking** | v3.0.0 Bug 2（`notes/system-reminder-injection.md` §7） |
| 2 | `ctx.on` 第三参传字符串 | `{prepend:…}` truthy，监听器悄悄挪到瀑布最前 | v3.0.0 发现，v4.0.1 修复 |
| 3 | `ctx.inject(['agent'])` 等待不存在的 service | fiber 永远 PENDING，插件静默失效 | v3.0.0 Bug 1；真实 service 名是 `agents`/`agentLoop` |
| 4 | 在 `agent/pre-step` 里 throw | 炸掉该会话之后每一步；防御性读取，不可读记录跳过 | `readSnapshotEntries` 姿态（官方 `readCatalogEntries` 同款） |
| 5 | 改 `id`/`name` in `cordis.patch.yml` | 插件身份变更，老配置孤儿化 | §1 |
| 6 | import cordis 进 `index.js` | 破坏 plain-node 可加载性 | 两个入口的文件头注释 |
| 7 | 改共享核心只测单侧 | 两宿主同时变；ZCode 只有初始模板 | §3 共享面 |
| 8 | 三处版本号漂移 | 更新检测错乱 | `test/package.test.mjs` 强制 |
| 9 | 漏加 `files` / `exports` | 装机缺文件 | `test/package.test.mjs` 断言 |
| 10 | （本机）相信 `git status` 干净 | 全局 `core.ignorestat=true` 让改动隐形 | `git ls-files -v \| grep '^[a-z]'` 先查 |

## 7. 参考（权威来源）

- dsh-doc 技能参考（本安装版）：
  `…/app.asar/dsh/node_modules/@deepseek-ai/dsh-agent-preset/skills/dsh-doc/references/`
  下 `plugin-development.md`、`host-plugin.md`、`practices.md`、
  `configuration.md`、`upgrading.md`、`locate-docs.md`。
- 官方同构实现：`@deepseek-ai/dsh-tool-skill`
  （`app.asar/dsh/node_modules/@deepseek-ai/dsh-tool-skill/src/index.ts`）——
  本插件的发布时机语义与其逐点对齐（见 `notes/v4.1-spec.md`）。
- 升级指南索引：`DSH_INSTALL_DIR/docs/upgrade-guide/README.md`。
- 配置持久化（若未来插件要自存配置）：`configuration.md` 的 config editor
  模式（`ctx.get('configEditor')` + `editor.edit(entry, …)`），**不要**读写
  profile 的 `cordis.patch.yml`。
