/**
 * 飞书 Bot 管理 — Host 半部
 *
 * 通过 webServer 注册 `/feishu-bot/api` 前缀路由，为 Client 管理页面提供数据接口：
 * - GET  /feishu-bot/api/catalog   实时清单（模型 / 技能 / 工具 / 工作区）
 * - GET  /feishu-bot/api/config    Bot 列表 + 长连接运行状态 + lark-cli 账号状态
 * - POST /feishu-bot/api/bots        保存 Bot（body 含 id 时更新，否则新建）
 * - POST /feishu-bot/api/bots/delete 删除 Bot
 * - POST /feishu-bot/api/bots/toggle 启用 / 停用 Bot
 *
 * 长连接运行时（runtime.js）：
 * - 「一个飞书 Bot = 一套飞书应用凭据 = 一个独立长连接」；多个 Bot 共享私有 lark-cli
 *   HOME（apps 数组），每个 Bot 的 lark-cli 子进程用 --profile 选择对应应用；
 * - 收到的消息按「一个 Bot 的一个飞书聊天 = 一个 DSH 会话」投递（会话挂到该 Bot
 *   绑定的工作区，出现在左侧列表）；
 * - Agent 回复方式由各 Bot 的 replyMode 决定：text = 整条文本一次性发送；stream = CardKit
 *   流式卡片；多模态输出（文件 / 图片 / TTS）按各 Bot 的 output 配置发送。
 *
 * 数据持久化：
 * - Bot 配置（bots 数组）不再存放在 profile 主补丁（cordis.patch.yml），由本插件持久化到
 *   独立配置文件 <dataDir>/bots.json（默认 ~/.dsh/feishu-bot-manager/bots.json，可用补丁配置
 *   dataDir 覆盖）；补丁里遗留的旧版 Bot 字段在启动时自动合并进 bots.json 并从补丁清理。
 *   保存 / 开关 / 删除不再改动补丁，运行时长连接由插件原地重建（restartRuntime）。
 * - 旧版单 Bot 顶层配置在迁移时折算为 bots 数组的第一项（id: default）。
 * - 飞书应用凭据：每个 Bot 的 App ID 存入其 bot 配置，App Secret 按规范存入本机凭据库
 *   （credentials 记录 feishu-bot/secrets，payload: { bots: { [botId]: { appId, appSecret } } }，
 *   兼容旧版 { appId, appSecret }），绝不写进配置文件、不随接口回传；
 * - 运行时把全部已配置凭据写入短路径的共享私有 lark-cli HOME（~/.dsh/feishu-bot-lark），
 *   子进程只使用这份配置，与用户终端和官方飞书插件的默认 lark-cli 配置隔离。
 *   App ID 与 App Secret 都留空时，该 Bot 沿用 lark-cli 的默认配置（官方飞书插件负责账号连接）；
 *   同一时间最多允许一个 Bot 使用默认配置（避免多个长连接抢占同一应用）。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { createBotStore } from './bot-store.js'
import {
  SECRETS_RECORD_KEY,
  preparePrivateLarkHome,
  privateLarkHomePath,
  removePrivateLarkHome,
  larkEnvWithHome,
  profileNameForBot,
} from './credentials.js'
import { normalizeOutputConfig } from './outputs.js'
import { normalizeGroupConfig } from './discussion.js'

/** 本插件 API 的路由前缀（绝对路径，无尾斜杠）。 */
const API_PREFIX = '/feishu-bot/api'
/** lark-cli 账号状态缓存时长（毫秒）。 */
const AUTH_CACHE_MS = 10_000
/** 兼容旧版单 Bot 配置的固定 Bot ID。 */
export const DEFAULT_BOT_ID = 'default'
/** 旧版补丁配置里的 Bot 相关键字（迁移合并后从补丁清理）。 */
const LEGACY_CONFIG_KEYS = ['bots', 'credentialsRevision', 'enabled', 'prompt', 'replyMode', 'model', 'workspace', 'tools', 'appId', 'output']
/** Bot 指定模型时未显式给出推理级别时的默认值。 */
const DEFAULT_REASONING_EFFORT = 'max'

function asText(value) {
  return typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value)
}

function asStringArray(value) {
  if (!Array.isArray(value)) return []
  const seen = new Set()
  for (const item of value) {
    const text = asText(item).trim()
    if (text !== '') seen.add(text)
  }
  return [...seen]
}

