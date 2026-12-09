---
description: "Chat with Superagent, continue local coding sessions, and manage repository work."
kind: "package-bundle"
---

# @deepseek-ai/dsh-superagent

English | [中文](README.zh.md)

## Summary

Use Superagent to discuss local work, start tasks with DSH, Codex, Claude Code, or Antigravity (`agy`), and continue saved native sessions by their original IDs. The panel also reviews recorded sessions and manages repository requests from GitHub and optional Feishu.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Follow [Deployment](docs/006-deployment.md) to install Superagent in Desktop or a dedicated Web profile. Open **Superagent** in the sidebar to see the [workbench](docs/005-panel.md#workbench). Above recent progress, you can attach to a running Claude Code background process in macOS Terminal, join a shared Codex turn, continue a saved conversation, or review notes for a handoff to another agent. Save a session for later or set up automatic archiving for idle sessions.

Choose [Local chat](docs/005-panel.md#local-chat) to ask for progress or request a task without a repository connection. Press **Enter** to send or **Shift+Enter** to insert a newline. Review the proposed agent, folder, permissions, and instructions before sending. You can open a saved Codex task in its desktop app by its native session ID.

Choose **Session analysis** to review recorded evidence, or choose **Analyze with Superagent** from a DSH conversation's actions. Reports are saved locally and each finding opens its evidence.

Choose **Repository automation** to manage tickets. Set up the repository and agent account in **Sources**, supply the allowed requesters in **Policy**, and choose the worker directory and model under **Execution**. **Overview** shows tickets that need you, setup and service issues, current executor capacity, and activity from the past 24 hours.

The Superagent navigation stays in place as you switch between **Workbench**, **Local chat**, **Session analysis**, and **Repository automation** or scroll their content.

The panel follows tickets through work, review, and delivery. Merges remain manual by default. To enable the governed merge path, configure independent reviewers and use [Governed execution](docs/governed-execution.md) to follow a proposal through review, completion, or read-only reconciliation.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The [bundle patch](cordis.patch.yml) mounts the [Host plugin](src/index.ts) and the managed Session presets. The [runtime](src/app/runtime.ts) owns the ticket store and effects. The Host plugin mounts GitHub and, when enabled, Feishu. The [governed merge service](src/app/governed-merge.ts) binds approvals to a specific pull request head and records the intent before dispatch. The [management panel](src/client/index.ts) uses owner-authenticated loopback APIs in Desktop and Web.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

[Authorization](docs/002-authorization.md) · [Execution and recovery](docs/003-execution.md) · [Panel](docs/005-panel.md) · [Architecture](docs/007-architecture.md) · [License](LICENSE)

-----

<a id="model-experience"></a>
## Model Experience

### Local chat

#### What the model sees

The DSH supervisor receives your chat and its own tool results. Those tools retrieve requested history and task receipts or prepare a draft for review. Each task receipt reports its observed status and includes `session`, `response`, and `failure` only when each is available. The execution agent receives the approved instructions and any requested Git diff. A cross-agent handoff sends the edited notes to a new session; continuing the same native session uses its own history.

#### Token effect

The supervisor and execution agent make separate requests. Session lookups and the optional Git diff are bounded, and native turns use the native provider's model and account.

#### KV Cache effect

Chat messages extend the supervisor's DSH Session. Follow-ups to a native session extend that session's own history.

### Session analysis

#### What the model sees

The selected provider receives the confirmed excerpts and question in a tool-free request. Original histories remain in their source applications.

#### Token effect

Each analysis sends one bounded input. The preview shows when a source is partial or text has been clipped.

#### KV Cache effect

Each analysis is an independent request. It does not extend a source Session's model history.

### Router and worker Sessions

#### What the model sees

The router sees candidate requests and ticket updates. A worker sees its assignment, permitted follow-ups, team prompts, and role-specific tools such as `orchestrator_report`. With reviewers configured, the worker can submit an eligible pull request through `orchestrator_request_merge`. Review and merge authority come from Host policy and GitHub.

#### Token effect

Prompt configuration and selected conversation context contribute to each Session's input. Request admission can use a separate assessment call. The Session's selected model accounts for its own turns and tool results.

#### KV Cache effect

The router and each worker have separate Session histories. Follow-ups extend the assigned Session. Changing prompt parts or a role's tools can change the model request prefix for that Session.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Active Codex control requires a compatible shared App Server. To take over a Claude Code background session from the panel, stop its current turn and resume by the original ID. Close a foreground Claude Code session before resuming it. Antigravity uses its CLI profile and native permission rules. Stop or finish an active turn before sending another instruction.
- Repository automation operates on one repository on github.com and requires a loopback listener. Feishu starts when explicitly enabled and configured.
- A governed merge covers a ticket-owned pull request and the exact commit its reviewer approved. Other repository operations remain subject to worker permissions and GitHub branch protection.
- When GitHub cannot confirm a lost merge response for the approved head, the receipt stays uncertain and holds further dispatch for that pull request.

-----

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

The package derives from the MIT-licensed [Superagent prototype](https://github.com/deepseek-ai/dsh-superagent-prototype).

</details>
