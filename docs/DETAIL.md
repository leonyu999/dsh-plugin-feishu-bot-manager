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
  - **模型 / 推理级别**：模型按提供商分组的下拉单选，清单来自 DSH 实时模型目录；“跟随默认模型”表示不指定。推理级别按所选模型实时返回的档位联动（如 low / high / max），新建 Bot 默认模型为 `minimax-cn / DeepSeek-Flash`、默认推理级别为 max；列表 badge 会同时显示模型与推理级别；
  - **绑定工作区**：下拉单选，清单来自当前 profile 的工作区注册表；
  - **可用技能 / 可用工具**：下拉多选，清单来自 DSH 实时数据（技能按模型可调用过滤）。工具不勾选 = 可使用全部可感知工具，勾选后仅启用所选（通过 `tools.restrict` 实现）。技能收窄当前为展示性配置：DSH 技能注册表暂无按会话过滤的 API（与企微 Bot 插件相同的已知限制），保存后在列表 badge 中展示。
  - **回复输出方式**：`普通文本（一次性发送）`（默认）或 `流式卡片（CardKit 逐段输出）`。普通文本模式在收到提问时给该消息添加 `Get` 表情回应作为处理中提示；流式卡片会在生成过程中持续更新同一张飞书卡片（`width_mode: fill`，宽度撑满聊天窗口并由飞书客户端按设备响应式渲染），结束时写入最终回答并关闭流式模式；需要飞书应用开通 `cardkit:card:write` 权限，卡片创建或更新失败时自动回退为普通文本（回退时同样加 `Get` 表情回应）。
  - **群聊回复触发方式**：`仅 @ 我`（默认，推荐）只响应 `mentions` 中包含当前 Bot 的群消息；`回复群内所有消息` 对收到的每条群消息都回复（需应用开通群全量消息权限，容易刷屏）；`不回复群聊` 忽略全部群消息，仅保留私聊。当前 Bot 的 `open_id` 通过 `GET /open-apis/bot/v3/info` 获取并缓存；获取失败时退回按显示名匹配 `mentions`。
  - **群讨论角色**：`不参与`（默认）/ `参与讨论` / `主持讨论`。用户 @ 主持人 Bot 发 `/讨论 <议题>` 后，协调器在后台依次调度成员发言，详见下文「群讨论」。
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
- 使用自建应用时，应用需在飞书开放平台开通机器人能力、订阅 `im.message.receive_v1` 事件并启用长连接模式，同时具备发送消息与消息表情回复（`im:message.reactions:write_only`）的权限；读取原始消息内容与下载入站图片 / 文件 / 音频 / 视频需要 `im:message`、`im:message:readonly` 或 `im:message.history:readonly` 任一权限（当前接收消息的机器人已具备）；发送图片 / 文件 / 音视频还需要上传消息资源的 `im:resource` 权限；使用流式卡片时还需开通 `cardkit:card:write` 权限并发布版本。语音消息转写复用 TTS 配置的 MiniMax 凭据（默认 `MINIMAX_API_KEY`）与 `baseUrl`。应用凭据错误或配置不完整时，对应 Bot 的行内状态会显示具体原因。

## 运行时行为

