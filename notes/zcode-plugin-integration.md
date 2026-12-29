# ZCode 插件体系接入说明（开发者交接文档）

日期：2026-12-11 · 依据：plugin-creator 0.1.1 技能、zcode-guide 0.3.0 内的 diagnosing-plugins 技能 +
ZCode 0.18.4 加载器实测（`C:/Program Files/ZCode/resources/glm/zcode.cjs`）
读者：接手本仓库的 DSH 开发者。

目标只有一个：**动手之前，先知道 ZCode 侧靠哪几个文件活着；动手之后，会用哪几条命令证明它还活着。**
DSH 侧的机制另有专文：[system-reminder-injection.md](./system-reminder-injection.md)；
用户视角的使用说明在 [README](../README.md)。本文只讲 ZCode 侧的接入契约与"不破坏"清单。

---

## 1. 30 秒总览

一个仓库，两个宿主，一份共享核心（`probe.js` 探测 + `render.js` 渲染）：

| | DSH（DeepSeek Harness） | ZCode |
|---|---|---|
| 入口 | `index.js` 的 `apply(ctx)`，由 `cordis.patch.yml` 插入 bundle | `scripts/session-start.mjs`，由 `hooks/hooks.json` 注册为 SessionStart 进程钩子 |
| 注入方式 | `agent/pre-step` 事件 → 持久化 `user/message` | 钩子 stdout 的 `additionalContext` |
| 发布时机 | 每 agent 第一步 + 事实变化时重发 | 每次会话开始（启动/恢复/清空/压缩），只有初始模板 |

**三条兼容铁律**（后文逐条展开，全部有真实事故背书）：

1. `hooks/hooks.json` 是 ZCode 侧唯一的钩子注册文件，**删掉它 = 插件在 ZCode 上静默失效**（v4.0.0 事故）。
2. ZCode 改动只涉及 manifest / hooks.json / 钩子脚本 / 市场目录四处；**每处都有不变量，多数已被 `test/package.test.mjs` 机械强制**——改完跑测试。
3. `probe.js` / `render.js` 是两宿主共享面：**改一处，两个宿主同时变**。评估影响时永远按"双宿主"想。

---

## 2. ZCode 怎么发现并加载本插件

### 2.1 发现源与顺序

ZCode 按以下顺序发现插件（**先到先得**，整个子系统受 `plugins.enabled` 总开关管辖）：

1. inline 目录（工作区声明，见 §7.3 配方）；
2. 随应用内置的官方插件；
3. 官方插件缓存；
4. 市场安装的插件（本插件的正常安装形态，身份 `dsh-tool-hints@dsh-tool-hints`）。

启用/禁用状态持久化在 `~/.zcode/cli/config.json` 的 `plugins` 键下；
显式 enable/disable 条目永远优先于默认值。被禁用的插件仍出现在列表里，但其全部组件（钩子、技能…）在会话中解析为空。

### 2.2 manifest（`.zcode-plugin/plugin.json`）

- ZCode 按顺序探测 `.zcode-plugin/plugin.json` → `.claude-plugin/plugin.json` → `.codex-plugin/plugin.json`，本仓库用首选位置。
- `name` 必须匹配 `^[a-z0-9][a-z0-9._-]{0,127}$`，且**与插件目录同名**（本仓库即仓库根目录名 `dsh-tool-hints`）。插件身份 = `<name>@<marketplace>`。
- `version` 是 ZCode 判断"有更新"的依据——**任何随插件发布的文件变了都要 bump**（纯 docs/test 改动除外，见 README 的更新一节）。
- 组件路径校验：绝对路径或逃出插件根的路径会被拒。
- **不要在 manifest 里声明 `hooks` 字段**：`<根>/hooks/hooks.json` 会被加载器自动发现，manifest 再指一次同一路径会得到 "Duplicate plugin hooks file ignored" 警告（`test/package.test.mjs` 有对应断言）。

### 2.3 hooks/hooks.json（钩子注册，本插件的心脏）

