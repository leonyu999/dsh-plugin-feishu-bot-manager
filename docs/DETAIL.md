# 飞书 Bot 管理

在 DSH Web 左侧栏新增“飞书 Bot”面板。通过 lark-cli 的飞书 WebSocket 长连接接收机器人消息，投递到 DSH 会话，并把回复发回原飞书会话。支持同时接入多个飞书 Bot（每套飞书应用凭据一个 Bot，列表化管理）。

## 功能

- **侧边栏入口**：安装后左侧栏出现“飞书 Bot”面板图标，点击切换到管理页面。
- **长连接状态卡片**：显示长连接状态（已连接 / 连接中 / 重连中 / 未运行 / 连接错误）、lark-cli 是否可用、飞书应用 ID 与机器人身份是否就绪，每 5 秒自动刷新。
- **Bot 列表**（支持多个 Bot，每个 Bot 独立配置与长连接）：
  - **新建 / 编辑 / 删除 / 启用停用**：列表化管理；删除 Bot 会同时清除其已保存的 App Secret；
  - **Bot 名称**：用于列表与日志展示；
  - **启用**：关闭后该 Bot 断开长连接、不再接收消息（其余 Bot 不受影响）；
  - **App ID / App Secret**：填写飞书开放平台应用的 App ID 与 App Secret 后，插件使用该应用建立该 Bot 的长连接并发送回复；两项都留空并保存 = 该 Bot 使用 lark-cli 默认配置（全插件最多允许一个 Bot 使用默认配置，避免多个长连接抢占同一应用）。App Secret 输入框为密码类型，已配置时显示“已配置”，留空表示保持不变；App ID 变更时必须同时填写对应的 App Secret；
  - **系统提示词**：注册为该机器人每个 DSH 会话 Agent 作用域的系统提示词段落，不作为对话消息进入历史；
  - **模型**：按提供商分组的下拉单选，清单来自 DSH 实时模型目录；“跟随默认模型”表示不指定；
  - **绑定工作区**：下拉单选，清单来自当前 profile 的工作区注册表；
  - **可用技能 / 可用工具**：下拉多选，清单来自 DSH 实时数据（技能按模型可调用过滤）。工具不勾选 = 可使用全部可感知工具，勾选后仅启用所选（通过 `tools.restrict` 实现）。技能收窄当前为展示性配置：DSH 技能注册表暂无按会话过滤的 API（与企微 Bot 插件相同的已知限制），保存后在列表 badge 中展示。
  - **回复输出方式**：`普通文本（一次性发送）`（默认）或 `流式卡片（CardKit 逐段输出）`。普通文本模式在收到提问时给该消息添加 `Get` 表情回应作为处理中提示；流式卡片会在生成过程中持续更新同一张飞书卡片（`width_mode: fill`，宽度撑满聊天窗口并由飞书客户端按设备响应式渲染），结束时写入最终回答并关闭流式模式；需要飞书应用开通 `cardkit:card:write` 权限，卡片创建或更新失败时自动回退为普通文本（回退时同样加 `Get` 表情回应）。
  - **多模态输出**：默认开启文件输出，可配置允许发送的扩展名白名单（逗号分隔，留空表示不发送文件），并可另开启 MiniMax TTS 语音。助手通过 `present` 交付的本地文件，或回复中以 Markdown 图片语法展示的本地图片，只要扩展名在白名单中就会在文字回复之后发送到飞书；图片按图片消息、`opus` / `ogg` 按语音消息、视频按视频消息（需 ffmpeg 生成封面）或文件消息、其余按文件消息。飞书资源上限：图片 10MB，文件 / 视频 / 语音 30MB；单轮最多 8 个文件，可在配置中调整。

## 接入方式

- 事件接收：插件启动 `lark-cli event consume im.message.receive_v1 --as bot` 子进程，底层由 lark-cli 通过飞书 WebSocket 长连接接收机器人消息，**无需配置回调 URL**。
- 回复发送：由配置项 `replyMode` 决定：
  - `text`（默认）：每轮处理完成后，调用 `lark-cli im +messages-send --chat-id <chat_id> --text - --as bot` 把助手文本回复整条发回原飞书会话；
  - `stream`：先调用 `lark-cli api POST /open-apis/cardkit/v1/cards` 创建卡片实体（卡片 JSON 2.0，`streaming_mode: true`），再用 `lark-cli api POST /open-apis/im/v1/messages` 发送引用 `card_id` 的 interactive 卡片消息；运行中通过 `sessionController.follow(..., assistantStream: true)` 订阅助手 `text-delta` 增量，按约 300ms 间隔节流调用 `PUT /open-apis/cardkit/v1/cards/:card_id/elements/content/content` 写入累计全文（`sequence` 严格递增），结束时写入最终回答并调用 `PATCH /open-apis/cardkit/v1/cards/:card_id/settings` 关闭流式模式。卡片创建、更新或收尾失败时本轮回退为普通文本发送最终回答。
