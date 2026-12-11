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