加载器自动读取 `<插件根>/hooks/hooks.json`。本仓库注册的内容：

```json
{"hooks":{"SessionStart":[{"hooks":[{
  "type":"process","command":"node",
  "args":["${ZCODE_PLUGIN_ROOT}/scripts/session-start.mjs"],
  "timeoutMs":10000}]}]}}
```

不变量（`test/package.test.mjs` 全部有断言）：

- **事件名只能是这 7 个之一**（0.18.4 加载器源码字面量实测）：
  `SessionStart`、`UserPromptSubmit`、`PreToolUse`、`PermissionRequest`、`PostToolUse`、`PostToolUseFailure`、`Stop`。
  其它名字产生诊断 `plugin_hook_unsupported_event`（severity: warning）且该条目被**静默丢弃**——插件看着启用了，钩子却没有。
- `type:"process"` 钩子使用 `command` + `args` + `timeoutMs`（我们刻意只用这三个键）；`${ZCODE_PLUGIN_ROOT}`（`${CLAUDE_PLUGIN_ROOT}` 同义）在执行前展开为插件根目录——**钩子路径必须用它，不许写死绝对路径**。
- `timeoutMs: 10000` 必须**大于**探测最坏耗时 `PROBE_TIMEOUT_MS = 5000`（`probe.js`）。钩子是内联等探测结果的：预算若 ≤ 探测预算，一个挂死的工具会把"一份全是 unknown 的快照"劣化成"钩子超时、什么都没有"。
- `SessionStart` 组不写 `matcher`（所有会话开始来源都匹配）。
- 钩子脚本本身必须 fail-safe：任何异常 → stderr 一行说明 + **空 stdout + 退出码 0**；探测失败绝不能弄挂会话启动（`session-start.mjs` 的行为契约）。

### 2.4 会话开始时发生什么

每次会话开始（启动 / 恢复 / clear / compact），ZCode 起 `node scripts/session-start.mjs`，等待 ≤ 10s。若 stdout 是：

```json
{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"…"}}
```

宿主就把 `additionalContext` 拼进首条消息的上下文。脚本经共享模块 `probeEnvironment()` → `renderInitial()` 渲染出与 DSH 首发一致的初始快照（约 536 字符）。作为一次性钩子它无法观察会话中途的变化——环境中途变更要等下次会话开始才出现。

### 2.5 防误判：首条 user 消息为什么塞了那么多东西

实测过钩子的真实 stdout：**631 字节 JSON，`additionalContext` 536 字符，只含 `<environment_snapshot>` 块**。但会话轨迹里首条消息有大量其它内容（`# Environment`、技能清单、日期、延迟工具列表……）。**这是正常的**：ZCode 会把各来源的上下文拼成带 `#N` 前缀的列表（`"hook additional context: "`），加上它自己的会话开场白（"You have invoked in the following environment: "、"ZCode Desktop Context"、"Today's date is" 等字面量都在 zcode.cjs 里）。**钩子只贡献其中一个 `#N` 小节**（约 5%）。排查快照问题时别被整条消息的体积吓到——先找 `<environment_snapshot>` 标签。

---

## 3. 仓库根同时是单插件市场（`marketplace.json`）

- 仓库根的 `marketplace.json` 就是市场目录：`plugins[0].source = "."`，即"本仓库本身就是这个插件"。
- 市场条目的 `name` / `version` / `description` 必须与 manifest 一致（测试强制）。
- 添加市场用 **HTTPS** Git URL（`ssh://` 与 `user@host:path` 缩写不被接受）；clone 走代理时 ZCode 只认 `ZCODE_HTTP_PROXY`，裸 `http_proxy` 无效。
- 本地开发可以粘贴一个本地 clone 目录作为市场源；装出来的是那份 checkout 的**拷贝**，`git pull` 后要**刷新市场**才看得到新版本。

---

## 4. 开发迭代流程（plugin-creator 工作流）

