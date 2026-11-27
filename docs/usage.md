# Practicum 使用指南

从仓库根目录执行下列命令。入门示例见 [README](../README.md)。

## 启动训练

需要 Node 24 或更新版本、运行中的 Podman，以及所选项目配置声明的凭据。示例使用 `DEEPSEEK_API_KEY`。在仓库运行 `npm ci --ignore-scripts` 安装 Pi SDK 和 CLI 依赖。在项目目录放置 `practicum.json` 后，每次只需传入当前任务目录。也可用 `--project` 选一份配置。

```sh
node bin/practicum.mjs build --relay /path/to/relay-checkout

node bin/practicum.mjs train \
  --project projects/relay.json \
  --task /path/to/relay-article
```

[Relay 配置](../projects/relay.json)声明镜像、模型、容器工作目录、工具和 Skill，两次训练可以使用不同的宿主任务目录。当前任务可写，共享目录只读，只有配置中列出的 API key 变量会传入容器。共享目录的默认宿主路径相对于配置文件，可用 `--shared` 覆盖。Skill 路径指向镜像内文件，当前任务文件单独挂载。

开训前执行 `node bin/practicum.mjs doctor --project projects/relay.json`。预检会报告 Node、Podman、镜像平台和缺少的凭据变量名。遇到阻塞项时退出码为 1。

需要实际核对容器权限时，传入同一份练习稿目录。若训练覆盖了默认共享目录，预检也传入相同的 `--shared`。

```sh
node bin/practicum.mjs doctor --project projects/relay.json --task /path/to/article
```

项目配置的 `smoke` 是容器内命令及参数。Relay 用训练用户检查手册和案例可读、`relay read` 能读到练习稿、任务目录可写。检查在无网络、无模型凭据的容器里运行，结果在 `smoke.status`，命令输出走 stderr。

[文件清单配置](../projects/file-inventory.json)使用 Pi 基础镜像。先执行 `node bin/practicum.mjs build`，再使用同一个 `train` 入口指定这份配置和一个包含 `input.txt` 的目录。Pi 将文件清单写到同一目录下的 `inventory.txt`。

找不到当前项目配置时，CLI 使用内置 Relay 配置。已有的 `--article`、`--model` 和 `--shared` 调用方式仍可用。

## 带教与标记候选位置

`train` 打印会话 ID。带教先读 `overview`，再用返回的 `leaf` 固定分支，按需查看命令、最终回复或单条证据。

```sh
node bin/practicum.mjs observe --session "$SESSION_ID" --view overview
node bin/practicum.mjs observe --session "$SESSION_ID" --turn "$LEAF" --view calls
node bin/practicum.mjs observe --session "$SESSION_ID" --turn "$LEAF" --view reply
node bin/practicum.mjs observe --session "$SESSION_ID" --turn "$LEAF" --entry "$RESULT_ENTRY" --lines 20:35
node bin/practicum.mjs resume --session "$SESSION_ID" --prompt "请补充读者需要的背景"
node bin/practicum.mjs candidate --session "$SESSION_ID"
```