- **多模态输出**：每轮文字回复后，读取 `deliverables/presented` 事件与本轮回复中的本地 Markdown 图片（仅接受会话工作区内的文件），去重后按白名单与大小限制，通过 `lark-cli im +messages-send` 的 `--image` / `--file` / `--video` / `--audio` 参数发送。图片、视频、语音原生消息发送失败时自动回退为文件消息；单轮超过文件数上限或单个文件超限时，会向飞书会话发送简短的失败提示。TTS 使用 MiniMax T2A v2 合成 MP3，有带 libopus 的 ffmpeg 时转为 Ogg Opus 语音消息，否则以 MP3 文件消息发送；仅语音模式下不创建流式卡片、不发送文本回答，语音失败时回退文本。
- **多 Bot 与凭据存储**：
  - 多个 Bot 共享同一个私有 lark-cli HOME（`~/.dsh/feishu-bot-lark`），其 `.lark-cli/config.json` 的 `apps` 数组包含全部已配置凭据；每个 Bot 的 lark-cli 子进程通过 `--profile fbm-<botId>` 选择自己的应用，事件总线 Unix Socket 按 appId 分目录，互不冲突。
  - **Bot 配置独立存放**：Bot 列表保存在 `<dataDir>/bots.json`（默认 `~/.dsh/feishu-bot-manager/bots.json`，可用插件补丁配置 `dataDir` 覆盖），与 profile 主补丁 `cordis.patch.yml` 解耦——补丁里只保留一行极简入口配置。旧版存放在补丁里的 bots 数组与单 Bot 顶层配置，会在插件启动时自动合并进 `bots.json` 并从补丁清理；手工把 Bot 追加进补丁 `bots` 数组的旧用法同样会被自动迁移（补丁条目按 id 覆盖），建议改用管理页或直接编辑 `bots.json`。
  - 每个独立 Bot 的凭据来源（编辑页显示当前使用哪一种）：
  - **管理页配置的应用**：App ID 存入该 Bot 在 `bots.json` 中的配置（`appId`），App Secret 按规范存入本机凭据库（credentials 记录 `feishu-bot/secrets`，kind: `grant`），不会写进任何配置文件，也不会随接口回传明文。运行时插件把二者写入私有 HOME（`~/.dsh/feishu-bot-lark/.lark-cli/config.json`，权限 0600），并让 lark-cli 子进程以该私有 HOME 启动；用户终端与官方飞书插件使用的默认 `~/.lark-cli` 配置不受影响。凭据变化时插件原地重建长连接，立即用新凭据重连。私有 HOME 必须保持短路径：lark-cli 事件总线使用 Unix Socket（`.lark-cli/events/<appId>/bus.sock`），macOS 的路径上限约 104 字节，放得太深会导致 daemon 启动失败（插件会给出“路径过长”的明确错误）；可用环境变量 `FEISHU_BOT_LARK_HOME` 覆盖为更短的目录。
  - **lark-cli 默认配置**：App ID 与 App Secret 都留空时，沿用 lark-cli 默认配置。需要切换应用或登录账号时，请到插件页启用官方飞书插件 `@deepseek-ai/dsh-feishu` 并连接账号（它提供 `lark-cli` 的配置与登录界面）。
- 使用自建应用时，应用需在飞书开放平台开通机器人能力、订阅 `im.message.receive_v1` 事件并启用长连接模式，同时具备发送消息与消息表情回复（`im:message.reactions:write_only`）的权限；发送图片 / 文件 / 音视频还需要上传消息资源的 `im:resource` 权限；使用流式卡片时还需开通 `cardkit:card:write` 权限并发布版本。应用凭据错误或配置不完整时，对应 Bot 的行内状态会显示具体原因。

## 运行时行为

