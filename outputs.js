/**
 * 飞书 Bot 多模态输出辅助模块。
 *
 * 供 index.js（配置归一化）与 runtime.js（输出检测与发送）共同使用：
 * - 输出配置归一化：启用开关、文件扩展名白名单、每轮文件上限、TTS 参数；
 * - 从会话事件中提取 `deliverables/presented` 交付文件，从回复 Markdown 中提取本地图片链接；
 * - 按扩展名把输出文件分类为飞书的图片 / 视频 / 语音 / 文件消息；
 * - TTS 文本清洗、MiniMax T2A v2 语音合成（返回 MP3）；
 * - 有 ffmpeg 且带 libopus 时把音频转换为飞书原生语音消息要求的 Ogg Opus，
 *   不可用时返回 null，由调用方回退为 MP3 文件消息；
 * - 有 ffmpeg 时为视频提取首帧封面，缺少工具或失败时由调用方回退为文件消息。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/** 默认允许发送的文件类型（小写扩展名，不含点）。 */
export const DEFAULT_OUTPUT_FILE_TYPES = [
  'png', 'jpg', 'jpeg', 'gif', 'webp',
  'mp4', 'mov', 'm4v', 'webm',
  'html', 'htm', 'md', 'markdown', 'csv',
]

/** 默认 TTS 参数。voiceId 为新 Bot 的默认音色（用户偏好：Robot Armor）。 */
export const DEFAULT_TTS_VOICE = 'Robot_Armor'
export const DEFAULT_TTS_MODEL = 'speech-2.8-turbo'
export const DEFAULT_TTS_API_KEY_REF = 'MINIMAX_API_KEY'
export const DEFAULT_TTS_MAX_CHARS = 1000

/** 每轮最多发送的输出文件数。 */
export const DEFAULT_OUTPUT_MAX_FILES = 8

/** 飞书消息资源大小上限（字节）。 */
export const OUTPUT_MEDIA_LIMITS = {
  image: 10 * 1024 * 1024,
  voice: 30 * 1024 * 1024,
  video: 30 * 1024 * 1024,
  file: 30 * 1024 * 1024,
}

/** 媒体类型中文名，用于日志与飞书提示。 */
export const OUTPUT_KIND_LABELS = {
  image: '图片',
  voice: '语音',
  video: '视频',
  file: '文件',
}

/** 把字节数格式化为可读文本。 */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return String(bytes)
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** 按 UTF-8 字节数截断文本，不会切坏多字节字符。 */
export function truncateUtf8(text, maxBytes) {
  const value = String(text ?? '')
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value
  let result = ''
  let bytes = 0
  for (const char of value) {
    const size = Buffer.byteLength(char, 'utf8')
    if (bytes + size > maxBytes) break
    result += char
    bytes += size
  }
  return result
}

/** 归一化扩展名列表：小写、去掉前导点、去重、拒绝非法字符。 */
function normalizeExtensionList(value, fallback) {
  if (!Array.isArray(value)) return fallback
  const seen = new Set()
  const list = []
  for (const item of value) {
    const ext = String(item ?? '').trim().toLowerCase().replace(/^\.+/, '')
    if (ext === '' || !/^[a-z0-9][a-z0-9+.-]*$/.test(ext) || seen.has(ext)) continue
    seen.add(ext)
    list.push(ext)
  }
  return list
}

/** 读取 output 根级字符串部署字段：界面未提交时沿用旧值，空则回退空串。 */
function pickTextRoot(source, prev, key) {
  if (Object.hasOwn(source, key) && typeof source[key] === 'string' && source[key].trim() !== '') return source[key].trim()
  if (Object.hasOwn(prev, key) && typeof prev[key] === 'string' && prev[key].trim() !== '') return prev[key].trim()
  return ''
}

/**
 * 归一化 output 配置。
 *
 * 语义：
 * - `enabled` 缺省为 true（旧配置升级后即具备文件输出能力）；
 * - `fileTypes` 缺省为默认清单；显式传入空数组表示不发送任何文件；
 * - `tts.enabled` 缺省为 false（避免未确认时产生语音合成费用）；
 * - 未在管理界面暴露的 TTS 字段（model / apiKeyRef / baseUrl / maxChars）优先保留已有值。
 *
 * @param {unknown} input - 来自管理接口或配置文件的 output 字段。
 * @param {unknown} [existing] - 已有 output 配置，用于保留隐藏字段。
 * @returns {{ enabled: boolean, fileTypes: string[], maxFiles: number, ffmpegPath: string, tts: { enabled: boolean, voiceId: string, model: string, apiKeyRef: string, baseUrl: string, maxChars: number } }}
 */
