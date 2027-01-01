/**
 * 飞书 Bot 应用凭据：保存语义与私有 lark-cli 配置。
 *
 * 凭据来源有两种：
 * - 插件配置：管理页填写 App ID（存入插件 config）与 App Secret（存入本机凭据库），
 *   插件把二者写入私有 HOME 下的 .lark-cli/config.json，并以该 HOME 启动 lark-cli 子进程，
 *   与用户终端、官方飞书插件的默认 lark-cli 配置完全隔离。
 * - 默认配置：未填写 App ID 时沿用进程环境的 lark-cli 默认配置。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** 存放 App Secret 的 credentials 记录键（两段均须匹配 ^[a-z][a-z0-9-]*$）。 */
export const SECRETS_RECORD_KEY = 'feishu-bot/secrets'

/**
 * 默认私有 lark-cli HOME：~/.dsh/feishu-bot-lark。
 * 必须保持短路径：lark-cli 的事件总线使用 Unix Socket（.lark-cli/events/<appId>/bus.sock），
 * macOS 的 sun_path 上限为 104 字节；放在插件目录或过深的目录会导致 daemon 无法启动。
 */
export const PRIVATE_HOME_DIRNAME = 'feishu-bot-lark'

/** 事件总线 Unix Socket 路径的安全上限（字节，macOS sun_path 为 104）。 */
export const SOCKET_PATH_MAX_BYTES = 100

/** 环境变量：覆盖私有 HOME 路径（供测试使用）。 */
const HOME_OVERRIDE_ENV = 'FEISHU_BOT_LARK_HOME'

/** 写入私有 lark-cli 配置的 profile 名。 */
const PROFILE_NAME = 'feishu-bot-manager'

/** 飞书应用品牌（飞书国内版）。 */
const BRAND = 'feishu'

const APP_ID_PATTERN = /^\S{1,128}$/
const APP_SECRET_PATTERN = /^\S{1,512}$/

function asText(value) {
  return typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value)
}

function chmodQuiet(target, mode) {
  try {
    fs.chmodSync(target, mode)
  } catch {
    // chmod 失败（例如某些文件系统不支持）不影响凭据读取。
  }
}

/** 校验并归一化 App ID，空串表示未配置。 */
export function normalizeAppId(value) {
  const text = asText(value).trim()
  if (text === '') return ''
  if (!APP_ID_PATTERN.test(text)) throw new Error('App ID 格式不正确：不能包含空白字符，长度不超过 128')
  return text
}

/** 校验并归一化 App Secret，空串表示未填写。 */
export function normalizeAppSecret(value) {
  const text = asText(value).trim()
  if (text === '') return ''
  if (!APP_SECRET_PATTERN.test(text)) throw new Error('App Secret 格式不正确：不能包含空白字符，长度不超过 512')
  return text
}

/**
 * 根据提交内容计算凭据保存结果（纯函数，不写任何存储）。
 *
 * 语义：
 * - 显式输入非空 App Secret → 覆盖（并与 App ID 绑定）；
 * - App ID 留空（或 clearSecret: true）→ 清除整套凭据，回退 lark-cli 默认配置；
 * - App ID 未变且未输入 App Secret → 沿用已保存的 Secret；
 * - 更改了 App ID 但未输入新 Secret、或首次配置 App ID 却没有 Secret → 拒绝并提示。
 *
 * @param {{ appId?: string } | undefined} existingConfig 当前插件配置（含 appId）
 * @param {{ appId?: string, appSecret?: string } | undefined} existingSecrets 已保存的凭据记录
 * @param {object} body 提交内容：{ appId, appSecret?, clearSecret? }
 * @returns {{ appId: string, secret: string, credentialChanged: boolean }}
 */
export function resolveCredentialsInput(existingConfig, existingSecrets, body) {
  const source = body && typeof body === 'object' ? body : {}
  const previousAppId = normalizeAppId(existingConfig?.appId)
  const storedAppId = asText(existingSecrets?.appId).trim()
  const storedSecret = asText(existingSecrets?.appSecret)

  let appId = normalizeAppId(source.appId === undefined ? previousAppId : source.appId)
  const inputSecret = normalizeAppSecret(source.appSecret === undefined ? '' : source.appSecret)
  const clearRequested = source.clearSecret === true

  if (clearRequested) {
    if (inputSecret !== '') throw new Error('clearSecret 与 appSecret 不能同时使用')
    appId = ''
  }
  if (appId === '') {
    if (inputSecret !== '') throw new Error('填写 App Secret 前请先填写 App ID')
    return { appId: '', secret: '', credentialChanged: storedAppId !== '' || storedSecret !== '' }
  }
  if (inputSecret !== '') {
    return {
      appId,
      secret: inputSecret,
      credentialChanged: storedAppId !== appId || storedSecret !== inputSecret,
    }
  }
  if (storedSecret !== '' && storedAppId === appId) {
    return { appId, secret: storedSecret, credentialChanged: false }
  }
  if (storedSecret !== '' && storedAppId !== appId) {
    throw new Error('App ID 已变更，请同时填写对应的 App Secret')
  }
  throw new Error('填写 App ID 时必须同时填写 App Secret')
}

/**
 * 计算插件私有 lark-cli HOME 路径：
 * 优先 override 参数，其次环境变量 FEISHU_BOT_LARK_HOME，其次 baseDir 下的 .lark-cli-home（测试用），
 * 默认是 ~/.dsh/feishu-bot-lark（短路径，避免 Unix Socket 路径超限）。
 */