1. **改源文件**（就地改，不重脚手架）。同时影响两个宿主的文件（§9 文件地图里标"共享"的）先想清楚 DSH 侧影响。
2. **同步版本号**：`package.json` + `.zcode-plugin/plugin.json` + `marketplace.json` 条目，三处必须一致（测试强制）。纯文档/测试改动不 bump。
3. **本地验证**（§7 的四层配方，全部能脚本化跑）。
4. **发布 = `git push`**。没有额外的打包/上传步骤——市场从 Git 仓库直接取源。
5. **装机与验收是手动 UI 交接**（plugin-creator 技能明确要求：助手/脚本不得代做装插件、注册市场、发布这些操作）：
   市场页齿轮 → **Refresh this marketplace** → 插件详情 → **Update** → 新任务验收。
   验收提示词示例：*"本机的 uv 和 gh 是什么版本？系统代理开着吗？"*
   期望：模型**零工具调用**直接答出快照里的数字（如 uv 0.9.21 / gh 2.104.0 / 代理 ON 127.0.0.1:7897）。
6. 生成式修改（助手照 plugin-creator 技能干活）收尾时必须如实报告：哪些检查做了、哪些 pending、安装/验收等用户操作的当前状态。

---

## 5. 高危回归点（每条都有出处）

| # | 禁止 | 后果 | 出处 |
|---|---|---|---|
| 1 | 删除/改名/搬动 `hooks/hooks.json` | 插件在 ZCode 上"已启用但完全失效"（`hookDetails: []`），无任何报错 | v4.0.0（0aa1263，重写前 d0e4e8b）删过它，4.0.1（6fbc8fc，重写前 2b2d04d）才修复 |
| 2 | 在 manifest 里声明 `hooks.json` | "Duplicate plugin hooks file ignored" 警告 | 加载器实测 |
| 3 | 使用 7 个事件之外的名字 | `plugin_hook_unsupported_event` 警告 + 条目被丢弃，静默失效 | 2026-12-11 实测（§7.4） |
| 4 | 钩子 `args` 写死绝对路径 | 换机器/安装路径即失效；路径逃逸/绝对路径会被组件校验拒绝 | 加载器行为 |
| 5 | `timeoutMs` ≤ 5s（探测最坏值） | 一个挂死的探测工具 → 钩子超时 → 快照整个消失 | `test/package.test.mjs` 强制 |
| 6 | 钩子脚本在失败时输出非空 stdout 或非零退出 | 可能污染会话上下文/挂会话启动 | `session-start.mjs` 契约 |
| 7 | 三个版本号漂移 | 更新检测错乱（用户装不到新版本） | `test/package.test.mjs` 强制 |
| 8 | 让 `index.js` / `session-start.mjs` import 宿主专有依赖（如 cordis） | 破坏"plain node 可加载"契约，钩子进程直接起不来 | 两入口的文件头注释 |
| 9 | 改 `renderInitial()`/`probe.js` 输出只测单侧 | 两个宿主同时变；ZCode 永远只用初始模板，DSH 还有替换模板 | 共享核心设计 |
| 10 | （本机）相信 `git status` 的"干净" | 全局 `core.ignorestat=true` 会让改动隐形：先 `git ls-files -v \| grep '^[a-z]'` 查 assume-unchanged 标记 | 2026-12-11 排查实录 |

> 另有两个 DSH 侧事故的教训写在 `notes/system-reminder-injection.md`：
> 裸 `{role,content}` 消息会让会话日志无法恢复（必须带 `id` + `source.kind`）；
> cordis `ctx.on` 第三参不是 tag（传字符串会变成 `{prepend:…}` 把监听器悄悄挪到瀑布最前）。

---

## 6. 症状速查表

