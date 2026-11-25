# Practicum · Agent 功能地图

从仓库调用 `node bin/practicum.mjs <command>`。参数以 `<command> --help` 为准。

| 任务 | 命令 | 下游输入 |
|---|---|---|
| 准备运行环境 | [`build` · `doctor`](../README.md#启动训练) | 项目配置和镜像可用后开始训练 |
| 带教 | [`train` · `observe` · `resume` · `candidate`](../README.md#带教与标记候选位置) | 用训练 `session` 复看或续接。选定回复后，用 `candidate --at` 记录回复 ID |
| 独立试跑 | [`evaluate` · `verdict`](../README.md#上岗验收) | `evaluate` 接训练 `session`，`verdict` 接试跑 `session`。通过时生成验收记录路径 |
| 冻结及迁移 | [`freeze`](../README.md#冻结和复用) · [`export` · `import`](../README.md#迁移和核对) | 用验收记录冻结命名版本。导出目录交给目标端导入 |
| 派活及查询 | [`activate` · `run` · `status`](../README.md#上岗和派活) · [`metrics`](../README.md#冻结和复用) | 按岗位或版本启动。用运行 `session` 查状态，用 `session_file` 查逐请求用量 |

带教先用 `observe --view overview`。用返回的 `leaf` 作为 `--turn` 固定分支，再选 `--view calls`、`--view reply` 或 `--entry ID --lines A:B`。`candidate_entry` 是可标记的回复 ID。稿件和任务产物从对应项目读取。

自动化启动可加 `--json`，从 stdout 取 `session`、`run_record` 和 `session_file`。同一流程的状态命令沿用同一个 `--state`。

[产品功能地图](../FEATURE_MAP.md) · [上岗流程](../workflow.json) · [验收记录](verification.md)