export function privateLarkHomePath({ baseDir, override } = {}) {
  const explicit = asText(override).trim() || asText(process.env[HOME_OVERRIDE_ENV]).trim()
  if (explicit !== '') return path.resolve(explicit)
  const base = asText(baseDir).trim()
  if (base !== '') return path.join(path.resolve(base), '.lark-cli-home')
  return path.join(os.homedir(), '.dsh', PRIVATE_HOME_DIRNAME)
}

/** lark-cli 事件总线 Unix Socket 路径。 */
export function privateLarkSocketPath(home, appId) {
  return path.join(home, '.lark-cli', 'events', appId, 'bus.sock')
}

/** 检查 Socket 路径长度是否可能超出系统上限；没有问题返回空串。 */
export function socketPathProblem(home, appId) {
  const socket = privateLarkSocketPath(home, appId)
  const bytes = Buffer.byteLength(socket, 'utf8')
  if (bytes <= SOCKET_PATH_MAX_BYTES) return ''
  return `私有 lark-cli HOME 路径过长：事件总线 Socket 路径需不超过 ${SOCKET_PATH_MAX_BYTES} 字节（当前 ${bytes} 字节：${socket}）。请将环境变量 FEISHU_BOT_LARK_HOME 设为更短的目录（例如 /tmp/feishu-bot-lark）后重试。`
}

/**
 * 校验 Bot 的 lark-cli profile 名：botId 只允许字母、数字与连字符（满足 lark-cli profile 命名）。
 */
export function profileNameForBot(botId) {
  const text = asText(botId).trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-')
  if (text === '' || /^-|-$/.test(text)) throw new Error(`Bot ID 无法派生 lark-cli profile 名：${asText(botId)}`)
  return `fbm-${text}`
}

/**
 * 把多个 Bot 的 App ID / App Secret 写入共享私有 HOME 下的 lark-cli 配置文件
 * （apps 数组，每 Bot 一项，profile 名用 profileNameForBot(botId) 派生）。
 * 配置文件权限 0600、目录权限 0700；内容未变化时不重写。
 * @param {{ baseDir?, override?, apps: Array<{ name: string, appId: string, appSecret: string }> }} params
 * @returns {string} 私有 HOME 路径（可直接作为子进程的 HOME）
 */
export function preparePrivateLarkHome({ baseDir, override, apps } = {}) {
  const list = Array.isArray(apps) ? apps : []
  if (list.length === 0) throw new Error('至少需要一个 Bot 的 App ID 与 App Secret')
  const entries = list.map((item) => ({
    name: profileNameForBot(item.name ?? item.botId),
    appId: normalizeAppId(item.appId),
    appSecret: normalizeAppSecret(item.appSecret),
    brand: BRAND,
    users: [],
  }))
  if (entries.some((entry) => entry.appId === '' || entry.appSecret === '')) {
    throw new Error('每个 Bot 的 App ID 与 App Secret 均不能为空')
  }
  const home = privateLarkHomePath({ baseDir, override })
  for (const entry of entries) {
    const socketProblem = socketPathProblem(home, entry.appId)
    if (socketProblem !== '') throw new Error(socketProblem)
  }
  const dir = path.join(home, '.lark-cli')
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodQuiet(home, 0o700)
  chmodQuiet(dir, 0o700)
  const file = path.join(dir, 'config.json')
  const content = `${JSON.stringify({ apps: entries }, null, 2)}\n`
  let existing = ''
  try {
    existing = fs.readFileSync(file, 'utf8')
  } catch {
    // 文件不存在或不可读时重写。
  }
  if (existing === content) {
    chmodQuiet(file, 0o600)
    return home
  }
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 })
  chmodQuiet(tmp, 0o600)
  try {
    fs.renameSync(tmp, file)
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true })
    } catch {
      // 清理临时文件失败忽略。
    }
    throw error
  }
  return home
}

/**
 * 删除插件写入的私有 lark-cli 配置（回退默认配置时调用）。
 * 默认的私有 HOME 目录完全属于插件，整体清理；外部覆盖目录只删除配置文件。
 */
export function removePrivateLarkHome({ baseDir, override } = {}) {
  let home
  try {
    home = privateLarkHomePath({ baseDir, override })
  } catch {
    return
  }
  const explicit = asText(override).trim() || asText(process.env[HOME_OVERRIDE_ENV]).trim()
  try {
    if (explicit === '') {
      fs.rmSync(home, { recursive: true, force: true })
    } else {
      fs.rmSync(path.join(home, '.lark-cli', 'config.json'), { force: true })
    }
  } catch (error) {
    console.warn('[feishu-bot] 清理私有 lark-cli 配置失败（忽略）:', error instanceof Error ? error.message : String(error))
  }
}

/** 根据私有 HOME 构造 lark-cli 子进程环境；home 为空时保持原环境不变（默认配置）。 */
export function larkEnvWithHome(home, baseEnv = process.env) {
  const env = { ...baseEnv }
  if (typeof home === 'string' && home !== '') {
    env.HOME = home
    // Windows 上 os.UserHomeDir 读取 USERPROFILE，同步设置保证跨平台隔离。
    env.USERPROFILE = home
  }
  return env
}
