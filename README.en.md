<div align="center">

# Agent Workflow

**Local-first AI coding workflows. Isolated Git worktrees. You decide what gets merged.**

[简体中文](README.md) · **English**

[![Release](https://img.shields.io/github/v/release/wangyufengsky/agent-workflow?label=download)](https://github.com/wangyufengsky/agent-workflow/releases/latest)
![Platform](https://img.shields.io/badge/platform-macOS%20arm64%20%7C%20Linux%20x64%20%2F%20arm64%20%7C%20Windows%20x64-informational)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

[Download](https://github.com/wangyufengsky/agent-workflow/releases/latest) · [Quick start](#quick-start) · [Screenshots](#screenshots) · [Development](#development)

</div>

Agent Workflow is an open-source desktop application for running AI-assisted software development with [opencode](https://opencode.ai). Choose a repository, pick a workflow, and describe a task. Follow the plan, inspect the changes and checks, then merge locally or create a GitHub pull request / GitLab merge request.

Each task gets its own branch and Git worktree. Tasks can run in parallel without editing your main working directory, and merging always requires your action.

![Agent Workflow home: start a task and see questions and permission requests in one place](docs/assets/readme/home.png)

*The screenshots show the project's existing Chinese-language interface. This English guide does not imply an English UI.*

## Why Agent Workflow?

- **A visible coding workflow:** follow planning, implementation, tests, and review on a step-by-step canvas.
- **Separate workspaces:** each task runs in an isolated branch and worktree; review its diff before delivery.
- **Human-controlled delivery:** merge, create a PR/MR, ask the AI to revise, or discard the result. There is no automatic merge.
- **One place for interruptions:** questions, command permissions, plan approvals, and failed tasks appear in the attention queue.
- **Start simple, customize when needed:** professional mode adds editable plans, workflow composition, roles, and a Git workbench.
- **Bring your model provider:** use providers authenticated through opencode. Provider usage may incur charges.

The app and its task data run locally. **Local-first does not mean offline inference:** model calls send relevant context to your configured provider. Optional hosting and network features contact their respective services.

## ClickHouse data source (v1.8.7)

Database connections now offer ClickHouse on the JDBC 0.9.8 driver. Use the HTTP(S) port (commonly 8123 / 8443) to test connections, browse tables and columns, and run a single read-only statement with row and time limits. Install Java 8 or newer and provide `clickhouse-jdbc-0.9.8-all.jar`. Under Settings → Databases, specify the file or a local Maven repository and check the driver. Leave both fields empty to detect the local repository automatically. [Driver setup](docs/24-databases.md#clickhouse)

## Oracle data source

Database connections also offer Oracle on the ojdbc8 23.26.4.0.0 JDBC driver (Oracle Database 12.1 or later). Use the service name (for example `FREEPDB1`) as the database, with the default port 1521. Install Java 8 or newer and provide `ojdbc8-23.26.4.0.0.jar`; under Settings → Databases, specify the file or a local Maven repository and check the driver. Schema browsing covers the current schema only, and TLS supports `off` or `verify` only. [Driver setup](docs/24-databases.md#oracle)

## Workflow permissions and desktop stability (v1.8.6)

Tasks set to Full Access use that choice during planning, execution, and review. Quitting the desktop app stops its managed OpenCode servers. The Start button stays in place once a workflow is selected, and long task titles wrap in lists.

## Resume project design sessions (v1.8.5)

After context compaction, the design session receives its chapter target and submission requirements again. It can retrieve the latest validation error and correct the chapter. If it still responds with text after one automatic reminder, the workbench lets you continue the same session or send more guidance. The choice survives a page refresh. Once the chapter is saved, generation moves on to the next chapter.

## Read-only Bash searches and comparisons (v1.8.4)

Project designs can automatically approve supported pipelines such as `grep | sort -u | comm` over files in the design inventory. The app checks each stage and input file. Output redirection, files outside the project, and unrecognized commands still require your approval.

## Approval settings for project designs (v1.8.3)

Choose an approval mode when creating a design, or change it from the outline or the workbench during generation. The next permission request uses the new mode, including requests from later chapters, retries, and reviews. You can automatically approve verified read-only operations. Approval cards that are already open still require your decision.

## Use project designs across workflows (v1.8.2)

- Ask the assistant which modules or transactions a file change could affect, or inspect the same preliminary impact in a task's delivery card. Impact screening and post-merge freshness checks run locally. Starting a Git review or an incremental design update through the assistant requires confirmation each time.
- Create presentations from a design, Git review, or version comparison. The presentation keeps a snapshot of its source material. Selected regression checks can also prefill a functional test task.
- Requirements breakdowns, detailed design tasks, and project Q&A can use a compact index of an existing design. The new data explorer template follows source evidence through tables, SQL mappings, and transaction boundaries. A linked database can supply table, column, and index metadata.

## Project design in Git reviews and version comparisons (v1.8.0)

- **Check whether a design is stale.** Open the design workbench to see how many files changed in the working directory and which chapters they affect. This check runs locally with zero model calls.
- **Review the business impact of a commit.** The Git workbench uses files, call relationships, and transaction flows from the design to identify potentially affected modules. The AI reviewer then checks those candidates against the target revision’s source and diff. Four tabs cover the overview, business impact, code findings, and regression checks.
- **Compare two revisions directly.** With `compare`, read the two selected commits’ source side by side and inspect changes to modules and transaction flows. The report shows how closely each design snapshot matches its endpoint. Existing `range` reviews still start at the merge base.
- **Update selected chapters.** Confirm the affected chapters you want to update. The workbench freezes the source when the update starts and saves each chapter’s previous version. The global baseline advances only after all affected chapters update successfully. A partial or interrupted run keeps completed work and flags the remaining chapters on the next check.
- **Share reports offline.** Export a commit review or a two-revision comparison as self-contained HTML that opens offline and requires no CDN.

## What can it do?

| Area | Capabilities |
| --- | --- |
| Coding workflows | Built-in workflows include features, bug fixes, unit tests, code review, refactoring, version comparison review, security review, warning cleanup, solution design, detailed design, requirements breakdown, and functional testing. Review and design workflows are read-only. |
| Java projects and IntelliJ IDEA | Inspect local and shared run configurations, test a module startup, or launch an IDEA Compound group with isolated ports. View diagnostics and per-service logs, then use the selected configuration in a functional test. |
| Functional testing | Generate cases for a module or import Markdown, text, Word (.docx), and Excel (.xlsx) cases. Follow requests and evidence per case, inspect revisions, and create linked fixes and reruns from the report. |
| Verification | Project checks such as tests and lint, AI review, acceptance checklists, and optional browser-based page checks. Inspect the results before merging. |
| Parallel work | Independent tasks, batch runs, scheduled workflows, and larger initiatives split into stages and work packages. Scheduled execution still leaves merging to you. |
| Delivery | File diffs, local merge strategies, GitHub PRs / GitLab MRs, and a feedback loop for selected review comments. |
| Browser preview | Start a preview in a task's worktree; inspect the same page the AI uses, with desktop, tablet, and phone sizes. |
| Project knowledge | Read-only questions about code, documents, and linked databases, with citations. Each knowledge conversation has its own approval mode. A new question delegated by the assistant inherits its conversation’s mode. Web search is separately controlled and off by default. |
| Project design | Explore modules and files, or filter transactions by code, channel and version. Trace fields and transaction boundaries back to cited source lines. AI can plan and generate chapters in separate sessions. The offline HTML report keeps the interactive graph and cited excerpts. |
| Assistant and documents | Use the in-app assistant, delegate text or image analysis to specialist agents, work with Word / Excel files, and create presentations for PowerPoint or PDF export. |
| Professional mode | Custom workflows and roles, plan editing, a Git workbench, read-only database access for AI, and usage / quality views. |

See the [Chinese user guide](README.md#使用指南) and [design documentation](docs/README.md) for the full feature set and operating details.

## Screenshots

These are existing repository screenshots, reused without altering the interface or displayed results. They illustrate the UI, not a new live-model test or a guarantee that a task has passed verification.

### Follow the task as it runs

The workflow canvas shows the steps; the side panel shows the current execution and report.

![Running task with an isolated example project, workflow steps, and execution details](docs/assets/readme/task-running.png)

### Review before delivery

Inspect the summary, changed files, and acceptance criteria before merging. In this example, acceptance items are still unverified and the delivery warning remains visible.

![Result card with changed files, unverified acceptance requirements, and merge and revision controls](docs/assets/readme/task-review.png)

[More screenshots: assistant, plan editor, initiatives, knowledge answers, presentations, and themes](README.md#界面导览).

## Download

Use [GitHub Releases](https://github.com/wangyufengsky/agent-workflow/releases/latest) for the latest stable packages and `SHA256SUMS.txt`.

| Platform | Availability |
| --- | --- |
| macOS, Apple silicon | Stable `.dmg` |
| Linux x64 / arm64 | Stable `.deb` and `.AppImage` |
| Windows 10 / 11 x64 | Unsigned x64 NSIS installer |

Packages are unsigned. Check the release source and checksum before installation. Windows CI covers builds, automated tests, and installed-app startup / shutdown; full real-model workflows and enterprise-network / credential behavior on physical Windows desktops remain to be validated. See [platform support and validation](docs/17-cross-platform.md).

Verify downloaded files against the checksum file from the same release:

```bash
# Linux
sha256sum -c SHA256SUMS.txt --ignore-missing

# macOS: print the package hash, then compare it with SHA256SUMS.txt
shasum -a 256 <downloaded-package.dmg>
```

Platform-specific installation and troubleshooting are in the [Chinese installation guide](README.md#安装). Linux `.deb` is recommended for Ubuntu / Debian; AppImage requires FUSE 2 and may need distribution-specific sandbox configuration.

## Quick start

### 1. Prepare Git and opencode

Install Git and a supported stable opencode version: **1.18.0 through 1.90.x**. This project recommends **1.19.0**, the version used for its build and tests. Prerelease opencode versions are not supported.

```bash
npm install -g opencode-ai@1.19.0
opencode auth login
```

Authenticate with at least one model provider. On Windows, use the full Git for Windows installation, including Git Bash.

### 2. Open the app and add a project

The first-run checks cover Git, opencode, available models, and credential storage. Add a local repository directory. Adding an unversioned directory can initialize Git, create a `.gitignore`, and make an initial commit.

The app infers project check commands, which you can adjust in project settings. On Linux, credentials use a supported system key service when available; an encrypted store protected by a master password is available otherwise.

### 3. Run a small task

Choose **直接开始** (Start directly), select a workflow such as **修 Bug** (Fix a bug), and describe a focused change. Optionally add attachments, acceptance requirements, or require plan approval before execution.

For example: “Fix the order timestamp so it displays in the user's time zone, and add a regression test.”

### 4. Inspect and deliver

Answer questions and permission requests in **需要你处理** (Needs your attention). Review the diff, checks, and acceptance requirements when the task finishes. Then choose **合并到 main** (Merge into main), **创建 PR** (Create PR), or **让 AI 再改改** (Ask AI to revise).

Creating a PR/MR requires a GitHub / GitLab remote and a configured hosting token. Do not paste credentials into assistant conversations; use the application's credential forms.

## Development

Requirements: macOS arm64 or Linux, **Node.js 24.19+ within the 24.x line**, **pnpm 10.28.0**, Git, and supported opencode.

```bash
git clone https://github.com/wangyufengsky/agent-workflow.git
cd agent-workflow
corepack enable
pnpm install
pnpm dev
```

| Command | Purpose |
| --- | --- |
| `pnpm dev` | Start the Electron app in development mode |
| `pnpm verify` | Type checks, lint, dependency / CSS / state-machine checks, unit and integration tests, and build |
| `pnpm e2e` | Browser E2E tests using FakeOpencode; walkthrough screenshots are written to `screenshots/walkthrough/` |
| `pnpm e2e:smoke` | Electron startup smoke test after `pnpm build`; no opencode required |
| `pnpm test:oc` | Integration tests with real opencode |
| `pnpm test:live` | Manual workflow tests with a real model; provider charges may apply |
| `pnpm dist` | Build unsigned installers for the current platform |

Database integration tests require Docker and `mysql:8.4`. Additional database images are optional; see the [testing standards](docs/07-testing-standards.md). FakeOpencode tests and screenshots are not evidence of real-model task success.

### Architecture

- **Desktop:** Electron main process in `apps/desktop`, with a backend utility process.
- **Backend:** Fastify and SQLite in `packages/server`, listening on `127.0.0.1`, with a managed `opencode serve` process.
- **Frontend:** React 19, TanStack Query, and React Flow in `apps/web`.
- **Shared contracts:** enums, errors, state machines, and operations in `packages/shared`.
- **Built-ins:** workflows, roles, and composition templates in `packages/builtin`.

Before contributing, read [AGENTS.md](AGENTS.md), [coding standards](docs/06-coding-standards.md), and [testing standards](docs/07-testing-standards.md). Most development documentation is currently in Chinese.

## License

The code is licensed under [Apache-2.0](LICENSE).

**Asset exception:** the temporary whale companion assets in `apps/web/public/companion/whale/` come from [PC2005-cloud/dsh-pet](https://github.com/PC2005-cloud/dsh-pet). They are not covered by Apache-2.0: their terms allow open-source use, prohibit commercial use, and require attribution. See [NOTICE](NOTICE).
