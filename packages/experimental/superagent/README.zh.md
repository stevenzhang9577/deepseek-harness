---
description: "在专用 DSH 会话中处理 GitHub 和可选飞书仓库任务，并通过本地面板查看工单进展。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-superagent

[English](README.md) | 中文

## 概述

使用 Superagent 接收 GitHub 和可选飞书中的仓库请求，将获准工作交给 DSH 会话，并在本地面板查看回复与交付。每项工单保留任务分配和后续消息记录。可以启用受控合并，让指定审查者在 GitHub 批准当前提交后，由插件合并工单拥有的拉取请求。

## 目录

- [使用这个包](#use-this-package)
- [了解实现](#understand-the-implementation)
- [延伸阅读](#further-exploration)
- [模型体验](#model-experience)
- [已知限制和后续工作](#known-limitations-and-deferred-work)
- [开发笔记](#dev-note)

-----

<a id="use-this-package"></a>
## 使用这个包

按照[部署指南](docs/006-deployment.md)创建专用 Web 配置、安装配置包并设置本地状态目录。以宿主所有者身份登录，再从侧栏打开 **Superagent**。在 **来源** 中配置仓库和执行账号，在 **策略** 中添加允许的请求者，在 **执行** 中选择工作目录与模型。开始工作前，概览会显示待完成的设置。

面板展示工单的执行、审查和交付。默认由人合并拉取请求。要启用受控合并，请配置独立审查者，并按[受控执行](docs/governed-execution.md)了解提案如何经过审查、完成或只读核实。

-----

<a id="understand-the-implementation"></a>
## 了解实现

<details>
<summary>实现细节，点击展开</summary>

[配置补丁](cordis.patch.yml)加载[宿主插件](src/index.ts)和两个会话预设。[运行时](src/app/runtime.ts)负责工单存储和待处理动作。宿主插件加载 GitHub 来源，也可按配置加载飞书来源。[受控合并服务](src/app/governed-merge.ts)将审批绑定到拉取请求的具体头提交，并在发出请求前记录合并意图。[管理面板](src/client/index.ts)通过宿主所有者认证使用环回 API。

</details>

-----

<a id="further-exploration"></a>
## 延伸阅读

[授权](docs/002-authorization.md) · [执行和恢复](docs/003-execution.md) · [面板](docs/005-panel.md) · [架构](docs/007-architecture.md) · [许可证](LICENSE)

-----

<a id="model-experience"></a>
## 模型体验

### 路由和执行会话

#### 模型能看到什么

路由会话会看到候选请求和工单更新。执行会话会看到任务分配、允许的后续消息、团队提示词及 `orchestrator_report` 等角色专用工具。配置审查者后，执行会话可通过 `orchestrator_request_merge` 提交符合条件的拉取请求。审查和合并权限来自宿主策略和 GitHub。

#### Token 影响

提示词配置和选定的对话上下文会进入相应会话的输入。受理请求可能使用一次单独的评估调用。各会话由所选模型处理自己的轮次和工具结果。

#### KV Cache 影响

路由和各执行会话各自保留会话历史。后续消息进入已分配的会话。修改提示词组成部分或角色工具可以改变对应会话的模型请求前缀。

## 已知限制和后续工作

<a id="known-limitations-and-deferred-work"></a>

- 配置包处理 github.com 上的一个仓库，需要专用 Web 配置和环回监听。飞书需要显式启用并配置。
- 受控合并覆盖工单拥有的拉取请求，以及审查者批准的具体提交。其他仓库操作仍受执行权限和 GitHub 分支保护约束。
- 如果合并响应丢失，且 GitHub 无法确认经批准的头提交已合并，回执会保留为待核实状态，并阻止再次发送该拉取请求的合并操作。

-----

<a id="dev-note"></a>
### 开发笔记

<details>
<summary>维护者参考，点击展开</summary>

此包源自采用 MIT 许可证的 [Superagent 原型](https://github.com/deepseek-ai/dsh-superagent-prototype)。

</details>