- 插件启动时，若“启用飞书长连接”开启且找到 lark-cli，则立即建立事件长连接；子进程意外退出后自动重连（3 秒起指数退避，上限 30 秒）。保存 / 开关 / 删除 Bot 不再触发插件重载：插件把变更写入 `bots.json` 后原地重建长连接运行时。
- **一个飞书聊天对应一个 DSH 会话**：单聊与群聊按「Bot + chat_id」区分（不同 Bot 的同一群互不干扰）；会话挂到配置绑定的工作区，会话标题统一为 `[Bot 名称] 首条消息内容`（内容压缩空白并截断，整体不超过 DSH 的 80 字节标题上限，优先保留前缀）；会话在聊天收到首条真实消息时才创建，不预建空会话（避免被 DSH Web 端「新会话」复用而串用 Bot 标题与人设）。旧版本 `/new` 建出的占位空会话（`[Bot 名称] 新会话 HH:MM`）会在收到首条消息后改为该消息内容。映射持久化到插件目录的 `runtime-state.json`，跨重启复用。旧版本生成的无前缀历史会话会在插件启动（或该聊天下次收到消息）时自动补上当前 Bot 名称前缀，正文以会话真实标题为准（保留用户在 DSH 中手动改过的标题内容）；Bot 改名后旧会话的前缀也会同步更新。
- **用户消息只包含飞书消息正文**，不附加发送者头部、人设或包装文本。
- **入站多模态**：文本消息直接投递；其他类型（image / file / audio / media / post 等）先通过 `GET /open-apis/im/v1/messages/:message_id` 读取原始 `body.content`，再用 `lark-cli im +messages-resources-download` 下载到 `/tmp` 临时目录（处理完即清理）。图片（PNG / JPEG / WebP / GIF，按文件头识别）转为 base64 图片内容块；文件与视频（PDF / Word / Excel / TXT 等任意文件）经 DSH `fileUploads.uploadStream` 上传后以文件附件投递，DSH 会以只读路径句柄交给助手按需读取；语音（Ogg Opus）调用 MiniMax `POST /v1/speech_to_text`（模型 `asr-1.0`，复用 TTS 配置的 `apiKeyRef` 与 `baseUrl`，默认 `MINIMAX_API_KEY` / `https://api.minimaxi.com`）转写为文本，转写失败或缺少凭据时改为投递原始音频文件并附说明；富文本 post 按段落拆分为文本、图片与视频条目。会话标题预览使用 `[图片]`、文件名、转写文本等。
- Bot 偏好在会话创建时应用：模型与推理级别（selectModel，不支持所选档位时自动回退为模型默认）、工具白名单（tools.restrict）、人设（`prompt` 通过 `agent.ctx.systemPrompt.section()` 注册为该会话 Agent 作用域的系统提示词段落，段落名含 Bot ID）。对于已经存在的会话（包括 DSH 重启后的冷会话），每次处理消息前都会先恢复 Agent、确认人设段落，并在会话当前模型 / 推理级别与 Bot 配置不一致时重新同步；`prompt` 修改后会在该会话下次收到消息时替换旧段落。
- **命令**：在飞书里发送 `/new`（或 `/reset`、`/新会话`）会取消该聊天进行中的轮次并丢弃旧会话映射，回复确认；新的 DSH 会话在随后收到首条真实消息时才创建，避免空会话占用或被 Web 端复用。开启 TTS 后，可用 `/tts on`（文本 + 语音）、`/tts only`（仅语音）、`/tts off`（纯文本）、`/tts`（查看当前模式）按会话切换；模式保存在 `runtime-state.json` 的 `ttsPrefs` 中。群聊里 `@机器人` 前缀会被剥离后再匹配命令。
- 普通文本模式：收到提问时给该消息添加 `Get` 表情回应作为处理中提示（不再发送「收到，正在处理…」文本），最终回答再整条发回原会话（超过 2 万字节自动截断，完整内容在 DSH 页面查看）。流式卡片模式：先发送显示“收到，正在处理…”的卡片，随后按约 300ms 间隔节流更新累计文本，结束时写入最终回答并关闭流式模式（卡片文本超过 14KB 会截断并提示完整内容在 DSH 页面查看）；卡片创建或更新失败回退普通文本时同样给提问消息加 `Get` 表情回应。会话等待网页输入（提问 / 审批）时机器人会给出提示。
- 多模态输出默认开启，白名单默认包含常见图片、视频、HTML、Markdown 与 CSV；`present` 交付文件不受工作区限制，回复中的 Markdown 图片必须位于会话工作区内。每轮先发送文字（或卡片）回复，再发送输出文件与 TTS 语音；重复路径只发一次。
- 同一聊天的消息串行处理；按 `message_id` 去重飞书重推；忽略 `sender_type = bot` 的消息避免自问自答。
- **群讨论（多 Bot 协作）**：
  - 触发：群聊中 @ 一位「主持讨论」角色的 Bot 并发送 `/讨论 <议题>`（别名 `/debate`）；`/讨论` 查看用法，`/讨论 停止`（或 结束 / 取消 / stop / end / cancel）中止本群当前讨论。私聊里发送该命令只回复提示。
  - 协调器：同一 DSH 实例内的所有 Bot 运行时共享一个讨论协调器（`discussion.js` 提供纯逻辑，`runtime.js` 负责调度）。收到命令后由主持 Bot 通过 `lark-cli im +chat-members-list` 查询群成员（`users[]` 的 `member_id`/`name` 用于 @ 发起人，`bots[]` 的 `app_id`/`member_id`/`name` 用于定位群内 Bot 及 open_id），选出参与者；同一群同一时刻只允许一场讨论。
  - 参与者：默认取群内已开启讨论角色（参与或主持）的其他 Bot，按 `bots.json` 顺序取最多 3 个；若触发消息里 @ 了其他已开启讨论角色的群内 Bot，则只用显式 @ 的成员（最多 6 个）。没有可参与成员时回复配置提示。
  - 流程：主持 Bot 先发公告（议题 / 主持 / 参与成员 / 停止方式），随后依次生成并发送：主持人开场（消息头部 @ 第一位成员）→ 每位成员发言（@ 下一位成员，最后一位 @ 主持人）→ 主持人总结（@ 发起人）。每次生成使用该 Bot 在「该群」对应的 DSH 会话，任何成员当前不可用或生成失败都会跳过并在结束时由主持人发一条失败提示；`/讨论 停止` 或整场超过 10 分钟会中止。
  - 上下文：协调器维护本场讨论的发言记录，并把议题、角色、已有发言按轮次注入下一段提示词；模型输出中的 `<at>` 标签、`@所有人` 与开头 `@名字` 会被清理，真正的 @ 只由协调器在消息头部渲染（`<at user_id="ou_xxx">名字</at>`）。成员发言上限 900 字，总结上限 1400 字；单次生成超时 120 秒。
  - 权限：所有参与 Bot 必须启用且在目标群内、有群消息发送权限；主持 Bot 还需能读取群成员列表（群信息/成员读取权限）。此模式不依赖飞书 `include_bot` 权限，也不依赖其他 Bot 接收机器人消息事件——发言由协调器用该 Bot 自己的 lark-cli profile 发送，因此不会因为缺少 `sender_type=bot` 事件而失效；事件侧仍忽略 bot 消息，避免重复发言。
  - 配置存储：每个 Bot 的 `group` 对象（`{ trigger, discussion }`）保存在 `bots.json`；旧配置缺省为 `{ "trigger": "mention", "discussion": "off" }`。保存 Bot 时会连同 `group` 字段一起持久化。
