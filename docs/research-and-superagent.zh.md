# DeepSeek Harness 中的研究与 Superagent

[English](research-and-superagent.md) | 中文

## 概述

「研究」帮助用户从本地 Zotero 收藏集阅读论文、核查引文并起草实验方案。Superagent 承接来自 GitHub 或飞书的仓库任务，持续处理同一工单的后续消息，也可请求合并已审查的拉取请求。两者都适合以 DSH 插件交付，各自负责本领域的持久化记录和权限。

## 目录

- [两种插件分别负责什么](#what-each-plugin-owns)
- [移植设计](#porting-decisions)
- [验证范围](#validation-scope)

<a id="what-each-plugin-owns"></a>
## 两种插件分别负责什么

| 关注点 | 研究 | Superagent |
| --- | --- | --- |
| 入口与产出 | 用户选择 Zotero 收藏集和 DSH 会话，阅读论文、记录笔记，或生成总结和可编辑的方案。 | GitHub 或飞书提供事件。宿主策略判断是否受理，路由会话把事件关联到工单，执行会话完成分配的任务。 |
| 持久化依据 | Zotero 保存目录与 PDF 原件。DSH 保存抽取页面、阅读状态、研究内容和任务检查点。引文绑定论文、PDF 摘要值、物理页码和具体选段。模型请求和结果记录保存在所选会话。 | 工单存储保存任务分配、报告、待处理动作和合并回执。启用受控合并后，提案绑定仓库、工单、拉取请求和具体头提交。GitHub 提供审查和合并事实。 |
| 恢复 | 重启保留已完成条目和版本。用户用可写会话继续中断的生成任务，或重试失败项。原件更新后，旧引文仍可打开已保存的抽取文本。 | 执行进程可重新领取待处理的工单输入。合并意图落库后，响应丢失会留下结果待核实的回执。只读查询可以向 GitHub 确认指定提交，结果未明时会阻止自动再次写入。 |

<a id="porting-decisions"></a>
## 移植设计

Polaris 通过更长时程的 Voyage 串联文献发现、归纳、实验执行和论文评审。「研究」包把其中的阅读与实验设计纳入 DSH。相关工作检索提供阅读线索。全文引文需要匹配模型收到的材料，论文总结会标明实际参考的页码。运行实验、采集测量结果和推进论文需要各自的执行与证据记录。[Polaris 概览](https://github.com/ZJU-REAL/Polaris/blob/6d9a4f4dd8abc639abcb4766c18a03c5b3c24acc/README.md) · [研究包](../packages/experimental/research-workspace/README.zh.md)

Superagent 原型由宿主逻辑管理工单和授权。受控合并方案在交付时增加宿主核验，确认拉取请求归当前工单所有、当前头提交得到指定独立审查者批准，且 GitHub 报告可以合并。队列在发出以头提交为条件的合并请求前保存意图。此合并路径之外的写操作受 GitHub 分支保护和执行账号权限约束。路由和执行使用不同的 DSH 会话预设。[原型授权](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/docs/002-authorization.md) · [原型执行](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/docs/003-execution.md)

两种插件共用 DSH 的配置、会话生命周期和界面约定。研究产出和仓库操作由各自的记录负责。生成的论断需要来源证据，合并还需要对具体外部写操作的授权。即便采用同一个队列接口，两类任务仍需各自规定如何核验和恢复。

<a id="validation-scope"></a>
## 验证范围

研究流程已有合成 Zotero 样本、固定模型回复、Web 回放和隔离的浏览器阅读及引文跳转验证。实际 Zotero 内容和真实模型的生成质量待验证。Superagent 的受控合并已有模拟 GitHub 用例，覆盖失效的审查、头提交变更和响应中断。隔离的当前版 DSH 配置已加载此包、初始化空状态并拒绝匿名管理请求。使用服务凭据的真实 GitHub 和飞书交付需单独验收。[Superagent 包](../packages/experimental/superagent/README.zh.md)
