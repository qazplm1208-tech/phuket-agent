# Changelog

## v2.0.3

- **蜂群运行器可靠性修复**：修正 DeepSeek Harness（`llm-pi-ai`）`reasoningEfforts` 档位映射（`low`/`medium`/`high`/`xhigh`/`max`/`ultra`/`persistent`）；修复 Codex 运行器在 Windows 下的沙箱策略以及 `--trust` / `-C` / `--add-dir` 参数传递；工作区供给改为无锁执行，非 Git 目录复制新增 512 MiB / 25,000 文件上限保护并跳过符号链接与目录联接（junction），文件锁改为按路径可重入的 `_file_lock`，并支持 `tasks=[]`。
- **纯官方原生音频/视频细节完善**：新增 `.wma` 支持与 `.webm` 流探测；超大或超长内联音频自动压缩（`-t 1195`）；严格遵循官方原生 `execution="auto"` 语义。
- **跨平台自包含静态 `ffmpeg 6.1.1` + `ffprobe`**：Windows x64 与 macOS arm64/x64 安装包内置静态 `ffmpeg`/`ffprobe`（`resources/bin/`，由 `scripts/fetch-ffmpeg.mjs` 拉取并通过 `extraResources` 打包），`swarm.json` 新增 `ffmpeg_dir`，媒体工具优先使用内置二进制再回退到系统 PATH。

## v2.0.2

- **原生 OpenAI 2026-12-11 Responses API 音频与视频理解（纯标准库 `swarm/swarm_engine.py`）**：新增工作区工具 `attach_media`，完整支持原生音频输入（`input_audio` 内联 Data URL / PCM / `/v1/files` 上传引用）与原生视频理解（`video_read` `client` + `server` 双模式、`input_video_reference`、`video_metadata_call*`、`video_read_call*` 工具往返）。
- **本地 `ffprobe`/`ffmpeg` 自动探测、安全客户端视频解码与自动兼容回退**：自动发现本地 `ffprobe`/`ffmpeg`，支持安全的客户端视频帧提取（先 `crop` 后 `scale`）与 WAV/M4A 音频切片；针对 Codex OAuth 中继端点自动降级为 `input_image` 关键帧 + 原生 `input_audio` 音轨兼容模式，并支持音频池路由缓存键（cache-key）自动重试。
- **多模态长会话与 WebSocket 续接加固**：面向多模态输入/工具输出全面加固 WebSocket 增量续接（`_WsOutputReplay`）、上下文压缩（compaction）、Token 估算以及最高 64 MiB 会话持久化。

## 2.0.1

- **全新极简黑白灰单色工作台（Vercel / Raycast 质感）**：全面去除亮/暗双主题中的大面积绿色底偏与荧光块，深色采用纯炭黑底（`#09090B`）+ 纯白高对比主按钮，浅色采用纯白/微灰底 + 纯黑主按钮，仅保留 6px 微小状态点指示运行/等待/异常；同步更新 Electron 启动背景消除启动闪绿。
- **启动自动刷新模型列表与 `swarm.json` 热同步**：每次打开应用自动在后台静默拉取各已启用 Profile 的最新模型（按版本倒序排序，自动识别 `gpt-6.3-astra` 等新模型），持久化并原子热同步至已部署的 `swarm.json`；「模型与引擎」页新增单色风「刷新模型」手动按钮。
- **支持 `ultra` 与 `persistent`（持久思考）档位**：扩展前后端校验、数据库迁移与纯标准库蜂群引擎 `VALID_EFFORTS`，完整支持向 OpenAI Responses、Codex 与 DSH 透传 `ultra` 及 `persistent` 档位。

## 2.0.0