/** 生成 bot id（宿主 Node 环境提供 crypto.randomUUID）。 */
function newBotId() {
  const crypto = globalThis.crypto
  if (crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  return `bot-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

/** 校验并归一化一个 Bot 的字段；existing 存在时执行更新语义。 */
function normalizeBot(input, existing) {
  const source = input !== null && typeof input === 'object' && !Array.isArray(input) ? input : {}
  const base = existing !== null && typeof existing === 'object' && !Array.isArray(existing) ? existing : {}
  const rawReplyMode = source.replyMode === undefined ? base.replyMode : source.replyMode
  const rawModel = source.model === undefined ? base.model : source.model
  const rawModelId = rawModel && typeof rawModel === 'object' ? asText(rawModel.model).trim() : ''
  const rawProvider = rawModel && typeof rawModel === 'object' ? asText(rawModel.provider).trim() : ''
  // 显式传空字符串表示该模型不使用推理级别；缺省字段则默认 max。
  const hasEffortField = rawModel !== null && typeof rawModel === 'object'
    && Object.prototype.hasOwnProperty.call(rawModel, 'reasoningEffort')
  const rawEffort = hasEffortField
    ? asText(rawModel.reasoningEffort).trim()
    : DEFAULT_REASONING_EFFORT
  const rawWorkspace = source.workspace === undefined ? base.workspace : source.workspace
  const rawSkills = source.skills === undefined ? base.skills : source.skills
  const rawTools = source.tools === undefined ? base.tools : source.tools
  const rawPrompt = source.prompt === undefined ? base.prompt : source.prompt
  const rawEnabled = source.enabled === undefined ? base.enabled : source.enabled
  return {
    id: typeof base.id === 'string' && base.id !== ''
      ? base.id
      : (typeof source.id === 'string' && source.id !== '' ? source.id : newBotId()),
    name: asText(source.name ?? base.name).trim() || '飞书 Bot',
    enabled: rawEnabled === undefined ? true : rawEnabled !== false,
    appId: asText(source.appId ?? base.appId).trim(),
    prompt: asText(rawPrompt),
    replyMode: rawReplyMode === 'stream' ? 'stream' : 'text',
    group: normalizeGroupConfig(source.group, base.group),
    model: rawProvider !== '' && rawModelId !== ''
      ? {
          provider: rawProvider,
          model: rawModelId,
          ...(rawEffort === '' ? {} : { reasoningEffort: rawEffort }),
        }
      : null,
    workspace: asText(rawWorkspace).trim() === '' ? null : asText(rawWorkspace).trim(),
    skills: asStringArray(rawSkills),
    tools: asStringArray(rawTools),
    output: normalizeOutputConfig(source.output, base.output),
    createdAt: typeof base.createdAt === 'number' ? base.createdAt : Date.now(),
    updatedAt: Date.now(),
  }
}

/**
 * 从插件补丁配置中提取旧版 Bot 列表（bots.json 缺失时用于播种）：
 * - bots 数组：逐项归一化（沿用原 id / createdAt）；
 * - 旧版单 Bot 顶层配置：折算为 id 为 default 的 Bot；
 * - 都没有（例如仅剩 dataDir / larkCliPath 的极简补丁）：空列表。
 */
function extractLegacyBots(source) {
  const src = source !== null && typeof source === 'object' && !Array.isArray(source) ? source : {}
  if (Array.isArray(src.bots)) {
    return src.bots
      .filter((bot) => bot !== null && typeof bot === 'object' && !Array.isArray(bot))
      .map((bot) => normalizeBot(bot, bot))
  }
  const hasLegacyBot = LEGACY_CONFIG_KEYS.some((key) => key !== 'bots' && key !== 'credentialsRevision' && key in src)
  if (!hasLegacyBot) return []
  return [normalizeBot({
    id: DEFAULT_BOT_ID,
    enabled: src.enabled,
    appId: src.appId,
    prompt: src.prompt,
    replyMode: src.replyMode,
    model: src.model,
    workspace: src.workspace,
    skills: [],
    tools: src.tools,
    output: src.output,
  }, undefined)]
}

/**
 * 定位 lark-cli 可执行文件：
 * 优先配置里的 larkCliPath，其次 DSH profile 的 node_modules/.bin，最后 PATH。
 */
function findLarkCliPath(explicit) {
  const candidates = []
  if (typeof explicit === 'string' && explicit.trim() !== '') candidates.push(explicit.trim())
  if (process.env.DSH_PROFILE_DIR) {
    candidates.push(path.join(process.env.DSH_PROFILE_DIR, 'node_modules', '.bin', 'lark-cli'))
  }
  const profile = process.env.DSH_PROFILE || 'web'
  candidates.push(path.join(os.homedir(), '.dsh', 'profiles', profile, 'node_modules', '.bin', 'lark-cli'))
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (dir !== '') candidates.push(path.join(dir, 'lark-cli'))
  }
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK)
      return candidate
    } catch {
      // 继续尝试下一个候选路径
    }
  }
  return null
}

/** 读取 lark-cli 的账号状态（appId、bot 身份是否就绪）。profile 非空时用 --profile 选择应用。 */
function probeAuthStatus(larkCliPath, env, profile) {
  return new Promise((resolve) => {
    if (larkCliPath === null) {
      resolve({ available: false, path: null, appId: null, brand: '', botReady: false, botStatus: '', userReady: false })
      return
    }
    const args = profile ? ['--profile', profile, 'auth', 'status'] : ['auth', 'status']
    execFile(larkCliPath, args, { timeout: 30_000, maxBuffer: 1024 * 1024, env }, (error, stdout, stderr) => {
      if (error) {
        resolve({
          available: true,
          path: larkCliPath,
          appId: null,
          brand: '',
          botReady: false,
          botStatus: '',
          userReady: false,
          error: `无法读取飞书账号状态：${(stderr || error.message).trim().slice(0, 200)}`,
        })
        return
      }
      try {
        const parsed = JSON.parse(stdout)
        const bot = parsed?.identities?.bot ?? {}
        const user = parsed?.identities?.user ?? {}
        resolve({
          available: true,
          path: larkCliPath,
          appId: asText(parsed?.appId) || null,
          brand: asText(parsed?.brand),
          botReady: bot.status === 'ready',
          botStatus: asText(bot.status),
          userReady: user.status === 'ready',
        })
      } catch {
        resolve({
          available: true,
          path: larkCliPath,
          appId: null,
          brand: '',
          botReady: false,
          botStatus: '',
          userReady: false,
          error: '无法解析飞书账号状态输出',
        })
      }
    })
  })
}

/** 必须等待 webServer 与 configEditor 就绪后再应用，避免 profile 热重载时抢先启动失败。 */
export const inject = ['webServer']

export function apply(ctx, config) {
  const webServer = ctx.get('webServer')
  if (webServer === undefined) throw new Error('飞书 Bot 管理需要 webServer 服务（web GUI 运行时）')
  const configEditor = ctx.get('configEditor')
  const entry = ctx.fiber !== undefined ? ctx.fiber.entry : undefined
  if (entry === undefined) throw new Error('当前 profile 缺少插件条目（entry），无法定位配置')
  // configEditor 仅用于一次性清理补丁里的旧版 Bot 字段，缺失时不影响运行（bots.json 已生效）。
  // credentials / sessionController 在插件 apply 早期可能尚未就绪（profile 重启 / 热重载时序），
  // 必须在使用时动态获取；未就绪时由 startRuntime 延迟重试，不能把「读不到凭据」当成「没有凭据」。
  const getCredentials = () => ctx.get('credentials')
  const getSessionController = () => ctx.get('sessionController')

  /** 每个凭据键的探测缓存：key = appId 或 'default'。 */
  let authCache = new Map()

  /** 当前补丁层配置（动态读 entry.config；旧字段被清理后自动收窄）。 */
  const patchConfig = () => entry.config ?? config

  /** Bot 配置存储：独立 bots.json；补丁里遗留的旧版配置在启动时合并进来并随后清理。 */
  const dataDir = asText(patchConfig()?.dataDir).trim() || path.join(os.homedir(), '.dsh', 'feishu-bot-manager')
  const store = createBotStore({
    dataDir,
    normalize: (bot) => normalizeBot(bot, bot),
    seedBots: () => {
      const legacy = extractLegacyBots(patchConfig())
      // 全新安装：播种一个 default Bot，行为与旧版一致。
      return legacy.length > 0 ? legacy : [normalizeBot({}, undefined)]
    },
  })

  /** 清理补丁中的旧版 Bot 配置字段（bots.json 已是唯一配置来源）。
   *  清理须等当前 HMR 事务结束：嵌套事务等临时失败按 2 秒退避重试（最多 5 次）。 */
  let legacyCleanupScheduled = false
  function scheduleLegacyCleanup(attempt = 0) {
    if (legacyCleanupScheduled) return
    const source = patchConfig()
    if (source === null || typeof source !== 'object' || !LEGACY_CONFIG_KEYS.some((key) => key in source)) return
    if (configEditor === undefined) {
      console.warn('[feishu-bot] 当前 profile 缺少 configEditor，无法自动清理补丁中的旧版 Bot 配置字段（不影响运行，bots.json 已生效）')
      return
    }
    legacyCleanupScheduled = true
    // apply 执行期间 fiber 尚未 ACTIVE，configEditor 会拒绝写入；退避到 apply 返回后再清理。
    // 清理改动会触发一次插件重载；重载后的 apply 已看不到旧字段，达到稳态。
    setTimeout(() => {
      configEditor.edit(entry, (current) => {
        const next = { ...current }
        for (const key of LEGACY_CONFIG_KEYS) delete next[key]
        return next
      }).then(() => {
        console.info('[feishu-bot] 已从补丁清理旧版 Bot 配置字段，Bot 配置以 bots.json 为准')
      }).catch((error) => {
        legacyCleanupScheduled = false
        if (attempt < 5) {
          console.warn(`[feishu-bot] 清理补丁旧版 Bot 配置字段失败（第 ${attempt + 1} 次，2 秒后重试）:`, error instanceof Error ? error.message : error)
          setTimeout(() => scheduleLegacyCleanup(attempt + 1), 2000)
        } else {
          console.error('[feishu-bot] 清理补丁旧版 Bot 配置字段失败（已重试，可手动删除补丁旧字段，不影响运行）:', error)
        }
      })
    }, attempt === 0 ? 50 : 0)
  }

  /** 补丁旧版 Bot 配置合并进 bots.json（仅限 bots 数组：那是用户在补丁里的显式手改入口，
   *  补丁条目按 id 覆盖 / 新 id 追加。旧版单 Bot 顶层字段属于已迁移残留，只在首次播种时
   *  使用，避免补丁清理失败后的重复重载把 bots.json 里的新配置覆盖回去）。 */
  function mergeLegacyPatchBots() {
    const source = patchConfig()
    if (!Array.isArray(source?.bots)) return
    const legacy = source.bots
      .filter((bot) => bot !== null && typeof bot === 'object' && !Array.isArray(bot))
      .map((bot) => normalizeBot(bot, bot))
    if (legacy.length === 0) return
    const current = new Map(store.read().map((bot) => [bot.id, bot]))
    for (const bot of legacy) current.set(bot.id, bot)
    store.write([...current.values()]).catch((error) => {
      console.error('[feishu-bot] 合并补丁旧版 Bot 配置失败（以 bots.json 现状继续运行）:', error)
    })
    console.info(`[feishu-bot] 检测到补丁中的旧版 Bot 配置，已合并到 ${store.file}；补丁旧字段将自动清理`)
  }

  // 旧版补丁配置迁移：合并 + 调度补丁清理（幂等，补丁清理完成后成为空操作）。
  mergeLegacyPatchBots()
  scheduleLegacyCleanup()

  /**
   * 读取已保存的 App Secret 记录，返回 { bots: { [botId]: { appId, appSecret } } }；兼容旧版单 Bot 记录。
   * unavailable=true 表示 credentials 服务尚未就绪或读取失败（≠ 没有配置凭据，调用方不得据此清理私有配置）。
   */
  async function readSecrets() {
    const credentials = getCredentials()
    if (credentials === undefined) return { bots: {}, unavailable: true }
    try {
      const record = await credentials.readRecord(SECRETS_RECORD_KEY)
      const payload = record?.kind === 'grant' && record.payload && typeof record.payload === 'object' && !Array.isArray(record.payload)
        ? record.payload
        : {}
      if (payload.bots && typeof payload.bots === 'object' && !Array.isArray(payload.bots)) {
        const bots = {}
        for (const [botId, value] of Object.entries(payload.bots)) {
          if (value && typeof value === 'object' && asText(value.appId).trim() !== '' && asText(value.appSecret) !== '') {
            bots[botId] = { appId: asText(value.appId).trim(), appSecret: asText(value.appSecret) }
          }
        }
        return { bots }
      }
      // 旧版记录：{ appId, appSecret } → default Bot
      if (asText(payload.appId).trim() !== '' && asText(payload.appSecret) !== '') {
        return { bots: { [DEFAULT_BOT_ID]: { appId: asText(payload.appId).trim(), appSecret: asText(payload.appSecret) } } }
      }
    } catch (error) {
      console.error('[feishu-bot] 读取凭据记录失败:', error)
      return { bots: {}, unavailable: true }
    }
    return { bots: {} }
  }

  /** 在同一把锁下修改凭据记录（保持 bots 结构；旧记录先归一化）。 */
  async function mutateSecrets(mutate) {
    const credentials = getCredentials()
    if (credentials === undefined) throw new Error('缺少 credentials 服务，无法保存 App Secret')
    await credentials.modifyRecord(SECRETS_RECORD_KEY, async (record) => {
      const payload = record?.kind === 'grant' && record.payload && typeof record.payload === 'object' && !Array.isArray(record.payload)
        ? record.payload
        : {}
      const botsPayload = payload.bots && typeof payload.bots === 'object' && !Array.isArray(payload.bots)
        ? payload.bots
        : (asText(payload.appId).trim() !== '' && asText(payload.appSecret) !== ''
          ? { [DEFAULT_BOT_ID]: { appId: asText(payload.appId).trim(), appSecret: asText(payload.appSecret) } }
          : {})
      const next = mutate({ ...botsPayload }) ?? botsPayload
      return { kind: 'grant', payload: { bots: next } }
    })
  }

  /** 删除整个凭据记录（全部 Bot 的 Secret 都已清除时调用）。 */
  async function clearSecretsRecord() {
    const credentials = getCredentials()
    if (credentials === undefined) return
    if (typeof credentials.deleteRecord === 'function') {
      await credentials.deleteRecord(SECRETS_RECORD_KEY)
      return
    }
    await mutateSecrets(() => ({}))
  }

  /** 移除指定 Bot 的 Secret；返回是否仍有剩余凭据。 */
  async function removeBotSecret(botId) {
    let remaining = 0
    await mutateSecrets((bots) => {
      delete bots[botId]
      remaining = Object.keys(bots).length
      return bots
    })
    if (remaining === 0) await clearSecretsRecord()
  }

  /**
   * 解析单个 Bot 的凭据输入（纯计算，不写存储）：
   * - 显式输入非空 App Secret → 覆盖（并与 App ID 绑定）；
   * - App ID 留空（或 clearSecret）→ 该 Bot 回退 lark-cli 默认配置；
   * - App ID 未变且未输入 App Secret → 沿用已保存的 Secret；
   * - 更改了 App ID 但未输入新 Secret → 拒绝并提示。
   */
  function resolveBotCredentialsInput({ existingBot, existingSecret, body }) {
    const source = body && typeof body === 'object' ? body : {}
    const previousAppId = asText(existingBot?.appId).trim()
    const storedAppId = asText(existingSecret?.appId).trim()
    const storedSecret = asText(existingSecret?.appSecret)
    let appId = asText(source.appId === undefined ? previousAppId : source.appId).trim()
    const inputSecret = asText(source.appSecret ?? '').trim()
    const clearRequested = source.clearSecret === true
    if (clearRequested && inputSecret !== '') throw new Error('clearSecret 与 appSecret 不能同时使用')
    if (clearRequested) appId = ''
    if (appId === '') {
      if (inputSecret !== '') throw new Error('填写 App Secret 前请先填写 App ID')
      return { appId: '', secret: '', credentialChanged: storedAppId !== '' || storedSecret !== '' }
    }
    if (inputSecret !== '') {
      return { appId, secret: inputSecret, credentialChanged: storedAppId !== appId || storedSecret !== inputSecret }
    }
    if (storedSecret !== '' && storedAppId === appId) {
      return { appId, secret: storedSecret, credentialChanged: false }
    }
    if (storedSecret !== '' && storedAppId !== appId) {
      throw new Error('App ID 已变更，请同时填写对应的 App Secret')
    }
    throw new Error('填写 App ID 时必须同时填写 App Secret')
  }

  /** 汇总当前所有已配置完整凭据（appId + secret 配对）的 Bot。 */
  function collectConfiguredApps(bots, secrets) {
    const apps = []
    for (const bot of bots) {
      if (typeof bot.appId !== 'string' || bot.appId === '') continue
      const secret = secrets.bots[bot.id]
      if (secret?.appId !== bot.appId || typeof secret?.appSecret !== 'string' || secret.appSecret === '') continue
      apps.push({ name: bot.id, appId: bot.appId, appSecret: secret.appSecret })
    }
    return apps
  }

  /** 探测一个 Bot 的 lark-cli 账号状态（按 appId 决定 profile 与 HOME 环境）。 */
  async function probeBotAuth(bot, secrets, larkCliPath) {
    const secret = typeof bot.appId === 'string' && bot.appId !== '' ? secrets.bots[bot.id] : undefined
    const credentialMode = bot.appId === '' ? 'default' : (secret?.appId === bot.appId && secret?.appSecret !== '' ? 'plugin' : 'invalid')
    const cacheKey = credentialMode === 'plugin' ? bot.appId : credentialMode
    const now = Date.now()
    const cached = authCache.get(cacheKey)
    if (cached !== undefined && now - cached.at < AUTH_CACHE_MS) return { ...cached.value, credentialMode }
    const prepared = credentialMode !== 'plugin' || fs.existsSync(path.join(privateLarkHomePath(), '.lark-cli', 'config.json'))
    let value
    if (!prepared) {
      // 私有配置尚未由运行时写入时不调用 lark-cli，也不缓存结果。
      return { credentialMode, appId: bot.appId || null, available: larkCliPath !== null, botReady: false, error: '私有 lark-cli 配置尚未就绪' }
    }
    if (credentialMode === 'invalid') {
      value = { appId: bot.appId || null, available: larkCliPath !== null, botReady: false, error: '已配置 App ID，但未找到对应的 App Secret；请在编辑页重新填写 App Secret 并保存。' }
    } else {
      const env = larkEnvWithHome(credentialMode === 'plugin' ? privateLarkHomePath() : '', process.env)
      value = await probeAuthStatus(larkCliPath, env, credentialMode === 'plugin' ? profileNameForBot(bot.id) : undefined)
    }
    authCache.set(cacheKey, { at: now, value })
    return { ...value, credentialMode }
  }

  /**
   * 获取当前所有可用 Agent 预置的作用域租约。
   * DSH Web 的本地技能 provider 与各预置工具都注册在 preset 作用域层，而不是全局层。
   */
  async function acquirePresetScopes() {
    const presetRegistry = ctx.get('agentPresets')
    const scopes = []
    if (presetRegistry === undefined) return scopes
    let rows = []
    try {
      rows = await presetRegistry.list()
    } catch (error) {
      console.error('[feishu-bot] 读取 Agent 预置清单失败:', error)
      return scopes
    }
    for (const row of rows ?? []) {
      if (!row || typeof row.id !== 'string' || row.id === '' || row.broken !== undefined) continue
      try {
        const lease = await presetRegistry.acquireScope(row.id)
        let released = false
        scopes.push({
          id: row.id,
          key: lease.key,
          release: async () => {
            if (released) return
            released = true
            try {
              if (typeof lease[Symbol.asyncDispose] === 'function') await lease[Symbol.asyncDispose]()
            } catch (error) {
              console.error(`[feishu-bot] 释放 Agent 预置 ${row.id} 作用域失败:`, error)
            }
          },
        })
      } catch (error) {
        console.error(`[feishu-bot] 获取 Agent 预置 ${row.id} 作用域失败:`, error)
      }
    }
    return scopes
  }

  /** 合并技能条目；同名技能按名称去重，并记录来源作用域与工作区。 */
  function addSkill(skillMap, skill, scopeLabel, workspaceId) {
    if (!skill || typeof skill.name !== 'string' || skill.name === '') return
    // Bot 以模型身份使用技能，只纳入模型可调用的技能。
    if (skill.invocation && skill.invocation.modelInvocable === false) return
    let entry = skillMap.get(skill.name)
    if (entry === undefined) {
      entry = {
        value: skill.name,
        name: skill.name,
        description: asText(skill.description),
        source: asText(skill.source) || asText(skill.provider),
        provider: asText(skill.provider),
        scopes: new Set(),
        workspaces: new Set(),
      }
      skillMap.set(skill.name, entry)
    } else {
      if (entry.description === '' && asText(skill.description) !== '') entry.description = asText(skill.description)
      if (entry.source === '') entry.source = asText(skill.source) || asText(skill.provider)
      if (entry.provider === '') entry.provider = asText(skill.provider)
    }
    if (scopeLabel !== undefined) entry.scopes.add(scopeLabel)
    if (workspaceId !== undefined) entry.workspaces.add(workspaceId)
  }

  /** 合并工具条目；同名工具按名称去重，并记录出现的预置/全局作用域。 */
  function addTool(toolMap, tool, scopeLabel) {
    if (!tool || typeof tool.name !== 'string' || tool.name === '') return
    let entry = toolMap.get(tool.name)
    if (entry === undefined) {
      entry = {
        value: tool.name,
        name: tool.name,
        description: asText(tool.description),
        scopes: new Set(),
      }
      toolMap.set(tool.name, entry)
    } else if (entry.description === '' && asText(tool.description) !== '') {
      entry.description = asText(tool.description)
    }
    if (scopeLabel !== undefined) entry.scopes.add(scopeLabel)
  }

  /** 将带 Set 元数据的汇总表转成稳定排序的普通对象数组。 */
  function finalizeEntries(map) {
    return [...map.values()]
      .map((entry) => ({
        ...entry,
        scopes: [...entry.scopes].sort(),
        ...(entry.workspaces === undefined ? {} : { workspaces: [...entry.workspaces].sort() }),
      }))
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  /** 采集当前 DSH 可感知的模型 / 技能 / 工具 / 工作区清单（逐项容错，缺什么少什么）。 */
  async function collectCatalog() {
    const models = []
    let defaultModel = null
    try {
      const modelController = ctx.get('modelController')
      if (modelController !== undefined) {
        const catalog = await modelController.catalog()
        const fallback = catalog?.default
        if (fallback !== null && typeof fallback === 'object'
          && asText(fallback.provider) !== '' && asText(fallback.model) !== '') {
          defaultModel = {
            provider: asText(fallback.provider),
            model: asText(fallback.model),
            ...(asText(fallback.reasoningEffort) === '' ? {} : { reasoningEffort: asText(fallback.reasoningEffort) }),
          }
        }
        for (const group of catalog?.groups ?? []) {
          const providerId = asText(group?.id)
          const providerName = asText(group?.name) || providerId
          for (const model of group?.models ?? []) {
            const modelId = asText(model?.id)
            if (modelId === '') continue
            const efforts = Array.isArray(model?.reasoning?.efforts)
              ? model.reasoning.efforts
                .filter((item) => item && asText(item.id) !== '')
                .map((item) => ({
                  id: asText(item.id),
                  name: asText(item.name) || asText(item.id),
                  ...(asText(item.description) === '' ? {} : { description: asText(item.description) }),
                }))
              : []
            const defaultEffort = asText(model?.reasoning?.defaultEffort)
            models.push({
              value: `${providerId}/${modelId}`,
              provider: providerId,
              providerName,
              name: asText(model?.name) || modelId,
              description: asText(model?.description),
              ...(efforts.length === 0 ? {} : {
                reasoningEfforts: efforts,
                ...(defaultEffort === '' ? {} : { defaultEffort }),
              }),
            })
          }
        }
      }
    } catch (error) {
      console.error('[feishu-bot] 采集模型清单失败:', error)
    }

    const workspaces = []
    const workspaceRecords = []
    try {
      const registry = ctx.get('workspaceRegistry')
      if (registry !== undefined) {
        for (const workspace of registry.list() ?? []) {
          if (workspace && typeof workspace.id === 'string') {
            workspaceRecords.push({ id: workspace.id, path: asText(workspace.path) })
            workspaces.push({ value: workspace.id, name: asText(workspace.title), description: asText(workspace.path) })
          }
        }
      }
    } catch (error) {
      console.error('[feishu-bot] 采集工作区清单失败:', error)
    }

    const presetScopes = await acquirePresetScopes()
    const skillMap = new Map()
    const toolMap = new Map()
    try {
      // 工作区目录决定项目级 `.dsh/skills` 的发现；默认工作目录兜底，最后再补一次无 cwd
      // 的读取，确保只依赖全局/用户来源的 provider 也能进入清单。
      const cwdTargets = []
      const seenCwds = new Set()
      const addCwdTarget = (cwd, workspaceId) => {
        if (cwd !== undefined && cwd !== '' && seenCwds.has(cwd)) {
          if (workspaceId !== undefined) {
            const existing = cwdTargets.find((target) => target.cwd === cwd)
            if (existing && existing.workspaceId === undefined) existing.workspaceId = workspaceId
          }
          return
        }
        if (cwd !== undefined && cwd !== '') seenCwds.add(cwd)
        cwdTargets.push({ cwd, workspaceId })
      }
      for (const workspace of workspaceRecords) addCwdTarget(workspace.path, workspace.id)
      const workDir = ctx.get('workingDirectory')
      if (workDir && typeof workDir.defaultDirectory === 'string') addCwdTarget(workDir.defaultDirectory, undefined)
      cwdTargets.push({ cwd: undefined, workspaceId: undefined })

      // 全局层 + 每个 preset 作用域层都要读取：skills 文件系统 provider 挂在 preset 层，
      // 而全局层可能还有插件内嵌技能或其他 provider。
      const scopes = [{ label: 'global', key: undefined }, ...presetScopes.map((scope) => ({ label: scope.id, key: scope.key }))]
      const skillsService = ctx.get('skills')
      if (skillsService !== undefined) {
        for (const scope of scopes) {
          for (const target of cwdTargets) {
            try {
              const list = await skillsService.list({ cwd: target.cwd, scope: scope.key })
              for (const skill of list ?? []) addSkill(skillMap, skill, scope.label, target.workspaceId)
            } catch (error) {
              console.error(`[feishu-bot] 采集技能清单失败（${scope.label}${target.cwd ? ` @ ${target.cwd}` : ''}）:`, error)
            }
          }
        }
      }

      const toolsService = ctx.get('tools')
      if (toolsService !== undefined) {
        try {
          for (const tool of toolsService.getAll() ?? []) addTool(toolMap, tool, 'global')
        } catch (error) {
          console.error('[feishu-bot] 采集全局工具清单失败:', error)
        }
        for (const scope of presetScopes) {
          try {
            for (const tool of toolsService.getAll(scope.key) ?? []) addTool(toolMap, tool, scope.id)
          } catch (error) {
            console.error(`[feishu-bot] 采集 Agent 预置 ${scope.id} 工具清单失败:`, error)
          }
        }
        // 按 Agent 动态授予的工具（例如联网搜索）只在活跃 Agent 上完整可见，
        // 因此再合并所有活跃 Agent 的视图。
        const agentsService = ctx.get('agents')
        const agents = agentsService === undefined ? [] : (agentsService.list() ?? [])
        const presetRegistry = ctx.get('agentPresets')
        for (const agent of agents) {
          let label = 'agent'
          try {
            const presetId = presetRegistry?.composedPreset(agent.ctx)
            if (typeof presetId === 'string' && presetId !== '') label = presetId
          } catch {
            // 读取预置名失败不影响工具清单本身。
          }
          try {
            for (const tool of toolsService.getAll(agent) ?? []) addTool(toolMap, tool, label)
          } catch (error) {
            console.error(`[feishu-bot] 采集活跃 Agent 工具清单失败（${label}）:`, error)
          }
        }
      }
    } finally {
      await Promise.all(presetScopes.map((scope) => scope.release()))
    }

    return { models, defaultModel, skills: finalizeEntries(skillMap), tools: finalizeEntries(toolMap), workspaces }
  }

  /** 读取 JSON 请求体（上限 1 MiB）。 */
  function readJson(req) {
    return new Promise((resolve, reject) => {
      const chunks = []
      let size = 0
      req.on('data', (chunk) => {
        size += chunk.length
        if (size > 1024 * 1024) {
          reject(new Error('请求体超过 1 MiB 限制'))
          req.destroy()
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        if (text.trim() === '') return resolve(null)
        try {
          resolve(JSON.parse(text))
        } catch {
          reject(new Error('请求体不是合法 JSON'))
        }
      })
      req.on('error', reject)
    })
  }

  /** 写 JSON 响应。 */
  function writeJson(res, status, payload) {
    if (res.writableEnded) return
    const body = JSON.stringify(payload)
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(body)
  }

  async function handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://dsh.local')
    const pathname = url.pathname.replace(/\/+$/, '') || API_PREFIX
    const method = (req.method ?? 'GET').toUpperCase()
    try {
      return await handleRoutes(req, res, pathname, method)
    } catch (error) {
      // 框架对 handler 抛出的异常返回无内容的 400；这里兜底把具体错误返回给前端，便于排障。
      console.error('[feishu-bot] API 处理失败:', method, pathname, error)
      if (!res.writableEnded) writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
    }
  }

  async function handleRoutes(req, res, pathname, method) {
    if (pathname === `${API_PREFIX}/catalog` && method === 'GET') {
      return writeJson(res, 200, await collectCatalog())
    }

    if (pathname === `${API_PREFIX}/config` && method === 'GET') {
      const bots = store.read()
      const secrets = await readSecrets()
      const larkCliPath = findLarkCliPath(patchConfig()?.larkCliPath)
      const rows = await Promise.all(bots.map(async (bot) => ({
        ...bot,
        output: normalizeOutputConfig(bot.output),
        hasAppSecret: bot.appId !== '' && secrets.bots[bot.id]?.appId === bot.appId && asText(secrets.bots[bot.id]?.appSecret) !== '',
        runtime: runtime?.states.get(bot.id) ?? { state: bot.enabled === false ? 'stopped' : 'starting' },
        larkCli: await probeBotAuth(bot, secrets, larkCliPath),
      })))
      const defaultProbe = await probeAuthStatus(larkCliPath, process.env)
      return writeJson(res, 200, { bots: rows, larkCli: { ...defaultProbe, available: larkCliPath !== null, path: larkCliPath } })
    }

    if (pathname === `${API_PREFIX}/bots` && method === 'POST') {
      const body = await readJson(req)
      if (body === null || typeof body !== 'object') throw new Error('请求体不是合法对象')
      const bots = store.read()
      const secrets = await readSecrets()
      const existing = typeof body.id === 'string' && body.id !== '' ? bots.find((bot) => bot.id === body.id) : undefined
      const credential = resolveBotCredentialsInput({ existingBot: existing, existingSecret: existing ? secrets.bots[existing.id] : undefined, body })
      const nextBot = { ...normalizeBot(body, existing), appId: credential.appId }
      // 最多允许一个 Bot 使用 lark-cli 默认配置（appId 为空），避免多个长连接抢占同一应用。
      if (nextBot.appId === '') {
        const clash = bots.find((bot) => bot.appId === '' && bot.id !== nextBot.id)
        if (clash !== undefined) {
          throw new Error(`「${clash.name}」已在使用 lark-cli 默认配置；多个 Bot 需分别配置各自的 App ID / App Secret`)
        }
      }
      // 先写凭据（或清除），再改配置：凭据写入失败时配置保持原状，页面能看到明确错误。
      if (credential.appId === '') {
        await removeBotSecret(nextBot.id)
      } else if (credential.credentialChanged) {
        await mutateSecrets((botsPayload) => ({ ...botsPayload, [nextBot.id]: { appId: nextBot.appId, appSecret: credential.secret } }))
      }
      const nextBots = existing
        ? bots.map((bot) => (bot.id === existing.id ? nextBot : bot))
        : [...bots, nextBot]
      await store.write(nextBots)
      // Bot 配置不再走补丁，插件不会因保存而自动重启：原地重建长连接运行时。
      void restartRuntime()
      return writeJson(res, 200, { ok: true, id: nextBot.id, bot: { ...nextBot, hasAppSecret: credential.appId !== '' && credential.secret !== '' } })
    }

    if (pathname === `${API_PREFIX}/bots/delete` && method === 'POST') {
      const body = await readJson(req)
      const id = asText(body?.id)
      if (id === '') throw new Error('缺少要删除的 bot id')
      const bots = store.read()
      if (!bots.some((bot) => bot.id === id)) throw new Error('要删除的 bot 不存在')
      await store.write(bots.filter((bot) => bot.id !== id))
      void restartRuntime()
      await removeBotSecret(id).catch((error) => {
        console.error('[feishu-bot] 清除已删除 bot 的 Secret 失败:', error)
      })
      return writeJson(res, 200, { ok: true })
    }

    if (pathname === `${API_PREFIX}/bots/toggle` && method === 'POST') {
      const body = await readJson(req)
      const id = asText(body?.id)
      if (id === '') throw new Error('缺少要切换状态的 bot id')
      const bots = store.read()
      if (!bots.some((bot) => bot.id === id)) throw new Error('要切换状态的 bot 不存在')
      const enabled = body?.enabled === true
      await store.write(bots.map((bot) => (bot.id === id ? { ...bot, enabled, updatedAt: Date.now() } : bot)))
      void restartRuntime()
      return writeJson(res, 200, { ok: true, id, enabled })
    }

    return writeJson(res, 404, { error: '未知接口' })
  }

  // 注册路由；auth 缺省为 required（浏览器已认证会话携带凭据，匿名请求被拒）。
  // 注册与注销都归属插件 effect，插件停止 / 重启时自动随 ctx 撤销。
  ctx.effect(() => {
    const unregister = webServer.register({ kind: 'prefix', path: API_PREFIX, handler: handle })
    return () => unregister?.()
  }, 'feishu-bot-manager: api routes')

  // 长连接运行时：为每个启用且凭据就绪的 Bot 建立 lark-cli 事件长连接；
  // Bot 配置来自 bots.json，保存 / 开关 / 删除后原地重建（restartRuntime）。
  let runtime = null
  let disposed = false
  let startGen = 0
  let retryTimer = null
  let retryDelayMs = 300

  /** 服务尚未就绪时延迟重试启动（避免重启瞬间拿不到 credentials/sessionController 而长期不工作）。 */
  function scheduleRuntimeRetry(reason) {
    if (disposed || retryTimer !== null) return
    const delay = retryDelayMs
    retryDelayMs = Math.min(retryDelayMs * 2, 5000)
    console.warn(`[feishu-bot] ${reason}，${delay}ms 后重试启动长连接运行时`)
    retryTimer = setTimeout(() => {
      retryTimer = null
      if (!disposed) void startRuntime()
    }, delay)
    retryTimer.unref?.()
  }

  async function startRuntime() {
    if (disposed) return
    const gen = ++startGen
    try {
      const { createRuntime } = await import(`./runtime.js?v=${Date.now()}`)
      if (disposed || gen !== startGen) return
      const sessionController = getSessionController()
      if (sessionController === undefined) {
        scheduleRuntimeRetry('缺少 sessionController 服务')
        return
      }
      const bots = store.read()
      const secrets = await readSecrets()
      if (disposed || gen !== startGen) return
      const hasConfiguredAppId = bots.some((bot) => typeof bot.appId === 'string' && bot.appId !== '')
      if (secrets.unavailable === true && hasConfiguredAppId) {
        scheduleRuntimeRetry('凭据服务尚未就绪（保留私有 lark 配置，不建立长连接）')
        return
      }
      const larkCliPath = findLarkCliPath(patchConfig()?.larkCliPath)
      const configured = collectConfiguredApps(bots, secrets)
      // 共享私有 lark-cli HOME：有任一 Bot 配置了凭据时写入全部凭据；否则清理旧目录。
      let larkHome = ''
      if (configured.length > 0) {
        try {
          larkHome = preparePrivateLarkHome({ apps: configured })
        } catch (error) {
          console.error('[feishu-bot] 写入私有 lark-cli 配置失败:', error)
        }
      } else if (
        secrets.unavailable !== true
        && !hasConfiguredAppId
        && Object.keys(secrets.bots).length === 0
      ) {
        // 只有「确实没有任何 Bot 使用私有凭据」时才清理私有 HOME；
        // 读取失败 / 服务未就绪 / 部分 Bot 缺 Secret 时保留现有配置，避免重启瞬间误删。
        removePrivateLarkHome()
      }
      // 组装每个 Bot 的凭据视图：appId 为空 = lark-cli 默认配置；secret 缺失 = 运行时标记错误。
      const botSecrets = {}
      for (const bot of bots) {
        if (typeof bot.appId === 'string' && bot.appId !== '') {
          const secret = secrets.bots[bot.id]
          botSecrets[bot.id] = secret?.appId === bot.appId && asText(secret?.appSecret) !== ''
            ? { appId: bot.appId, appSecret: secret.appSecret }
            : { appId: bot.appId, appSecret: '' }
        } else {
          botSecrets[bot.id] = null
        }
      }
      if (disposed || gen !== startGen) return
      runtime = createRuntime({
        ctx,
        bots,
        secrets: botSecrets,
        larkCliPath,
        larkHome,
        sessionController,
        baseEnv: process.env,
      })
      retryDelayMs = 300
    } catch (error) {
      console.error('[feishu-bot] 长连接运行时启动失败:', error)
    }
  }

  /** 原地重建长连接运行时；过期启动结果按代数丢弃，避免旧启动覆盖新运行时。 */
  function restartRuntime() {
    if (retryTimer !== null) {
      clearTimeout(retryTimer)
      retryTimer = null
    }
    runtime?.dispose()
    runtime = null
    retryDelayMs = 300
    return startRuntime()
  }

  ctx.effect(() => {
    void startRuntime()
    return () => {
      disposed = true
      if (retryTimer !== null) {
        clearTimeout(retryTimer)
        retryTimer = null
      }
      runtime?.dispose()
    }
  }, 'feishu-bot-manager: runtime')
}
