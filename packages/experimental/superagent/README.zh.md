---
description: "和 Superagent 对话、继续本机编码会话，并管理仓库任务。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-superagent

[English](README.md) | 中文

## 概述

和 Superagent 讨论本地工作，交给 DSH、Codex、Claude Code 或 Antigravity（`agy`） 执行，并按原 ID 继续已保存的原生会话。面板也能复盘历史会话，或处理来自 GitHub 和可选飞书的仓库请求。

## 目录

- [使用这个包](#use-this-package)
- [了解实现](#understand-the-implementation)
- [延伸阅读](#further-exploration)
- [模型体验](#model-experience)
- [已知限制和后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用这个包

面板打开期间，工作台分别保留当前任务和归档的筛选、选中项、展开数量及滚动位置。拖动分隔线或用方向键调整列表宽度。展开工具记录可查看命令输出。选择「分析此会话」后，先预览再决定是否发送给模型。

按照[部署指南](docs/006-deployment.md)将 Superagent 安装到 Desktop 或专用 Web 配置。在侧栏打开 **Superagent** 即可进入[工作台](docs/005-panel.md#workbench)。按标题、项目、Agent 或最近进展搜索当前任务和归档会话。选中任务后，可以用 macOS「终端」接回 Claude Code 后台进程，加入 Codex 的共享轮次，继续已保存的会话，或预览交接单。也可以标记「稍后继续」，或设置闲置会话自动归档。

打开[本地对话](docs/005-panel.md#local-chat)可以问进度或安排任务，无需连接仓库。在聊天输入框按 **回车** 发送，按 **Shift+回车** 换行。面板打开期间，工作台和本地对话会为同一项运行中的任务保留同一份未发送指令。发送任务前先核对 Agent、目录、权限和任务指令。

在本地对话打开**托管 Codex**，一条消息就能委派多项任务。Superagent 会为每项任务匹配 Codex 项目，需要时创建项目，并留意自己发起的轮次有没有提问或长时间没有进展。在本地对话回复即可继续对应的原会话，也可以从任务回执在 macOS 桌面端打开它。

选择**会话分析**复盘历史证据，也可以从 DSH 会话操作菜单选择**用 Superagent 分析**。报告保存在本机，每条结论都可以打开对应证据。

打开**仓库自动化**管理工单。在 **来源** 中配置仓库和执行账号，在 **策略** 中添加允许的请求者，在 **执行** 中选择工作目录与模型。**概览**显示需要你处理的工单、部署和服务问题、当前执行容量及过去 24 小时的活动。

无论在**工作台**、**本地对话**、**会话分析**和**仓库自动化**之间切换，还是滚动页面内容，Superagent 顶部导航都保持在原位。

面板展示工单的执行、审查和交付。默认由人合并拉取请求。要启用受控合并，请配置独立审查者，并按[受控执行](docs/governed-execution.md)了解提案如何经过审查、完成或只读核实。

-----

<a id="understand-the-implementation"></a>
## 了解实现

<details>
<summary>实现细节，点击展开</summary>

[配置补丁](cordis.patch.yml)加载[宿主插件](src/index.ts)和受管会话预设。[运行时](src/app/runtime.ts)负责工单存储和待处理动作。宿主插件加载 GitHub 来源，也可按配置加载飞书来源。[受控合并服务](src/app/governed-merge.ts)将审批绑定到拉取请求的具体头提交，并在发出请求前记录合并意图。Desktop 和 Web 中的[管理面板](src/client/index.ts)通过宿主所有者认证使用环回 API。

宿主先筛选再分页。页面无变化时只返回标记，有变化时可复用上一版的行。GitHub 为每条读取失败的通知保留未读位置，超过重试期限后仍可补读。停止工单时会撤回尚未发出的追问。

同一受管会话的并发请求共用一次初始化。宿主先恢复重试历史，再按顺序处理读取期间到达的事件。模型提供方返回结果时，只有会话仍未记录模型选择，宿主才会应用角色默认模型。本地聊天每次最多读取会话快照末尾的 512 个事件。

</details>

-----

<a id="further-exploration"></a>
## 延伸阅读

[授权](docs/002-authorization.md) · [执行和恢复](docs/003-execution.md) · [面板](docs/005-panel.md) · [架构](docs/007-architecture.md) · [许可证](LICENSE)

-----

<a id="model-experience"></a>
## 模型体验

### 本地对话

#### 模型能看到什么

DSH 调度会话会收到你的对话、按需读取的历史和任务回执。每条回执都报告实际观察到的状态，`session`、`response` 和 `failure` 各自在有值时才出现。执行 Agent 会收到你确认的指令和按要求附带的 Git diff。跨 Agent 交接将编辑后的交接单发给新会话。继续同一个原生会话时沿用其历史。开启**托管 Codex** 后，调度会话可以读取项目名称和目录、分派任务，即使关闭面板也能收到任务提问、长时间无进展的提醒和执行结果。命令和文件审批由你决定。

#### Token 影响

调度会话和执行 Agent 分别请求模型。历史查询和可选的 Git diff 都有大小上限。原生会话使用原客户端配置的模型与账号。

#### KV Cache 影响

对话消息进入调度会话的 DSH 历史。对原生会话的跟进进入该会话自己的历史。本地搜索按标题、路径和会话 ID 匹配并排序后才限制结果数量。长摘录保留首尾。用 `before` 读取更早的记录，用 `message` 续读下一段。`sourcePartial` 表示来源本身省略了记录。

### 会话分析

#### 模型能看到什么

所选模型提供方收到你确认的文字摘录和问题，分析请求没有可运行的工具。原始记录保留在来源应用中。

#### Token 影响

每份分析发送一次有大小上限的输入。预览会标明记录不全或文本有截取的来源。

#### KV Cache 影响

每次分析独立请求，不会延长原始会话的模型历史。

### 路由和执行会话

#### 模型能看到什么

路由会话会看到候选请求和工单更新。执行会话会看到任务分配、允许的后续消息、团队提示词及 `orchestrator_report` 等角色专用工具。配置审查者后，执行会话可通过 `orchestrator_request_merge` 提交符合条件的拉取请求。审查和合并权限来自宿主策略和 GitHub。

#### Token 影响

提示词配置和选定的对话上下文会进入相应会话的输入。受理请求可能使用一次单独的评估调用。各会话由所选模型处理自己的轮次和工具结果。

#### KV Cache 影响

路由和各执行会话各自保留会话历史。后续消息进入已分配的会话。修改提示词组成部分或角色工具可以改变对应会话的模型请求前缀。

## 已知限制和后续工作

<a id="known-limitations-and-deferred-work"></a>

- 接入其他客户端启动的 Codex 轮次需要兼容的共享 App Server。Superagent 可以给自己启动的原生轮次追加指令。macOS 上首次登记项目目录时，Codex 桌面端可能要求你确认信任。在面板交接 Claude Code 后台会话时，先中断当前轮次，再按原 ID 继续。前台会话须先退出。Antigravity 使用 CLI 配置和原生权限规则，请在其当前轮次结束或停止后发送下一条指令。
- 仓库自动化处理 github.com 上的一个仓库，需要环回监听。飞书需要显式启用并配置。
- 受控合并覆盖工单拥有的拉取请求，以及审查者批准的具体提交。其他仓库操作仍受执行权限和 GitHub 分支保护约束。
- 如果合并响应丢失，且 GitHub 无法确认经批准的头提交已合并，回执会保留为待核实状态，并阻止再次发送该拉取请求的合并操作。

-----

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者参考，点击展开</summary>

此包源自采用 MIT 许可证的 [Superagent 原型](https://github.com/deepseek-ai/dsh-superagent-prototype)。

</details>