| 症状 | 先查 | 结论/修复 |
|---|---|---|
| 插件"已启用"但模型看不到快照 | `plugins list --json` 里该插件的 `hookDetails` | 空 → hooks.json 丢了/事件名非法/文件 JSON 坏了（§5.1、§5.3）；`diagnostics` 非空 → 按码处理 |
| `zcode plugins validate` 通过但钩子没生效 | validate **只查 manifest，完全不碰 hooks.json**（对照实验两次证实：塞满坏钩子仍报 "Plugin manifest is valid"） | 一律以 `plugins list --json` 的 `hookDetails`/`diagnostics` 为准（§7.3） |
| 会话开始明显变慢/钩子超时 | `timeoutMs` 与 `PROBE_TIMEOUT_MS` 的关系；是否有工具挂死 5s | 预算必须 > 探测预算；探测内部已并行 |
| 刷新市场后用户端没有新版本 | 三处版本号是否 bump 且一致；市场是否真的 Refresh | 改动随发布文件就必须 bump（docs/test 除外） |
| 添加市场/刷新失败（clone 报 RPC failed / timeout / early EOF） | `ZCODE_HTTP_PROXY` 是否设置；URL 是否 HTTPS | 设代理变量；换 HTTPS URL |
| 本地 checkout 更新不生效 | 装的是拷贝：checkout 里 `git pull` 了吗？市场 Refresh 了吗？ | pull → Refresh → Update |
| 首条消息里出现大段"额外"内容 | 正常现象 | 钩子只贡献 `#N` 小节；找 `<environment_snapshot>` 确认（§2.5） |
| 插件列表里版本显示 0.0.0 | manifest 缺 `version` | 补上（本仓库三处必须一致） |

---

## 7. 验证配方（复制即用，2026-12-11 全部实跑通过）

按成本从低到高排；**§7.1 和 §7.3 是每次改动的最低要求**。

### 7.1 单元 + 打包契约测试

```bash
node --test test/probe.test.mjs test/render.test.mjs test/package.test.mjs   # 24 项
node .test/test-hints.mjs                                                    # DSH 宿主模拟 18 项
```

`test/package.test.mjs` 是 ZCode 兼容性的机械防线：名字规则、三处版本一致、`files` 存在性、
hooks.json 的形状（仅 SessionStart、无 matcher、键集合恰为 `['args','command','timeoutMs','type']`、目标脚本存在）、
预算排序、manifest 不重复声明 hooks、DSH bundle patch 指向本包。
**给 ZCode 兼容性新增任何不变量时，先在这里加断言。**

### 7.2 manifest 校验（注意其局限）

```bash
node "C:/Program Files/ZCode/resources/glm/zcode.cjs" plugins validate C:/project/dsh-tool-hints
# → Plugin manifest is valid: C:/project/dsh-tool-hints
```

只证明 manifest 合法。**它不读 hooks.json**——坏的钩子文件照样报 valid（对照实验证实）。

### 7.3 真实加载器冒烟（inline 目录配方，零副作用）

在**任意空目录**当作临时工作区，声明 inline 插件源，让真加载器解析一遍仓库：

```bash
ws=$(mktemp -d) && mkdir -p "$ws/.zcode"
printf '{"plugins":{"dirs":["C:/project/dsh-tool-hints"]}}' > "$ws/.zcode/config.json"
node "C:/Program Files/ZCode/resources/glm/zcode.cjs" --cwd "$ws" plugins list --json \
  | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const p=JSON.parse(s).find(p=>p.source==='inline');console.log(JSON.stringify({id:p.id,version:p.version,hookDetails:p.hookDetails,diagnostics:p.diagnostics},null,1))})"
```

期望（改动后必须仍然如此）：`id: dsh-tool-hints@inline`、`hookDetails` 恰一条
`{event: SessionStart, type: process, command: node, runnable: true, timeoutMs: 10000}`、`diagnostics: []`。
说明：inline 条目 `enabled:false` 属正常（inline 声明需经工作区接受机制才对会话生效）；
本配方验证的是**发现 + hooks.json 解析 + 命令可运行性**，不验证启用态。
配置文件是 `<工作区>/.zcode/config.json`（或 `zcode.json`）——不是 settings.json。

### 7.4 负向对照（理解诊断长什么样）

往临时副本的 hooks.json 里塞一个不支持的事件（如 `"SessionStop"`），跑 §7.3：

