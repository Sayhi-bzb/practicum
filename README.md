# Practicum

Practicum is a CLI for **coaching Pi agents and reusing an approved point in their conversation**. Coach an agent on an example, try the resulting branch on a separate task, then freeze that branch and launch new jobs from it.

**Coach** → **Trial** → **Freeze** → **Dispatch**\
　　　　　　　　　　　　　└─ **Export / import**

- **Coach with focused evidence.** Inspect a turn's overview, tool calls, final reply, or selected lines. Give feedback in the same session, or retry from before a turn in a new branch.
- **Freeze a version.** A trial starts from the marked candidate in a separate task directory. After a reviewer records a passing verdict, the checkpoint pins the source branch, model, launch profile, and container image.
- **Dispatch independent jobs.** Start from a named checkpoint or the active version for a role. Inspect the resulting session, run status, and provider-reported token usage. A bundle carries the checkpoint, project configuration, and image to another Podman host.

## Quick start

Use Node.js 24 or newer, a running Podman engine, and an exported `DEEPSEEK_API_KEY` for the bundled file inventory example. The example builds a Pi image, starts a training session, and writes `inventory.txt` to a temporary task directory.

```sh
git clone https://github.com/Sayhi-bzb/practicum.git
cd practicum
npm ci --ignore-scripts

node bin/practicum.mjs build
node bin/practicum.mjs doctor --project projects/file-inventory.json

task=$(mktemp -d)
printf 'report.pdf\nnotes.md\n' > "$task/input.txt"
node bin/practicum.mjs train --project projects/file-inventory.json \
  --task "$task" --prompt 'Copy the file names from input.txt into inventory.txt.' --json
cat "$task/inventory.txt"
```

Use the returned `session` with `observe --session <id> --view overview`. Use a fresh task directory for the trial. The [usage guide](docs/usage.md#上岗验收) takes the trial through approval, freezing, and dispatch.

## Documentation

| Topic | Reference |
| --- | --- |
| Setup, coaching, approval, dispatch, and migration | [Usage guide (中文)](docs/usage.md) |
| Commands and handoffs for agents | [Agent feature map (中文)](docs/agent-feature-map.md) |
| CLI options | `node bin/practicum.mjs <command> --help` |
| Portability and cache measurements | [Verification record](docs/verification.md) |

The default training image uses Pi 1.0.0. Pi 1.6.0 is available via the [candidate profiles](docs/usage.md#pi-160-候选环境). Provider cache hits depend on the model and environment. The verification record gives the measured configurations and remaining coverage.

## Tests

`npm test` runs the CLI tests with a simulated Podman interface. Run `PI_TEST_BIN=pi npm test` to include the installed Pi CLI against a local mock model endpoint.