- 插件启动时，若“启用飞书长连接”开启且找到 lark-cli，则立即建立事件长连接；子进程意外退出后自动重连（3 秒起指数退避，上限 30 秒）。保存 / 开关 / 删除 Bot 不再触发插件重载：插件把变更写入 `bots.json` 后原地重建长连接运行时。
- **一个飞书聊天对应一个 DSH 会话**：单聊与群聊按「Bot + chat_id」区分（不同 Bot 的同一群互不干扰）；会话挂到配置绑定的工作区，会话标题统一为 `[Bot 名称] 首条消息内容`（内容压缩空白并截断，整体不超过 DSH 的 80 字节标题上限，优先保留前缀）；`/new` 建出的空会话先用 `[Bot 名称] 新会话 HH:MM` 占位，收到首条消息后改为该消息内容。映射持久化到插件目录的 `runtime-state.json`，跨重启复用。旧版本生成的无前缀历史会话会在插件启动（或该聊天下次收到消息）时自动补上当前 Bot 名称前缀，正文以会话真实标题为准（保留用户在 DSH 中手动改过的标题内容）；Bot 改名后旧会话的前缀也会同步更新。
- **用户消息只包含飞书消息正文**，不附加发送者头部、人设或包装文本。
- Bot 偏好在会话创建时应用一次：模型（selectModel）、工具白名单（tools.restrict）、人设（`prompt` 通过 `agent.ctx.systemPrompt.section()` 注册为该会话 Agent 作用域的系统提示词段落，段落名含 Bot ID）。对于已经存在的会话（包括 DSH 重启后的冷会话），每次处理消息前都会先恢复 Agent 并确认人设段落；`prompt` 修改后会在该会话下次收到消息时替换旧段落。
- **命令**：在飞书里发送 `/new`（或 `/reset`、`/新会话`）会取消该聊天进行中的轮次，并立即创建一个全新的 DSH 会话，回复确认后即可开始新对话。开启 TTS 后，可用 `/tts on`（文本 + 语音）、`/tts only`（仅语音）、`/tts off`（纯文本）、`/tts`（查看当前模式）按会话切换；模式保存在 `runtime-state.json` 的 `ttsPrefs` 中。群聊里 `@机器人` 前缀会被剥离后再匹配命令。
- 普通文本模式：收到提问时给该消息添加 `Get` 表情回应作为处理中提示（不再发送「收到，正在处理…」文本），最终回答再整条发回原会话（超过 2 万字节自动截断，完整内容在 DSH 页面查看）。流式卡片模式：先发送显示“收到，正在处理…”的卡片，随后按约 300ms 间隔节流更新累计文本，结束时写入最终回答并关闭流式模式（卡片文本超过 14KB 会截断并提示完整内容在 DSH 页面查看）；卡片创建或更新失败回退普通文本时同样给提问消息加 `Get` 表情回应。会话等待网页输入（提问 / 审批）时机器人会给出提示。
- 多模态输出默认开启，白名单默认包含常见图片、视频、HTML、Markdown 与 CSV；`present` 交付文件不受工作区限制，回复中的 Markdown 图片必须位于会话工作区内。每轮先发送文字（或卡片）回复，再发送输出文件与 TTS 语音；重复路径只发一次。
- 同一聊天的消息串行处理；按 `message_id` 去重飞书重推；忽略 `sender_type = bot` 的消息避免自问自答。

## 已知限制

- **入站方向**仍只支持接收**文本类消息**（text / post 等由 lark-cli 预渲染为可读文本的消息）；图片、文件、音视频等富媒体暂不下载投递，收到时会回复暂不支持。**出站方向**已支持按白名单发送本地图片、文件、视频与语音。
- 原生语音消息需要带 libopus 的 ffmpeg，原生视频消息需要 ffmpeg 生成封面；缺少工具或转码失败时会回退为文件消息。TTS 需要配置 MiniMax API Key（默认凭据名 `MINIMAX_API_KEY`）。
- 流式卡片模式依赖飞书 CardKit：应用需具备 `cardkit:card:write` 权限；每轮新建一张卡片实体，卡片文本受卡片 30KB 体积限制（实现内按 14KB 截断）；卡片更新失败后本轮自动回退普通文本，可能同时看到未完成的卡片与最终文本。
- 历史版本一个插件只对应一个机器人配置；现已支持多个 Bot 并行（列表化管理）。切换应用时在管理页替换凭据并保存即可，保存后立即用新应用重连。
- 底层依赖 `lark-cli`（由官方飞书插件 `@deepseek-ai/dsh-feishu` 安装）。若 profile 中未安装该插件，插件页会提示未找到 lark-cli。
