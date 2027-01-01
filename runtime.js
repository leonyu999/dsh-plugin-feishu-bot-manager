/**
 * 飞书 Bot 运行时 — 基于 lark-cli 事件长连接（WebSocket）。
 *
 * 由 index.js 以如下契约调用：
 *   const runtime = createRuntime({ ctx, bots, secrets, larkCliPath, larkHome, sessionController, baseEnv })
 *   runtime.states // Map<'bot', { state, error? }>，供 GET /config 展示连接状态
 *   runtime.dispose() // 插件停止 / 配置重载时断开全部连接
 *
 * 行为：
 * - 启用时启动一个 `lark-cli event consume im.message.receive_v1 --as bot` 子进程，
 *   由 lark-cli 通过飞书 WebSocket 长连接接收机器人消息（无需回调 URL）。
 * - 所有 lark-cli 子进程都使用传入的 larkEnv（管理页配置了 App ID / Secret 时，
 *   其 HOME 指向插件私有 lark-cli 配置，只认证该应用；未配置时即原进程环境）。
 * - Bot 配置了 App ID 却缺少 App Secret 时不建立连接，该 Bot 状态直接显示错误；其余 Bot 不受影响。
 * - 「一个飞书聊天 = 一个 DSH 会话」：单聊与群聊都按 chat_id 区分，映射持久化到
 *   插件目录 runtime-state.json（`{ chats: { [chatId]: { sessionId, title, createdAt } } }`）。
 * - 会话挂到配置绑定的工作区；会话标题为「[Bot 名称] 首条消息内容」（压缩空白并按字节截断）。
 *   历史会话（旧版本生成的纯内容标题）在运行时启动或下次收到消息时自动补上当前 Bot 名称前缀；
 *   Bot 改名后也会换成新前缀，正文保持不变。
 * - 用户消息只包含飞书消息正文与媒体，不附加发送者头部或人设文本：
 *   文本直接投递；图片下载后作为图片内容块；语音经 MiniMax 转写为文本（失败时回退为音频附件）；
 *   文件 / 视频经 DSH 文件上传作为通用文件附件；富文本 post 按顺序拆分为文本与图片 / 视频。
 * - Bot 偏好：selectModel（模型 + 推理级别）、tools.restrict（工具白名单）在会话创建时应用；
 *   人设（config.prompt）注册为 Agent 作用域的系统提示词段落（不作为对话消息进入历史）。
 *   已有会话（含进程重启后的冷会话）每次收消息前都会恢复 Agent、确认人设段落，
 *   并在 Bot 配置的模型 / 推理级别与当前会话不一致时同步选择。
 * - 「/new」命令（含 /reset、/新会话 别名）：取消该聊天进行中的轮次、丢弃旧会话映射，
 *   并回复确认；不预建空会话，等下一条真实消息到来时才创建全新 DSH 会话，
 *   避免占位的空会话被 DSH Web 端「新会话」复用而串用 Bot 标题与人设。
 * - 回复输出方式由 config.replyMode 控制：
 *   - text（默认）：收到消息时给提问消息加 Get 表情回应，最终回答整条发回原飞书会话；
 *   - stream：创建 CardKit 流式卡片并订阅 DSH assistant-stream 的 text-delta，
 *     节流更新同一张卡片的文本（最后写入最终回答并关闭流式模式）；卡片创建或更新失败时回退普通文本
 *     （回退时同样用 Get 表情回应提示）。
 * - 同一聊天的消息串行处理；按 message_id 去重飞书重推；忽略机器人自己发的消息。
 * - 子进程意外退出时自动重连（3s 起指数退避，上限 30s）。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import * as outputs from './outputs.js'
import * as discussion from './discussion.js'
import * as inbound from './inbound.js'

/** 与运行时同目录的状态文件；环境变量 FEISHU_BOT_STATE_FILE 可覆盖（供测试使用）。 */
const STATE_FILE = process.env.FEISHU_BOT_STATE_FILE || path.join(path.dirname(fileURLToPath(import.meta.url)), 'runtime-state.json')
/** 单轮等待上限（毫秒）；超时后任务仍在后台继续。 */
const TURN_TIMEOUT_MS = 280_000
/** 单次 lark-cli 发送消息命令的超时（毫秒）。 */
const SEND_TIMEOUT_MS = 60_000
/** 单次 lark-cli 上传并发送媒体消息的超时（毫秒）；大文件上传需要更长时间。 */
const MEDIA_SEND_TIMEOUT_MS = 120_000
/** 流式卡片文本更新的最小间隔（毫秒），用于合并高频增量。 */
const STREAM_UPDATE_INTERVAL_MS = 300
/** 卡片内文本的字节上限（卡片体积上限 30KB；按最坏转义翻倍也留有余量）。 */
const CARD_TEXT_MAX_BYTES = 14_000
/** 流式卡片中文本元素的固定 element_id。 */
const CARD_ELEMENT_ID = 'content'
/** 回复被截断时追加的提示。 */
const TRUNCATION_NOTE = '\n\n（回复过长已截断，完整内容请在 DSH 页面查看会话。）'
/** 长连接子进程重连的起始 / 最大退避（毫秒）。 */
const RESTART_BASE_MS = 3000
const RESTART_MAX_MS = 30_000
/** 飞书文本回复的内容上限（字节）；超过则截断。 */
const REPLY_MAX_BYTES = 20_000
/** 群讨论：单次发言生成超时、整场讨论超时、成员发言与主持人总结的字数上限。 */
const DISCUSSION_TURN_TIMEOUT_MS = 120_000
const DISCUSSION_TOTAL_TIMEOUT_MS = 10 * 60_000
const DISCUSSION_SPEECH_MAX_CHARS = 900
const DISCUSSION_SUMMARY_MAX_CHARS = 1400
/** 查询群成员列表的超时（毫秒）。 */
const MEMBERS_TIMEOUT_MS = 30_000
/** 进程内消息去重集合上限。 */
const SEEN_LIMIT = 2000
/** /new 命令：创建新的 DSH 会话。 */
const COMMAND_NEW = /^\/(new|reset|新会话)$/i
/** /tts 命令：查看或切换本会话的 TTS 语音回复（别名 /语音）。 */
const COMMAND_TTS = /^\/(?:tts|语音)(?:\s+(on|off|开|关|状态|status|only|仅语音))?$/i
/** 群聊消息里 @机器人 的前缀（如 “@Larks ”），匹配斜杠命令前剥离。 */
const MENTION_PREFIX = /^(?:\s*@[^\s@]+\s+)+/
/** Bot 人设在 Agent 作用域内注册的系统提示词段落名。 */
const PERSONA_SECTION_NAME = 'feishu-bot-manager:persona'
/** 跨插件重载共享的「Agent → 已注册人设段落」表，避免重载后重复注册。 */
const PERSONA_REGISTRY_KEY = Symbol.for('feishu-bot-manager.persona-sections')

/** 事件消费的固定 EventKey（飞书接收机器人消息事件）。 */
export const EVENT_KEY = 'im.message.receive_v1'

function asText(value) {
  return typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value)
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

/** 取得当前进程共享的人设段落登记表。 */
function getPersonaRegistry() {
  const holder = globalThis
  if (!(holder[PERSONA_REGISTRY_KEY] instanceof WeakMap)) holder[PERSONA_REGISTRY_KEY] = new WeakMap()
  return holder[PERSONA_REGISTRY_KEY]
}

function loadState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
    if (parsed && typeof parsed === 'object' && parsed.bots && typeof parsed.bots === 'object' && !Array.isArray(parsed.bots)) {
      const bots = {}
      for (const [botId, value] of Object.entries(parsed.bots)) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) continue
        bots[botId] = {
          chats: value.chats && typeof value.chats === 'object' && !Array.isArray(value.chats) ? value.chats : {},
          ttsPrefs: value.ttsPrefs && typeof value.ttsPrefs === 'object' && !Array.isArray(value.ttsPrefs) ? value.ttsPrefs : {},
        }
      }
      return { bots }
    }
    if (parsed && typeof parsed === 'object' && parsed.chats && typeof parsed.chats === 'object') {
      // 旧版单 Bot 状态：chats / ttsPrefs 整体迁移到 default Bot 名下。
      return {
        bots: {
          default: {
            chats: parsed.chats,
            ttsPrefs: parsed.ttsPrefs && typeof parsed.ttsPrefs === 'object' && !Array.isArray(parsed.ttsPrefs)
              ? parsed.ttsPrefs
              : {},
          },
        },
      }
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') console.error('[feishu-bot] 读取运行状态失败:', error)
  }
  return { bots: {} }
}

