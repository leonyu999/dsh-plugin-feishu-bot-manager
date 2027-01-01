# dsh-plugin-feishu-bot-manager

DSH 左侧栏插件：飞书 Bot 长连接桥接管理（支持同时接入多个飞书 Bot）。

- 通过 `lark-cli event consume im.message.receive_v1 --as bot` 建立飞书 WebSocket 长连接，接收机器人消息；
- 支持配置多个 Bot（每套飞书应用凭据一个 Bot），列表化管理：独立的人设 / 模型 / 技能 / 工具 / 输出配置，可分别启用、停用、删除；多个 Bot 共享私有 lark-cli HOME，各自通过 `--profile` 选择应用建立独立长连接；
- 一个飞书聊天对应一个 DSH 会话；回复支持两种输出方式，可在面板切换：
  - 普通文本（默认）：收到提问时给该消息添加 `Get` 表情回应作为处理中提示（不再发送「收到，正在处理…」文本），每轮结束后通过 `lark-cli im +messages-send` 整条发送；
  - 流式卡片：通过 CardKit 创建卡片实体并持续更新文本（需应用开通 `cardkit:card:write` 权限），任何卡片环节失败时自动回退普通文本（回退时同样加 `Get` 表情回应）；
- 支持多模态输出：助手通过 `present` 交付的本地文件，或回复中以 Markdown 图片语法展示的本地图片，可按扩展名白名单发送到飞书（图片消息、语音消息、视频消息或文件消息）；大小超限、类型不在白名单或工作区外的 Markdown 图片会被忽略并提示。可另开启 MiniMax TTS，按会话用 `/tts on|only|off` 切换文本 + 语音、仅语音、纯文本模式。
- 每个 Bot 可配置：启用开关、名称、飞书应用 App ID / App Secret（留空则沿用 lark-cli 默认配置，全插件最多一个 Bot 可使用默认配置）、回复输出方式、多模态输出、系统提示词、模型、绑定工作区、可用技能与可用工具。技能清单与企微 Bot 一致，来自 DSH 实时数据；技能收窄为展示性配置（DSH 技能注册表暂无按会话过滤 API，与企微插件相同的已知限制）。

## 安装

在 dsh 的「添加插件」对话框中粘贴本仓库地址（推荐固定到完整 commit，可获得后续更新能力）：

```text
https://github.com/leonyu999/dsh-plugin-feishu-bot-manager#4140f93dd991581ee7464342ce6e5b010f1150a6
```

或使用 CLI：

```text
dsh plugin --profile <profile名> add "git+ssh://git@github.com/leonyu999/dsh-plugin-feishu-bot-manager.git"
```

安装成功后重启 / 刷新浏览器生效。本地开发时也可直接用绝对路径安装本目录（「添加插件」对话框或 CLI 均接受绝对路径）。

> **包名即模块 id**：`client.js` 中 `__ModuleLoader__.load({ id })` 的 `id` 必须与 `package.json` 的 `name` 完全一致；本地目录安装是 `link:` 软链，改包名后请在插件管理器中移除后重新添加，再刷新浏览器。

> **安全说明**：本仓库与其发布产物不包含、也永远不应包含任何 App Secret 或 TTS API Key。App Secret 只存放在你本机的 DSH 凭据库，`MINIMAX_API_KEY` 只从凭据存储 / 环境变量解析；仓库的 `.gitignore` 已屏蔽 `.env*` 与 `runtime-state.json`（运行时会话映射，含真实聊天 ID）。请在 fork / 二次分发时保持这一约定。

依赖：`lark-cli` 由官方飞书插件 `@deepseek-ai/dsh-feishu` 提供（profile 的 `node_modules/.bin/lark-cli`）。

飞书应用凭据有两种来源：

- **面板配置**：填写 App ID 与 App Secret 并保存后，插件把二者写入私有 `~/.dsh/feishu-bot-lark/.lark-cli/config.json`，以该私有 HOME 启动 lark-cli 子进程，与用户终端及官方飞书插件使用的默认 lark-cli 配置完全隔离。私有 HOME 使用短路径，因为 lark-cli 事件总线的 Unix Socket 路径（`.lark-cli/events/<appId>/bus.sock`）受 macOS 约 104 字节上限限制；可用环境变量 `FEISHU_BOT_LARK_HOME` 覆盖（须保持足够短）。App ID 存入 Bot 配置文件 `~/.dsh/feishu-bot-manager/bots.json`（Bot 列表独立存放，与主补丁 `cordis.patch.yml` 解耦，可用插件补丁配置 `dataDir` 覆盖目录），App Secret 只存入本机凭据库（`credentials` 记录 `feishu-bot/secrets`），不会写进任何配置文件，也不会随接口回传。
- **lark-cli 默认配置**：App ID 与 App Secret 都留空时，沿用 lark-cli 默认配置（官方飞书插件连接的账号）。清空 App ID 并保存即可清除已保存的凭据并回退到默认配置。

详见 `docs/DETAIL.md`。

## License

MIT