- **全面重构为 Phuket Swarm 通用多代理蜂群工作台**：彻底移除旧版单子代理（`gpt-astra-subagent`）与多代理编排预览版（`phuket-harness`：分区总管 / 冲突板 / 工作日志）概念，统一为一套精简、高并发的 `phuket-swarm` MCP 架构（`swarm`、`post_message`、`read_board`、`swarm_wait`）。
- **无损自动升级迁移**：首次启动 v2.0.0 时自动将现有 v1.x 数据库中的默认连接、多分组 Profile、API 密钥、Phuket Switch 绑定、模型备注、Python 路径和部署目标无损迁移到统一的 `swarm` 配置（自动将 `astra-native` 映射为 `native`），不丢失任何配置。
- **跨客户端 9 端一键部署与旧版插件清理**：统一部署 `phuket-swarm` 至 Antigravity、Claude Code、Codex、Gemini CLI、DeepSeek Harness（`~/.dsh/cordis.patch.yml` 无损保留 `!!js` 与注释 + `~/.dsh/AGENTS.md`）、Cursor、Windsurf、OpenCode、Cline；提供一键「清理旧版插件」（`POST /api/swarm/cleanup-legacy`）安全移除旧 `phuket-harness` 与 `gpt-astra-subagent` 插件、MCP 条目和规则块（带本地备份），并保留历史用量归档只读查询。
- **实时蜂群工作台 API 与用量账本**：新增蜂群列表、目标/线程总览、成员状态与工作树清理（`inherit`/`share`/`branch`）、多频道实时留言板发帖与已校验截图预览、以及聚合实时 Swarm 会话与只读历史归档的统一用量统计（含按日趋势与模型拆分）。
- **OpenAI Responses WebSocket 默认启用 & Gemini Native 支持**：统一支持 `openai-responses`、`openai-chat`、`anthropic-messages` 与 `gemini-native` 四种协议及 `native` / `codex` / `claude-code` / `deepseek-harness` 四种 worker 运行器。

## 1.0.4

- **默认启用 OpenAI Responses WebSocket 长连接（Astra MCP v1.8.2）**：RFC 6455 客户端仅依赖 Python 标准库，兼容 `python -I -S`，支持 HTTP `CONNECT` 代理、TLS 证书校验、可取消的读取轮询和连接池复用。设置 `ASTRA_RESPONSES_TRANSPORT=http` 可切回 HTTP SSE。
- **增量 `previous_response_id` 续接与自动回退**：多步工具调用与同会话续聊复用连接，跳过服务端已有的模型输出，只发送新增的工具结果或用户消息。上下文压缩、历史前缀变化或上一响应为 `incomplete` 时，下一步发送完整历史；若生成前收到 `previous_response_not_found`，则新建连接全量重试一次。DeepSeek、Grok 等不支持 WebSocket 的模型直接使用 HTTP SSE；端点拒绝升级或首次请求在返回事件前断开时，也自动回退到 HTTP SSE。
- **Codex 运行器默认启用 WebSocket**：`phuket-harness` 为兼容的 OpenAI `openai-responses` 配置生成临时 `CODEX_HOME/config.toml` 时写入 `supports_websockets = true`；`openai-chat` 和已知不兼容的分组或模型不写入此项。

## 1.0.3

- **强化多代理编排触发与 MCP 顶层指令**：全部 9 个客户端的规则（含紧凑模板）均在首行明确默认优先触发 `phuket-harness` 多代理编排，适用于代码修改、独立脚本、软件安装、环境搭建、构建、测试与调试，不限于已打开的工作区。`phuket-harness` 与 `gpt-astra-subagent` 的 MCP `initialize` 响应新增不含密钥的 `instructions`；两者同时启用时，单子代理默认让位于多代理编排，避免规则冲突。
- **修复 `codex-cli 0.172.0` 运行器兼容**：移除已废弃的 `--full-auto`，改用显式 `--sandbox`：只读任务用 `read-only`，Windows 编辑或允许越界写入时用 `danger-full-access`，POSIX 默认编辑用 `workspace-write`。每次派单使用独立的临时 `CODEX_HOME`，避免本地 `config.toml` 中的自定义端点或 MCP 配置干扰；提示词通过 `stdin` 传入，不受命令行长度限制，并在派单时校验 OpenAI 协议兼容性。