function saveState(state) {
  try {
    const tmp = `${STATE_FILE}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2))
    fs.renameSync(tmp, STATE_FILE)
  } catch (error) {
    console.error('[feishu-bot] 写入运行状态失败:', error)
  }
}

/** 会话标题：直接使用消息内容（压缩空白并截断），不附加发送者或群号前缀。 */
function contentTitle(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 60)
}

/** 会话首条消息无正文时的占位标题（也用于识别旧版 /new 预建的空会话标题）。 */
function placeholderTitle() {
  const time = new Date().toTimeString().slice(0, 5)
  return `新会话 ${time}`
}

/** 判断标题是否为插件生成的 /new 占位标题。 */
function isPlaceholderTitle(title) {
  return /^新会话(?: \d{1,2}:\d{2})?$/.test(String(title ?? '').trim())
}

/** 会话标题的 Bot 名称前缀，例如 `[历史老师] `；名称为空时返回空串。 */
function botTitlePrefix(botName) {
  const name = String(botName ?? '').replace(/\s+/g, ' ').trim()
  return name === '' ? '' : `[${name}] `
}

/** DSH 会话标题的 UTF-8 字节上限（与 dsh-base 的 session-title maxTitleBytes=80 对齐）。 */
const TITLE_MAX_BYTES = 80

/** 按 UTF-8 字节上限截断文本，保证不拆开码点。 */
function truncateUtf8(value, maxBytes) {
  const text = String(value ?? '')
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let used = 0
  let output = ''
  for (const character of text) {
    const bytes = Buffer.byteLength(character, 'utf8')
    if (used + bytes > maxBytes) break
    output += character
    used += bytes
  }
  return output
}

/** 拼出带 Bot 名称前缀的会话标题 `[Bot名] 内容`；优先保留前缀，正文按总字节上限截断。 */
function prefixedTitle(botName, content) {
  const prefix = botTitlePrefix(botName)
  const body = String(content ?? '').trim()
  const prefixBytes = Buffer.byteLength(prefix, 'utf8')
  if (prefixBytes >= TITLE_MAX_BYTES) return truncateUtf8(prefix, TITLE_MAX_BYTES).trimEnd()
  return `${prefix}${truncateUtf8(body, TITLE_MAX_BYTES - prefixBytes)}`.trimEnd()
}

/** 去掉标题开头指定 Bot 名称的前缀；没有前缀时原样返回。 */
function stripBotPrefix(botName, title) {
  const prefix = botTitlePrefix(botName)
  const value = String(title ?? '')
  if (prefix !== '' && value.startsWith(prefix)) return value.slice(prefix.length)
  return value
}

/** 按字节上限截断文本并追加截断提示。 */
function truncateText(value, limitBytes) {
  let cut = value.length
  while (cut > 0 && Buffer.byteLength(value.slice(0, cut), 'utf8') > limitBytes) cut = Math.floor(cut * 0.9)
  return `${value.slice(0, cut)}${TRUNCATION_NOTE}`
}

/** 截断超长回复，避免超过飞书文本消息上限。 */
function toReplyText(text) {
  const value = String(text ?? '')
  if (Buffer.byteLength(value, 'utf8') <= REPLY_MAX_BYTES) return value
  return truncateText(value, 12_000)
}

/** 截断超长回复，避免卡片超过体积上限。 */
function toCardText(text) {
  const value = String(text ?? '')
  if (Buffer.byteLength(value, 'utf8') <= CARD_TEXT_MAX_BYTES) return value
  return truncateText(value, 12_000)
}

/** 构造 CardKit 卡片 JSON 2.0（开启流式更新模式），正文为单个 markdown 元素。 */
function buildCardJson(text) {
  const content = String(text ?? '')
  return {
    schema: '2.0',
    config: {
      streaming_mode: true,
      update_multi: true,
      // 撑满聊天窗口宽度，桌面端与移动端由飞书客户端响应式渲染。
      width_mode: 'fill',
      summary: { content: '飞书 Bot 正在回复' },
    },
    header: {
      title: { tag: 'plain_text', content: '飞书 Bot' },
      template: 'blue',
    },
    body: {
      elements: [
        { tag: 'markdown', element_id: CARD_ELEMENT_ID, content: content === '' ? '收到，正在处理…' : content },
      ],
    },
  }
}

/** 从 DSH follow 帧取出助手文本增量；非 text-delta 帧返回 null。 */
function streamTextDelta(frame) {
  if (frame?.type !== 'assistant-stream') return null
  const part = frame.frame
  if (part?.type !== 'chunk') return null
  const chunk = part.chunk
  if (chunk?.type !== 'text-delta' || typeof chunk.text !== 'string') return null
  return chunk.text
}

/** 从 wait 输出（最新在前）提取最新一条助手消息的文本。 */
function extractAssistantText(records) {
  for (const record of records ?? []) {
    const event = record?.event
    if (event?.type !== 'assistant/message') continue
    const content = event.data?.message?.content
    if (!Array.isArray(content)) continue
    const text = content
      .filter((part) => part?.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('')
    if (text.trim() !== '') return text.trim()
  }
  return null
}

function newRequestId() {
  const crypto = globalThis.crypto
  if (crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  return `feishu-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

/** DSH 图片准入失败原因对应的中文提示（保留与企微插件一致的错误翻译）。 */
const PROMPT_ERROR_TEXT = {
  MODEL_DOES_NOT_SUPPORT_IMAGES: '当前模型不支持图片输入，请更换支持图片的模型或改用文字消息。',
  TOO_MANY_IMAGES: '单条消息的图片数量超过 DSH 上限。',
  IMAGES_TOO_LARGE: '单条消息的图片总大小超过 DSH 上限。',
  UNSUPPORTED_IMAGE_TYPE: '图片格式不受支持（仅支持 PNG、JPEG、WebP、GIF）。',
  INVALID_IMAGE_BASE64: '图片数据编码无效。',
  INVALID_IMAGE: '图片内容无效或已损坏。',
  IMAGE_TYPE_MISMATCH: '图片内容与图片格式不一致。',
  IMAGE_TOO_LARGE: '图片大小超过 DSH 上限。',
  IMAGE_TOO_MANY_PIXELS: '图片像素数量超过 DSH 上限。',
  IMAGE_DIMENSION_TOO_LARGE: '图片尺寸超过 DSH 上限。',
}

/** 把 DSH 返回的结构化错误翻译为可直接发回飞书的中文提示。 */
function describeProcessError(error) {
  const reason = error?.details?.reason
  if (typeof reason === 'string' && Object.hasOwn(PROMPT_ERROR_TEXT, reason)) return PROMPT_ERROR_TEXT[reason]
  return errorMessage(error)
}

/** 解析 event consume 的一行 NDJSON 输出；无效行返回 null。 */
function parseEventLine(line) {
  const text = String(line ?? '').trim()
  if (text === '') return null
  try {
    const parsed = JSON.parse(text)
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/** 从 lark-cli 的 stderr 文本里提取结构化错误（subtype / message 的第一个匹配）。 */
function parseCliFailure(text) {
  const source = String(text ?? '')
  const subtypeMatch = source.match(/"subtype"\s*:\s*"([^"]+)"/)
  const messageMatch = source.match(/"message"\s*:\s*"([^"]+)"/)
  if (subtypeMatch === null && messageMatch === null) return null
  return { subtype: subtypeMatch?.[1] ?? '', message: messageMatch?.[1] ?? '' }
}

/** 取用于命令匹配的候选文本：剥离群聊 @机器人 前缀。 */
function commandCandidateOf(text) {
  return asText(text).replace(MENTION_PREFIX, '').trim()
}

/**
 * 把 lark-cli 输出的事件整理成运行时需要的结构；不是人类发来的机器人消息时返回 null。
 * 字段来自 `lark-cli event schema im.message.receive_v1` 的 resolved_output_schema。
 */
function normalizeIncomingEvent(evt) {
  if (evt === null || typeof evt !== 'object') return null
  if (evt.type !== undefined && evt.type !== EVENT_KEY) return null
  // 忽略机器人自己（或其他机器人）发出的消息，避免自问自答循环。
  if (evt.sender_type === 'bot') return null
  const chatId = asText(evt.chat_id).trim()
  const messageId = asText(evt.message_id ?? evt.id ?? evt.event_id).trim()
  if (chatId === '' || messageId === '') return null
  const mentions = Array.isArray(evt.mentions)
    ? evt.mentions
      .filter((item) => item !== null && typeof item === 'object')
      .map((item) => ({ id: asText(item.id), name: asText(item.name), key: asText(item.key) }))
    : []
  return {
    chatId,
    messageId,
    text: asText(evt.content),
    messageType: asText(evt.message_type) || 'text',
    chatType: asText(evt.chat_type),
    senderId: asText(evt.sender_id),
    mentions,
  }
}

/** 内联实现：lark-cli 子进程环境（与 credentials.js 的 larkEnvWithHome 保持一致）。 */
function larkEnvWithHome(home, baseEnv = process.env) {
  const env = { ...baseEnv }
  if (typeof home === 'string' && home !== '') {
    env.HOME = home
    env.USERPROFILE = home
  }
  return env
}

/** 内联实现：由 Bot ID 派生 lark-cli profile 名（与 credentials.js 的 profileNameForBot 保持一致）。 */
function profileNameForBot(botId) {
  const text = String(botId ?? '').trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-')
  if (text === '' || /^-|-$/.test(text)) return null
  return `fbm-${text}`
}

/**
 * 创建运行时（同步返回，内部异步连接）。每个启用且凭据就绪的 Bot 建立独立长连接。
 * @param args - {{ ctx, bots, secrets, larkCliPath, larkHome?, sessionController, baseEnv? }}
 * @returns {{ states: Map<string, object>, ready: Promise<void>, dispose: () => void }}
 */
export function createRuntime({ ctx, bots, secrets, larkCliPath, larkHome, sessionController, baseEnv }) {
  const agents = ctx.get('agents')
  const state = loadState()
  const persist = () => saveState(state)
  const states = new Map()
  const clients = []
  let disposed = false
  /** 群协作成员表与进行中的群讨论（同一插件实例内所有 Bot 共享）。 */
  const team = {
    clients: new Map(),
    discussions: new Map(),
    disposed: false,
  }
  const home = typeof larkHome === 'string' ? larkHome : ''
  const list = (Array.isArray(bots) ? bots : [])
    .filter((bot) => bot !== null && typeof bot === 'object' && typeof bot.id === 'string' && bot.id !== '')

  for (const bot of list) {
    if (bot.enabled === false) {
      states.set(bot.id, { state: 'stopped' })
      continue
    }
    if (typeof larkCliPath !== 'string' || larkCliPath === '') {
      states.set(bot.id, { state: 'error', error: '未找到 lark-cli，可先到插件页启用飞书插件并连接账号' })
      continue
    }
    const secret = typeof bot.appId === 'string' && bot.appId !== '' ? secrets?.[bot.id] : null
    if (typeof bot.appId === 'string' && bot.appId !== ''
      && (secret === null || secret.appId !== bot.appId || typeof secret.appSecret !== 'string' || secret.appSecret === '')) {
      states.set(bot.id, { state: 'error', error: '已配置 App ID，但未找到对应的 App Secret；请在管理页编辑该 Bot，重新填写 App Secret 并保存' })
      continue
    }
    clients.push(startBotClient({
      ctx,
      bot,
      secret,
      larkCliPath,
      larkHome: home,
      sessionController,
      agents,
      baseEnv: baseEnv !== null && typeof baseEnv === 'object' ? baseEnv : process.env,
      states,
      state,
      persist,
      team,
    }))
  }

  return {
    states,
    ready: Promise.all(clients.map((client) => client.ready)),
    dispose() {
      disposed = true
      team.disposed = true
      for (const record of team.discussions.values()) {
        try { record.controller?.abort?.(new Error('插件停止，运行时关闭')) } catch {}
      }
      team.discussions.clear()
      team.clients.clear()
      for (const client of clients) {
        try { client.dispose() } catch (error) {
          console.error('[feishu-bot] 停止事件消费进程失败:', errorMessage(error))
        }
      }
      clients.length = 0
      // 全部 Bot 状态统一置为 stopped（含未启动的 error Bot）。
      for (const key of [...states.keys()]) states.set(key, { state: 'stopped' })
    },
  }
}

/** 启动一个 Bot 的长连接运行时，返回 { ready, dispose }。 */
function startBotClient({ ctx, bot, secret, larkCliPath, larkHome, sessionController, agents, baseEnv, states, state, persist, team }) {
  const botName = typeof bot.name === 'string' && bot.name.trim() !== '' ? bot.name.trim() : bot.id
  const setState = (patch) => states.set(bot.id, { ...states.get(bot.id), ...patch })
  const hasCredentials = secret !== null && typeof secret === 'object'
    && typeof secret.appId === 'string' && secret.appId !== ''
    && typeof secret.appSecret === 'string' && secret.appSecret !== ''
  /** lark-cli 子进程环境：配置了插件凭据时为私有 HOME 的环境，否则沿用原进程环境。 */
  const childEnv = hasCredentials ? larkEnvWithHome(larkHome, baseEnv) : { ...baseEnv }
  /** 该 Bot 的 lark-cli profile 名（共享 HOME 的 apps[].name）；使用默认配置时为 undefined。 */
  const profile = hasCredentials ? profileNameForBot(bot.id) : undefined
  /** 顶层参数：有 profile 时把 --profile 插到每个 lark-cli 调用的最前面。 */
  const cliArgs = (args) => (profile ? ['--profile', profile, ...args] : args)
  /** 该 Bot 的聊天映射与会话级语音偏好。 */
  const botState = (() => {
    const entry = state.bots[bot.id]
    if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
      if (entry.chats === null || typeof entry.chats !== 'object' || Array.isArray(entry.chats)) entry.chats = {}
      if (entry.ttsPrefs === null || typeof entry.ttsPrefs !== 'object' || Array.isArray(entry.ttsPrefs)) entry.ttsPrefs = {}
      return entry
    }
    const fresh = { chats: {}, ttsPrefs: {} }
    state.bots[bot.id] = fresh
    return fresh
  })()
  /** 当前长连接子进程。 */
  let current = null
  let disposed = false
  let restartTimer = null
  let restartDelay = RESTART_BASE_MS

  /** 处理中的 bot 人设段落（跨重载 WeakMap）。 */
  const personaSections = getPersonaRegistry()
  /** 每个聊天进行中轮次的 AbortController；/new 或停止时中断等待。 */
  const active = new Map()
  /** 同一聊天的串行队列尾部。 */
  const queues = new Map()
  /** 消息去重（进程内即可：飞书重推发生在短窗口内）。 */
  const seen = new Set()
  /** 各会话上一次已提示过的输出失败内容，避免同样错误每轮重复提示。 */
  const lastOutputFailureNotices = new Map()

  const output = outputs.normalizeOutputConfig(bot.output)
  /** DSH 文件上传服务：用于把飞书文件 / 视频 / 语音等作为通用文件附件投递到会话。 */
  const fileUploads = ctx.get?.('fileUploads') ?? null
  const botConfig = {
    prompt: typeof bot.prompt === 'string' ? bot.prompt : '',
    replyMode: bot.replyMode === 'stream' ? 'stream' : 'text',
    group: discussion.normalizeGroupConfig(bot.group),
    model: bot.model && typeof bot.model === 'object'
      && typeof bot.model.provider === 'string' && typeof bot.model.model === 'string'
      ? {
          provider: bot.model.provider,
          model: bot.model.model,
          reasoningEffort: typeof bot.model.reasoningEffort === 'string' && bot.model.reasoningEffort.trim() !== ''
            ? bot.model.reasoningEffort.trim()
            : 'max',
        }
      : null,
    workspace: typeof bot.workspace === 'string' && bot.workspace !== '' ? bot.workspace : null,
    tools: Array.isArray(bot.tools) ? bot.tools.filter((item) => typeof item === 'string' && item !== '') : [],
  }

  /** 聊天键：Bot ID + 飞书 chat_id，多个 Bot 之间互不干扰。 */
  function chatKeyOf(chatId) {
    return `${bot.id}:${chatId}`
  }

  /** 去掉标题里已记录的 Bot 前缀（含 Bot 改名前的旧名称前缀），返回正文部分。 */
  function titleContentOf(entry, title) {
    const value = typeof title === 'string' ? title : ''
    const names = []
    if (typeof entry?.titleBotName === 'string' && entry.titleBotName.trim() !== '') names.push(entry.titleBotName)
    if (!names.includes(botName)) names.push(botName)
    for (const name of names) {
      const stripped = stripBotPrefix(name, value)
      if (stripped !== value) return stripped
    }
    return value
  }

  /**
   * 计算已有会话需要的标题；无需更新时返回 null。
   * - 历史标题补上 `[Bot名] ` 前缀（Bot 改名时换成新前缀）；
   * - 旧版 `/new` 占位标题（新会话 HH:MM）替换为该聊天收到的首条消息内容。
   */
  function wantedTitleFor(entry, preview) {
    const current = typeof entry?.title === 'string' ? entry.title : ''
    let base = titleContentOf(entry, current)
    if (base === '' || isPlaceholderTitle(base)) {
      const content = contentTitle(preview)
      if (content !== '') base = content
    }
    base = base.trim()
    if (base === '') return null
    const wanted = prefixedTitle(botName, base)
    return wanted !== current ? wanted : null
  }

  /** 同一聊天的消息串行处理；前一任务失败不阻塞后续。 */
  function enqueue(chatKey, task) {
    const prev = queues.get(chatKey) ?? Promise.resolve()
    const next = prev.then(task, task)
    queues.set(chatKey, next.catch(() => {}))
    return next
  }

  /** 发送一条飞书文本消息到指定 chat；失败抛出。 */
  function sendText(chatId, text) {
    return new Promise((resolve, reject) => {
      const body = String(text ?? '')
      if (body.trim() === '') return resolve({ ok: false, skipped: true })
      let child
      try {
        child = spawn(larkCliPath, cliArgs(['im', '+messages-send', '--chat-id', chatId, '--text', '-', '--as', 'bot']), {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...childEnv },
        })
      } catch (error) {
        return reject(error)
      }
      let stdout = ''
      let stderr = ''
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch {}
        reject(new Error('发送飞书消息超时'))
      }, SEND_TIMEOUT_MS)
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', (chunk) => { stdout += chunk })
      child.stderr.on('data', (chunk) => { stderr += chunk })
      child.stdin.on('error', () => {})
      child.on('error', (error) => {
        clearTimeout(timer)
        reject(error)
      })
      child.on('exit', (code) => {
        clearTimeout(timer)
        if (code === 0) resolve({ ok: true, stdout })
        else reject(new Error(`lark-cli 发送失败（退出码 ${code}）：${(stderr || stdout).trim().slice(0, 500)}`))
      })
      child.stdin.end(body)
    })
  }

  /** 发送失败只记日志，不抛错（回复失败不影响会话状态）。 */
  async function sendTextSafe(chatId, text) {
    try {
      await sendText(chatId, text)
      return true
    } catch (error) {
      console.warn(`[feishu-bot] 回复飞书会话 ${chatId} 失败:`, errorMessage(error))
      return false
    }
  }

  /**
   * 调用 lark-cli api（原始飞书 OpenAPI），返回响应的 data 字段；失败抛出。
   * body 通过 stdin 传入 JSON，避免命令行长度限制与转义问题。
   */
  function larkApi(method, apiPath, { body, params } = {}) {
    return new Promise((resolve, reject) => {
      const args = cliArgs(['api', method, apiPath])
      if (params !== undefined) args.push('--params', JSON.stringify(params))
      if (body !== undefined) args.push('--data', '-')
      args.push('--as', 'bot')
      let child
      try {
        child = spawn(larkCliPath, args, { stdio: ['pipe', 'pipe', 'pipe'], env: { ...childEnv } })
      } catch (error) {
        return reject(error)
      }
      let stdout = ''
      let stderr = ''
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch {}
        reject(new Error(`调用飞书接口超时：${method} ${apiPath}`))
      }, SEND_TIMEOUT_MS)
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', (chunk) => { stdout += chunk })
      child.stderr.on('data', (chunk) => { stderr += chunk })
      child.stdin.on('error', () => {})
      child.on('error', (error) => {
        clearTimeout(timer)
        reject(error)
      })
      child.on('exit', (code) => {
        clearTimeout(timer)
        let parsed = null
        try { parsed = stdout.trim() === '' ? null : JSON.parse(stdout) } catch {}
        if (code === 0 && parsed !== null && parsed.ok !== false) {
          resolve(parsed.data ?? parsed)
          return
        }
        const reason = parsed?.error?.message
          ?? parsed?.msg
          ?? ((stderr || stdout).trim().slice(0, 500))
          ?? `退出码 ${code}`
        reject(new Error(`飞书接口调用失败（${method} ${apiPath}）：${reason === '' ? `退出码 ${code}` : reason}`))
      })
      child.stdin.end(body === undefined ? '' : JSON.stringify(body))
    })
  }

  /** 读取一条消息的原始内容（body.content 原始 JSON 字符串与 msg_type）。 */
  async function fetchRawMessage(messageId) {
    const data = await larkApi('GET', `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`)
    const item = Array.isArray(data?.items) ? data.items[0] : undefined
    if (item === undefined || item === null || typeof item !== 'object') {
      throw new Error('读取消息原始内容失败：返回为空')
    }
    return {
      messageType: asText(item.msg_type),
      content: asText(item.body?.content),
    }
  }

  /**
   * 用 lark-cli 下载消息中的图片 / 文件资源到临时目录，读取为 Buffer 后清理临时文件。
   * lark-cli 只允许写入 cwd、/tmp、~/files，因此临时目录优先放在 /tmp。
   */
  async function downloadMessageResource({ messageId, fileKey, resourceType, suggestedName }) {
    let dir
    try {
      dir = await fs.promises.mkdtemp(path.join('/tmp', 'feishu-bot-in-'))
    } catch {
      dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'feishu-bot-in-'))
    }
    try {
      const fallbackName = resourceType === 'image' ? 'image' : 'file.bin'
      const filename = inbound.sanitizeInboundFilename(suggestedName, fallbackName)
      const output = path.join(dir, filename)
      const args = cliArgs([
        'im', '+messages-resources-download',
        '--message-id', messageId,
        '--file-key', fileKey,
        '--type', resourceType,
        '--as', 'bot',
        '--output', output,
      ])
      const data = await new Promise((resolve, reject) => {
        let child
        try {
          child = spawn(larkCliPath, args, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...childEnv } })
        } catch (error) {
          reject(error)
          return
        }
        let stdout = ''
        let stderr = ''
        const timer = setTimeout(() => {
          try { child.kill('SIGKILL') } catch {}
          reject(new Error('下载飞书消息资源超时'))
        }, MEDIA_SEND_TIMEOUT_MS)
        child.stdout.setEncoding('utf8')
        child.stderr.setEncoding('utf8')
        child.stdout.on('data', (chunk) => { stdout += chunk })
        child.stderr.on('data', (chunk) => { stderr += chunk })
        child.on('error', (error) => {
          clearTimeout(timer)
          reject(error)
        })
        child.on('close', (code) => {
          clearTimeout(timer)
          let parsed = null
          try { parsed = stdout.trim() === '' ? null : JSON.parse(stdout) } catch {}
          if (code === 0 && parsed !== null && parsed.ok !== false) {
            resolve(parsed.data ?? parsed)
            return
          }
          const reason = parsed?.error?.message
            ?? parsed?.msg
            ?? ((stderr || stdout).trim().slice(0, 300))
          reject(new Error(`下载飞书消息资源失败：${reason === '' || reason === undefined ? `退出码 ${code}` : reason}`))
        })
      })
      const savedPath = asText(data?.saved_path) !== '' ? asText(data.saved_path) : output
      const buffer = await fs.promises.readFile(savedPath)
      return { buffer, filename: path.basename(savedPath) || filename }
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  }

  /**
   * 把一条非文本飞书消息（图片 / 语音 / 文件 / 视频 / 富文本等）转换为 DSH 提示内容：
   * - 图片：下载并检测格式后转成 base64 图片内容块；
   * - 语音：下载后调用 MiniMax 语音转写为文本；转写失败时改为投递原始音频文件并附说明；
   * - 文件 / 视频：下载后交给 fileUploads 上传，作为通用文件附件投递；
   * - 富文本：按顺序拆成文本与图片 / 视频条目。
   * 返回 { content, files, preview }；不支持的消息类型返回 { unsupported: messageType }。
   */
  async function prepareInboundMessage(incoming, signal) {
    const raw = await fetchRawMessage(incoming.messageId)
    if (signal.aborted) throw new Error('消息处理已取消')
    const parsed = inbound.parseInboundMessage(raw.messageType || incoming.messageType, raw.content)
    if (parsed.unsupported !== undefined) return { unsupported: parsed.unsupported }
    const content = []
    const files = []
    let imageIndex = 0
    let audioIndex = 0
    let audioTranscript = ''

    for (const item of parsed.items) {
      if (signal.aborted) throw new Error('消息处理已取消')
      if (item.type === 'text') {
        const value = asText(item.text).trim()
        if (value !== '') content.push({ type: 'text', text: value })
        continue
      }
      if (item.type === 'image') {
        imageIndex += 1
        const downloaded = await downloadMessageResource({
          messageId: incoming.messageId,
          fileKey: item.key,
          resourceType: 'image',
          suggestedName: `image-${imageIndex}`,
        })
        const mediaType = inbound.detectImageMediaType(downloaded.buffer)
        if (mediaType === null) throw new Error('图片格式不受支持（仅支持 PNG、JPEG、WebP、GIF）')
        content.push({
          type: 'image',
          mediaType,
          data: downloaded.buffer.toString('base64'),
          name: inbound.sanitizeInboundFilename(
            downloaded.filename,
            `image-${imageIndex}.${inbound.imageExtension(mediaType)}`,
          ),
        })
        continue
      }
      if (item.type === 'audio') {
        audioIndex += 1
        const downloaded = await downloadMessageResource({
          messageId: incoming.messageId,
          fileKey: item.key,
          resourceType: 'file',
          suggestedName: `voice-${audioIndex}.ogg`,
        })
        let transcript = ''
        let failure = ''
        try {
          const apiKey = await resolveTtsApiKey(output.tts.apiKeyRef)
          if (apiKey === null) throw new Error(`未配置语音转写凭据（${output.tts.apiKeyRef}）`)
          const baseUrl = output.tts.baseUrl || process.env.MINIMAX_API_HOST || inbound.DEFAULT_ASR_BASE_URL
          const result = await inbound.transcribeWithMiniMax({
            buffer: downloaded.buffer,
            filename: downloaded.filename,
            baseUrl,
            apiKey,
            signal,
          })
          transcript = result.text
        } catch (error) {
          if (signal.aborted) throw error
          failure = errorMessage(error)
          console.warn('[feishu-bot] 语音消息转写失败，改为投递原始音频文件:', failure)
        }
        if (transcript !== '') {
          content.push({ type: 'text', text: transcript })
          if (audioTranscript === '') audioTranscript = transcript
        } else {
          content.push({
            type: 'text',
            text: `[语音消息转写失败：${failure}。已附原始语音文件，请读取该文件了解用户说了什么。]`,
          })
          files.push({
            name: inbound.sanitizeInboundFilename(downloaded.filename, `voice-${audioIndex}.ogg`),
            buffer: downloaded.buffer,
          })
        }
        continue
      }
      if (item.type === 'file') {
        const downloaded = await downloadMessageResource({
          messageId: incoming.messageId,
          fileKey: item.key,
          resourceType: 'file',
          suggestedName: item.name || 'file',
        })
        files.push({
          name: inbound.sanitizeInboundFilename(item.name || downloaded.filename, 'file.bin'),
          buffer: downloaded.buffer,
        })
        continue
      }
    }
    const preview = audioTranscript !== '' && parsed.preview === '[语音消息]'
      ? audioTranscript
      : parsed.preview
    return { content, files, preview }
  }

  /** 机器人自身 open_id 与飞书应用显示名（群聊 @ 判断与讨论 @ 用）；失败时下次再试。 */
  let selfOpenId = ''
  let selfIdentityName = ''
  let selfIdentityPromise = null
  async function ensureSelfIdentity() {
    if (selfOpenId !== '') return
    if (selfIdentityPromise === null) {
      selfIdentityPromise = (async () => {
        try {
          const info = await larkApi('GET', '/open-apis/bot/v3/info')
          const id = asText(info?.open_id).trim()
          if (id !== '') selfOpenId = id
          const name = asText(info?.app_name).trim()
          if (name !== '') selfIdentityName = name
        } catch (error) {
          console.warn(`[feishu-bot] 「${botName}」读取机器人自身信息失败（群聊 @ 判断将退化为按显示名匹配）:`, errorMessage(error))
        }
      })()
    }
    await selfIdentityPromise
    if (selfOpenId === '') selfIdentityPromise = null
  }

  /** 查询群成员（lark-cli 快捷命令；返回 { users, bots }，bots[].app_id / member_id / name）。 */
  function listChatMembers(chatId) {
    return new Promise((resolve, reject) => {
      const args = cliArgs(['im', '+chat-members-list', '--chat-id', chatId, '--as', 'bot', '--format', 'json', '--page-all'])
      let child
      try {
        child = spawn(larkCliPath, args, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...childEnv } })
      } catch (error) {
        reject(error)
        return
      }
      let stdout = ''
      let stderr = ''
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch {}
        reject(new Error('读取群成员超时'))
      }, MEMBERS_TIMEOUT_MS)
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', (chunk) => { stdout += chunk })
      child.stderr.on('data', (chunk) => { stderr += chunk })
      child.on('error', (error) => {
        clearTimeout(timer)
        reject(error)
      })
      child.on('exit', (code) => {
        clearTimeout(timer)
        const text = stdout.trim()
        let parsed = null
        try {
          parsed = text === '' ? null : JSON.parse(text)
        } catch {
          const start = text.indexOf('{')
          const end = text.lastIndexOf('}')
          if (start >= 0 && end > start) {
            try { parsed = JSON.parse(text.slice(start, end + 1)) } catch {}
          }
        }
        if (code === 0 && parsed !== null && parsed.ok !== false) {
          resolve(parsed.data ?? {})
          return
        }
        const reason = parsed?.error?.message ?? parsed?.msg ?? ((stderr || stdout).trim().slice(0, 300))
        reject(new Error(`读取群成员失败（退出码 ${code}）：${reason === '' ? '未知错误' : reason}`))
      })
    })
  }

  /**
   * 为群讨论生成一段发言：复用该 Bot 在本群的 DSH 会话、按协调器给的提示词生成，
   * 不发送普通回复（发什么、@ 谁由协调器统一决定）。
   */
  async function generateDiscussionSpeech({ chatId, topic, promptText, signal }) {
    const chatKey = chatKeyOf(chatId)
    const pseudo = {
      chatId,
      messageId: `discussion:${Date.now()}`,
      text: topic,
      messageType: 'text',
      chatType: 'group',
      senderId: '',
      mentions: [],
    }
    const ensured = await ensureSession(chatKey, pseudo, signal)
    const request = {
      requestId: newRequestId(),
      sessionId: ensured.sessionId,
      mode: 'queue',
      content: [{ type: 'text', text: promptText }],
    }
    const waitRequest = {
      sessionId: ensured.sessionId,
      timeoutMs: DISCUSSION_TURN_TIMEOUT_MS,
      ...(typeof ensured.cursor === 'number' ? { afterSeq: ensured.cursor } : {}),
    }
    await sessionController.prompt(request, signal)
    const result = await sessionController.wait(waitRequest, signal)
    if (signal?.aborted) throw new Error('群讨论已停止')
    if (result.reason === 'idle') return extractAssistantText(result.output?.records) ?? ''
    if (result.reason === 'input-required') throw new Error('会话正在等待 DSH 网页上的输入')
    throw new Error(`生成超时（${Math.round(DISCUSSION_TURN_TIMEOUT_MS / 1000)} 秒）`)
  }

  /** 给用户的提问消息添加 Get 表情回应（处理中提示）；失败只告警，不阻断回复。 */
  async function reactGet(incoming) {
    try {
      await larkApi('POST', `/open-apis/im/v1/messages/${encodeURIComponent(incoming.messageId)}/reactions`, {
        body: { reaction_type: { emoji_type: 'Get' } },
      })
    } catch (error) {
      console.warn(`[feishu-bot] 给消息 ${incoming.messageId} 添加 Get 表情回应失败（忽略）:`, errorMessage(error))
    }
  }

  /**
   * 创建一张 CardKit 流式卡片：创建卡片实体 → 发送卡片消息 → 节流更新文本 → 收尾关闭流式模式。
   * 所有写入串行执行，保证 sequence 严格递增；更新失败后停止后续更新，由调用方回退普通文本。
   */
  function createCardReply(chatId) {
    let cardId = null
    let sequence = 0
    let latestText = '收到，正在处理…'
    let sentText = latestText
    let timer = null
    let closed = false
    let failedError = null
    let lastFlushAt = 0
    let chain = Promise.resolve()

    /** 把卡片写入任务排入串行链；任务失败不阻塞后续排队的收尾任务。 */
    const enqueue = (task) => {
      const run = chain.then(task)
      chain = run.then(() => {}, () => {})
      return run
    }

    const updateContent = async (text) => {
      sequence += 1
      await larkApi('PUT', `/open-apis/cardkit/v1/cards/${cardId}/elements/${CARD_ELEMENT_ID}/content`, {
        body: {
          content: text,
          sequence,
          uuid: newRequestId(),
        },
      })
      sentText = text
    }

    const flush = () => {
      if (closed || failedError !== null) return Promise.resolve()
      const text = latestText
      if (text === sentText) return Promise.resolve()
      lastFlushAt = Date.now()
      return enqueue(async () => {
        if (closed || failedError !== null || text === sentText) return
        try {
          await updateContent(text)
        } catch (error) {
          failedError = error
          console.warn('[feishu-bot] 流式卡片更新失败，将回退普通文本:', errorMessage(error))
        }
      })
    }

    const schedule = () => {
      if (timer !== null || closed || failedError !== null) return
      const delay = Math.max(0, STREAM_UPDATE_INTERVAL_MS - (Date.now() - lastFlushAt))
      timer = setTimeout(() => {
        timer = null
        void flush()
      }, delay)
    }

    return {
      /** 创建卡片实体并发送卡片消息（初始显示“收到，正在处理…”）。 */
      async start() {
        const created = await larkApi('POST', '/open-apis/cardkit/v1/cards', {
          body: {
            type: 'card_json',
            data: JSON.stringify(buildCardJson(latestText)),
          },
        })
        cardId = typeof created?.card_id === 'string' ? created.card_id : ''
        if (cardId === '') throw new Error('飞书未返回卡片实体 ID')
        await larkApi('POST', '/open-apis/im/v1/messages', {
          body: {
            receive_id: chatId,
            msg_type: 'interactive',
            content: JSON.stringify({ type: 'card', data: { card_id: cardId } }),
          },
          params: { receive_id_type: 'chat_id' },
        })
      },
      /** 接收累计的流式文本；内部节流合并，更新失败后停止后续更新。 */
      update(text) {
        if (closed || failedError !== null) return
        const next = toCardText(text)
        if (next.trim() === '' || next === latestText) return
        latestText = next
        if (next === sentText) return
        if (timer === null && Date.now() - lastFlushAt >= STREAM_UPDATE_INTERVAL_MS) void flush()
        else schedule()
      },
      /** 写入最终回答并关闭流式模式；返回是否成功写入最终内容。 */
      async finish(finalText) {
        if (closed) return { ok: failedError === null, error: failedError ?? undefined }
        closed = true
        if (timer !== null) {
          clearTimeout(timer)
          timer = null
        }
        await enqueue(async () => {
          if (failedError !== null) return
          const text = toCardText(finalText)
          if (text.trim() === '' || text === sentText) return
          try {
            await updateContent(text)
          } catch (error) {
            failedError = error
            console.warn('[feishu-bot] 流式卡片写入最终回答失败，将回退普通文本:', errorMessage(error))
          }
        })
        if (failedError !== null) return { ok: false, error: failedError }
        await enqueue(async () => {
          sequence += 1
          try {
            await larkApi('PATCH', `/open-apis/cardkit/v1/cards/${cardId}/settings`, {
              body: {
                settings: JSON.stringify({ config: { streaming_mode: false } }),
                sequence,
                uuid: newRequestId(),
              },
            })
          } catch (error) {
            // 关闭失败只告警：最终文本已经写入卡片，飞书会在流式超时后自动结束。
            console.warn('[feishu-bot] 关闭卡片流式模式失败（忽略）:', errorMessage(error))
          }
        })
        return { ok: true }
      },
      /** 停止后续更新（/new 取消或插件停止时调用）。 */
      abort() {
        closed = true
        if (timer !== null) {
          clearTimeout(timer)
          timer = null
        }
      },
      cardId: () => cardId,
    }
  }

  /** 取会话对应的 live Agent；会话不在内存中时先通过 sessionController 恢复。 */
  async function resolveLiveAgent(sessionId) {
    const live = agents?.get(sessionId)
    if (live !== undefined) return live
    try {
      const resolved = typeof sessionController.resolveAgent === 'function'
        ? await sessionController.resolveAgent(sessionId)
        : undefined
      if (resolved !== undefined && resolved !== null && 'agent' in resolved) return resolved.agent
      if (resolved?.error !== undefined) {
        console.warn(`[feishu-bot] 恢复会话 ${sessionId} 失败:`, resolved.error?.message ?? String(resolved.error))
      }
    } catch (error) {
      console.warn(`[feishu-bot] 恢复会话 ${sessionId} 失败:`, errorMessage(error))
    }
    return undefined
  }

  /**
   * 把 bot.prompt 注册为该会话 Agent 的系统提示词段落。
   * 人设为空或变化时同步注销旧段落；已注册且文本未变时不重复注册。
   */
  function applyPersona(sessionId, agent = agents?.get(sessionId)) {
    if (agent === undefined) {
      console.warn(`[feishu-bot] 会话 ${sessionId} 未找到 Agent，人设未注入`)
      return
    }
    const persona = botConfig.prompt.trim()
    const current = personaSections.get(agent)
    if (current !== undefined && current.text === persona) return
    if (current !== undefined) {
      try { current.dispose() } catch (error) {
        console.warn('[feishu-bot] 移除旧人设段落失败（忽略）:', errorMessage(error))
      }
      personaSections.delete(agent)
    }
    if (persona === '') return
    try {
      const systemPrompt = agent.ctx?.get?.('systemPrompt') ?? agent.ctx?.systemPrompt
      if (systemPrompt === undefined) throw new Error('Agent 缺少 systemPrompt 服务')
      const baseOrder = typeof systemPrompt.getSectionOrder === 'function'
        ? systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX')
        : 0
      const dispose = systemPrompt.section({
        name: `${PERSONA_SECTION_NAME}:${bot.id}`,
        order: baseOrder + 1,
        text: persona,
        interpolate: false,
        retirement: '飞书 Bot 人设已停用，不再适用。',
      })
      personaSections.set(agent, { dispose, text: persona })
      console.log(`[feishu-bot] 会话 ${sessionId} 已将人设注入系统提示词（${persona.length} 字）`)
    } catch (error) {
      console.warn(`[feishu-bot] 注入人设失败（该会话将以无人设运行）:`, errorMessage(error))
    }
  }

  /** 恢复 Agent 并确保人设段落以系统提示词形式注册。 */
  async function ensurePersona(sessionId) {
    const agent = await resolveLiveAgent(sessionId)
    applyPersona(sessionId, agent)
  }

  /** 应用 Bot 指定模型与推理级别；推理级别不被模型支持时回退为模型默认。 */
  async function applyBotModel(sessionId) {
    const model = botConfig.model
    if (!model?.provider || !model?.model) return
    const reasoningEffort = typeof model.reasoningEffort === 'string' && model.reasoningEffort !== ''
      ? model.reasoningEffort
      : undefined
    const selection = {
      sessionId,
      provider: model.provider,
      model: model.model,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    }
    try {
      await sessionController.selectModel(selection)
      console.log(`[feishu-bot] 会话 ${sessionId} 使用模型 ${model.provider}/${model.model}${reasoningEffort === undefined ? '' : `（推理级别 ${reasoningEffort}）`}`)
    } catch (error) {
      if (reasoningEffort === undefined) {
        console.warn('[feishu-bot] 应用模型失败（使用默认模型）:', errorMessage(error))
        return
      }
      try {
        await sessionController.selectModel({ sessionId, provider: model.provider, model: model.model })
        console.warn(`[feishu-bot] 推理级别 ${reasoningEffort} 应用失败，已回退为模型默认:`, errorMessage(error))
      } catch (fallbackError) {
        console.warn('[feishu-bot] 应用模型失败（使用默认模型）:', errorMessage(fallbackError))
      }
    }
  }

  /** 会话创建时应用一次 Bot 偏好：模型、工具白名单与人设系统提示词。 */
  async function applyBotPreferences(sessionId) {
    await applyBotModel(sessionId)
    const agent = await resolveLiveAgent(sessionId)
    if (botConfig.tools.length > 0 && agent !== undefined) {
      try {
        agent.ctx.tools.restrict({ allow: botConfig.tools })
        console.log(`[feishu-bot] 会话 ${sessionId} 工具白名单: ${botConfig.tools.join(', ')}`)
      } catch (error) {
        console.warn('[feishu-bot] 应用工具白名单失败（将以全部工具运行）:', errorMessage(error))
      }
    }
    applyPersona(sessionId, agent)
  }

  /** 更新会话标题并同步映射状态；失败只告警，不影响消息投递。 */
  async function renameSession(entry, title) {
    try {
      const accepted = await sessionController.rename({ sessionId: entry.sessionId, title })
      entry.title = typeof accepted?.title === 'string' && accepted.title !== '' ? accepted.title : title
      entry.titleBotName = botName
      persist()
    } catch (error) {
      console.warn(`[feishu-bot] 「${botName}」会话标题更新失败（忽略）:`, errorMessage(error))
    }
  }

  /** 确保聊天映射指向可用会话；必要时创建新会话（含命名与偏好应用）。 */
  async function ensureSession(chatKey, incoming, signal) {
    const entry = botState.chats[chatKey]
    if (entry?.sessionId) {
      try {
        const sessionState = await sessionController.state({ sessionId: entry.sessionId }, signal)
        const wanted = wantedTitleFor(entry, incoming.text)
        if (wanted !== null) await renameSession(entry, wanted)
        // 老会话（含进程重启后的冷会话）也要恢复 Agent 并确保人设已注册为系统提示词。
        await ensurePersona(entry.sessionId)
        // Bot 配置的模型 / 推理级别变更后，已有会话在下次收消息时同步为新选择。
        const liveAgent = await resolveLiveAgent(entry.sessionId)
        const currentModel = typeof liveAgent?.model?.current === 'function' ? liveAgent.model.current() : undefined
        if (currentModel !== undefined && botConfig.model?.provider && botConfig.model?.model) {
          const desiredEffort = botConfig.model.reasoningEffort ?? ''
          if (currentModel.provider !== botConfig.model.provider
            || currentModel.model !== botConfig.model.model
            || (currentModel.reasoningEffort ?? '') !== desiredEffort) {
            await applyBotModel(entry.sessionId)
          }
        }
        return { sessionId: entry.sessionId, entry, isNew: false, cursor: sessionState?.cursor }
      } catch (error) {
        console.warn('[feishu-bot] 已映射会话不可用，改为创建新会话:', errorMessage(error))
        delete botState.chats[chatKey]
        persist()
      }
    }
    const created = await sessionController.create(botConfig.workspace ? { workspaceId: botConfig.workspace } : {})
    const fresh = {
      sessionId: created.sessionId,
      title: prefixedTitle(botName, contentTitle(incoming.text) || placeholderTitle()),
      titleBotName: botName,
      createdAt: Date.now(),
      prefsApplied: false,
    }
    botState.chats[chatKey] = fresh
    persist()
    await applyBotPreferences(created.sessionId)
    fresh.prefsApplied = true
    persist()
    await renameSession(fresh, fresh.title)
    let cursor
    try {
      cursor = (await sessionController.state({ sessionId: created.sessionId }, signal))?.cursor
    } catch (error) {
      console.warn('[feishu-bot] 读取新会话游标失败:', errorMessage(error))
    }
    return { sessionId: created.sessionId, entry: fresh, isNew: true, cursor }
  }

  /** /new：取消进行中的轮次、丢弃旧会话映射并确认；空会话推迟到首条真实消息再创建。 */
  async function handleNew(incoming, chatKey) {
    const old = botState.chats[chatKey]
    if (old?.sessionId) {
      active.get(chatKey)?.abort(new Error('用户发送 /new 重置会话'))
      try { await sessionController.cancel({ sessionId: old.sessionId }) } catch (error) {
        console.warn('[feishu-bot] 取消旧会话轮次失败（忽略）:', errorMessage(error))
      }
      delete botState.chats[chatKey]
      persist()
    }
    console.log(`[feishu-bot] /new 已重置聊天 ${chatKey} 的会话映射，等待首条消息再创建新会话`)
    await sendTextSafe(incoming.chatId, '已开启新会话。发送任意消息即可开始新的对话。')
  }

  /** 媒体文件名：去掉路径分隔符与控制字符，避免 lark-cli 解析相对路径时出错。 */
  function safeMediaFilename(name, fallback) {
    const base = typeof name === 'string' ? path.basename(name) : ''
    const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, '').trim()
    return cleaned === '' || cleaned === '.' || cleaned === '..' ? fallback : cleaned
  }

  /** 调用 lark-cli 从指定工作目录上传本地文件并发送媒体消息。 */
  function sendMediaCli(chatId, flag, primaryArg, extraArgs = [], cwd) {
    return new Promise((resolve, reject) => {
      const args = cliArgs(['im', '+messages-send', '--chat-id', chatId, flag, primaryArg, ...extraArgs, '--as', 'bot'])
      let child
      try {
        child = spawn(larkCliPath, args, {
          cwd,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...childEnv },
        })
      } catch (error) {
        return reject(error)
      }
      let stdout = ''
      let stderr = ''
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch {}
        reject(new Error('发送飞书媒体消息超时'))
      }, MEDIA_SEND_TIMEOUT_MS)
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', (chunk) => { stdout += chunk })
      child.stderr.on('data', (chunk) => { stderr += chunk })
      child.on('error', (error) => {
        clearTimeout(timer)
        reject(error)
      })
      child.on('exit', (code) => {
        clearTimeout(timer)
        let parsed = null
        try { parsed = stdout.trim() === '' ? null : JSON.parse(stdout) } catch {}
        if (code === 0 && parsed !== null && parsed.ok !== false) {
          resolve(parsed.data ?? parsed)
          return
        }
        const reason = parsed?.error?.message
          ?? parsed?.msg
          ?? ((stderr || stdout).trim().slice(0, 500))
          ?? `退出码 ${code}`
        reject(new Error(`lark-cli 发送媒体失败（退出码 ${code}）：${reason === '' ? '未知错误' : reason}`))
      })
    })
  }

  /** 直接在当前文件目录内用相对路径发送媒体；lark-cli 不接受绝对路径与 ..。 */
  function sendLocalFileAsMedia(chatId, flag, filePath) {
    const base = path.basename(filePath)
    const safeName = safeMediaFilename(base, '')
    if (safeName === '' || safeName !== base) {
      return sendStagedMedia(chatId, flag, { path: filePath, filename: base })
    }
    return sendMediaCli(chatId, flag, `./${safeName}`, [], path.dirname(filePath))
  }

  /** 把内存数据或文件复制到临时目录后发送，保证 lark-cli 的相对路径约束与文件名安全。 */
  async function sendStagedMedia(chatId, flag, primary, extra = []) {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'feishu-bot-send-'))
    try {
      const primaryName = safeMediaFilename(primary.filename, 'media.bin')
      const primaryPath = path.join(dir, primaryName)
      if (primary.buffer !== undefined) await fs.promises.writeFile(primaryPath, primary.buffer)
      else await fs.promises.copyFile(primary.path, primaryPath)
      const extraArgs = []
      for (const item of extra) {
        const name = safeMediaFilename(item.filename, 'attachment.bin')
        await fs.promises.writeFile(path.join(dir, name), item.buffer)
        extraArgs.push(item.flag, `./${name}`)
      }
      return await sendMediaCli(chatId, flag, `./${primaryName}`, extraArgs, dir)
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  }

  /** 输出失败提示：用普通文本发回会话，失败只记日志。 */
  async function notifyOutput(chatId, content) {
    if (typeof chatId !== 'string' || chatId === '' || content === '') return false
    try {
      await sendText(chatId, outputs.truncateUtf8(content, 15_000))
      return true
    } catch (error) {
      console.warn(`[feishu-bot] 发送输出提示失败（${chatId}）:`, errorMessage(error))
      return false
    }
  }

  function outputErrorText(error) {
    const text = errorMessage(error).replace(/\s+/g, ' ').trim()
    return text.length > 160 ? `${text.slice(0, 160)}…` : text
  }

  /** 各语音模式的展示名。 */
  const TTS_MODE_LABELS = { both: '文本 + 语音', voice: '仅语音', text: '已关闭' }

  /**
   * 会话级语音模式（存 ttsPrefs，旧布尔值兼容映射）：
   * - 'both'（默认）：文本 + 语音都发；
   * - 'voice'：仅语音，不再发送文本回复（语音失败时回退文本）；
   * - 'text'：纯文本，不合成语音。
   */
  function ttsMode(chatKey) {
    const value = botState.ttsPrefs[chatKey]
    if (value === false || value === 'text') return 'text'
    if (value === 'voice' || value === 'only') return 'voice'
    return 'both'
  }

  /** 是否已启用多模态输出中的 TTS 语音。 */
  function ttsConfigured() {
    return output.enabled !== false && output.tts.enabled === true
  }

  /** /tts 命令：查看或切换本会话的 TTS 语音回复。 */
  async function handleTtsCommand(incoming, chatKey, arg) {
    if (!ttsConfigured()) {
      await sendTextSafe(incoming.chatId, '该 Bot 未启用 TTS 语音。请在 DSH「飞书 Bot」管理页开启“同时发送 TTS 语音”并保存后，再用 /tts 命令控制本会话。')
      return
    }
    const action = typeof arg === 'string' ? arg.toLowerCase() : undefined
    if (action === 'on' || action === '开') {
      botState.ttsPrefs[chatKey] = 'both'
      persist()
      await sendTextSafe(incoming.chatId, '已开启语音回复：文本和语音都会发送。')
    } else if (action === 'off' || action === '关') {
      botState.ttsPrefs[chatKey] = 'text'
      persist()
      await sendTextSafe(incoming.chatId, '已关闭本会话的语音回复，之后只收到文本与文件输出。发送 /tts on 可重新开启。')
    } else if (action === 'only' || action === '仅语音') {
      botState.ttsPrefs[chatKey] = 'voice'
      persist()
      await sendTextSafe(incoming.chatId, '已切换为仅语音模式：不再发送文本回复，只发语音。发送 /tts on 恢复“文本 + 语音”，/tts off 只保留文本。')
    } else {
      const mode = ttsMode(chatKey)
      await sendTextSafe(incoming.chatId, `本会话语音模式：${TTS_MODE_LABELS[mode]}。发送 /tts on（文本+语音）、/tts only（仅语音）、/tts off（纯文本）切换。`)
    }
  }

  /** 解析 TTS API Key：优先 DSH 凭据服务，其次进程环境变量。 */
  async function resolveTtsApiKey(ref) {
    const name = typeof ref === 'string' ? ref.trim() : ''
    if (name === '' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`TTS 凭据名无效：${name}`)
    const credentials = ctx.get?.('credentials')
    if (credentials !== undefined && typeof credentials.resolve === 'function') {
      try {
        const hit = await credentials.resolve(name)
        if (hit !== undefined && typeof hit.value === 'string' && hit.value !== '') return hit.value
      } catch (error) {
        console.warn(`[feishu-bot] 读取 TTS 凭据 ${name} 失败:`, errorMessage(error))
      }
    }
    const ambient = process.env[name]
    return typeof ambient === 'string' && ambient !== '' ? ambient : null
  }

  /**
   * 读取本轮新增的输出文件：交付事件（present）与助手回复中的本地 Markdown 图片，
   * 合并去重后按扩展名白名单分类；不存在的文件与不允许的类型直接忽略。
   */
  async function collectOutputFiles({ sessionId, afterSeq, throughSeq, answer, signal }) {
    let cwd = agents?.get(sessionId)?.session?.header?.cwd
    if ((typeof cwd !== 'string' || cwd === '') && typeof sessionController.resolveAgent === 'function') {
      try {
        const resolved = await resolveLiveAgent(sessionId)
        if (typeof resolved?.session?.header?.cwd === 'string') cwd = resolved.session.header.cwd
      } catch {
        // 取不到会话目录时只处理绝对路径。
      }
    }
    if (signal.aborted) return { files: [], skipped: 0 }
    const candidates = []
    const seen = new Set()
    const push = (rawPath, description, source) => {
      if (typeof rawPath !== 'string') return
      const value = rawPath.trim()
      if (value === '') return
      const absolute = path.isAbsolute(value)
        ? value
        : (typeof cwd === 'string' && cwd !== '' ? path.resolve(cwd, value) : null)
      if (absolute === null) {
        console.warn(`[feishu-bot] 无法解析相对输出路径（缺少会话目录）: ${value}`)
        return
      }
      const key = path.normalize(absolute)
      if (seen.has(key)) return
      seen.add(key)
      candidates.push({ path: key, description: typeof description === 'string' ? description : '', source })
    }

    if (typeof afterSeq === 'number' && typeof sessionController.events === 'function') {
      try {
        const page = await sessionController.events({
          address: { kind: 'session', sessionId },
          ...(typeof throughSeq === 'number' ? { throughSeq } : {}),
          maxMessages: 200,
        }, signal)
        for (const file of outputs.collectPresentedFiles(page?.records, afterSeq)) {
          push(file.path, file.description, 'present')
        }
      } catch (error) {
        console.warn('[feishu-bot] 读取本轮交付文件失败（忽略）:', errorMessage(error))
      }
    }
    for (const filePath of outputs.extractMarkdownImagePaths(answer)) push(filePath, '', 'markdown')

    let realCwd
    if (typeof cwd === 'string' && cwd !== '') {
      try {
        realCwd = await fs.promises.realpath(cwd)
      } catch {
        realCwd = cwd
      }
    }
    const files = []
    for (const candidate of candidates) {
      const classified = outputs.classifyOutputFile(candidate.path, output.fileTypes)
      if (classified === null) continue
      try {
        const realFile = await fs.promises.realpath(candidate.path)
        if (candidate.source === 'markdown') {
          // 回复里的本地图片只接受会话工作区内的文件，避免被诱导外发任意宿主文件。
          if (typeof realCwd !== 'string' || realCwd === '') {
            console.warn(`[feishu-bot] 缺少会话目录，忽略 Markdown 图片: ${candidate.path}`)
            continue
          }
          const relative = path.relative(realCwd, realFile)
          if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
            console.warn(`[feishu-bot] 忽略工作区外的 Markdown 图片: ${candidate.path}`)
            continue
          }
        }
        const stat = await fs.promises.stat(realFile)
        if (!stat.isFile() || stat.size <= 0) continue
        files.push({
          ...candidate,
          path: realFile,
          name: path.basename(candidate.path),
          kind: classified.kind,
          ext: classified.ext,
          size: stat.size,
        })
      } catch {
        // 文件不存在或不可读：忽略
      }
    }
    const kept = files.slice(0, output.maxFiles)
    return { files: kept, skipped: Math.max(0, files.length - kept.length) }
  }

  /** 上传并以消息发送单个输出文件；图片 / 视频 / 语音失败时回退为文件消息。 */
  async function sendOutputFile(chatId, file, signal) {
    if (signal?.aborted) return
    const limits = outputs.OUTPUT_MEDIA_LIMITS
    const labels = outputs.OUTPUT_KIND_LABELS
    const label = labels[file.kind] ?? '文件'
    const limit = limits[file.kind] ?? limits.file
    if (file.size > limit) throw new Error(`${label}大小超过飞书上限（${outputs.formatBytes(limit)}）`)
    const buffer = await fs.promises.readFile(file.path)
    if (signal?.aborted) return
    const uploadAndSend = async (kind) => {
      if (signal?.aborted) return
      if (kind === 'image') {
        await sendLocalFileAsMedia(chatId, '--image', file.path)
      } else if (kind === 'video') {
        const cover = await outputs.extractVideoCover(buffer, {
          inputExtension: file.ext,
          ffmpegPath: output.ffmpegPath,
          signal,
        })
        if (cover === null) throw new Error('无法生成视频封面')
        if (signal?.aborted) return
        await sendStagedMedia(chatId, '--video', { buffer, filename: file.name }, [
          { flag: '--video-cover', buffer: cover, filename: 'video-cover.jpg' },
        ])
      } else if (kind === 'voice') {
        await sendLocalFileAsMedia(chatId, '--audio', file.path)
      } else {
        await sendLocalFileAsMedia(chatId, '--file', file.path)
      }
    }
    try {
      await uploadAndSend(file.kind)
    } catch (error) {
      if (signal?.aborted) return
      if (file.kind === 'file') throw error
      if (file.size > limits.file) throw error
      console.warn(`[feishu-bot] 按${label}发送 ${file.name} 失败，改为文件消息:`, errorMessage(error))
      await uploadAndSend('file')
    }
  }

  /** 将助手回复合成语音并发送：能转 Ogg Opus 时发语音消息，否则回退为 MP3 文件消息。 */
  async function sendVoiceReply(chatId, answer, signal) {
    if (signal?.aborted) return
    const speech = outputs.preprocessMarkdown(answer)
    if (speech === '') throw new Error('没有可朗读的文本（回复仅包含图片等内容）')
    const text = outputs.truncateAtSentence(speech, output.tts.maxChars)
    const apiKey = await resolveTtsApiKey(output.tts.apiKeyRef)
    if (signal?.aborted) return
    if (apiKey === null) throw new Error(`未配置 TTS 凭据（${output.tts.apiKeyRef}）`)
    const baseUrl = output.tts.baseUrl || process.env.MINIMAX_API_HOST || 'https://api.minimaxi.com'
    const synthesized = await outputs.synthesizeMiniMaxSpeech({
      text,
      voiceId: output.tts.voiceId,
      model: output.tts.model,
      baseUrl,
      apiKey,
      signal,
    })
    if (signal?.aborted) return
    const opus = await outputs.convertAudioToOpus(synthesized.buffer, {
      inputExtension: synthesized.format ?? 'mp3',
      ffmpegPath: output.ffmpegPath,
      signal,
    })
    if (signal?.aborted) return
    if (opus !== null && opus.length <= outputs.OUTPUT_MEDIA_LIMITS.voice) {
      try {
        if (signal?.aborted) return
        await sendStagedMedia(chatId, '--audio', { buffer: opus, filename: '回复语音.ogg' })
        return
      } catch (error) {
        if (signal?.aborted) return
        console.warn('[feishu-bot] 语音消息发送失败，改为 MP3 文件消息:', errorMessage(error))
      }
    }
    if (synthesized.buffer.length > outputs.OUTPUT_MEDIA_LIMITS.file) {
      throw new Error('语音文件超过飞书文件大小上限')
    }
    if (signal?.aborted) return
    await sendStagedMedia(chatId, '--file', { buffer: synthesized.buffer, filename: '回复语音.mp3' })
  }

  /**
   * 一轮结束后把本轮输出文件与 TTS 语音发送到飞书会话。
   * 内部消化所有错误：只向会话发送简短的失败提示，不抛出以免影响文本回复。
   */
  async function deliverOutputs({ chatId, chatKey, sessionId, afterSeq, throughSeq, answer, signal, sendTextFallback }) {
    if (output.enabled === false) return
    if (typeof chatId !== 'string' || chatId === '') return
    const failures = []
    try {
      const { files, skipped } = await collectOutputFiles({ sessionId, afterSeq, throughSeq, answer, signal })
      if (signal.aborted) return
      if (skipped > 0) failures.push(`另有 ${skipped} 个文件超出单轮上限（${output.maxFiles} 个），未发送`)
      for (const file of files) {
        if (signal.aborted) return
        try {
          await sendOutputFile(chatId, file, signal)
        } catch (error) {
          if (signal.aborted) return
          console.warn(`[feishu-bot] 发送输出文件 ${file.name} 失败:`, errorMessage(error))
          failures.push(`${file.name}：${outputErrorText(error)}`)
        }
      }
    } catch (error) {
      console.warn('[feishu-bot] 收集输出文件失败:', errorMessage(error))
    }
    const mode = ttsConfigured() ? ttsMode(chatKey) : 'text'
    const speech = mode === 'text' ? '' : outputs.preprocessMarkdown(answer)
    if (mode !== 'text' && speech !== '' && !signal.aborted) {
      try {
        await sendVoiceReply(chatId, answer, signal)
      } catch (error) {
        if (signal.aborted) return
        console.warn('[feishu-bot] 发送 TTS 语音失败:', errorMessage(error))
        if (mode === 'voice' && typeof sendTextFallback === 'function') {
          // 仅语音模式下语音发送失败：回退发送文本，避免用户收不到任何回复。
          await sendTextFallback(answer !== '' ? answer : '（本轮语音发送失败，且没有可用的文本回复。）')
        } else {
          failures.push(`语音：${outputErrorText(error)}`)
        }
      }
    }
    if (failures.length > 0 && !signal.aborted) {
      const content = `部分输出未能发送到飞书：\n${failures.slice(0, 10).map((line) => `- ${line}`).join('\n')}`
      if (lastOutputFailureNotices.get(chatId) !== content) {
        const sent = await notifyOutput(chatId, content)
        if (sent) lastOutputFailureNotices.set(chatId, content)
      }
    } else if (failures.length === 0) {
      lastOutputFailureNotices.delete(chatId)
    }
  }

  /** 一个完整轮次：建会话 → 订阅（流式模式）→ 提交 → 等待 → 回复。 */
  async function processTurn(incoming, chatKey) {
    const ac = new AbortController()
    active.set(chatKey, ac)
    // 仅语音模式下不创建流式卡片，等本轮结束后直接合成语音；失败时由文本兜底。
    const voiceOnlyMode = ttsConfigured() && ttsMode(chatKey) === 'voice'
    const useStream = botConfig.replyMode === 'stream'
      && typeof sessionController.follow === 'function'
      && !voiceOnlyMode
    let card = null
    let cardReady = false
    let followAc = null
    let followPump = null
    let reactionRequested = false
    /** 同一轮只加一次 Get 表情回应，作为处理中提示。 */
    const acknowledgeWithReaction = () => {
      if (reactionRequested) return
      reactionRequested = true
      void reactGet(incoming)
    }
    /** 收尾：优先写入卡片；卡片不可用或收尾失败时，用普通文本发送最终回答。 */
    const finishWithCard = async (answer) => {
      if (card !== null && cardReady) {
        const finished = await card.finish(answer)
        if (finished.ok) return
        console.warn('[feishu-bot] 流式卡片收尾失败，改为普通文本发送最终回答:', errorMessage(finished.error))
      }
      acknowledgeWithReaction()
      await sendTextSafe(incoming.chatId, toReplyText(answer))
    }
    try {
      const text = incoming.text.trim()
      const isTextMessage = incoming.messageType === 'text'
      if (isTextMessage && text === '') return
      let prepared
      if (isTextMessage) {
        prepared = { content: [{ type: 'text', text }], files: [], preview: text }
      } else {
        prepared = await prepareInboundMessage(incoming, ac.signal)
        if (ac.signal.aborted) return
        if (prepared.unsupported !== undefined) {
          await sendTextSafe(incoming.chatId, `暂不支持该类型的消息（${prepared.unsupported}），请发送文字、图片、语音或文件。`)
          return
        }
      }
      const ensured = await ensureSession(chatKey, { ...incoming, text: prepared.preview }, ac.signal)
      const { sessionId } = ensured
      const content = [...prepared.content]
      for (const file of prepared.files) {
        if (fileUploads === null) throw new Error('当前 DSH 未启用文件上传服务，无法接收文件消息')
        const upload = await fileUploads.uploadStream({
          sessionId,
          data: (async function* () { yield file.buffer })(),
          signal: ac.signal,
          name: file.name,
        })
        content.push({ type: 'file', receiptId: upload.receiptId })
      }
      if (ac.signal.aborted) return
      if (content.length === 0) throw new Error('消息中没有可投递的内容')
      const promptRequest = {
        requestId: newRequestId(),
        sessionId,
        mode: 'queue',
        // 只把飞书客户端发送的正文与媒体作为用户输入。
        content,
      }
      const waitRequest = {
        sessionId,
        timeoutMs: TURN_TIMEOUT_MS,
        ...(typeof ensured.cursor === 'number' ? { afterSeq: ensured.cursor } : {}),
      }

      if (!useStream) {
        // 普通文本模式：保持原有行为，等待整轮结束后整条发送。
        // 不再发送“收到，正在处理…”文本，改为给用户的提问消息加 Get 表情回应。
        acknowledgeWithReaction()
        await sessionController.prompt(promptRequest, ac.signal)
        const result = await sessionController.wait(waitRequest, ac.signal)
        if (ac.signal.aborted) return // /new 已重置，不再回复旧轮次
        if (result.reason === 'idle') {
          const answerText = extractAssistantText(result.output?.records)
          const answer = answerText ?? '（本轮没有文本回复）'
          // 仅语音模式且有可朗读文本时不发文本回复，只发语音；语音失败由 deliverOutputs 回退文本。
          const voiceOnly = voiceOnlyMode && typeof answerText === 'string' && answerText.trim() !== ''
          if (!voiceOnly) await sendTextSafe(incoming.chatId, toReplyText(answer))
          await deliverOutputs({
            chatId: incoming.chatId,
            chatKey,
            sessionId,
            afterSeq: ensured.cursor,
            throughSeq: result.state?.cursor,
            answer: answerText ?? '',
            signal: ac.signal,
            sendTextFallback: voiceOnly
              ? (text) => sendTextSafe(incoming.chatId, toReplyText(text))
              : undefined,
          })
        } else if (result.reason === 'input-required') {
          await sendTextSafe(incoming.chatId, '会话正在等待你在 DSH 网页上的输入（提问 / 审批）。请在页面上处理后，再发消息继续。')
        } else {
          await sendTextSafe(incoming.chatId, `处理超时（超过 ${Math.round(TURN_TIMEOUT_MS / 1000)} 秒）。任务仍在后台继续，稍后可在 DSH 页面查看，或发新消息推进。`)
        }
        return
      }

      // 流式卡片模式：先订阅 DSH 的 assistant-stream 帧，再创建卡片、提交消息。
      let streamText = ''
      followAc = new AbortController()
      let resolveReady
      const ready = new Promise((resolve) => { resolveReady = resolve })
      followPump = (async () => {
        let opened = false
        try {
          for await (const frame of sessionController.follow({
            address: { kind: 'session', sessionId },
            assistantStream: true,
          }, followAc.signal)) {
            if (!opened) {
              // 第一帧是历史快照；之后的帧才是本轮新增的日志与助手流。
              opened = true
              resolveReady()
              continue
            }
            if (frame?.type !== 'assistant-stream') continue
            const part = frame.frame
            if (part?.type === 'start') {
              // 新的模型尝试（例如工具调用后的下一步）：与上一段文本分段展示。
              if (streamText.trim() !== '' && !streamText.endsWith('\n\n')) streamText += '\n\n'
              if (cardReady) card.update(streamText)
            } else if (part?.type === 'chunk') {
              const delta = streamTextDelta(frame)
              if (delta !== null) {
                streamText += delta
                if (cardReady) card.update(streamText)
              }
            }
          }
        } catch (error) {
          if (!followAc.signal.aborted) {
            console.warn('[feishu-bot] 订阅流式输出失败（将只显示最终回答）:', errorMessage(error))
          }
        } finally {
          resolveReady()
        }
      })()
      await ready
      if (ac.signal.aborted) return

      try {
        card = createCardReply(incoming.chatId)
        await card.start()
        cardReady = true
        if (streamText !== '') card.update(streamText)
      } catch (error) {
        // 没有 cardkit:card:write 权限、卡片接口异常等：本轮回退普通文本，不影响会话。
        console.warn('[feishu-bot] 创建流式卡片失败，回退普通文本:', errorMessage(error))
        card = null
        cardReady = false
        // 回退普通文本时，用 Get 表情回应替代处理提示文本。
        acknowledgeWithReaction()
      }

      await sessionController.prompt(promptRequest, ac.signal)
      const result = await sessionController.wait(waitRequest, ac.signal)
      if (ac.signal.aborted) return
      followAc.abort()
      await followPump.catch(() => {})
      if (result.reason === 'idle') {
        const answerText = extractAssistantText(result.output?.records)
        const answer = answerText ?? '（本轮没有文本回复）'
        await finishWithCard(answer)
        await deliverOutputs({
          chatId: incoming.chatId,
          chatKey,
          sessionId,
          afterSeq: ensured.cursor,
          throughSeq: result.state?.cursor,
          answer: answerText ?? '',
          signal: ac.signal,
        })
      } else if (result.reason === 'input-required') {
        await finishWithCard('会话正在等待你在 DSH 网页上的输入（提问 / 审批）。请在页面上处理后，再发消息继续。')
      } else {
        await finishWithCard(`处理超时（超过 ${Math.round(TURN_TIMEOUT_MS / 1000)} 秒）。任务仍在后台继续，稍后可在 DSH 页面查看，或发新消息推进。`)
      }
    } catch (error) {
      if (ac.signal.aborted) return
      console.error('[feishu-bot] 处理消息失败:', error)
      const message = `处理失败：${describeProcessError(error)}`
      if (card !== null && cardReady) {
        const finished = await card.finish(message)
        if (!finished.ok) {
          acknowledgeWithReaction()
          await sendTextSafe(incoming.chatId, message)
        }
      } else {
        acknowledgeWithReaction()
        await sendTextSafe(incoming.chatId, message)
      }
    } finally {
      if (followAc !== null) followAc.abort()
      if (card !== null) card.abort()
      active.delete(chatKey)
    }
  }

  /** 分发一条规范化的事件：去重、命令分发、串行队列。 */
  function handleIncoming(incoming) {
    if (seen.has(incoming.messageId)) return
    seen.add(incoming.messageId)
    if (seen.size > SEEN_LIMIT) {
      let drop = seen.size - SEEN_LIMIT / 2
      for (const id of seen) { seen.delete(id); if (--drop <= 0) break }
    }
    const chatKey = chatKeyOf(incoming.chatId)
    const candidate = commandCandidateOf(incoming.text)
    const discussionCommand = discussion.parseDiscussionCommand(candidate)
    if (discussionCommand !== null) {
      if (incoming.chatType !== 'group') {
        void sendTextSafe(incoming.chatId, '多 Bot 群讨论只能在群聊中使用；私聊请直接提问。')
        return
      }
      void handleDiscussionCommand(team, bot.id, incoming, discussionCommand).catch((error) => {
        console.warn('[feishu-bot] 处理 /讨论 命令失败:', errorMessage(error))
      })
      return
    }
    if (candidate !== '' && COMMAND_NEW.test(candidate)) {
      void enqueue(chatKey, () => handleNew(incoming, chatKey))
      return
    }
    const ttsMatch = candidate !== '' ? COMMAND_TTS.exec(candidate) : null
    if (ttsMatch !== null) {
      void enqueue(chatKey, () => handleTtsCommand(incoming, chatKey, ttsMatch[1]))
      return
    }
    void enqueue(chatKey, () => processTurn(incoming, chatKey))
  }

  /** 处理一行 stdout NDJSON。 */
  function handleEventLine(line) {
    const parsed = parseEventLine(line)
    if (parsed === null) {
      if (String(line ?? '').trim() !== '') console.warn('[feishu-bot] 忽略无法解析的事件行:', String(line).slice(0, 200))
      return
    }
    const incoming = normalizeIncomingEvent(parsed)
    if (incoming === null) return
    void routeIncoming(incoming).catch((error) => {
      console.error('[feishu-bot] 事件路由异常:', error)
    })
  }

  /** 群聊触发判定：按 group.trigger 过滤 @ 规则，通过后交给 handleIncoming。 */
  async function routeIncoming(incoming) {
    if (incoming.chatType === 'group' && botConfig.group.trigger === 'mention') await ensureSelfIdentity()
    if (disposed) return
    if (!discussion.shouldRespondToIncoming({
      chatType: incoming.chatType,
      trigger: botConfig.group.trigger,
      mentions: incoming.mentions,
      selfOpenId,
      selfName: selfIdentityName || botName,
    })) return
    handleIncoming(incoming)
  }

  /** 启动一个事件长连接消费子进程。 */
  function startConsumer() {
    if (disposed || typeof larkCliPath !== 'string' || larkCliPath === '') return
    setState({ state: 'starting', error: undefined })
    let child
    try {
      child = spawn(larkCliPath, cliArgs(['event', 'consume', EVENT_KEY, '--as', 'bot']), {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...childEnv },
      })
    } catch (error) {
      setState({ state: 'error', error: errorMessage(error) })
      scheduleRestart()
      return
    }
    current = child
    let stdoutBuf = ''
    let stderrBuf = ''
    let stderrAll = ''
    let ready = false

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk
      let index
      while ((index = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, index)
        stdoutBuf = stdoutBuf.slice(index + 1)
        try { handleEventLine(line) } catch (error) {
          console.error('[feishu-bot] 事件处理异常:', error)
        }
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk
      stderrAll = (stderrAll + chunk).slice(-20_000)
      let index
      while ((index = stderrBuf.indexOf('\n')) >= 0) {
        const line = stderrBuf.slice(0, index).trimEnd()
        stderrBuf = stderrBuf.slice(index + 1)
        if (line === '') continue
        if (line.includes('[event] ready')) {
          ready = true
          restartDelay = RESTART_BASE_MS
          setState({ state: 'connected', error: undefined })
          console.log('[feishu-bot] 事件长连接已就绪，开始接收飞书消息')
        } else if (line.startsWith('[event]')) {
          // 只记录 lark-cli 的事件阶段提示，不逐行打印 JSON 错误块，避免刷屏。
          console.log('[feishu-bot] lark-cli:', line.slice(0, 300))
        }
      }
    })
    child.stdin.on('error', () => {})
    child.on('error', (error) => {
      console.error('[feishu-bot] 长连接子进程启动失败:', errorMessage(error))
      setState({ state: 'error', error: errorMessage(error) })
      scheduleRestart()
    })
    child.on('exit', (code, signal) => {
      if (current === child) current = null
      if (disposed) {
        setState({ state: 'stopped' })
        return
      }
      if (stdoutBuf.trim() !== '') {
        try { handleEventLine(stdoutBuf) } catch (error) {
          console.error('[feishu-bot] 事件处理异常:', error)
        }
        stdoutBuf = ''
      }
      const failure = parseCliFailure(stderrAll)
      const externalBus = failure !== null
        && failure.subtype === 'failed_precondition'
        && /another event bus/i.test(failure.message)
      if (externalBus) {
        const message = '飞书平台上已有另一个长连接在线（不在这台电脑），请先停止那个桥接进程或改用其他飞书应用；插件会自动重试。'
        console.warn(`[feishu-bot] ${message}`)
        setState({ state: 'error', error: message })
        scheduleRestart(60_000)
        return
      }
      const reason = failure !== null && failure.message !== '' ? failure.message.slice(0, 300) : ''
      console.warn(`[feishu-bot] 事件消费进程退出（code=${code ?? 'null'}${signal ? `, signal=${signal}` : ''}）${reason !== '' ? `：${reason}` : ''}`)
      setState({ state: 'reconnecting', error: `事件进程已退出（code=${code ?? 'null'}${signal ? `, signal=${signal}` : ''}）` })
      scheduleRestart()
    })
  }

  /** 计划重启事件消费子进程（带指数退避，避免风暴）。 */
  function scheduleRestart(overrideDelay) {
    if (disposed || restartTimer !== null) return
    let delay
    if (typeof overrideDelay === 'number' && overrideDelay > 0) {
      delay = overrideDelay
    } else {
      delay = restartDelay
      restartDelay = Math.min(restartDelay * 2, RESTART_MAX_MS)
    }
    restartTimer = setTimeout(() => {
      restartTimer = null
      startConsumer()
    }, delay)
  }

  /**
   * 读取会话列表里的当前标题投影（冷读取，不唤醒会话）；不可用或失败时返回空表。
   * 列表里的标题是会话的真实当前标题，可能已被用户在 DSH 页面手动改过。
   */
  async function readCurrentTitles() {
    const titles = new Map()
    if (typeof sessionController.list !== 'function') return titles
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 10_000)
    try {
      const listed = await sessionController.list({}, controller.signal)
      for (const item of listed?.items ?? []) {
        const title = item?.projections?.values?.title
        if (typeof item?.sessionId === 'string' && typeof title === 'string' && title !== '') titles.set(item.sessionId, title)
      }
    } catch (error) {
      console.warn(`[feishu-bot] 「${botName}」读取现有会话标题失败（沿用本地记录）:`, errorMessage(error))
    } finally {
      clearTimeout(timer)
    }
    return titles
  }

  /**
   * 启动时给历史会话标题补上 Bot 名称前缀（Bot 改名时换成新前缀）。
   * 优先以会话列表中的真实标题为正文，保留用户在 DSH 里手动改过的标题内容；
   * 列表不可用时退回 runtime-state.json 里记录的标题。失败只告警，不影响连接。
   */
  async function migrateTitles() {
    const entries = Object.entries(botState.chats).filter(([, entry]) => (
      entry !== null && typeof entry === 'object' && typeof entry.sessionId === 'string' && entry.sessionId !== ''
    ))
    if (entries.length === 0) return
    const titles = await readCurrentTitles()
    for (const [, entry] of entries) {
      if (disposed) return
      const recorded = typeof entry.title === 'string' ? entry.title : ''
      const current = titles.get(entry.sessionId) ?? recorded
      if (current === '') continue
      const base = titleContentOf(entry, current).trim()
      if (base === '') continue
      const wanted = prefixedTitle(botName, base)
      if (wanted === current) {
        if (recorded !== current || entry.titleBotName !== botName) {
          entry.title = current
          entry.titleBotName = botName
          persist()
        }
        continue
      }
      try {
        const accepted = await sessionController.rename({ sessionId: entry.sessionId, title: wanted })
        entry.title = typeof accepted?.title === 'string' && accepted.title !== '' ? accepted.title : wanted
        entry.titleBotName = botName
        persist()
        console.log(`[feishu-bot] 「${botName}」历史会话 ${entry.sessionId} 标题已更新为「${entry.title}」`)
      } catch (error) {
        console.warn(`[feishu-bot] 「${botName}」历史会话 ${entry.sessionId} 标题更新失败（忽略）:`, errorMessage(error))
      }
    }
  }

  /** 登记到共享群协作成员表：协调器通过它调用本 Bot 生成发言、发送消息与查群成员。 */
  const teamMember = {
    id: bot.id,
    name: botName,
    appId: asText(bot.appId).trim(),
    group: botConfig.group,
    selfOpenId: () => selfOpenId,
    selfName: () => selfIdentityName || botName,
    send: (chatId, text) => sendText(chatId, text),
    generate: generateDiscussionSpeech,
    members: listChatMembers,
  }
  if (team !== undefined && team !== null) team.clients.set(bot.id, teamMember)

  const init = (async () => {
    if (disposed) return
    if (typeof larkCliPath !== 'string' || larkCliPath === '') return
    // 先把历史会话标题补上 Bot 名称前缀，再开始接收新消息。
    await migrateTitles()
    if (disposed) return
    startConsumer()
  })()

  return {
    botName,
    ready: init,
    dispose() {
      disposed = true
      if (team !== undefined && team !== null && team.clients.get(bot.id) === teamMember) team.clients.delete(bot.id)
      if (restartTimer !== null) {
        clearTimeout(restartTimer)
        restartTimer = null
      }
      for (const controller of active.values()) controller.abort(new Error('插件停止，运行时关闭'))
      active.clear()
      queues.clear()
      if (current !== null) {
        const child = current
        current = null
        // unbounded consume 在 stdin EOF 时优雅退出；再补一个 SIGTERM 兜底。
        try { child.stdin.end() } catch {}
        try { child.kill('SIGTERM') } catch (error) {
          console.error('[feishu-bot] 停止事件消费进程失败:', errorMessage(error))
        }
      }
      setState({ state: 'stopped' })
    },
  }
}