```json
{"code":"plugin_hook_unsupported_event","severity":"warning",
 "message":"Plugin hook event is not supported by this ZCode runtime: SessionStop", ...}
```

且 `hookDetails` 里该事件消失。同一个坏副本喂给 §7.2 依然 "valid"——这就是两套工具的分工。

### 7.5 手动跑钩子 + 实机验收

```bash
node scripts/session-start.mjs   # 期望：约 631 字节 JSON，additionalContext 只含 <environment_snapshot>
```

实机验收：装好后新任务问快照事实（§4 第 5 步的提示词），模型应零工具调用作答。

---

## 8. DSH 侧边界（别把共享面改坏）

接手者多半从 DSH 侧入手，最容易伤及 ZCode 的是共享核心：

- `renderInitial` 是 ZCode **唯一**的模板；改措辞对 DSH 无感（digest 只哈希结构化事实，不哈希文案），但会立刻改变每个 ZCode 会话的开场快照。
- `probe.js` 的超时、并行度、探测清单同时是两宿主的预算依据（hooks.json 的 10s 是按它定的）。
- `package.json` 的 `files` 列表是"随包发布"的单一事实：给 ZCode 侧加文件（比如再挂一个钩子脚本）时，**必须同时加进 `files`**，并保持 hooks.json 的相对引用存在（测试有断言）。
- DSH 侧自身的事故史与机制见 `notes/system-reminder-injection.md`（消息 resume 安全、ctx.on 三参陷阱、官方 tool-skill 对照实现）。

## 9. 文件地图

| 文件 | ZCode | DSH | 作用 |
|---|:-:|:-:|---|
| `.zcode-plugin/plugin.json` | ✅ | — | ZCode manifest（首选探测位） |
| `hooks/hooks.json` | ✅ | — | SessionStart 进程钩子注册（自动发现，勿入 manifest） |
| `scripts/session-start.mjs` | ✅ | — | 钩子进程：探测 → 初始模板 → JSON stdout；fail-safe |
| `marketplace.json` | ✅ | — | 仓库根=单插件市场目录 |
| `probe.js` / `render.js` | ✅ | ✅ | 共享核心：探测 / digest、diff、模板 |
| `package.json` | 元数据 | ✅ | `files` 发布清单；`dsh.bundle.patch` 指向 cordis 补丁 |
| `index.js` | — | ✅ | `apply(ctx)`：agent/pre-step → 持久 user/message |
| `cordis.patch.yml` | — | ✅ | DSH bundle insert 补丁 |
| `locale/en.json` `zh.json` | — | ✅ | DSH 显示名/描述资产 |
| `test/package.test.mjs` | ✅ | ✅ | **打包契约测试（兼容性防线）** |
| `test/probe.test.mjs` `render.test.mjs` | ✅ | ✅ | 共享核心单元测试 |
| `.test/test-hints.mjs` | — | ✅ | DSH 宿主行为 harness |
| `notes/*.md` | — | — | 开发笔记（**不随插件发布**，不在 `files` 里） |

## 10. 参照资料

- 技能：`plugin-creator` 0.1.1（源工作流/手动 UI 交接纪律）、`diagnosing-plugins` 0.3.0
  （生命周期/manifest schema/症状→修复），均在
  `C:\Users\aminoac\.zcode\cli\plugins\cache\zcode-plugins-official\` 下。
- 加载器事实来源：`C:/Program Files/ZCode/resources/glm/zcode.cjs`（ZCode 0.18.4）——
  支持事件表、hook schema、`${ZCODE_PLUGIN_ROOT}` 展开、重复文件警告、诊断码均可复读验证。
- 本仓库事故 commit（现行哈希，括号内为重写前）：a7d5397（5628473，v3 裸消息/幽灵服务两 bug）、0aa1263（d0e4e8b，v4.0.0 删 hooks.json → 静默失效）、
  6fbc8fc（重写前 2b2d04d，v4.0.1 修复 + 契约测试落地）。