- 服务时序：运行时启动时动态获取 `credentials` / `sessionController`；服务尚未就绪时会延迟重试（300ms 起指数退避到 5s），读取凭据失败不等于「没有凭据」——此时会保留私有 lark HOME 而不删除，避免重启/热重载瞬间误删 `~/.dsh/feishu-bot-lark` 导致所有 Bot 发送报 `not_configured`。

## 已知限制

- **入站富媒体**：支持图片、语音、文件、视频与富文本（post）消息；表情包（sticker）、文件夹、名片、合并转发等无法通过 API 下载或暂未解析的类型会回复暂不支持。单个消息资源上限 100MB（飞书限制）；语音转写依赖 MiniMax 语音转文字接口与凭据（默认复用 TTS 的 `MINIMAX_API_KEY`），超过 500 秒或转写失败时回退为原始音频附件。图片输入要求所选模型声明支持图片模态。**出站方向**已支持按白名单发送本地图片、文件、视频与语音。
- 原生语音消息需要带 libopus 的 ffmpeg，原生视频消息需要 ffmpeg 生成封面；缺少工具或转码失败时会回退为文件消息。TTS 需要配置 MiniMax API Key（默认凭据名 `MINIMAX_API_KEY`）。
- 流式卡片模式依赖飞书 CardKit：应用需具备 `cardkit:card:write` 权限；每轮新建一张卡片实体，卡片文本受卡片 30KB 体积限制（实现内按 14KB 截断）；卡片更新失败后本轮自动回退普通文本，可能同时看到未完成的卡片与最终文本。
- 历史版本一个插件只对应一个机器人配置；现已支持多个 Bot 并行（列表化管理）。切换应用时在管理页替换凭据并保存即可，保存后立即用新应用重连。
- 群讨论目前是「协调器直接调度」模式：每个 Bot 的发言由插件使用它的身份与会话生成并发送，不是「A Bot 发消息 @ B Bot → B 收到事件后回复」的事件接力。这样不需要为每个应用申请 `include_bot` 权限，也不会产生循环；代价是各 Bot 不会把群讨论当作被 @ 的事件另行处理（事件侧仍忽略 bot 消息）。主持人必须由群内已配置「主持讨论」的 Bot 担任；参与者必须已开启讨论角色且在群内。
- 底层依赖 `lark-cli`（由官方飞书插件 `@deepseek-ai/dsh-feishu` 安装）。若 profile 中未安装该插件，插件页会提示未找到 lark-cli。