export function normalizeOutputConfig(input, existing) {
  const source = input !== null && typeof input === 'object' && !Array.isArray(input) ? input : {}
  const prev = existing !== null && typeof existing === 'object' && !Array.isArray(existing) ? existing : {}
  const ttsSource = source.tts !== null && typeof source.tts === 'object' && !Array.isArray(source.tts) ? source.tts : {}
  const ttsPrev = prev.tts !== null && typeof prev.tts === 'object' && !Array.isArray(prev.tts) ? prev.tts : {}

  const enabled = typeof source.enabled === 'boolean'
    ? source.enabled
    : (typeof prev.enabled === 'boolean' ? prev.enabled : true)

  const fileTypes = Array.isArray(source.fileTypes)
    ? normalizeExtensionList(source.fileTypes, [])
    : (Array.isArray(prev.fileTypes)
      ? normalizeExtensionList(prev.fileTypes, [...DEFAULT_OUTPUT_FILE_TYPES])
      : [...DEFAULT_OUTPUT_FILE_TYPES])

  const maxFiles = Number.isSafeInteger(source.maxFiles) && source.maxFiles > 0
    ? Math.min(source.maxFiles, 50)
    : (Number.isSafeInteger(prev.maxFiles) && prev.maxFiles > 0
      ? Math.min(prev.maxFiles, 50)
      : DEFAULT_OUTPUT_MAX_FILES)

  const ttsEnabled = typeof ttsSource.enabled === 'boolean'
    ? ttsSource.enabled
    : (typeof ttsPrev.enabled === 'boolean' ? ttsPrev.enabled : false)

  /** 读取字符串字段：界面未提交的字段沿用旧值，旧值为空时回退默认值。 */
  const pickText = (key, fallback) => {
    if (Object.hasOwn(ttsSource, key) && typeof ttsSource[key] === 'string') {
      const value = ttsSource[key].trim()
      if (value !== '') return value
    }
    if (Object.hasOwn(ttsPrev, key) && typeof ttsPrev[key] === 'string' && ttsPrev[key].trim() !== '') {
      return ttsPrev[key].trim()
    }
    return fallback
  }

  const maxChars = Number.isSafeInteger(ttsSource.maxChars) && ttsSource.maxChars > 0
    ? Math.min(Math.max(ttsSource.maxChars, 50), 5000)
    : (Number.isSafeInteger(ttsPrev.maxChars) && ttsPrev.maxChars > 0
      ? Math.min(Math.max(ttsPrev.maxChars, 50), 5000)
      : DEFAULT_TTS_MAX_CHARS)

  return {
    enabled,
    fileTypes,
    maxFiles,
    ffmpegPath: pickTextRoot(source, prev, 'ffmpegPath'),
    tts: {
      enabled: ttsEnabled,
      voiceId: pickText('voiceId', DEFAULT_TTS_VOICE),
      model: pickText('model', DEFAULT_TTS_MODEL),
      apiKeyRef: pickText('apiKeyRef', DEFAULT_TTS_API_KEY_REF),
      baseUrl: pickText('baseUrl', ''),
      maxChars,
    },
  }
}

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'tiff', 'tif'])
const VIDEO_EXTENSIONS = new Set(['mp4', 'mov', 'm4v', 'webm'])
const VOICE_EXTENSIONS = new Set(['opus', 'ogg'])

/**
 * 把输出文件按扩展名分类为飞书可发送的媒体类型。
 *
 * 不在 fileTypes 白名单中的文件返回 null（不发送）。
 * 分类规则：常见图片扩展名 → 图片消息；视频扩展名 → 视频消息（无封面时调用方回退为文件）；
 * opus / ogg → 语音消息；其余 → 文件消息。
 *
 * @param {string} filePath - 文件路径。
 * @param {string[]} fileTypes - 允许的扩展名列表。
 * @returns {{ kind: 'image'|'voice'|'video'|'file', ext: string } | null}
 */