## 1.0.2

- **后台静默更新（默认开启）**：启动 8 秒后自动检查更新，应用驻留期间每 4 小时再检查一次。Windows 安装版发现新版本后在后台优先差分下载并校验；遇到网络波动时静默回退，可手动重试，不弹窗。正常退出时自动静默覆盖安装（`/S`），不会为更新中断正在执行的子代理或编排任务。
- **就绪提示与一键静默重启**：更新就绪后，设置页、系统托盘和左下角版本徽章均有提示。可随时选择「立即静默重启安装」，也可在设置中即时开关后台静默更新。macOS 与便携版同样支持每 4 小时后台静默检查，并在发现新版本时提示手动下载。

## 1.0.1

- **Astra 子代理 Anthropic 协议缓存命中率修复（Astra MCP v1.8.1，来自 Phuket4189 / phuket-switch#3）**：在 anthropic-messages 协议下按滚动前缀策略在 system 块及最新 2 轮消息末尾打 cache_control: ephemeral 断点（总数不超过 4 个上限），将多轮工具调用场景下的缓存命中率由 3.7% 恢复至 95%+，不影响 openai-responses / openai-chat / gemini-native 链路。
- 重做多代理编排「模型绑定」面板：顶部快捷绑定栏始终可用，可从已配置的 Profile 或本机 Phuket Switch 分组一键点选模型，指定专属 Harness（运行器）与可选短说明，并在清单中逐行编辑或移除绑定。
- 左侧边栏加宽至 `220px`，品牌名「Phuket Agent」及「多代理编排」与「预览版」徽章保持单行显示。
- 运行器卡片用文字标明「已就绪」或「未检测到」，选中缺失的运行器时提示「未检测到 CLI」。本机分组不再重复平铺；子代理首页新增「保存配置」按钮与「未保存」徽章。
- 隐藏 Chromium 的 `select::picker-icon`，修复亮色与暗色主题下的双下拉箭头。协作监控空态更紧凑；每日用量图补充空态提示与纵轴刻度，以青绿和蓝色区分来源；教程弹窗打开时聚焦标题，改善键盘和读屏体验。

## 1.0.0

- **独立 Electron 桌面工作台**：采用青翠绿配色的现代极简主题，可切换亮色与暗色。默认使用独立数据目录 `~/.phuket-agent` 和本地端口 `15730`，不依赖 CC Switch，也不绑定特定目标站点。
- **分组与端点**：自动以只读方式探测本机 `Phuket Switch` 已配置的分组，无需重复填写 Key，也不会修改其数据库。未安装 Phuket Switch 时，可独立配置通用端点。
- **单子代理（`gpt-astra-subagent`）**：支持跨分组 Profile，可一键部署到 9 种客户端。可按模型设置上下文上限与分段压缩阈值；子代理开工前先与主代理核对目标、边界和交付要求。
- **多代理编排（预览版，`phuket-harness`）**：主代理负责分析规划，将编码委派给按任务动态命名的专家。可为模型填写短说明，派单时自由选模，并按模型或分组单独选择运行器（含官方 `dsh --profile headless --patch`）。各对话相互隔离，留言板按 FIFO 排队避免冲突，并自动记录工作日志。
- **分区总管（Zone Lead，默认关闭）**：启用后可按项目混用两层与三层结构：轻量项目由主代理直接派单，复杂项目由总管按子类别接管留言板、审阅派单与交付。主代理优先向总管询问技术细节，子代理遇到的卡点由总管整理上报。默认不跨板；只有主代理通过 `watch_categories` 明确点名其他分类时，才检查对应留言板。
- **用量与教程**：在同一份本地账本中合并统计子代理与多代理编排的用量。首次安装或版本更新后，首次打开工作台会自动弹出交互式使用教程；左侧边栏左下角也保留了常驻入口。
