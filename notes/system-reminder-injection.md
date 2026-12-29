# DSH `<system-reminder>` 注入机制探索笔记

日期：2026-12-11 · 会话：dsh插件 system-reminder 消息格式与插入原理
环境：Desktop 安装（app.asar），`DSH_PROFILE=desktop`，文件策略 danger-full-access

> 纠正一个常见误写：标签实际拼写是 `<system-reminder>`（不是 "system-remainder"）。

## 1. 核心结论

- `<system-reminder>` **不是 system/developer 角色消息**，而是 **user 角色的 `user/message` 事件**，`<system-reminder>` 只是文本里的伪 XML 包装。
- 它在注入时被**持久化写进会话日志**（seq 递增、`surfaceOp: "append"`），不是拼请求时才合成的临时文本。
- 每类 `<system-reminder>` 有独立的 `source.kind`，UI 等消费者靠结构化 source 元数据展示，**不解析**文本块；文本块是给模型看的。

## 2. 本会话实测的事件格式（skill 目录，seq 25）

```json
{
  "type": "user/message",
  "seq": 25,
  "data": {
    "content": [{
      "type": "text",
      "text": "<system-reminder>\nA skill is a reusable set of task-specific instructions. The following skills are available in this session:\n\n<available_skills>\n- `data-platform-sql-exec`: …\n- `dsh-doc`: …\n</available_skills>\n\nIf the user names a skill, or the task clearly matches a skill's description, call the `skill` tool with the exact skill name before taking task actions. …\nA user may also invoke a skill directly; its <skill_content> block then appears in this conversation. …\n</system-reminder>"
    }],
    "source": {
      "kind": "skill-catalog",
      "form": "catalog",
      "entries": [ { "name": "office", "description": "…" } ]
    },
    "role": "user",
    "id": "dfea03ff-…"
  },
  "surfaceOp": "append"
}
```

文本结构固定：`<system-reminder>` → 引导句 → `<available_skills>`（每技能一行 `` - `name`: description ``）→ 使用规则 → `</system-reminder>`。
目录变化后发 `update: true` 的**替换版**目录（"This complete catalog replaces every earlier available-skills list…"）。

## 3. 插入原理

### 3.1 agent/pre-step 注入点

- agent loop 每步请求前经 `dispatch.waterfall('agent/pre-step', …)` 让插件往 `decision.messages`（本步要入会的用户消息批次）追加注入：
  `dsh-agent-loop/src/agent.ts:302-312`（preStep）。
- 随后 `step()` 逐条 `session.append('user/message', …, { surfaceOp: 'append' })` 写进会话表面：
  `agent.ts:470-479`。

### 3.2 skill 目录（`@deepseek-ai/dsh-tool-skill`）

源码：`…/app.asar/dsh/node_modules/@deepseek-ai/dsh-tool-skill/src/index.ts`

1. 注册 `agent/pre-step` 监听器（:217）。
2. `ctx.skills.snapshot(...)` 收集当前 agent 可见的技能，过滤模型可调用的，按 `catalogDescriptionMaxLength`（默认 500 字符）截断描述，计算 entries 的 SHA-256 digest（`digestCatalogEntries`，:347）。
3. 与会话里已发布目录比对（`catalogHistory` 反向扫描 surface，:381）：
   - 相同 → 不注入；
   - 首次 → `renderCatalogMessage`（:258）生成上面的消息；
   - 变化 → `renderCatalogUpdate`（:289）生成替换目录，**替换** `decision.messages` 里旧的那条。
4. 结果：每个请求系列只发布一次，变更时替换，不重复堆叠。

### 3.3 其他同源 `<system-reminder>`（对照）

| source.kind | 生产者 | 作用 |
|---|---|---|
| `runtime-context` | `dsh-agent-loop/src/runtime-context.ts:164`（RuntimeContextProjection.project） | 工作目录、文件策略、GUI URL 等运行时上下文快照；快照变化时重新发布，"It replaces earlier versions of this context" |
| `agent-instructions` | `dsh-agent-instructions/src/render.ts` | 工作区指令（AGENTS.md 等）基线，自带 `<system-reminder>` 框架，按字节预算截断 |
| `skill-catalog` | `dsh-tool-skill` | 本笔记主题 |

注意 `runtime-context.ts:21` 的 CLEARED 常量与 :172 的 `</system-reminder>` 转义逻辑：正文里的闭合标签会被转义，防止内容逃出框架。

## 4. 在最终请求 messages 里的位置

最终 messages 由 `session.deriveMessages()`（`dsh-session/src/index.ts:1079`）按 surface 节点顺序导出。本会话 turn 1 实测顺序：

