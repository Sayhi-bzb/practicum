# Agent Training Lab

从一个验收过的 Pi 会话位置启动新的独立任务。Training Lab 负责复现训练起点。Relay 的案例、稿件反馈和上岗判断由 [Pi 培训与上岗](../infos/reading-lab/docs/pi-training.md) 定义，链接假定两个仓库并排放置。

## 启动训练

需要 Node 24、运行中的 Podman，以及通过环境变量提供的 `DEEPSEEK_API_KEY`。在项目目录放置 `agent-lab.json` 后，每次只需传入当前任务目录。也可用 `--project` 选一份配置。

```sh
node bin/lab.mjs build --relay ../infos

node bin/lab.mjs train \
  --project projects/relay.json \
  --task ../infos/reading-lab/.relay/training/openai-skills-v2
```

[Relay 配置](projects/relay.json)声明镜像、模型、容器工作目录、工具和 Skill，两次训练可以使用不同的宿主任务目录。当前任务可写，共享目录只读，只有配置中列出的 API key 变量会传入容器。共享目录的默认宿主路径相对于配置文件，可用 `--shared` 覆盖。Skill 路径指向镜像内文件，当前任务文件单独挂载。

[文件清单配置](projects/file-inventory.json)使用 Pi 基础镜像。先执行 `node bin/lab.mjs build`，再使用同一个 `train` 入口指定这份配置和一个包含 `input.txt` 的目录。Pi 将文件清单写到同一目录下的 `inventory.txt`。

找不到当前项目配置时，CLI 使用内置 Relay 配置。已有的 `--article`、`--model` 和 `--shared` 调用方式仍可用。

## 带教与标记候选位置

`train` 打印会话 ID。带教者用 `observe` 读取最近落盘的一轮，JSON 的 `events` 依次给出用户指令、助手工具调用、工具结果和最终回复。`--turn` 可指定任一 entry ID，`previous_turn` 可用来查看上一轮。

```sh
node bin/lab.mjs observe --session "$SESSION_ID"
node bin/lab.mjs resume --session "$SESSION_ID" --prompt "请补充读者需要的背景"
node bin/lab.mjs candidate --session "$SESSION_ID"
```

`resume` 沿用原会话、已记录的目录和项目配置。省略 `--prompt` 回到 Pi 界面。早期会话若缺少任务路径，续接时用 `--task` 和必要的 `--shared` 补齐。会话 ID 也可以换成 JSONL 路径，使用自定义状态目录时传相同的 `--state`。

`candidate` 把本轮完成的回复写入会话目录的 `candidate.json`。用 `--at` 可选中历史回复。候选记录标明对应分支的摘要，供后续验收使用。观察结果以 Pi 已写入的会话为准。

## 上岗验收

用带教时没见过的输入。`evaluate` 从该带教会话的 `candidate.json` 派生独立会话，终端打印新的验收会话 ID。

```sh
node bin/lab.mjs evaluate --session "$TRAINING_ID" \
  --task /path/to/new-task --artifact output.json --prompt "请完成这项任务并写入 output.json"
node bin/lab.mjs observe --session "$TRIAL_ID"
node bin/lab.mjs verdict --session "$TRIAL_ID"
node bin/lab.mjs verdict --session "$TRIAL_ID" --result pass
```

`--artifact` 是任务目录内的相对路径，可指定已有文件，例如 Relay 的 `processed.json`。验收检查新会话已完成回复，产出存在、内容有变化且格式有效。`.json` 默认检查 JSON，其余检查非空 UTF-8 文本。用 `--format` 可显式选 `json` 或 `text`。

省略 `--result` 只查看检查结果。带教者检查内容质量后记录 `pass` 或 `fail`，可附 `--note`。`verdict.json` 保存结论、任务目录、产出检查及实际试跑的候选位置。通过后将这份记录交给 `freeze`。未通过时回原会话带教后重新试跑。

## 冻结和复用

`freeze` 从通过的验收记录定位考前的带教分支，并校验分支摘要。继续带教或更换候选后，原验收依然指向当时的版本。

```sh
node bin/lab.mjs freeze --verdict /path/to/trial/verdict.json --name editor-v1

node bin/lab.mjs run --name editor-v1 \
  --project projects/relay.json \
  --task /path/to/new-article-workspace

node bin/lab.mjs metrics --session /path/to/run-session.jsonl
```

派生时沿用训练时选定的项目配置和镜像。状态默认存在仓库的 `.lab/`，可用 `--state` 指定。每个命名版本保存 `session.jsonl`、`manifest.json` 和对应的 `verdict.json`。每次 `run` 校验快照和验收记录，并创建新的会话目录。同名版本需另取版本名。

如果原带教会话搬过目录，可以在冻结时用 `--session` 指向原始 JSONL。按回复 ID 手动冻结的旧入口也可用，见 `freeze --help`。

## 上岗和派活

把通过验收的版本绑定到岗位。切换版本时再次执行 `activate`，后续任务使用新绑定。

```sh
node bin/lab.mjs activate --role relay-editor --name editor-v1 --project projects/relay.json
node bin/lab.mjs run --role relay-editor --task /path/to/new-article --prompt "请加工当前文章"
node bin/lab.mjs status --role relay-editor
node bin/lab.mjs status --session "$RUN_ID"
```

启动时会打印会话 ID。每次派活记录冻结版本、快照摘要、目标任务目录和运行状态。不同任务使用各自的目录。`completed` 表示 Pi 进程正常退出，可用 `observe` 和任务目录核对交付。重试时用记录里的 `checkpoint.name` 指定原版本，得到新的会话 ID。

## 迁移和核对

在来源环境使用冻结时的项目配置导出。若它是当前项目的 `agent-lab.json`，可省略 `--project`。

```sh
node bin/lab.mjs export --name editor-v1 --project projects/relay.json --out ./editor-v1-bundle
```

把整个目录复制到兼容原镜像架构的目标 Podman 环境。迁移包保存快照、运行配置、对应的验收记录和原镜像。目标环境配置自己的模型凭据、任务目录和共享资料库。

```sh
node bin/lab.mjs import --bundle ./editor-v1-bundle
node bin/lab.mjs run --name editor-v1 --task /path/to/new-task --shared /path/to/local-library
```

导入会校验快照、配置、验收记录和镜像归档，再核对加载后的镜像 ID。已有同名版本或冲突镜像标签时会停下。试跑使用包里的项目配置，终端打印新的会话 ID。验收时用 `observe` 核对新任务，并检查结果写入目标任务目录。如果项目从未配置共享资料，可以省略 `--shared`。

[查看验收记录与复测方法](docs/verification.md)。命令与校验逻辑见 [Lab CLI](bin/lab.mjs)。
