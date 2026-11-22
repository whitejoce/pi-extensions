# Web Search

Web Search 为 Pi 提供 DeepSeek / AnySearch 搜索、网页正文提取、本地分页以及可选的 xAI (X Search) 能力。输入 `/websearch` 打开同级多页工作区：`View: Overview  Search  |  DeepSeek  AnySearch  xAI (X Search)`（以及在 `web_search.json` 中配置的自定义 `driver` 实例）。模型和 codemode 通过 `web_search`、`web_fetch`、`web_search_capabilities` 使用已应用路由；启用并配置 `xAI (X Search)` 时，在 Pi 1.6.0+ 中还会按 `exposure: "deferred"` 注册 `x_search` 专用工具。

## 配置文件

配置存放在 Pi 的 agent 目录（默认 `~/.pi/agent`，实现使用 `getAgentDir()`）：

| 文件 | 用途 |
| --- | --- |
| `web_search.json` | 渠道、供应商开关、base URL、凭据引用和 AnySearch 套餐。 |
| `web_search_auth.json` | Web Search 独立 API keys，由用户编辑。文件缺失时首次加载会独占创建含 `YOUR_ANYSEARCH_API_KEY` 占位符的模板；占位符会显示为未填写，之后只读且永不覆盖已有内容。 |
| `auth.json` | Pi 既有凭据，可以显式引用其中的 API-key 条目，扩展只读。 |

配置示例见 [web_search.example.json](examples/web_search.example.json)，独立密钥库格式见 [web_search_auth.example.json](examples/web_search_auth.example.json)。示例中的密钥是占位文本。

首次使用：

1. 根据需要准备独立密钥库；AnySearch 默认引用其中的 `anysearch` 条目。DeepSeek 默认复用 Pi auth 的 `deepseek` 条目，无需复制 key。
2. 将配置示例保存为 agent 目录下的 `web_search.json`，按需修改渠道、endpoint 和凭据引用。新配置使用 `routing`（见下文）。只接受新路由结构，不兼容顶层 `provider` 字段；供应商 `enabled: false` 可排除该渠道。
3. 首次部署扩展后执行 Pi `/reload` 或重启。以后编辑文件，可以在 `/websearch` 中按 F5 重新读取，检查后 Ctrl+S 应用到当前会话。

### 路由策略

```json
{
  "version": 1,
  "routing": { "mode": "auto", "order": ["deepseek", "anysearch"], "single": "deepseek", "recovery": "stop" }
}

```

Auto 由 agent 为每次调用选择一个 provider，不增加额外模型调用：多家可用时 provider 必填，只有一家时可省略。Auto 同时只运行一个 web_search；模型必须查看结果后再决定细化查询或换源。跨源核验改为分轮顺序调用。codemode 可以编写确定性的顺序调用和条件，但不能在嵌套调用之间重新进行语义推理；需要根据结果重新组织查询时，应结束本轮后再调用。Fixed 只使用 single，并忽略旧调用残留的普通 provider；独立且不重复的查询最多并行两个，相同请求会合并为一次网络操作。专项参数冲突明确报错，不丢弃参数或降级。Recovery 独立配置 stop/next，Fixed 始终停止。next 仅在可恢复服务失败后尝试下一家，不用于取消、全局限制、凭据错误或空结果。

只接受 `routing`，mode 为 `auto` 或 `fixed`。旧 `model`、`priority` 模式和顶层 `provider`（包括与 routing 并存）会报错，不自动映射或迁移。缺省路由为 Auto + stop。需要手动按示例修正旧 JSON；扩展不会改写真实配置来迁移。

本地配置齐全不代表远端认证已验证，打开配置页不发送测试请求。

### 凭据引用

复用 Pi 中某个 provider 的 API key：

```json
{ "source": "pi", "providerId": "deepseek" }
```

使用独立库中的条目：

```json
{ "source": "web-search", "credentialId": "anysearch" }
```

两种来源都可用于任一已实现的供应商，但条目必须对应目标服务所接受的 key。缺少引用不会去另一密钥库找同名条目。第一版使用字面 API key；OAuth、命令型 key 及需运行时解析的引用不受支持。复用 Pi 凭据不会继承模型供应商的 endpoint，搜索地址必须单独配置。

### 自定义 endpoint

编辑相应供应商的 `baseUrl`。它是服务根地址，可包含代理挂载前缀，不包含 `/v1` 或具体操作路径：

