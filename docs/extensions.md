# 扩展详细说明

[返回 README](../README.md)

各扩展的用法、配置与行为边界。安装步骤和常用命令见 README；模块职责与维护约束见 [扩展规则](../extensions/AGENTS.md)。

## 安装与迁移

推荐通过 [README 中的 Git 包命令](../README.md#安装与更新) 安装和更新。Pi 管理的包目录只存放分发代码；更新可能重置并清理整个包目录，个人密钥、配置和自定义修改不要保存在其中。

从旧的手动复制方式迁移，只需处理一次：

1. 如果曾使用旧 `.env` 或 `~/.pi/agent/config/pi-extensions/.env.web-search`，`web-search` 现已改为 JSON 配置，不再读取 `.env` 文件；请按 [`web_search.example.json`](../extensions/web-search/examples/web_search.example.json) 与 [`web_search_auth.example.json`](../extensions/web-search/examples/web_search_auth.example.json) 在 `~/.pi/agent/` 下准备 `web_search.json` 和 `web_search_auth.json`（DeepSeek 默认直接复用 Pi `auth.json` 中的 `deepseek` 凭据，无需重复填写）。
2. 将旧安装中本仓库已有的入口 `.ts` 文件移到 Pi 自动发现目录之外备份，避免旧副本与包同时注册命令和工具。只处理 README 表中列出的扩展入口，保留其他扩展、个人规则和配置。辅助目录可能被其他扩展共用，无需删除。
3. 执行 README 中的 `pi install` 命令，再重启 Pi 或执行 `/reload`。使用 `pi list` 确认包已登记。
4. 后续只更新包；个人配置继续从固定用户目录读取。

文中的 `~/.pi/agent` 指 Pi 当前使用的 agent 目录；设置了 `PI_CODING_AGENT_DIR` 时，个人配置与 Pi 凭据随该目录解析。`/anim` 样式仍保存在该目录的 `settings.json` 中。

## auto-summary

文件：[`extensions/auto-summary.ts`](../extensions/auto-summary.ts)

- 注册 `/summary`（无参数）：保存当前分支最近一条有文本的助手回复，保留其正文。已有会话名时不调用模型；未命名时先复用 `/n` 的命名逻辑生成标题。
- 注册 `/summary [instructions]`：使用当前模型把当前分支整理成完整 Markdown 文档，参数直接作为整理要求传给模型（无任何旗标，不存在 `--generate` 或 `-g`）。
- 文件名经过 Windows 安全清理，并以 `-v1.md`、`-v2.md` 的版本形式创建，绝不覆盖已有文件。
- 两种模式都复用已有会话名；未命名时增加一次命名请求，保存成功后才设置会话名，并保留请求期间由其他命令设置的名字。命名失败、取消或写入失败时不设置新名字。生成文档的一级标题与所选标题一致；无参数保存不替换原回复标题。
- 生成模式会对会话内容做有界截断，并在超过输入预算时保留开头和最近内容。输出额度采用模型的 `maxTokens`，由 Pi 按实际上下文空间约束，不再固定限制为 16,384 tokens；达到输出上限时提示文档可能不完整。
- TUI 中通过 Pi 原生 `BorderedLoader` 显示等待状态，可用 Esc 取消命名/生成；处理结束前会阻塞会话/分支导航。通过 Pi 的原生模型注册表发起请求，复用调用时的认证、服务地址和虚拟模型路由；即使回复失败或被取消，也会先记录有效用量，再决定是否写文档。辅助模型用量通过 Pi 1.8.0 原生 `pi.appendUsage()` 记账，包含实际响应的供应商、模型、币种和结果；命名与正文生成分别记账。

## powershell-bash

文件：[`extensions/powershell-bash.ts`](../extensions/powershell-bash.ts)

- 在 Windows 上将 Pi 的 `bash`、原生 `powershell` 工具和 `!` / `!!` 执行接入同一个经过验证的 PowerShell Core 7+ 执行器（默认 `pwsh.exe`，可通过 `PI_POWERSHELL_EXE` 覆盖），Windows PowerShell 5.1 不受支持。原生 `powershell` 保持按需启用，可通过 Pi 的 `--tools`、`defaultTools` 或工具选择 API 启用。
- 对命令做 AST 解析，拦截以显式旧版 PowerShell 为目标的调用；输出为 UTF-8 纯文本流，非终止性 cmdlet 错误会使命令以失败退出码结束，并为非用户 `!`/`!!` 调用注入非交互式子进程默认环境；采用惰性落盘日志（超过 50 KiB 或超时/取消/失败时写入临时日志）并按进程自动清理过期日志。
- 普通 Windows 子进程由 kill-on-close Job 持有直到退出；直接以 WSL 为目标的调用使用客户端进程树清理。默认超时 120 秒；会话关闭时会等待在跑的命令结束。
- 结果附带 `execution` 状态：操作 ID、管理进程 PID、起止时间、耗时、退出码、日志位置和清理范围。摘要区分成功、非零退出、超时及取消；单个输出日志上限 64 MiB。状态描述的是被观测的管理进程，不能证明提权进程、WSL Linux 后代或业务修改已经完成。
- `/harness tools` 查看工具注册、启用与嵌套可调用情况；`/harness execution [操作ID]` 查看已记录的执行状态，省略 ID 显示最近五次。命令不自动启用工具，也不查询当前 OS 进程状态。
- 每轮提供当前 `run-script` 可用性；本包不提供 `run-script` 入口，若没有另外安装，应先保存脚本、显式检查语法，再按路径执行。直接调用外部程序后需立即检查 `$LASTEXITCODE`；cmdlet 的 fail-fast 不会自动传播所有原生程序失败。

## tps-status

文件：[`extensions/tps-status.ts`](../extensions/tps-status.ts)

> 实现对齐 [deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)

- 在 TUI 中测量最近一条已完成助手回复的解码速度，通过 `ctx.ui.setStatus("tps", ...)` 发布到状态栏。
- 计时窗口为首个非空文本/思考增量（或带名称/参数的工具事件）到 `message_end`，排除首字延迟（TTFT）与工具执行时间。
- 等待输出、思考中、生成中显示对应状态。仅使用供应商输出 token 用量；实时 `~` 值只在用量增长时更新，节流 400 ms，不因累计数不变而重新计算出下降速度。超过 1.5 秒未增长时，在下一事件恢复阶段文字，没有后台刷新定时器。
- 少于 250 ms 的计时窗口显示“短样本”；已知存在隐藏思考或报告了推理用量却未观测到思考增量时显示“计时不全”；无法测量时显示 `TPS —`。取消、错误及延迟回复不保留临时速度，模型或会话切换会清除状态。客户端观测仍可能受服务端缓冲及未报告的隐藏推理影响。

## anim-compaction

文件：[`extensions/anim-compaction.ts`](../extensions/anim-compaction.ts)

- 上下文压缩触发时（手动 `/compact`、阈值自动、溢出恢复），在 TUI 中通过 `AnimBorderEditor`（继承 `CustomEditor`）把动画直接嵌入编辑器顶部边框，替换内置 `CompactionStatusIndicator`（保留 `Esc` 取消、`↑ N more` 滚动溢出提示及其他非压缩状态）；若已注册其他自定义编辑器，则自动回退到编辑器上方的 `aboveEditor` widget。内容包含旋转指示符 + 彗星条 / 均衡器波形 / 追逐点三选一，附带金色压缩耗时、待总结消息数、压缩前 token 数、自动/溢出触发徽标，以及宽度允许时的 `(escape to cancel)` 提示。
- 注册 `/anim` 命令切换样式（无参数弹选择列表并标记当前项，带参数直接设值），持久化写入 `settings.json`（保留其他键、拒绝损坏 JSON，序列化写入并经同目录临时文件原子替换）。
- 样式优先级：`PI_COMET_STYLE` 环境变量 > `cometCompactionStyle` > 每次随机；配色随明暗主题自适应；仅 TUI 模式生效。

## notify-dot

文件：[`extensions/notify-dot.ts`](../extensions/notify-dot.ts)

- 回合结束且用户不在当前终端标签时，在标签标题前缀一个标记并响铃一次：`●` 正常完成、`✅` 完成且本轮含压缩、`❌` 出错；阻塞式 UI 确认框也会可见等待（`🔐` 确认类、`❓` 其他），未见标记优先级 ❌ > 🔐 > ❓ > ✅ > ●。在 Windows Terminal 下（排除 SSH/tmux/screen 转发的 `WT_SESSION`）同时发出原生 OSC 9;4 进度/告警条（运行中不确定进度、等待确认黄色告警、失败红色错误，正常完成或焦点返回时清除；可用 `PI_NOTIFY_DOT_PROGRESS=off` 单独关闭）。
- 前台判定：终端焦点报告（如支持）→ Windows Terminal 前台探测脚本（窗口标题 → UIA 选中标签 → 祖先窗口检查）→ 按键启发式；探测仅 Windows Terminal（非 SSH/tmux/screen 会话）启用。
- 前台探测脚本从扩展自身目录定位，支持 Git 包安装位置和手动复制位置。
- 收到焦点进入报告时，返回标签即可清除标记，全屏模式也生效；终端不提供报告时仍按输入和前台探测回退。任意输入、提交新提示词、会话开始/关闭时也会清除；`PI_NOTIFY_DOT=off` 可整体禁用。
- `/notifydiag` 按需打开焦点诊断，观察 stdin、Pi 现有输入缓冲与扩展输入层，支持一次模拟完成和重新启用焦点报告。日志保存在 Pi agent 目录，仅记录有界元数据和计数，不记录键入文本；关闭或会话退出时移除观察器及定时器。提示结束后的迟到探测不会恢复已结束提示的标记。

## ai-rename

文件：[`extensions/ai-rename.ts`](../extensions/ai-rename.ts)

- 注册 `/n <名字>` 直接重命名会话（同时更改标签标题），不调用模型。
- 裸 `/n` 让会话当前模型从主题摘要（全部用户消息 + AI 首条文本回复，有截断）生成短名，清洗后限 40 字符。
- 调用期间阻塞会话/分支导航；生成中再次运行 `/n` 会提示等待而不是并发发起第二次调用。与 auto-summary 共用 Pi 原生模型注册表请求、用量记录和操作生命周期；用量跟随实际响应的供应商与模型，失败会显示通知。

## permission-gate

文件：[`extensions/permission-gate.ts`](../extensions/permission-gate.ts)

- 拦截凭据文件（`.env*`、`auth.json`、`web_search_auth.json`、`~/.npmrc`、`~/.aws/credentials`、`~/.git-credentials`、`.netrc`、`~/.ssh` 私钥等）的读取、搜索与 SSH 本地路径传输，以及 `bash`、原生 `powershell` 工具中的高置信度危险 Shell 命令（含递归/通配删除、远程脚本管道执行 `irm`/`curl | iex`/`sh`、破坏性 Git 操作、`shutil.rmtree`、格式化与关机重启等）；模板 `.env`、项目内 `.npmrc` 与 `.ssh/*.pub` 等公开文件允许通过。启发式策略，不是沙箱。
- 危险命令在 TUI 中弹出紧凑确认覆盖层：按危险级别着色的标题（⛔高危/⚠中危 + 中文规则名）、≤3 行命令预览（合并命中片段并反色）、目标与后果合并信息行。多个危险原因合并为一次确认；←/→ 导航、回车或字母快捷键选择，批准按键带 450 ms 挂载防误触保护（`n`/拒绝/`Esc` 立即可用）。
- 普通危险操作提供 `[n]` 拦截（默认）/`[y]` 放行一次/`[a]` 本会话放行。会话许可绑定会话、工作目录的原路径与真实路径、工具、解释器及源内容哈希；调用方提供脚本身份时，还绑定物理路径、原始字节版本与 WSL 发行版。身份信息不足时只提供单次许可，执行上下文变化后需重新确认。
- 静态识别 PowerShell `Start-Process` 的 RunAs（含常见别名、括号和字符串类型转换）以及 gsudo 执行意图，在会话许可查询前要求本次就绪确认；只提供取消和“已就绪，执行一次”，控制器也拒绝会话许可。常见 gsudo 查询、帮助和关闭缓存命令豁免；AST 检查失败会拒绝授权。
- 每个扩展入口独立持有授权状态，会话开始、重载和关闭时清除许可、取消等待；迟到批准及旧会话审计回调被忽略。审计记录包含源/上下文哈希、规则、调用标识与等待时间，不存命令原文或路径。
- 就绪确认后仍使用原来的系统 UAC 流程；动态/内部提权与手动 `!` / `!!` 不在这项静态识别范围内，也没有改变 UAC 启动及执行超时。本包不提供 `run-script` 入口。

## web-search

文件：[`extensions/web-search.ts`](../extensions/web-search.ts)（完整配置与工作区说明见 [`extensions/web-search/README.md`](../extensions/web-search/README.md)，Agent / Codemode 契约见 [`extensions/web-search/agent-contract.md`](../extensions/web-search/agent-contract.md)）

- 注册三个常驻只读工具：`web_search`（计数 1–10，支持 `site:` / 引号 / `-` 排除语法及 AnySearch 专项 `tag` / `params` / `zone` / `language`）、`web_fetch`（URL 校验 http/https 且不带凭据，默认 20k、最高 40k 字符/页，支持 `offset` 本地分页）、`web_search_capabilities`（按需查询 AnySearch `GET /v1/sub-domains` 能力目录，1 小时独立缓存，不计入搜索费用或限额）。
- 当 `web_search.json` 中启用并配置了 `x_search` 能力实例（如 `providers.xai`）时，在 Pi 1.6.0+ 中还会以 `exposure: "deferred"` 注册专用工具 `x_search`（通过 `tool_search` 或 `codemode` 按需发现，支持 `allowed_handles`、`date_window` 与 `enable_image_understanding`，默认模型 `grok-4.7`，请求 `POST /v1/responses`）。
- 注册 `/websearch`（及 `/websearch status`）打开同级多页工作区：`Overview | Search | DeepSeek | AnySearch | xAI (X Search)`（以及自定义的 `driver` 实例页）：
  - **Overview**：配置 `Auto` / `Fixed` 路由、`←→` 调整 Auto 优先级顺序与 `Recovery`（`stop` / `next`），下方提供 4 行紧凑看板（生效策略、各渠道健康状态、调用/缓存/费用与最近错误）。
  - **Search**：按所选驱动动态适配输入字段（DeepSeek `Count`、AnySearch 自定义 `Domains` 发现与结构化 `.param` 字段、xAI `Handles` / `Window`）；支持 `Space`（`●`/`○`）/ `A` / `V` / `X` 暂存上下文，关闭覆盖层时统一发布到下一轮 Agent 上下文（非 TUI `/websearch <query>` 保持立即发布）。
  - **供应商页**：提供 `Enabled`、`Base URL`、各驱动专属配置（DeepSeek 纯数字 `Search results` 1–10、AnySearch 套餐预算、xAI `Allowed handles` / `Date window` / `Image input`）以及 `[T] Test` 实时连通测试；静态配置文件路径与完整接口 URL 收纳在 `?` 帮助视图中。
  - `/websearch <query>` 直接搜索；`/websearch fetch <n|url>` 拉取结果正文。TUI 中支持 Esc/`q` 取消或关闭（编辑字段时 `q` 正常输入），会话切换及关闭会取消在途请求。
- **路由与并发**：`Auto` 模式下每次调用由模型显式指定单个可用 provider（仅一家可用时可省略），同时间只允许一个在途 `web_search`（并发返回 409），按 `recovery` 决定可恢复服务失败后停止或换下一家；`Fixed` 模式始终使用 `single`，最多允许 2 个唯一查询并行，相同请求自动合并。进程内健康追踪会在 408/429/5xx 后短暂冷却（30s）、402 后标记额度耗尽并自动避让。
- **JSON 配置与凭据隔离**：仅读取 `~/.pi/agent/web_search.json` 与其显式引用的凭据库（Pi `auth.json` 或独立 `~/.pi/agent/web_search_auth.json`），**不再读取 `.env` 或 `.env.web-search`**，也不自动迁移旧文件。配置示例见 [`web_search.example.json`](../extensions/web-search/examples/web_search.example.json) 与 [`web_search_auth.example.json`](../extensions/web-search/examples/web_search_auth.example.json)。`web_search_auth.json` 缺失时首次加载会以只写新文件方式生成占位模板，之后只读且永不覆盖；`permission-gate` 同时保护 `web_search_auth.json`、`auth.json` 与 `.env`。自定义实例可在 `providers.<id>` 中声明 `driver: "deepseek" | "anysearch" | "xai"` 复用已有协议驱动。
- **计费、缓存与限额**：
  - DeepSeek Search API 按 5 元 / 1000 次成功非空请求记录明确的 CNY `extension-usage` 服务费用；AnySearch 与 xAI 缺少已确认 CNY 价格时标记未知、不虚构费用；AnySearch 无评分时保持 `null`（不伪造评分）。失败、空内容及缓存命中不计费。
  - 搜索按供应商身份 + 精确参数缓存，网页按供应商身份 + URL 缓存（TTL 10 分钟，各限 50 项 / 约 16 MiB），`offset` 续读免费走本地缓存；会话切换或路由变更清空缓存。
  - `PI_WEBSEARCH_DAILY_LIMIT` 默认 300（`0` 关闭），按本进程本地自然日统计成功非空请求，失败/空响应/取消释放名额，达到上限后仍可读取免费缓存。
  - 成功与错误响应均限 4 MiB，严格 UTF-8 解码与结构校验；408/429/5xx 指数退避重试共用 90 秒期限，禁止自动跟随重定向；AnySearch 错误正文不透出原文，仅保留经 UUID 校验的 `request_id`。

渠道内部基于协议驱动工厂实现，新增渠道或接入自定义实例见 [Provider 适配器架构](search-providers.md)。

## write-transforms

文件：[`extensions/write-transforms.ts`](../extensions/write-transforms.ts)

- 接管 Pi 的 `read`、`edit`、`write`，保留原生参数和 diff 展示。成功的 UTF-8 文本读取记录文件版本与实际展示的行范围；图片、失败或取消的读取，以及未展示的超长行，不取得阅读许可。
- `edit` 前需读取当前文件版本，局部 read 即可。这是文件版本约束，没有限制只能修改已读行。覆盖已有文件的 `write` 需完整读取，可分页累计；新文件可直接创建。
- `oldText` 先要求唯一精确匹配，失败后只容忍 CRLF/LF 和 ASCII 行尾空格、Tab 差异；缩进、引号与 Unicode 字符保持严格匹配。所有修改块基于同一原文件定位，拒绝歧义、重叠及无变化修改。
- 修改经 Pi 文件队列串行执行；写入前核对文件身份与版本，原地写入后逐字节回读。结果不确定时清除阅读许可，要求重新 read，不自动重试或回滚。它不提供跨进程的原子写入保证。
- edit 成功后继承原来的完整或局部阅读级别；write 成功后，新版本视为完整已知。会话开始、分支导航、成功压缩及关闭会清空阅读状态。
- Shell 和脚本读文件不授予阅读许可，通过它们写文件也不受此约束。自动内容转换管线当前为空。

## plugin-manager

文件：[`extensions/plugin-manager.ts`](../extensions/plugin-manager.ts)

- `/plugins` 在 TUI 中打开 Global/Project 双列管理器；输入搜索，↑/↓或 PageUp/PageDown 选择扩展，←/→或 Tab/Shift+Tab 切换列，空格或 Enter 切换 On/Off。Esc/Ctrl+C 关闭并丢弃未保存草稿。当前单元格加粗、下划线标记，`*` 表示待保存修改。
- `/plugins status` 只读查看配置与当前工具；`/plugins reload` 等待空闲后调用 Pi 的重新加载。管理列表包含本地和已安装包中的自定义扩展，不安装依赖或联网发现资源。
- Global 修改全局默认，保留项目覆盖。Project 支持 Inherit/On/Off；显式 On/Off 即使与 Global 一致也继续保留，Ctrl+R 恢复继承。对继承项切换时，得到与当前生效结果相反的显式选择。项目专属扩展仅有 Project 开关。
- 项目列需已有项目信任，未信任时只读，可先执行 `/trust` 再重新打开。项目值与 Global 一致时为绿色，不一致时为红色；颜色表示一致关系，不代表启用或禁用。
- Ctrl+S 保存两列修改并关闭界面，再等待空闲、执行 Pi 完整资源重载。重载包含扩展、技能、提示词、主题和上下文文件，触发扩展关闭/启动生命周期，也会清空文件阅读状态，需要重新 read。其他运行中的会话需自行重载或重启。
- 扩展选择保存在 Pi 原生全局或项目 `settings.json`；保存前验证原生配置能表达所选状态且不改变其他扩展，保留其他配置及包资源筛选。配置损坏、外部冲突或无法表达的宽泛筛选会报错。两类文件分别写入，部分失败会保留未保存草稿、提示已保存部分需重载，不回滚或自动重试；重载失败后可执行 `/reload` 或重启 Pi。
- 新管理器要求 Pi 1.4.0。旧 Mode Default/Auto、Save to 及自动补工具逻辑已移除；工具恢复和启用由 Pi 原生处理。旧 `plugin-manager.json` 保留但不再读取或写入，包括损坏的旧文件。列表表示原生配置选择，不是加载成功或工具启用的证明。

## pi-ssh

文件：[`extensions/pi-ssh.ts`](../extensions/pi-ssh.ts)（核心模块位于 `extensions/ssh/`）

- 轻量、上下文感知的 SSH 执行与 SFTP 文件传输运行时，基于单连接多路复用通道（原生支持 Windows，不依赖 OpenSSH `ControlMaster`），`ssh2` 仅在首次建立 SSH 连接时按需加载。
- 注册四个工具并附带结构化 Code Mode `outputSchema`：
  - `ssh_exec`：在远程主机执行命令，自动管理连接池、显式 `cwd` 包装、连接与执行超时收敛、ANSI 清洗与头尾截断。
  - `ssh_output`：分页读取超预算命令保存在权限受限临时日志（`0600`）中的完整输出。
  - `ssh_upload` / `ssh_download`：复用同一 SSH 连接通过 SFTP 上传或下载单文件与递归目录，默认 `overwrite: false`（防止误覆盖），支持 `~/`、主机默认 `cwd`、路径穿越/符号链接防护与 `requireApproval` 审批；若同时启用 `permission-gate`，本地敏感路径（`auth.json`、`.env` 等）同样会被硬拦截。
- **上下文输出预算**：单次调用默认 8 KiB、单轮累计默认 32 KiB（`turn_start` 自动重置），UTF-8 安全头尾截断；干净 `exit 0` 且无输出时返回极简摘要。
- **主机授权边界与提示词隐私**：默认 `connectPolicy: "authorized-only"`，模型仅能访问本会话已显式授权的主机（`pi --ssh <host>`、`/ssh use <host>`、`ssh.json` 的 `defaultHost` 或 `hosts.<alias>.autoAuthorize: true`），未授权主机直接快速返回 `status: "denied"`；同时仅把已授权主机写入系统提示词，不向模型暴露整个 `~/.ssh/config`。亦支持 `"prompt"`（首次连接交互确认）和 `"any"`。
- **认证、主机密钥校验与重连语义**：
  - 复用 `~/.ssh/config`（含 `Include`、`ssh -G` 与纯 TS 回退解析）、Windows OpenSSH Agent 管道 / `SSH_AUTH_SOCK`、多私钥与 `ProxyJump` 跳板机。
  - 解析 OpenSSH `known_hosts`（明文、`[host]:port`、通配符、哈希 `|1|...`、`@revoked`），对密钥不匹配一律硬拒绝（防 MITM），支持 `strictHostKeyChecking`: `"ask"` / `"accept-new"` / `"yes"` / `"no"`。
  - 支持交互式密码、`keyboard-interactive` 与加密私钥口令弹窗，凭据仅保存在当前会话内存（绝不落盘），在 `/ssh disconnect`、服务端拒绝或会话退出时清除；远端断连或调用取消时自动关闭等待中的交互弹窗。
  - 握手前的瞬时错误与执行前失效通道最多透明重试一次；命令执行或文件传输中途断连**绝不自动重试**，返回 `status: "connection_lost"` 让模型先确认远端状态。区分意外断网（保留授权便于自动重连）与人工 `/ssh disconnect`（立即关闭连接、清理缓存凭据并撤销授权）。
- **人工命令与配置**：`/ssh`（交互式主机选择器）、`/ssh use <host>`（或 `/ssh <host>`）、`/ssh list`、`/ssh status`、`/ssh disconnect [host]`、`/ssh local`、`/ssh reload`，以及 CLI 参数 `pi --ssh <host>`。可选配置文件位于 `~/.pi/agent/ssh.json`（全局）与 `<project>/.pi/ssh.json`（项目覆盖）。

## pi-upgrade-review 技能

文件：[`skills/pi-upgrade-review/SKILL.md`](../skills/pi-upgrade-review/SKILL.md)

- 手动执行 `/skill:pi-upgrade-review`，可附带升级区间（如 `1.3.0 -> 1.4.0`）或关注范围。它在当前会话中运行，不自动创建会话或监听升级，模型不会自行调用该技能。
- 按本地 Changelog、当前扩展、公开 API 和实际原生行为审查升级影响，运行适用的现有离线检查，重新判断补偿逻辑是否仍有必要。技能调用本身只授权审查和报告归档，功能修改继续遵守用户审批规则。
- 根据实际 Pi agent 目录定位本地配置及已安装包，默认 `~/.pi/agent`；报告以 UTF-8、版本化文件名保存到该目录的 `docs/pi-upgrade-reviews/`，不写入可被包更新清理的代码目录。已存在的报告不覆盖。
- 使用当前已有系统/项目运行时，不安装依赖、不读取真实凭据、不发起真实模型或工具请求来做验证；需要外部资料时另行取得授权。复杂界面和交互校验留给人工，测试失败、跳过和未执行项分别记录。

## agent/AGENTS.md

文件：[`agent/AGENTS.md`](../agent/AGENTS.md)

- 当前 `~/.pi/agent/AGENTS.md` 的归档副本，保留 Pi Agent 的规则、术语和扩展清单。

## extensions/AGENTS.md

文件：[`extensions/AGENTS.md`](../extensions/AGENTS.md)

- 只适用于本仓库 `extensions/` 目录的精简规则文件，记录十一个扩展的范围、修改约束和验证方式。

## 行为边界

- `powershell-bash` 负责 Windows Shell 的执行适配；危险命令确认由 `permission-gate` 提供，两者都不是权限沙箱。
- 默认启动 `pwsh.exe`；如需使用其他 PowerShell 可执行文件，可设置 `PI_POWERSHELL_EXE`。
- Shell 输出被设置为 UTF-8 纯文本；当 `PYTHONUTF8` 和 `PYTHONIOENCODING` 未设置时，扩展会为 Python 子进程提供默认值。
- 普通 Windows 子进程由 kill-on-close Job 持有，超时或取消会结束该 Job；直接调用 WSL 的命令只做客户端进程树清理，不保证终止所有 Linux 后代。长时间运行的命令应显式设置合理超时。
- 生成摘要时，当前会话内容可能被发送给活动模型，请根据模型服务的隐私策略使用；裸 `/n` 同理。
- `notify-dot` 的前台探测仅在 Windows Terminal 下生效，其他终端依赖焦点报告（如支持）与按键启发式；标记在用户离开时提示，收到返回标签的焦点报告即可清除，未收到报告时仍可通过输入清除。
- `permission-gate` 是启发式策略而非沙箱：动态拼接、混淆或未覆盖的危险命令不保证被拦；白名单按命令哈希匹配，参数变化即视为新命令。
- `web-search` 按配置调用 DeepSeek Search API、AnySearch 或可选的 xAI (X Search)（及自定义 `driver` 实例），费用规则以对应服务商为准；查询内容由模型构造并发送给该服务，请按隐私策略使用。限额与凭据见 [web-search](#web-search)。
- `pi-ssh` 默认仅允许模型访问本会话显式授权的主机（`connectPolicy: "authorized-only"`），密码与私钥口令仅作会话内内存缓存并在 `/ssh disconnect` 或会话结束时清除；命令/传输中途断连不自动重试，需要人工或模型先核查远端状态。
- 规则文件中的扩展清单来自作者本机环境；如果只安装本仓库的十一个扩展，应按实际安装情况维护清单。