| # | 事件 | 内容 |
|---|------|------|
| 1 | `system/message` (seq 21) | 系统提示词（唯一 system 角色消息，数组头部） |
| 2 | `user/message` (seq 22) | "The user changed the approval policy…" |
| 3 | `user/message` (seq 23) | 用户原始输入 |
| 4 | `user/message` (seq 24) | runtime-context 的 `<system-reminder>` |
| 5 | `user/message` (seq 25) | **skill-catalog 的 `<system-reminder>`** |
| 6 | `user/message` (seq 26) | time-context 时间采样 |
| 7+ | assistant / tool … | 后续对话 |

设计原则（dsh-tool-skill 注释）：注入按"背景（工作区规则、runtime 策略、目录）在前，模型要处理的材料最后"排列；监听器注册顺序决定注入位置，确定性的。

## 5. 关联：`<skill_content>` 的形状

`skill` 工具返回 / 用户 `/name` 直接调用时，由 `@deepseek-ai/dsh-skill` 的 `renderSkillContent` 渲染：

```text
<skill_content name="…">
<skill_resources>
…（base 目录或 URL）
</skill_resources>

<skill_instructions>
…（skill 正文）
</skill_instructions>
</skill_content>
```

两条路径（工具结果 / 注入）共用这一形状；`SkillInvocationSource = { kind: 'skill-invocation', name, form: 'instructions' }`。

## 6. 排查插件问题时可用的观察点

- `<available_skills>` 里技能消失/描述不对 → 查 `ctx.skills.snapshot` 的 scope/cwd 解析与 `isModelInvocable` 过滤。
- 目录反复重发或从不更新 → 查 digest 比对逻辑（entries + incomplete 参与 digest）。
- 想自定义目录注入文本/结构 → `dsh-tool-skill` 的 `renderCatalogMessage` / `renderCatalogUpdate` 是唯一生产点；`source.entries` 是持久化的结构化镜像。
- 会话日志里找注入：搜 `source.kind`（`skill-catalog` / `runtime-context` / `agent-instructions` / `skill-invocation`），不要搜文本标签。

## 7. 案例研究：dsh-tool-hints v3.0.0 的两个注入 bug（已修复）

修复提交 `a7d5397`（重写前为 5628473）。两个 bug 都属于"开发时不可见、只在特定路径爆炸"的类型，
是任何写 `agent/pre-step` 注入的插件都会踩的坑。

### Bug 1：`ctx.inject(['agent'])` 等待不存在的 service —— 永远 PENDING

- **症状**：session 日志里 0 条 environment snapshot；插件不报错，安静地什么都不做。
- **根因**：`ctx.inject(services, cb)` 的 fiber 会等 `services` 数组里每个 service 被
  register 才执行 cb。写的是 `agent`，但 DSH 实际注册的是 `agents` / `agentLoop` —— **没有
  名为 `agent` 的 service**。fiber 永远 PENDING，监听器从未注册。
- **教训**：
  1. `inject` 的 service 名必须逐一验证（`cordis_inspect_list` 或读宿主代码），拼写近似≠存在；
  2. **agent-scoped 事件不需要 inject**：`agent/pre-step` 由 scope filter 按 agent 分发，
     直接 `ctx.on('agent/pre-step', listener)` 即可，零 service 依赖。（更正：cordis 的
     `on(name, listener, options?)` 第三参数是监听器选项 `boolean | { prepend?, global? }`，
     不是 tag；传字符串会变成 `{ prepend: <字符串> }`，truthy，会把监听器悄悄插到瀑布
     最前面。v4.0.1 已改为两参数调用。）
- **修法**：删掉 `ctx.inject(['agent'], …)` 包裹，顶层直接 `ctx.on(...)`（当时 index.js:256；v4 起在 index.js:111）。

### Bug 2：裸 message 能 append，但弄坏 session resume —— 最危险的缺陷

- **症状**：注入"成功"（消息进了 messages 数组、进了日志），但会话恢复/重启时整个
  session 拒绝加载。
- **根因**：消息校验是不对称的。
  - **append 路径**（`planSurfaceEvent`，dsh-session/src/surface.ts:507）只查 seq 连续性
    和 surface 元数据，**不查 message 形状**；
  - **seed/resume 路径**（dsh-session/src/index.ts:337 的 `assertMessageEventShape`）对
    每条 `user/message` 要求：非空字符串 `id` + 非空 `source.kind`。
  - 于是 `decision.messages.push({role:'user', content})` 这种裸 push 平时畅通无阻，
    resume 时整条日志被拒（"lacks an identified message" / "invalid source"），bricking。
- **教训**：**append 成功 ≠ resume 安全**。任何经 `decision.messages` 注入的消息都必须带
  `id: randomUUID()` 和 `source: {kind: '<producer>'}`；验证方法不是看注入是否出现，而是
  杀掉会话再 resume。
- **修法**（当时 index.js:241-252；v4 起在 index.js:97-102）：
  ```js
  decision.messages.push({
    role: 'user',
    id: randomUUID(),
    content: [{ type: 'text', text }],
    source: { kind: 'tool-hints' },
  })
  ```

