**Python（强制）**：一律用 `uv run script.py` / `uv run python -c "..."` / `uvx <tool>`，绝不裸调 `python`、`python3`、`pip`——本机 PATH 上的 `python` 会命中 Microsoft Store 的假桩（弹商店或直接失败），不是真解释器；唯一例外是已激活 venv 内的解释器。
**GitHub（建议）**：可选 `gh` CLI 而非手搓 HTTP，国内直连不通时走 Clash 代理（`127.0.0.1:7897`）；克隆/下载前先看体积，避免大仓库或大文件把时间耗光，能浅克隆就 `--depth 1`。
