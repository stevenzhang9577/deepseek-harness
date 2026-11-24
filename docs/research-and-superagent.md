# Research and Superagent in DeepSeek Harness

English | [中文](research-and-superagent.zh.md)

## Summary

Research helps a person read papers, check citations, and draft an experiment proposal from a local Zotero collection. Superagent handles repository work from GitHub or Feishu, carries a ticket across follow-ups, and can request a merge of a reviewed pull request. Both fit the DSH plugin model because their durable records and permissions belong to the domain that owns the work.

## Table of contents

- [What each plugin owns](#what-each-plugin-owns)
- [Porting decisions](#porting-decisions)
- [Validation scope](#validation-scope)

<a id="what-each-plugin-owns"></a>
## What each plugin owns

| Concern | Research | Superagent |
| --- | --- | --- |
| Entry and output | A person chooses a Zotero collection and a DSH Session, then reads papers, writes notes, or generates summaries and an editable proposal. | GitHub or Feishu supplies an event. Host policy admits work, a router associates it with a ticket, and a DSH worker session carries out its assignment. |
| Durable record | Zotero owns the catalog and original PDF. DSH stores extracted pages, reading state, research work, and job checkpoints. A citation binds a paper, PDF digest, physical page, and passage. Model request and result records stay in the selected Session. | The ticket store owns assignments, reports, pending effects, and merge receipts. An opted-in merge proposal binds the repository, ticket, pull request, and exact head commit. GitHub supplies review and merge facts. |
| Recovery | Completed items and revisions survive a restart. A person resumes interrupted generation or retries failed items with a writable Session. Earlier citations can still open saved extracted text after the original PDF changes. | A worker can reclaim pending ticket inputs. Once a merge intent is durable, a lost response leaves an uncertain receipt. A read-only GitHub reconciliation can confirm the exact head, and an uncertain receipt blocks another automated write. |

<a id="porting-decisions"></a>
## Porting decisions

Polaris combines literature discovery, synthesis, experiment execution, and manuscript review through a longer-running Voyage. The Research bundle brings the reading and study-design portion into DSH. Its related-work searches provide discovery leads. Full-text quotations must match material supplied to the model, and the summary labels the pages actually consulted. Running an experiment, collecting measurements, and advancing a manuscript require their own execution and evidence records. [Polaris overview](https://github.com/ZJU-REAL/Polaris/blob/6d9a4f4dd8abc639abcb4766c18a03c5b3c24acc/README.md) · [Research bundle](../packages/experimental/research-workspace/README.md)

The Superagent prototype gives tickets and authorization their own Host logic. The governed merge design adds a Host check to delivery. It rechecks that the ticket owns the pull request, that a configured independent reviewer approved its current head, and that GitHub reports it ready. The queue persists the intent before issuing a head-conditional merge. GitHub branch protection and the worker account's grants govern writes outside this merge path. The router and workers use separate DSH presets. [Prototype authorization](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/docs/002-authorization.md) · [Prototype execution](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/docs/003-execution.md)

The two plugins share DSH profiles, session lifetimes, and presentation conventions. Keep research results and repository actions in their own records. A generated claim needs source evidence; a merge also needs authority for a specific external write. A shared queue API alone cannot give either domain its validation or recovery semantics.

<a id="validation-scope"></a>
## Validation scope

The research path has synthetic Zotero fixtures, fixed model responses, Web replay, and isolated browser checks for PDF reading and citation navigation. Live Zotero content and real model output quality remain unverified. Superagent's governed path has simulated GitHub cases for stale reviews, changed heads, and interrupted responses. An isolated current DSH profile loaded the bundle, initialized empty state, and denied an anonymous management request. Live GitHub and Feishu delivery with service credentials requires a separate acceptance run. [Superagent bundle](../packages/experimental/superagent/README.md)