| 供应商 | base URL 示例 | 搜索路径 | 正文路径 |
| --- | --- | --- | --- |
| DeepSeek | `https://api.deepseek.com` | `/v1/tools/search` | `/v1/tools/fetch` |
| AnySearch | `https://api.anysearch.com` | `/v1/search` | `/v1/extract` |

例如 AnySearch 的 `baseUrl` 为 `https://search.example.com/anysearch`，完整搜索地址就是 `https://search.example.com/anysearch/v1/search`。代理必须支持所选供应商的请求/响应协议。

AnySearch 要求 HTTPS；DeepSeek 保持 HTTP/HTTPS 兼容。地址不允许嵌入凭据、query 或 fragment。认证请求不自动跟随重定向。配置页显示 base URL 和最终请求 URL，地址与密钥继续通过文件编辑。

### AnySearch 套餐预算

| tier | 每日请求数 | 单 Key QPS |
| --- | --- | --- |
| `free` | 1,000 | 20 |
| `developer` | 2,000 | 20 |
| `custom` | 自定义正整数 | 自定义正整数 |

预设使用用户提供的数值。Free/Developer 只保存 tier；Custom 保存 `dailyRequests` 与 `qpsPerKey`。这些字段声明套餐预算，不查询远端余量，也不提高服务商额度。当前尚未实现以套餐字段执行每日预算或 QPS 调度；原有 `PI_WEBSEARCH_DAILY_LIMIT` 进程级保护仍独立生效。

## 工作区和直接调用

| 页面 | 职责 |
| --- | --- |
| Overview | 顶部 Routing / Recovery，下方为已生效策略、调用、缓存、费用与最近错误看板 |
| Search | 查询、本次供应商/专项能力/Params JSON、结果、正文及上下文浏览 |
| DeepSeek | 顶部 Usage in Pi 可调整 Search 页的结果上限，并说明如何打开正文；工具的条数范围在 `?` 帮助中 |
| AnySearch | 顶部编辑 Plan & limits，Usage in Pi 说明密钥要求和 Search 选项，并提供 `C` 能力目录入口 |

当前页只用 accent 标记，导航没有星号、加粗或下划线。路由圆点表示当前页选择，箭头表示焦点，实际生效策略仅在看板 Active 显示。

供应商页的 `?` 展开只读的 Provider help，说明 Pi 与上游 API 的能力差异、地址协议及重定向规则。连接路径和接口在页面下方，终端较小时可用 PgUp/PgDn 滚动查看。

| 命令或按键 | 行为 |
| --- | --- |
| /websearch | 打开 Overview；非 TUI 输出状态 |
| /websearch status | 打开 Overview 看板；非 TUI 输出状态 |
| /websearch 查询 | 直接搜索、发布模型可见上下文并打开 Search |
| /websearch fetch 序号或URL | 获取并发布正文，TUI 打开正文；序号沿用对应结果来源 |
| Tab / Shift+Tab | 循环四页；配置页未保存的修改直接丢弃，Search 状态保留 |
| Ctrl+S | 只保存并应用当前配置页；保存后保持打开 |
| Ctrl+R / F5 | 配置页恢复保存值 / 重新读取文件，有未保存修改时先重置 |
| Enter / ← / → | Overview 用 Enter 选路由、←/→ 切换 Fixed 供应商；DeepSeek 用 ←/→ 调整结果条数、Enter 直接输入；AnySearch 用 ↑/↓ 选项、←/→ 或 Enter 切换套餐或编辑 Custom 数值；Search 用 Enter 编辑或打开结果 |
| AnySearch C | 按需请求 code/finance 能力目录，Enter 将标签带入 Search |
| Search V | 查看已发布的搜索和正文消息 |
| PgUp / PgDn | 滚动 |
| Esc / q | 取消请求、从嵌套视图返回或关闭；编辑字段时用 Esc 取消，q 可正常输入 |
| Ctrl+C | 仍可关闭；在途配置保存先等待结算 |

Overview 只保存路由，DeepSeek 只保存结果条数，AnySearch 只保存套餐，Search 不写配置。离开数字编辑器也会丢弃该配置页未保存值。地址和密钥由文件管理。保存检测外部改动，保留无关字段，不写两个凭据库；有在途请求时拒绝应用。保存但未应用的状态可以在 Overview 重试。其他 Pi 进程不自动切换。

DeepSeek 的 `providers.deepseek.searchCount` 可设为 1–10（默认 5），用于 Search 页首选 DeepSeek 的查询。Auto 恢复换源时，同一次查询保持这个上限。首选 AnySearch 的查询、直接命令 `/websearch 查询` 和模型工具的默认条数仍是 5。

