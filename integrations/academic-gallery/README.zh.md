# Academic Gallery

[English](README.md) | 中文

Academic Gallery 在 DeepSeek Harness 桌面版和网页版的侧栏中提供论文库。可在面板中搜索已导入的论文，在浏览器里打开交互教程。

## 启用插件

Academic Gallery `0.1.2` 支持 DSH `0.2.3-alpha.3` 以及从 `0.3.0-rc.1` 开始的 `0.3.x` 系列。如果桌面版已链接到这个目录，重启应用即可加载新版插件。首次安装时，先初始化桌面版配置并退出应用，再进入 DSH 仓库，运行桌面版随附的 `dsh` 命令。

```sh
dsh plugin --profile desktop add "link:$PWD/integrations/academic-gallery"
```

重新打开桌面版。网页版使用独立配置时，可用 `dsh plugin --profile web add` 安装同一插件包。

## 导入论文

先完成教程的常规检查和生产构建，再进入 DSH 仓库导入成品。

```sh
node integrations/academic-gallery/import.mjs /path/to/tutorial_output \
  --source 'https://arxiv.org/abs/2005.14165v4' \
  --english-title 'Language Models are Few-Shot Learners'
```

导入器从 PaperSkill 项目的 `outlines.json` 读取标题和页数。其他静态项目用 `--title` 指定标题，可用 `--summary` 添加简介。导入器会复制 `dist/` 及其中用相对路径引用的资源，若有 `dist/thumbnails/cover.jpg` 则用作封面。导入时不会执行构建脚本。

目录和静态文件保存在 `$DSH_HOME/academic-gallery`，默认位置为 `~/.dsh/academic-gallery`。同一 arXiv 编号的不同版本、PDF 和摘要页共用一张卡片。DOI 忽略大小写，其他来源按规范化后的网址识别。再次导入同一篇论文会更新卡片并保留旧版资源。面板已打开时，刷新即可看到新导入的论文。若个别卡片损坏，面板会提示并继续显示其他论文。用原论文网址重新导入教程可恢复卡片。

只有所有者可以查看论文列表。浏览器通过独立的本机回环服务打开教程，每次启动都会生成新的网址令牌。阅读器允许加载教程自带的脚本、样式和资源，内容策略会拦截实时读取哔哩哔哩元数据等外部请求。

## 查看各版本的存储占用

运行 `node integrations/academic-gallery/storage.mjs` 可查看损坏的条目、总字节数和各版本的大小。`current` 列出当前使用该版本的卡片，`previous` 列出已知的历史关联。早期导入的旧版本可能没有卡片关联记录。

删除版本会永久移除其资源，仍在使用该版本的阅读页将失效。请先关闭这些页面。若要移除一个闲置版本，运行 `node integrations/academic-gallery/storage.mjs --remove <digest> --confirm <digest>`，两处都填入该版本的完整摘要值。只要有卡片损坏或仍在使用该版本，命令就会拒绝删除。导入不会自动清理旧版。

## 验证导入器

```sh
node --test integrations/academic-gallery/library.test.mjs
```