export function classifyOutputFile(filePath, fileTypes) {
  const name = path.basename(String(filePath ?? '')).toLowerCase()
  if (name === '' || !Array.isArray(fileTypes)) return null
  // 按最长后缀匹配，允许 tar.gz 这类多段扩展名。
  let matched = null
  for (const item of fileTypes) {
    const ext = String(item ?? '').toLowerCase()
    if (ext === '' || !name.endsWith(`.${ext}`)) continue
    if (matched === null || ext.length > matched.length) matched = ext
  }
  if (matched === null) return null
  if (IMAGE_EXTENSIONS.has(matched)) return { kind: 'image', ext: matched }
  if (VIDEO_EXTENSIONS.has(matched)) return { kind: 'video', ext: matched }
  if (VOICE_EXTENSIONS.has(matched)) return { kind: 'voice', ext: matched }
  return { kind: 'file', ext: matched }
}

/**
 * 从会话事件页中提取本轮新增的交付文件（`deliverables/presented`）。
 * 会话事件按时间顺序传入；只取 seq 大于 afterSeq 的事件；同路径去重并保留最后一条非空说明。
 *
 * @param {ReadonlyArray<{ event?: any } | any>} records - sessionController.events 返回的记录。
 * @param {number} [afterSeq] - 本轮开始前的会话游标（含）。
 * @returns {{ path: string, description: string }[]}
 */
export function collectPresentedFiles(records, afterSeq = -1) {
  const list = []
  const indexByPath = new Map()
  for (const record of Array.isArray(records) ? records : []) {
    const event = record !== null && typeof record === 'object' && record.event !== undefined ? record.event : record
    if (event === null || typeof event !== 'object' || event.type !== 'deliverables/presented') continue
    if (typeof event.seq === 'number' && event.seq <= afterSeq) continue
    const files = Array.isArray(event.data?.files) ? event.data.files : []
    for (const file of files) {
      const filePath = typeof file?.path === 'string' ? file.path.trim() : ''
      if (filePath === '') continue
      const description = typeof file?.description === 'string' ? file.description : ''
      if (indexByPath.has(filePath)) {
        if (description !== '') list[indexByPath.get(filePath)].description = description
        continue
      }
      indexByPath.set(filePath, list.length)
      list.push({ path: filePath, description })
    }
  }
  return list
}

