# Practicum · Agent 功能地图

从仓库调用 `node bin/practicum.mjs <command>`。参数以 `<command> --help` 为准。

| 任务 | 命令 | 下游输入 |
|---|---|---|
| 准备运行环境 | [`build` · `doctor`](usage.md#启动训练) | 项目配置和镜像可用后开始训练 |
| 带教 | [`train` · `observe` · `retry` · `resume` · `candidate`](usage.md#带教与标记候选位置) | 用训练 `session` 复看或续接。选定回复后，用 `candidate --at` 记录回复 ID |
| 独立试跑 | [`evaluate` · `verdict`](usage.md#上岗验收) | `evaluate` 接训练 `session`，`verdict` 接试跑 `session`。通过时生成验收记录路径 |
| 冻结及迁移 | [`freeze`](usage.md#冻结和复用) · [`export` · `import`](usage.md#迁移和核对) | 用验收记录冻结命名版本。导出目录交给目标端导入 |
| 派活及查询 | [`activate` · `run` · `status`](usage.md#上岗和派活) · [`metrics`](usage.md#冻结和复用) | 按岗位或版本启动。用运行 `session` 查状态，用 `session_file` 查逐请求用量 |

带教先用 `observe --view overview`。用返回的 `leaf` 作为 `--turn` 固定分支，再选 `--view calls`、`--view reply` 或 `--entry ID --lines A:B`。`candidate_entry` 是可标记的回复 ID。稿件和任务产物从对应项目读取。

## 带教动作

**先判断这次反馈是否值得下一个任务继承。** 发现问题后，优先用下表选动作。回滚会保留原分支供回看，冻结只继承选中分支。

| 判断 | 动作 |
|---|---|
| 带教的指令有歧义 | 用 `retry --prompt` 改写指令。从本轮指令前重跑 |
| 指令已清楚，只对这次回答不满意 | 用 `retry` 原样重试 |
| 反馈会在新任务复用，或岗位需要练习发现与修复这类问题 | 用 `resume --prompt` 纠错。指出具体偏差，验收学生的修订 |
| 学生已自行修正，交付合格 | 继续下一阶段 |

例如，「写得更具体」导致开头仍然抽象，回滚后明确要先交代读者遇到的场景。学生把原文的「进入上下文」写成「常驻上下文」，可留一次纠错，让学生学会区分事实与对持续时间的推断。

冻结前检查保留的纠错。每轮应有明确的岗位用途。检查回滚分支涉及的产物时，按[重试用法](usage.md#带教与标记候选位置)选用对应版本的任务目录。

自动化启动可加 `--json`，从 stdout 取 `session`、`run_record` 和 `session_file`。同一流程的状态命令沿用同一个 `--state`。

[产品功能地图](../FEATURE_MAP.md) · [上岗流程](../workflow.json) · [验收记录](verification.md)
