<p align="center"><img src="icon-180.png" width="88" height="88" alt="小纸条"></p>

# 小纸条 · dsh-sticky-recap

**切回一个对话时，输入框上方用一句话告诉你：上次停在哪儿、下一步做什么。**

[![npm](https://img.shields.io/npm/v/dsh-sticky-recap)](https://www.npmjs.com/package/dsh-sticky-recap) · [![GitHub release](https://img.shields.io/github/v/release/T0TT/dsh-sticky-recap)](https://github.com/T0TT/dsh-sticky-recap/releases) · [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE) · [![Market PR](https://img.shields.io/badge/market-PR%20open-6f42c1)](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/21601)

**安装**：已发布到 npm。DSH → 插件 → 添加插件，输入 `dsh-sticky-recap`；不需要本机有 git。完整步骤见[安装](#安装)。

![小纸条展开、收起并打开全览的演示](docs/demo.gif)

*截图来自隔离演示环境，对话内容为虚构的销售复盘示例。*

它解决的不是“把整段对话再总结一遍”，而是**切回来时不用重读**。每轮回答结束后，模型写一句 20–80 字的续聊提示，贴在输入框上方；点一下就能收起。你写的随手记、跨对话查找和 Markdown 导出都不调用模型，手写内容也不会进入会话日志或模型上下文。

- **一句话续聊**：区分正在回答、正在写、已有最新句、过期、未生成；过期会标“待更新”，不拿旧句冒充最新结果。
- **随手记**：写、改、删、按轮归属和导出都在本地完成；离开编辑区自动保存。
- **全览**：按轮查看小纸条和随手记，能跳到对应轮次；批量补历史会先给计划，执行才发请求。
- **本地优先**：只把插件状态写在 DSH profile 的 `plugin-data` 下；不另起服务，不引入遥测。

和会话统计类插件不同，小纸条不做 token／成本报表；它只保留一句续聊提示和你自己的随手记。

### English

A sticky-note recap for DeepSeek Harness: after each turn, a one-line card above the composer says where the task stopped and what the next move is, so switching between parallel conversations does not cost a re-read. Handwritten notes, per-turn overview, cross-session search and Markdown export are included; those operations never call a model, and handwritten text is not written into the session log or model context. The UI is Chinese-first. Install from npm with `dsh plugin --profile desktop add dsh-sticky-recap`, or use the release `.tgz`; no local git is required.

## 安装

最省事：已发布到 npm（[dsh-sticky-recap](https://www.npmjs.com/package/dsh-sticky-recap)）。在 DSH 里打开 **插件 → 添加插件**，输入：

```text
dsh-sticky-recap
```

或在命令行安装（把 `desktop` 换成你的 profile 名）：

```sh
dsh plugin --profile desktop add dsh-sticky-recap
```

**不需要本机有 git。** 也可以直接装 Release 里的 `.tgz`：

```sh
dsh plugin --profile desktop add https://github.com/T0TT/dsh-sticky-recap/releases/download/v0.10.3/dsh-sticky-recap-0.10.3.tgz
```

本机装了 git 时，也支持 GitHub 地址：

```sh
dsh plugin --profile desktop add github:T0TT/dsh-sticky-recap
```

安装后按宿主提示刷新页面；宿主侧逻辑变化时需要重启 DSH。市场收录 PR 已提交，等维护者合并后才能在插件市场里直接搜到。

> 没装 git 的机器用 `github:` 地址会在 pnpm 解析时失败（`git ls-remote failed`）；这是 pnpm 的依赖解析方式，不是插件代码的问题，改用 npm 包名或 `.tgz` 地址即可。

### 兼容性

- 主要验证环境：Windows、DSH Desktop 0.2.2-rc.3/rc.5、`desktop` profile；iPad 通过 dsh-mobile 0.8.6 远程访问。
- 其他 0.2.x 版本可以先试；如果输入框上方不显示，通常是客户端插槽版本不同。
- 宿主只使用 Node 内置模块；客户端是手写 bundle，使用 `conversation.input.dock`、`plugins.bundle.config` 插槽，不需要另起服务或额外构建。

## 快速使用

### 小纸条：收起不等于停写

还没有发送消息时，右上方只有“小纸条”胶囊。点它可直接切换本对话写／不写，不用先发一轮。发过消息后才出现“随手记”和“全览”，不等模型回答或生成小纸条。

| 操作 | 结果 |
| --- | --- |
| 发过消息后点绿色“小纸条”胶囊 | 展开或收起显示；收起仍是绿点，后台照常写 |
| 展开后点卡片末尾 `⋯` →“本对话不写” | 胶囊变灰，停止本对话后续自动生成 |
| 点灰色“小纸条”胶囊 | 恢复；只读已有内容，不补写最新一轮 |
| 要补写 | 卡片的“生成”或“更新”只补最新一轮；多轮用全览“补历史” |

按对话保留状态，重启仍在。**定时任务投递过的对话默认不写**，含任务新开和钉在已有对话上的两种。手动开启会记住；可在设置关闭这个默认规则。已经手动保存的状态仍优先。

卡片会区分正在回答、正在写、已有最新句、过期、未生成；过期提示“待更新”，不拿旧句冒充最新结果。“全览”在右上方，不在卡片行尾。单轮重试在全览里。

### 随手记：需要时再打开

- 发过第一条消息后，**没有记录且未手动保存过收展状态**的对话默认只显示灰点“随手记”胶囊。点开才出现输入框。已有记录或手动保存过的状态照旧。
- 有记录始终绿点；空白且展开也是绿点，空白且收起才是灰点。随手记收展不会改变小纸条开关。
- 在“这里我想”旁写内容，**离开编辑区自动保存**；收起前也会尝试保存，失败会保留草稿并提示。输入框一行起步，最多长到三行，更多内容在框内滚动。没有 200 字计数。清空不是删除；删除用记录旁的 `×`。
- 轮次菜单倒序，顶部显示“当前最新”。新草稿开始输入或明确选轮次后，归属固定，不跟下一轮漂移。可选实际轮次，包括正在回答、尚未生成小纸条的轮次。“查看原文”只是查看，不改归属、不丢草稿。
- 要看、改或删多条记录，点“全部记录”。也可在全览的“小纸条”视图按轮“记一条”，直接归到该轮。

![对话大纲：按轮查看小纸条和随手记](docs/screenshot-overview.png)

### 查找随手记和导出

- **跨对话查找**：设置的“随手记”区和全览“小纸条”页的“查找随手记”打开同一窗口。默认每个有记录的对话显示最近一条；关键词匹配对话标题或手写文字，不搜聊天正文或模型摘要。选择结果可打开原对话并定位对应轮次。
- **归档与缺失**：归档对话的随手记可查，须先自行恢复归档再跳转。已删除的对话不显示；资料查不全时会提示结果可能不完整，不把无法确认的会话作为可跳转结果，也不因此删除数据。
- **本对话 Markdown 导出**：“全部记录”面板里的导出，或全览“小纸条”页的 `⋯` →“导出随手记”。先保存草稿，再读最新记录，保存失败不导出。文件包含对话名称、ID、轮次、保存时间和手写原文，不含聊天或模型摘要。不做导入、标签、文件夹或跨对话批量导出。

## 全览与历史

- **小纸条视图**：按轮展示选定档位的句子和手写随手记；没有句子时只提示未生成，不用用户原话占位。生成与重试只对已完成轮次开放；正在回答的轮次也可以“记一条”。可选择生成档位和目标模型；指定模型失败不自动换下一家。
- **原文视图**：按轮显示“你问／它答”的预览，点行按需加载这一轮全文，保留换行。两种视图可往返定位同一轮并高亮，不自动展开原文、不生成小纸条。
- **窗口与菜单**：拖标题移动，拉左右下角缩放；放大／还原、重置位置和大小、补历史都在 `⋯`，导出仅在小纸条页。窗口位置和大小按浏览器保存，不按对话分开保存。
- **历史按档位保存**：进度、意图 + 进度、纯意图可各有一句，换档不会重写历史。旧记录没有档位时标“旧”，作为回退显示。只有在设置所选档位生成的结果才会更新卡片。
- **批量补历史**：`⋯` →“补历史”先选补缺或全部重做并查看计划。每批 1 / 2 / 3 / 5 / 8 / 全部，默认 3；“全部”按 12000 字输入预算分块。计划列调用次数、轮号、字数与 token 估算，**不调用模型**；执行才发请求，每批一次，可单独重试失败批次。不提供金额估价。

## 设置、诊断与状态板

设置在“插件 → 小纸条”的配置卡。小纸条与随手记各有实时预览，字号、背景不透明度共用，“上次停在”和“这里我想”可分别隐藏。

| 设置项 | 默认 | 说明 |
| --- | --- | --- |
| 启用小纸条 | 开 | 关掉停止生成小纸条，不影响随手记 |
| 模型来源 | 跟随会话 | 或选自带模型队列 |
| 参考轮数 | 2 | 1–6；越多，占用生成的 token 越多 |
| 输出风格 | 进度 | 进度／意图 + 进度／纯意图，换档不改历史 |
| 一句话多长 | 30 | 20–80 字的目标；模型输出另有 80 字硬上限 |
| 背景不透明度 | 100% | 20%–100%，不改变文字透明度 |
| 字号 | 标准 | 小／标准／大 |
| 显示“上次停在”／“这里我想” | 都开 | 独立控制两种标签 |
| 补历史每批几轮 | 3 | 和全览共用设置 |
| 定时任务的对话默认不写 | 开 | 显式保存过的小纸条状态优先 |

- **高级区**：自带模型队列可按提供方、模型排序。提供方与模型依序尝试，同一模型失败后通常冷却 10 分钟；冷却仅在内存里。可用魔搭、硅基流动、DeepSeek 预设，也可填 OpenAI 兼容地址。API Key 按提供方保存，浏览器不会收到明文。
- **测速与诊断**：测速、连通性测试会发真实模型请求。诊断统计当前运行的调用次数、耗时、token、最近 200 次调用和冷却原因；重启清零。诊断 JSON 不含 Key；诊断导出与随手记 Markdown 导出是两件事。
- **对话状态板**：设置底部按 DSH 工作区分组，可筛选全部／收起／关闭。归档默认隐藏，打开显示后才纳入范围。“全部恢复”遵守筛选；“全部撤销”只退回本页恢复过且仍是开启的行，仍遵守归档可见范围。撤销记录不跨页面或重启。两项都不生成、不取消归档；这里管理的是**小纸条**状态，不是随手记收展。

## 数据和隐私

- 排查时以实际运行环境的 `DSH_HOME` / `DSH_PROFILE_DIR` 为准。

| 数据文件 | 内容 |
| --- | --- |
| `settings.json` | 设置及 API Key，备份时当作敏感文件 |
| `recaps.json`、`history.json` | 当前卡片缓存与按轮、档位保存的生成句 |
| `memos.json` | 按会话 ID 存放手写 `{id, text, turn, at}`，保留原文与实际轮号 |
| `conversations.json` | 小纸条会话模式，与独立的随手记 `memoFolded` 偏好 |

- 手写内容只在插件文件中持久化。随手记写入成功后才更新内存并报告成功；遇到坏文件或写入失败，不用空值覆盖原件。单条手动删除不留墓碑。
- 查找只读，用会话列表和摘要投影组织结果，不读整段聊天。孤儿清理需要可靠的完整会话集合；关闭页面、卸载会话或查询异常都不是删除证据。
- 自动生成、手动生成／更新／重试、实际执行补历史、测速和连通性测试会调用模型；打开对话、恢复、读原文、看计划、操作随手记不会。生成的请求只带生成所需的截断问答，不带随手记；自带模型时请求发往你配置的地址。

## 开发

- 宿主在 `index.js` 注册 `/api/sticky-recap/*` 路由；客户端 `client.js` 是手写 bundle，不依赖构建。
- 改宿主路由、默认值、生成或落盘逻辑后重启 DSH；只改客户端样式、文案和交互时刷新页面。
- 修改前先备份源文件，改后至少在真实页面核对一次；不同 DSH 版本的插槽和会话契约可能不同。

## 反馈

遇到问题请用 [Bug 报告](https://github.com/T0TT/dsh-sticky-recap/issues/new?template=bug_report.yml)；想加功能请用 [功能建议](https://github.com/T0TT/dsh-sticky-recap/issues/new?template=feature_request.yml)。报告里不要贴 API Key 或完整会话内容。

MIT，见 [LICENSE](LICENSE)。
