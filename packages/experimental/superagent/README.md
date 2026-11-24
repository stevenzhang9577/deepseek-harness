---
description: "Handle GitHub and optional Feishu repository work in dedicated DSH Sessions and review ticket progress in a local panel."
kind: "package-bundle"
---

# @deepseek-ai/dsh-superagent

English | [中文](README.zh.md)

## Summary

Use Superagent to receive repository requests from GitHub and optionally Feishu, assign authorized work to DSH Sessions, and follow replies and delivery in a local panel. Each ticket retains its assignment and follow-up history. You can opt in to merging a ticket-owned pull request after a configured reviewer approves its current commit in GitHub.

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

Follow [Deployment](docs/006-deployment.md) to create a dedicated Web profile, install the bundle, and configure the local state directory. Sign in as the Host owner and open **Superagent** from the sidebar. Set up the repository and agent account in **Sources**, supply the allowed requesters in **Policy**, and choose the worker checkout and model under **Execution**. Overview shows any setup requirement before work starts.

The panel follows tickets through work, review, and delivery. Merges remain manual by default. To enable the governed merge path, configure independent reviewers and use [Governed execution](docs/governed-execution.md) to follow a proposal through review, completion, or read-only reconciliation.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The [bundle patch](cordis.patch.yml) mounts the [Host plugin](src/index.ts) and two Session presets. The [runtime](src/app/runtime.ts) owns the ticket store and effects. The Host plugin mounts GitHub and, when enabled, Feishu. The [governed merge service](src/app/governed-merge.ts) binds approvals to a specific pull request head and records the intent before dispatch. The [management panel](src/client/index.ts) uses an owner-authenticated loopback API.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

[Authorization](docs/002-authorization.md) · [Execution and recovery](docs/003-execution.md) · [Panel](docs/005-panel.md) · [Architecture](docs/007-architecture.md) · [License](LICENSE)

-----

<a id="model-experience"></a>
## Model Experience

### Router and worker Sessions

#### What the model sees

The router sees candidate requests and ticket updates. A worker sees its assignment, permitted follow-ups, team prompts, and role-specific tools such as `orchestrator_report`. With reviewers configured, the worker can submit an eligible pull request through `orchestrator_request_merge`. Review and merge authority come from Host policy and GitHub.

#### Token effect

Prompt configuration and selected conversation context contribute to each Session's input. Request admission can use a separate assessment call. The Session's selected model accounts for its own turns and tool results.

#### KV Cache effect

The router and each worker have separate Session histories. Follow-ups extend the assigned Session. Changing prompt parts or a role's tools can change the model request prefix for that Session.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- The bundle operates on one repository on github.com. It requires a dedicated Web profile and a loopback listener. Feishu starts when explicitly enabled and configured.
- A governed merge covers a ticket-owned pull request and the exact commit its reviewer approved. Other repository operations remain subject to worker permissions and GitHub branch protection.
- When GitHub cannot confirm a lost merge response for the approved head, the receipt stays uncertain and holds further dispatch for that pull request.

-----

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

The package derives from the MIT-licensed [Superagent prototype](https://github.com/deepseek-ai/dsh-superagent-prototype).

</details>