/** 回复 Markdown 中的图片语法（支持尖括号包裹的路径与可选标题）。 */
const MARKDOWN_IMAGE_PATTERN = /!\[[^\]]*\]\(\s*(<[^>]*>|[^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g

/**
 * 从助手回复 Markdown 的图片语法中提取本地文件路径（跳过 HTTP(S)、data 等远程链接）。
 * 只识别 `![描述](路径)`：普通 Markdown 链接可能只是引用已有文件，完整交付文件应通过 `present` 声明。
 * 返回的路径可能为相对路径，由调用方按会话工作目录解析。
 *
 * @param {string} text - 助手回复文本。
 * @returns {string[]}
 */
export function extractMarkdownImagePaths(text) {
  // 先去掉围栏代码块、行内代码与缩进代码块：示例代码里的图片语法不是回复中展示的图片。
  const value = String(text ?? '')
    .replace(/(?:^|\n)[ \t]*```[^\n]*\n[\s\S]*?(?:\n[ \t]*```[^\n]*(?=\n|$)|$)/g, '')
    .replace(/`+[^`\n]*`+/g, '')
    .replace(/^(?: {4}|\t).*$/gm, '')
  const paths = []
  MARKDOWN_IMAGE_PATTERN.lastIndex = 0
  let match
  while ((match = MARKDOWN_IMAGE_PATTERN.exec(value)) !== null) {
    let destination = match[1].trim()
    if (destination.startsWith('<') && destination.endsWith('>')) destination = destination.slice(1, -1).trim()
    if (destination === '' || destination.startsWith('#')) continue
    if (/^[a-z][a-z0-9+.-]*:/i.test(destination)) {
      if (!destination.toLowerCase().startsWith('file://')) continue
      destination = destination.slice('file://'.length)
    }
    if (destination === '') continue
    try {
      destination = decodeURIComponent(destination)
    } catch {
      // 保留原样
    }
    if (destination !== '') paths.push(destination)
  }
  return paths
}

/**
 * 去掉 Markdown 标记，得到适合朗读的纯文本。
 * 规则与 minimax-tts-playback 的文本清洗保持一致：代码块、表格、图片整体跳过，
 * 链接保留文字，标题 / 引用 / 列表前缀与强调符号去掉。
 *
 * @param {string} raw - 原始助手回复。
 * @returns {string}
 */
export function preprocessMarkdown(raw) {
  let text = String(raw ?? '')
  text = text.replace(/(?:^|\n)[ \t]*```[^\n]*\n[\s\S]*?(?:\n[ \t]*```[^\n]*(?=\n|$)|$)/g, '')
  text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, '')
  text = text.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
  text = text.replace(/^[ \t]*\|.*$/gm, '')
  text = text.replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
  text = text.replace(/^[ \t]*>[ \t]?/gm, '')
  text = text.replace(/^[ \t]*[-*+][ \t]+/gm, '')
  text = text.replace(/^[ \t]*\d+[.)][ \t]+/gm, '')
  text = text.replace(/\*\*|__/g, '')
  text = text.replace(/\*/g, '')
  text = text.replace(/_/g, '')
  text = text.replace(/`/g, '')
  text = text.replace(/\n{3,}/g, '\n\n')
  return text.trim()
}

/**
 * 在句末边界截断文本，并在发生截断时附加固定提示。
 *
 * @param {string} text - 已清洗的文本。
 * @param {number} maxChars - 保留的最大字符数。
 * @param {string} [suffix] - 截断后追加的提示。
 * @returns {string}
 */
export function truncateAtSentence(text, maxChars, suffix = '后续内容已省略。') {
  const value = String(text ?? '')
  if (value.length <= maxChars) return value
  const window = value.slice(0, maxChars)
  const boundary = Math.max(
    window.lastIndexOf('。'),
    window.lastIndexOf('！'),
    window.lastIndexOf('？'),
    window.lastIndexOf('.'),
    window.lastIndexOf('!'),
    window.lastIndexOf('?'),
    window.lastIndexOf('\n'),
  )
  const head = boundary >= 0 ? window.slice(0, boundary + 1) : window
  return head + suffix
}

/**
 * 调用 MiniMax T2A v2 同步接口，返回 MP3 音频字节。
 * 使用 hex 输出格式直接拿到音频数据（不依赖 CDN 直链）。
 *
 * @param {{ text: string, voiceId: string, model: string, baseUrl: string, apiKey: string, timeoutMs?: number }} params
 * @returns {Promise<{ buffer: Buffer, format: 'mp3' }>}
 */
export async function synthesizeMiniMaxSpeech({ text, voiceId, model, baseUrl, apiKey, timeoutMs = 60000, signal }) {
  const value = String(text ?? '').trim()
  if (value === '') throw new Error('TTS 文本为空')
  const origin = String(baseUrl || 'https://api.minimaxi.com').replace(/\/+$/, '')
  let response
  try {
    response = await fetch(`${origin}/v1/t2a_v2`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model,
        text: value,
        stream: false,
        voice_setting: { voice_id: voiceId, speed: 1, vol: 1, pitch: 0 },
        audio_setting: { format: 'mp3', sample_rate: 32000, bitrate: 128000, channel: 1 },
        output_format: 'hex',
        language_boost: 'auto',
      }),
      signal: signal === undefined ? AbortSignal.timeout(timeoutMs) : AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    })
  } catch (error) {
    throw new Error(`语音合成请求失败：${error?.name ?? 'Error'}`)
  }
  if (!response.ok) throw new Error(`语音合成请求失败：HTTP ${response.status}`)
  let payload
  try {
    payload = await response.json()
  } catch {
    throw new Error('语音合成返回的不是 JSON')
  }
  const statusCode = payload?.base_resp?.status_code
  if (statusCode !== undefined && statusCode !== 0) {
    const message = String(payload?.base_resp?.status_msg ?? '').slice(0, 120)
    throw new Error(`语音合成服务返回错误（${statusCode}${message === '' ? '' : `：${message}`}）`)
  }
  const hex = payload?.data?.audio
  if (typeof hex !== 'string' || hex === '') throw new Error('语音合成响应缺少音频数据')
  const buffer = Buffer.from(hex, 'hex')
  if (buffer.length === 0) throw new Error('语音合成音频数据为空')
  return { buffer, format: 'mp3' }
}

/** ffmpeg 可执行文件候选：配置的路径优先，其次 PATH 与常见 Homebrew 路径。 */
function ffmpegCandidates(configured) {
  const list = []
  const push = (value) => {
    const trimmed = typeof value === 'string' ? value.trim() : ''
    if (trimmed !== '' && !list.includes(trimmed)) list.push(trimmed)
  }
  push(configured)
  push('ffmpeg')
  push('/opt/homebrew/bin/ffmpeg')
  push('/usr/local/bin/ffmpeg')
  return list
}

