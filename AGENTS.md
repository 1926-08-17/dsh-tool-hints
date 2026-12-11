# AGENTS.md

本仓库的 agent/开发约定。

## 提交身份（强制）

**本仓库所有提交必须使用匿名身份**，不得出现真实姓名或真实邮箱：

```
git config user.name homo
git config user.email homo@users.noreply.github.com
```

- 仓库级 `.git/config` 已设置上述值（仓库级覆盖 global）。提交前若怀疑被改过，用 `git config user.name && git config user.email` 确认；输出必须是 `homo` / `homo@users.noreply.github.com`。
- **不要修改 global `~/.gitconfig`**：内网仓库依赖 global 的真实身份，只允许仓库级覆盖。
- 历史已整体匿名化（v4.1.0 及之前的所有提交均为 `homo`）。若发现新提交意外带上了真实身份，需要 `git filter-branch --env-filter` 重写后 force push，并删除 `refs/original/*`、`git reflog expire --expire=now --all`、`git gc --prune=now`，本地远端同步清理。

## 其他约定

- 修改任何随包发布的文件后，三处版本号同步 bump：`package.json`、`.zcode-plugin/plugin.json`、`marketplace.json`。
- 提交前跑全量测试：`node --test test/probe.test.mjs test/render.test.mjs test/package.test.mjs test/history.test.mjs`。
- 推送到 GitHub 需走系统代理：`https_proxy=http://127.0.0.1:7897 git push origin main`（直连会 SSL 失败）。
- 开发笔记与规格放 `notes/`（如 `notes/v4.1-spec.md`），随仓库保存以避免会话压缩丢上下文。
