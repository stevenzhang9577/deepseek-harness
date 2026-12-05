---
kind: upgrade-guide
description: "Superagent 拒绝旧受管会话中缺少其 Git 和命令环境的 Shell 调用。"
---

# 通过 Superagent 预设在受管会话里运行 Shell

[English](guide.md) | 中文

## 变更

Superagent 现在通过受管会话预设提供 Git 环境。此前，它为整个宿主进程设置该环境。使用标准预设创建的旧会话仍可打开查看。Superagent 会拒绝这些会话的 Shell 调用，防止命令使用宿主账号。

## 迁移

1. 打开已有会话时，保持 Superagent 配置包启用。
2. 在使用当前受管预设创建的会话里继续工作。如果原安装的主会话已锁定为标准预设，请使用独立的 `stateDir` [另建 Superagent 安装](../../../../packages/experimental/superagent/docs/006-deployment.md)。保留原状态和会话供查阅。
3. 在使用中的安装里打开 **Superagent**，确认其主会话显示 Superagent 路由预设。
