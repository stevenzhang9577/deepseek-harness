---
description: "在「研究」面板阅读和总结本地 Zotero 收藏集中的论文，对比文献证据并形成实验方案。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-research-workspace

[English](README.md) | 中文

## 概述

将「研究」加入本地 DSH 配置，即可浏览 Zotero 收藏集、阅读带原文链接的论文总结，并将观察记录到课题中。对比论文报告的评测条件，选一个研究想法，再编辑实验方案。本包需要手动启用，生成任务使用可写会话所选的模型。

## 目录

- [使用本包](#use-this-package)
- [了解实现](#understand-the-implementation)
- [延伸阅读](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延后事项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

将研究工作区包加入本地 Web 或桌面配置。在宿主机打开 Zotero Desktop 并启用 Local API。从 DSH 侧栏打开「研究」，选择一个个人收藏集并同步。后续更新使用同一个同步入口。书目信息和 PDF 原件由 Zotero 保存，DSH 保存导入的目录、解析页、阅读笔记、总结版本、研究课题和任务记录。

从源码构建后，可在仓库根目录将插件链接到 Web 配置。

```sh
dsh plugin --profile web add "link:$PWD/packages/experimental/research-workspace"
dsh --profile web
```

滚动当前视图时，「文献库」和「研究课题」标签始终可见。返回视图时会恢复它的滚动位置。

打开论文可阅读原件和带出处的总结。PDF 原件和可选取的文本共用翻页控件。可以高亮文本选段，把判断保存到课题，或在会话中讨论。引用指向确定的 PDF 版本和物理页码。文献库可以恢复上次读到的论文和页面。PDF 原件替换后，已保存的旧版页面文本仍可查看。

生成任务需要选一个正在运行的会话。每批默认可选 50 篇论文生成总结。任务逐篇处理，暂停会停止开始下一项。宿主重启后，可以在任务列表中选择正在运行的会话，继续中断的任务。失败项可以在原任务内重试。

每次文献对比默认可选 12 篇。当前正文不可用时，任务会暂停。请核对离线缓存或元数据后再继续。历史引用仅提供已保存的原文选段。每次生成的版本会列出所用来源和未纳入的正文。编辑方案后，Markdown 附录保留全文引用和未改动章节的引用。旧版本仍可查阅。

任务列表保留全部排队、运行、暂停、中断和失败的任务，以及最近完成的 40 个任务。

要查找收藏集以外的相关工作，可以在课题的相关工作搜索中输入查询词。DSH 只把该查询词发给配置的网页搜索提供方，并将返回的链接和可用摘录保存到课题。这些摘录可作为后续阅读的线索。已核验的 PDF 引用指向本地收藏集的原文选段。

-----

<a id="understand-the-implementation"></a>
## 了解实现

<details>
<summary>维护细节 · 点击展开</summary>

[包配置补丁](cordis.patch.yml) 加入一个 `research-workspace` 配置项。[宿主服务](src/index.ts) 管理状态和任务结果。[Zotero 连接器](src/literature.ts) 调用宿主机的本地 API，并用 PDF.js 提取页面文本。每份提取结果都通过 PDF 摘要值绑定 Zotero 提供的原始字节。[生成模块](src/generate.ts) 校验引用位置是否属于提供给模型的原文。

</details>

-----

<a id="further-exploration"></a>
## 延伸阅读

[配置与配置包](../../boot/app-boot/README.zh.md#profiles) · [右侧栏导航](../../../docs/subsystems/sidebar-right.zh.md)

-----

<a id="model-experience"></a>
## 模型体验

### 研究内容生成

#### 模型可见内容

用途为 `research-workspace` 的辅助调用接收任务指令和当前总结、对比或方案所需的材料。这些材料可以包含书目、解析选段、研究问题、研究者笔记和已保存的公开搜索结果。选定的可写会话会在日志中保留模型的完整输入和原始结果。

#### Token 影响

生成使用独立计费的模型调用。解析较长论文时可以先分批阅读，再汇总成稿。每次调用的提示字节数和生成 token 数受配置限制。

#### KV Cache 影响

研究请求使用独立的任务输入。执行任务时，相应会话的对话提示与工具列表保持原状。

## 已知限制与延后事项

<a id="known-limitations-and-deferred-work"></a>

- 同步范围为一个 Zotero 个人收藏集及其后代。宿主机上的 Zotero Desktop 提供目录和 PDF 原件。通过远程访问身份连接的用户无法打开研究工作区。
- PDF.js 提取文本层，扫描页和图片表格可能缺少文本。打开 PDF 原件需要在 Zotero 中访问对应版本。
- 实验方案用于描述评测设计。实验执行与指标采集属于另一项能力。

-----

<a id="dev-note"></a>
### 开发备注

<details>
<summary>供维护者参考 · 点击展开</summary>

无。

</details>