/**
 * 处理 /讨论 命令（由收到命令的 Bot 调用）：
 * - help：返回用法；stop：中止本群当前讨论；start：仅「主持讨论」角色的 Bot 可发起。
 * 群成员从发起 Bot 的 lark-cli 身份查询，用来拿各 Bot 的 open_id / 显示名；
 * 进而选出参与者，公告议题并在后台按「主持人开场 → 成员发言 → 主持人总结」依次执行。
 */
async function handleDiscussionCommand(team, hostId, incoming, command) {
  const host = team.clients.get(hostId)
  if (host === undefined || team.disposed) return
  const chatId = incoming.chatId
  if (command.type === 'help') {
    await host.send(chatId, '群讨论用法：@ 一位设为「主持讨论」的 Bot 并发送「/讨论 <议题>」，例如「/讨论 理想汽车值不值得投资」。可在同一条消息里 @ 其他成员指定参与者；发送「/讨论 停止」可中止当前讨论。')
    return
  }
  if (command.type === 'stop') {
    const active = team.discussions.get(chatId)
    if (active === undefined) {
      await host.send(chatId, '当前没有进行中的群讨论。')
      return
    }
    team.discussions.delete(chatId)
    try { active.controller?.abort(new Error('用户停止群讨论')) } catch {}
    await host.send(chatId, `已停止群讨论：${active.topic}`)
    return
  }
  if (host.group.discussion !== 'host') {
    // 用户在一句话里同时 @ 了主持人和参与者时，被 @ 的参与者也会收到同一条 /讨论 事件：
    // 检测到消息里还 @ 了其他成员就静默让位给主持人，避免每个参与者都回一条“不是主持人”的提示。
    const selfId = asText(host.selfOpenId?.()).trim()
    const selfName = asText(host.selfName?.()).trim()
    const others = (Array.isArray(incoming.mentions) ? incoming.mentions : []).filter((item) => {
      const id = asText(item?.id).trim()
      const name = asText(item?.name).trim()
      if (selfId !== '' && id === selfId) return false
      if (selfId === '' && selfName !== '' && name === selfName) return false
      return id !== '' || name !== ''
    })
    if (others.length > 0) return
    await host.send(chatId, '当前 Bot 的群讨论角色不是「主持讨论」，无法发起群讨论。请在 DSH「飞书 Bot」管理页把该 Bot 的群讨论角色设为“主持讨论”，或 @ 一位主持人 Bot。')
    return
  }
  const existing = team.discussions.get(chatId)
  if (existing !== undefined) {
    await host.send(chatId, `本群已有进行中的讨论：${existing.topic}。如需重新开始，请先发送「/讨论 停止」。`)
    return
  }
  const record = {
    topic: command.topic,
    hostId,
    hostName: host.name,
    hostOpenId: '',
    participants: [],
    requester: { openId: incoming.senderId, name: '发起人' },
    transcript: [],
    controller: new AbortController(),
    startedAt: Date.now(),
  }
  // 先占位，防止两次 /讨论 并发；查成员期间收到 /讨论 停止 会把它删除并中止。
  team.discussions.set(chatId, record)
  let members
  try {
    members = await host.members(chatId)
  } catch (error) {
    if (team.discussions.get(chatId) === record) team.discussions.delete(chatId)
    try {
      await host.send(chatId, `读取群成员失败，无法发起群讨论：${errorMessage(error)}`)
    } catch {}
    return
  }
  if (team.disposed || team.discussions.get(chatId) !== record) return
  const users = Array.isArray(members?.users) ? members.users : []
  const bots = Array.isArray(members?.bots) ? members.bots : []
  const requesterName = users.find((item) => asText(item?.member_id) === asText(incoming.senderId))?.name
  record.requester.name = asText(requesterName).trim() || '发起人'
  const botMembers = bots
    .map((item) => ({
      appId: asText(item?.app_id).trim(),
      openId: asText(item?.member_id).trim(),
      name: asText(item?.name).trim(),
    }))
    .filter((item) => item.openId !== '')
  const hostOwnId = asText(host.selfOpenId?.()).trim()
  let hostMember = hostOwnId !== '' ? botMembers.find((item) => item.openId === hostOwnId) : undefined
  if (hostMember === undefined && host.appId !== '') hostMember = botMembers.find((item) => item.appId === host.appId)
  record.hostOpenId = hostMember?.openId ?? hostOwnId
  if (hostMember !== undefined && hostMember.name !== '') record.hostName = hostMember.name

  const mentionedIds = new Set((Array.isArray(incoming.mentions) ? incoming.mentions : []).map((item) => asText(item?.id).trim()))
  const candidates = []
  for (const client of team.clients.values()) {
    if (client.group.discussion === 'off') continue
    const ownId = asText(client.selfOpenId?.()).trim()
    let member = ownId !== '' ? botMembers.find((item) => item.openId === ownId) : undefined
    if (member === undefined && client.appId !== '') member = botMembers.find((item) => item.appId === client.appId)
    if (member === undefined) continue
    candidates.push({
      id: client.id,
      name: member.name || client.name,
      openId: member.openId,
      discussion: client.group.discussion,
      mentioned: mentionedIds.has(member.openId),
    })
  }
  const selected = discussion.selectDiscussionParticipants({ hostId, candidates })
  if (selected.length === 0) {
    team.discussions.delete(chatId)
    try {
      await host.send(chatId, '没有可参与讨论的成员：请先在管理页把群内至少一个 Bot 的群讨论角色设为「参与讨论」或「主持讨论」，或在本条消息里 @ 想邀请的 Bot。')
    } catch {}
    return
  }
  record.participants = selected.map((item) => ({ id: item.id, name: item.name, openId: item.openId }))
  record.controller.signal.addEventListener('abort', () => {
    if (team.discussions.get(chatId) === record) team.discussions.delete(chatId)
  }, { once: true })
  try {
    await host.send(chatId, `📣 群讨论开始\n议题：${record.topic}\n主持：${record.hostName}\n参与：${record.participants.map((item) => item.name).join('、')}\n流程：主持人开场 → 每位成员发言 → 主持人总结；发送「/讨论 停止」可中止。`)
  } catch (error) {
    console.warn('[feishu-bot] 发送群讨论公告失败（继续讨论）:', errorMessage(error))
  }
  void runDiscussion(team, chatId, record).catch((error) => {
    console.error('[feishu-bot] 群讨论执行异常:', error)
    if (team.discussions.get(chatId) === record) team.discussions.delete(chatId)
  })
}