### 排查手法（可复用）

1. **先确认"没注入"还是"注入了但看不见"**：解压 `session.v4.jsonl.zstd`
   （`uvx --with zstandard`，注意要 `io.TextIOWrapper` 包住 zstd 流），按 `source.kind`
   搜，不要搜文本标签。
2. **service 存在性**：`cordis_inspect_list` 列出全部 provider/service —— 名字对不上
   就是这个 bug 的指纹。
3. **resume 安all**：本地单测全绿不代表安全；构造带裸 message 的日志跑
   `assertMessageEventShape`，或直接杀会话重开。
4. **assume-unchanged 陷阱**（本次额外发现）：仓库所有文件曾被 `git update-index
   --assume-unchanged` 标记，导致所有修改在 `git status`/`git diff` 里隐形。排查
   "改了但 git 看不见"先跑 `git ls-files -v | grep '^[a-z]'`。

## 8. 官方参照实现：`@deepseek-ai/dsh-tool-skill`（2026-12-11 补记）

本插件（dsh-tool-hints v4）的设计与 DSH 官方 skill-catalog 插件逐点同构。
源码：`deepseek-harness` 仓库 `packages/skill/tool-skill/src/index.ts`
（本地安装对应 `app.asar/dsh/node_modules/@deepseek-ai/dsh-tool-skill/src/index.ts`）。

### 8.1 同构点对照

| 环节 | tool-skill（官方） | tool-hints（本插件） |
|---|---|---|
| 钩子 | `ctx.on('agent/pre-step', …)` ×2 | `ctx.on('agent/pre-step', …)` ×1 |
| 数据源 | `ctx.skills.snapshot()` | `probeEnvironment()`（版本+代理） |
| 摘要 | `digestCatalogEntries`：逐 entry `JSON.stringify` + incomplete 标志 → SHA-256 | `digestEntries`：同技巧，SHA-256(结构化 entries) |
| 摘要口径 | **哈希结构化事实，不哈希渲染文本** → 模板改版不误触发 | 同 |
| 首次渲染 | `renderCatalogMessage` | `renderInitial` |
| 变更渲染 | `renderCatalogUpdate`（"…replaces every earlier available-skills list…"） | `renderReplacement`（锚点+全量快照+"replaces"声明） |
| 不变时 | 静默 | 静默 |
| 降级 | 空目录/`incomplete` 仍有明确文案 | 探测失败记 `unknown`，不报假迁移 |

关键佐证：官方也用"**渲染时才从 diff 派生锚点，锚点不参与摘要**"的做法，
以及"`append` 成功 ≠ 安全，消息必须带 `id` + `source.kind`"（我们的 Bug 2 教训
在官方实现里同样成立——它统一走 `createUserMessage`）。

### 8.2 官方有、我们此前缺的两个机制 —— v4.1.0 已补齐

1. **可见性追踪 + 挤出补发**（tool-skill :230-265、`catalogHistory` :391-408）：
   官方每步反向扫描 surface 历史找上一条 catalog 消息，用 `agent.session.surface.nodes`
   判断它是否仍在可见窗口内；摘要没变但消息已被压缩/截断挤出 surface 时，
   **自动重新发布**，保证模型视野里始终有一份目录。
   → v4.1.0 起已实现（`index.js` 的 `snapshotHistory`）：挤出后下一轮
     pre-step 重发同事实快照。挤出只缩小可见窗口，旧快照仍在历史里
     （`published: true`），补发走替换模板、零变更锚点——模型拿回完整快照。
2. **失败显式化**（`incomplete` 标志）：官方探测失败时目录带
   `incomplete: true` + 明确警告文案（"Skill discovery is incomplete…"），
   并把 incomplete 参与摘要（恢复→触发一次带说明的替换）。
   → v4.1.0 起已实现：任何探测结果为 `unknown` → `incomplete: true` +
     "Environment discovery is incomplete…" 警告行；incomplete 参与
     digest，恢复后恰好触发一次替换消息。

实现规格见 [v4.1-spec.md](./v4.1-spec.md)；行为由 `test/history.test.mjs`
（首发/挤出补发/变更重发/失败显式化/恢复）驱动验证。

### 8.3 注入文本模板（官方 catalog，供对照）

```
<system-reminder>
A skill is a reusable set of task-specific instructions. The following
skills are available in this session:

<available_skills>
- `name`: description（截断至 catalogDescriptionMaxLength，默认 500）
</available_skills>

If the user names a skill, or the task clearly matches a skill's
description, call the `skill` tool with the exact skill name before
taking task actions. …
</system-reminder>
```

替换版开头锚点："The available skill catalog changed. This complete
catalog replaces every earlier available-skills list in this session:"。