/** 各 ffmpeg 路径的可用性缓存：'opus' 带 libopus 编码器，'exists' 仅存在。 */
const ffmpegProbeCache = new Map()

async function probeFfmpeg(binary, mode) {
  const key = `${mode}:${binary}`
  if (ffmpegProbeCache.has(key)) return ffmpegProbeCache.get(key)
  let result = false
  try {
    const args = mode === 'opus' ? ['-hide_banner', '-encoders'] : ['-hide_banner', '-version']
    const { stdout, stderr } = await execFileAsync(binary, args, { timeout: 8000, maxBuffer: 4 * 1024 * 1024 })
    result = mode === 'opus' ? `${stdout}\n${stderr}`.includes('libopus') : true
  } catch {
    result = false
  }
  ffmpegProbeCache.set(key, result)
  return result
}

/** 返回带 libopus 编码器的 ffmpeg 路径，没有则 null。 */
async function findOpusFfmpeg(configured) {
  for (const binary of ffmpegCandidates(configured)) {
    if (await probeFfmpeg(binary, 'opus')) return binary
  }
  return null
}

/** 返回任意可用的 ffmpeg 路径（用于解码与截取视频封面），没有则 null。 */
async function findAnyFfmpeg(configured) {
  for (const binary of ffmpegCandidates(configured)) {
    if (await probeFfmpeg(binary, 'exists')) return binary
  }
  return null
}

/**
 * 尝试把音频转换为 Ogg Opus（飞书原生语音消息格式）。
 * 没有 ffmpeg、没有 libopus 编码器或转换失败时返回 null，由调用方回退为文件消息。
 *
 * @param {Buffer} buffer - 输入音频字节。
 * @param {{ inputExtension?: string, timeoutMs?: number, ffmpegPath?: string, signal?: AbortSignal }} [options]
 * @returns {Promise<Buffer | null>}
 */
export async function convertAudioToOpus(buffer, { inputExtension = 'mp3', timeoutMs = 30000, ffmpegPath, signal } = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return null
  if (signal?.aborted) return null
  const ffmpeg = await findOpusFfmpeg(ffmpegPath)
  if (ffmpeg === null) return null
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'feishu-bot-tts-'))
  try {
    const ext = /^[a-z0-9]+$/i.test(inputExtension) ? inputExtension : 'mp3'
    const input = path.join(dir, `input.${ext}`)
    const output = path.join(dir, 'output.ogg')
    await fs.promises.writeFile(input, buffer)
    await execFileAsync(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', input,
      '-vn', '-c:a', 'libopus', '-b:a', '48k', '-ar', '48000', '-ac', '1',
      '-f', 'ogg', output,
    ], { timeout: timeoutMs, ...(signal === undefined ? {} : { signal }) })
    const opus = await fs.promises.readFile(output)
    return opus.length > 4 && opus.subarray(0, 4).toString('ascii') === 'OggS' ? opus : null
  } catch {
    return null
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * 尝试从视频中截取第一帧作为封面图（用于飞书视频消息）。
 * 没有 ffmpeg 或截取失败时返回 null，由调用方回退为文件消息。
 *
 * @param {Buffer} buffer - 视频文件字节。
 * @param {{ inputExtension?: string, timeoutMs?: number, ffmpegPath?: string, signal?: AbortSignal }} [options]
 * @returns {Promise<Buffer | null>}
 */
export async function extractVideoCover(buffer, { inputExtension = 'mp4', timeoutMs = 30000, ffmpegPath, signal } = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return null
  if (signal?.aborted) return null
  const ffmpeg = await findAnyFfmpeg(ffmpegPath)
  if (ffmpeg === null) return null
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'feishu-bot-video-'))
  try {
    const ext = /^[a-z0-9]+$/i.test(inputExtension) ? inputExtension : 'mp4'
    const input = path.join(dir, `input.${ext}`)
    const output = path.join(dir, 'cover.jpg')
    await fs.promises.writeFile(input, buffer)
    await execFileAsync(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-ss', '0', '-i', input,
      '-frames:v', '1',
      '-vf', 'scale=640:-2:force_original_aspect_ratio=decrease',
      '-q:v', '4', '-f', 'image2', '-c:v', 'mjpeg', output,
    ], { timeout: timeoutMs, ...(signal === undefined ? {} : { signal }) })
    const cover = await fs.promises.readFile(output)
    return cover.length > 0 ? cover : null
  } catch {
    return null
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}