Search 保留已获取结果及其来源；配置改变后，原来源若不符合 Fixed/范围约束则明确报错。请求切换会清除相关缓存，但保留费用/额度计数。搜索和读取到的正文片段通过自定义消息进入 agent 下一轮上下文，默认不启动回复；同一搜索内重复查看相同正文片段不重复发布。直接命令不调用模型决定路由，默认使用第一家可用供应商。

## 配置读取规则

只读取 `web_search.json` 和其显式引用的凭据库。配置文件缺失时使用默认 Auto、供应商默认地址和默认凭据引用（DeepSeek → Pi auth，AnySearch → 独立库）；配置损坏时报告错误并阻止请求。

不读取 `.env`、`.env.web-search` 或其中的旧字段，也不自动导入或迁移密钥。旧文件即使存在也不影响渠道、endpoint 和认证。请按上面的 JSON 示例准备所需配置。配置缺省时管理器仍可保存渠道与套餐，不存在“旧模式只读”状态。

## 缓存、额度与费用

模型调用 `web_search` 会收到标题、URL、日期、评分与最多 400 字符的显示摘要；摘要被本地截短时明确标注。嵌套返回保留 `snippet`、`summary` 兼容字段，以及 `provider` 和 `summary_truncated`。AnySearch 没有评分/权威度时不显示占位 `N/A`。`summary_truncated` 标记适配器截短；DeepSeek 结构化摘要保持原样，显示层截短会在文本中标注。

`web_fetch` 默认返回 20,000、最多 40,000 字符。嵌套返回的 `text` 是当前页段正文，`returned_chars` 是其长度，`next_offset` 为下一段偏移，读完为 `null`；原有 `url/title/total_chars/offset/truncated` 保留。偏移按 JavaScript UTF-16 字符串位置计算，与 `text.length` 一致。普通文本与结构化结果使用同一规范化正文窗口。

手动搜索与正文进入主 agent 下一轮上下文；模型工具结果按正常工具返回，不重复发布。codemode 嵌套程序需要主动输出希望模型读取的字段。三项工具的模式、参数、返回值和并行调用示例见 [agent-contract.md](agent-contract.md)。

- 搜索按供应商身份 + 精确 query/count/options 缓存，正文按供应商身份 + 精确 URL 缓存；TTL 10 分钟，每类最多 50 项、约 16 MiB。模型正文分页和直接命令共用缓存。
- `PI_WEBSEARCH_DAILY_LIMIT` 默认为 300，`0` 关闭。它是本进程、按本地自然日计算的成功非空调用保护；在途请求预留名额，失败/空响应/取消释放。重启重置，多个进程不共享额度，缓存命中免费。
- DeepSeek 非空成功请求按 ¥0.005/次记录费用。AnySearch 缺少已确认价格时不写入虚构费用，评分显示为 N/A。缓存、失败和空响应不记费用。
- 成功和错误响应均限 4 MiB，严格 UTF-8 解码及结构校验。408/429/5xx 退避重试，共用 90 秒期限；取消不重试。AnySearch 正文中的字面反斜杠保持原样。

## 能力发现与验证

AnySearch Discover 是 `GET /v1/sub-domains`，用重复的 `domain` 参数查询分类（不是 DNS 子域名），支持在 Search / 能力目录中指定自定义 domains。一小时独立缓存，不增加搜索费用或本地搜索额度。目录并非完整分类列表；未知分类为空，错误单独提示。专项搜索支持 `tag`、`params`（工作区提供结构化 `.param` 字段）、`zone`、`language`。

首次部署或更新扩展后执行 `/reload` 或重启 Pi。复杂终端键盘交互、长路径滚动及深浅主题观感需要人工验收。

模式切换后，运行时重新选择搜索和正文提取服务，清除旧缓存并递增内部状态版本。Auto 按每次调用的 provider 选择并校验当前可用范围，强制搜索串行；Fixed 始终使用 single，并允许两个唯一请求并行。每轮 Agent 状态提示包含 Mode、State revision、本地可用供应商及恢复策略；版本仅提示状态变化，不表示工具版本，也不作为工具参数。Search 的新请求选项会重置，历史结果及来源保留。工具说明负责能力和结果契约，状态提示只描述当前模式并覆盖历史状态。搜索结果头部使用供应商颜色，失败供应商不会被标成成功来源；正文结果也显示实际提取供应商。