`retry --session ID --turn TURN --json` 从 `observe` 返回的用户轮次 `turn` 之前派生新会话。省略 `--prompt` 时重放单条纯文本指令，改写指令或原轮含附件时传 `--prompt`。若需要复现写入之前的文件状态，先准备对应版本的任务目录，再传 `--task`。原会话和原候选可继续查看。回滚和纠错的选择见 [带教动作](agent-feature-map.md#带教动作)。

`overview` 显示首行预览和前十次调用，`calls` 给出完整调用清单、命令预览及对应的 `result_entry`。用调用的 `entry` 展开参数。行号从 1 开始且包含两端，省略 `--lines` 时读取前 40 行。直接调用 `observe` 仍返回本轮的完整可见事件。`previous_turn` 可用来查看上一轮。实际稿件从项目自己的内容工具读取。

`resume` 沿用原会话、已记录的目录和项目配置。省略 `--prompt` 回到 Pi 界面。早期会话若缺少任务路径，续接时用 `--task` 和必要的 `--shared` 补齐。会话 ID 也可以换成 JSONL 路径，使用自定义状态目录时传相同的 `--state`。

脚本可给 `train`、`resume`、`retry`、`evaluate` 和 `run` 带上 `--json`。Pi 输出走 stderr，成功时 stdout 返回一份 JSON，含 `session`、`run_record` 和 `session_file`（Pi 未保存会话时为 `null`）。可直接用 `session` 调用下一步，或将日志和同目录的 `run.json` 一起保存，以便按本次任务统计 usage。

`candidate` 把本轮完成的回复写入会话目录的 `candidate.json`。用 `--at` 可选中历史回复。候选记录标明对应分支的摘要，供后续验收使用。观察结果以 Pi 已写入的会话为准。

## 上岗验收

用带教时没见过的输入。`evaluate` 从该带教会话的 `candidate.json` 派生独立会话，终端打印新的验收会话 ID。

```sh
node bin/practicum.mjs evaluate --session "$TRAINING_ID" \
  --task /path/to/new-task --artifact output.json --prompt "请完成这项任务并写入 output.json"
node bin/practicum.mjs observe --session "$TRIAL_ID" --view overview
node bin/practicum.mjs verdict --session "$TRIAL_ID"
node bin/practicum.mjs verdict --session "$TRIAL_ID" --result pass
```

`--artifact` 是任务目录内的相对路径，可指定已有文件，例如 Relay 的 `processed.json`。验收检查新会话已完成回复，产出存在、内容有变化且格式有效。`.json` 默认检查 JSON，其余检查非空 UTF-8 文本。用 `--format` 可显式选 `json` 或 `text`。

省略 `--result` 只查看检查结果。带教者检查内容质量后记录 `pass` 或 `fail`，可附 `--note`。`verdict.json` 保存结论、任务目录、产出检查及实际试跑的候选位置。通过后将这份记录交给 `freeze`。未通过时回原会话带教后重新试跑。

## Pi 1.6.0 候选环境

用 `build --pi-version 1.6.0` 构建文件清单镜像，或同时传入 `--relay <checkout>` 构建 Relay 镜像。用 `--project projects/file-inventory-pi-1.6.0.json` 或 `--project projects/relay-pi-1.6.0.json` 预检和开训。已冻结的版本按原配置和镜像启动。

## 冻结和复用

`freeze` 从通过的验收记录定位考前的带教分支，并校验分支摘要。继续带教或更换候选后，原验收依然指向当时的版本。

```sh
node bin/practicum.mjs freeze --verdict /path/to/trial/verdict.json --name editor-v1

node bin/practicum.mjs run --name editor-v1 \
  --project projects/relay.json \
  --task /path/to/new-article-workspace

node bin/practicum.mjs metrics --session /path/to/run-session.jsonl
```

派生时沿用训练时选定的项目配置和镜像。状态默认存在仓库的 `.lab/`，可用 `--state` 指定。每个命名版本保存 `session.jsonl`、`manifest.json` 和对应的 `verdict.json`。每次 `run` 校验快照和验收记录，并创建新的会话目录。同名版本需另取版本名。

如果原带教会话搬过目录，可以在冻结时用 `--session` 指向原始 JSONL。按回复 ID 手动冻结的旧入口也可用，见 `freeze --help`。

## 上岗和派活

把通过验收的版本绑定到岗位。切换版本时再次执行 `activate`，后续任务使用新绑定。

```sh
node bin/practicum.mjs activate --role relay-editor --name editor-v1 --project projects/relay.json
node bin/practicum.mjs run --role relay-editor --task /path/to/new-article --prompt "请加工当前文章"
node bin/practicum.mjs status --role relay-editor
node bin/practicum.mjs status --session "$RUN_ID"
```

启动时会打印会话 ID。每次派活记录冻结版本、快照摘要、目标任务目录和运行状态。不同任务使用各自的目录。自动派活从 Pi 事件记录完成、取消、截断或失败。交互派活按进程退出结果记录。用 `observe` 和任务目录核对交付。重试时用记录里的 `checkpoint.name` 指定原版本，得到新的会话 ID。

## 迁移和核对

传包前在目标机用同一项目配置运行 `doctor --target --platform <linux/arch>`，平台填来源端预检的 `image.platform`。允许镜像尚未导入。原生架构可直接通过，跨架构会检查本机 Linux 可见的仿真注册。实际能否启动，以导入后的派工为准。

在来源环境使用冻结时的项目配置导出。若它是当前项目的 `practicum.json`，可省略 `--project`。

```sh
node bin/practicum.mjs export --name editor-v1 --project projects/relay.json --out ./editor-v1-bundle
```

把整个目录复制到兼容原镜像架构的目标 Podman 环境。迁移包保存快照、运行配置、对应的验收记录和原镜像。目标环境配置自己的模型凭据、任务目录和共享资料库。

```sh
node bin/practicum.mjs import --bundle ./editor-v1-bundle
node bin/practicum.mjs run --name editor-v1 --task /path/to/new-task --shared /path/to/local-library
```

导入会校验快照、配置、验收记录和镜像归档，再核对加载后的镜像 ID。已有同名版本或冲突镜像标签时会停下。试跑使用包里的项目配置，终端打印新的会话 ID。验收时用 `observe` 核对新任务，并检查结果写入目标任务目录。如果项目从未配置共享资料，可以省略 `--shared`。

[查看验收记录与复测方法](verification.md)。命令与校验逻辑见 [Practicum CLI](../bin/practicum.mjs)。