/** 后台执行一场群讨论：主持人开场 → 各参与者依次发言（@ 下一位）→ 主持人总结（@ 发起人）。 */
async function runDiscussion(team, chatId, record) {
  const host = team.clients.get(record.hostId)
  const steps = [
    { phase: 'opening', botId: record.hostId, name: record.hostName, participantIndex: -1 },
    ...record.participants.map((participant, participantIndex) => ({
      phase: 'statement', botId: participant.id, name: participant.name, participantIndex,
    })),
    { phase: 'summary', botId: record.hostId, name: record.hostName, participantIndex: -1 },
  ]
  const signal = record.controller.signal
  const totalTimer = setTimeout(() => {
    try { record.controller.abort(new Error('群讨论超时')) } catch {}
  }, DISCUSSION_TOTAL_TIMEOUT_MS)
  totalTimer.unref?.()
  const failures = []
  try {
    for (let stepIndex = 0; stepIndex < steps.length; stepIndex++) {
      if (signal.aborted || team.disposed) break
      const step = steps[stepIndex]
      const speaker = team.clients.get(step.botId)
      if (speaker === undefined) {
        failures.push(`${step.name}：不可用`)
        continue
      }
      const maxChars = step.phase === 'summary' ? DISCUSSION_SUMMARY_MAX_CHARS : DISCUSSION_SPEECH_MAX_CHARS
      const prompt = discussion.buildDiscussionPrompt({
        phase: step.phase,
        topic: record.topic,
        botName: step.name,
        hostName: record.hostName,
        participants: record.participants.map((item) => item.name),
        transcript: record.transcript,
        position: stepIndex + 1,
        total: steps.length,
        maxChars,
      })
      let raw
      try {
        raw = await speaker.generate({ chatId, topic: record.topic, promptText: prompt, signal })
      } catch (error) {
        if (signal.aborted) break
        const message = errorMessage(error)
        failures.push(`${step.name}：${message}`)
        console.warn(`[feishu-bot] 群讨论「${record.topic}」中「${step.name}」生成发言失败:`, message)
        continue
      }
      if (signal.aborted) break
      const text = discussion.sanitizeDiscussionSpeech(raw, maxChars)
      if (text === '') {
        failures.push(`${step.name}：没有生成有效发言`)
        continue
      }
      let at = ''
      if (step.phase === 'opening') {
        const first = record.participants[0]
        at = discussion.renderAt(first?.openId, first?.name)
      } else if (step.phase === 'statement') {
        const next = record.participants[step.participantIndex + 1]
        at = next !== undefined
          ? discussion.renderAt(next.openId, next.name)
          : discussion.renderAt(record.hostOpenId, record.hostName)
      } else {
        at = discussion.renderAt(record.requester.openId, record.requester.name)
      }
      try {
        await speaker.send(chatId, at === '' ? text : `${at} ${text}`)
      } catch (error) {
        if (signal.aborted) break
        const message = errorMessage(error)
        failures.push(`${step.name}：发送失败（${message}）`)
        console.warn(`[feishu-bot] 群讨论「${record.topic}」中「${step.name}」发送发言失败:`, message)
      }
      record.transcript.push({ name: step.name, text })
    }
    if (!signal.aborted && !team.disposed && failures.length > 0 && host !== undefined) {
      const note = record.transcript.length === 0
        ? `群讨论未能完成：${failures.slice(0, 3).join('；')}`
        : `（本次讨论有 ${failures.length} 处未完成：${failures.slice(0, 3).join('；')}）`
      try {
        await host.send(chatId, note)
      } catch (error) {
        console.warn('[feishu-bot] 发送群讨论失败提示失败:', errorMessage(error))
      }
    }
  } finally {
    clearTimeout(totalTimer)
    if (team.discussions.get(chatId) === record) team.discussions.delete(chatId)
  }
}

/** 供单元测试使用的内部纯函数（不属于运行时契约）。 */
export const __internals = {
  contentTitle,
  isPlaceholderTitle,
  placeholderTitle,
  botTitlePrefix,
  prefixedTitle,
  stripBotPrefix,
  toReplyText,
  toCardText,
  buildCardJson,
  streamTextDelta,
  parseEventLine,
  commandCandidateOf,
  normalizeIncomingEvent,
  extractAssistantText,
}
