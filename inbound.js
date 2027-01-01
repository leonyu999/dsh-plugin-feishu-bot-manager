/**
 * 飞书 Bot 入站消息辅助模块。
 *
 * 职责（纯函数 / 独立网络调用，便于单元测试）：
 * - 解析飞书原始消息 body.content（image / file / audio / media / post 等）为统一条目；
 * - 图片魔数识别与扩展名映射、文件名清洗；
 * - 语音消息调用 MiniMax 语音转文字（asr-1.0），供运行时把语音转为文本投递给 DSH。
 *
 * 消息内容结构参考飞书官方文档《接收消息内容结构》：
 * https://open.feishu.cn/document/server-docs/im-v1/message-content-description/message_content
 */

/** 图片媒体类型对应的默认扩展名。 */
export const IMAGE_EXTENSIONS = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

/** 单个文件名的最大字符数（超出时保留扩展名截断主体）。 */
const MAX_FILENAME_CHARS = 120
/** MiniMax 语音转文字默认模型。 */
export const DEFAULT_ASR_MODEL = 'asr-1.0'
/** MiniMax 语音转文字默认地址（与 TTS 默认地址一致）。 */
export const DEFAULT_ASR_BASE_URL = 'https://api.minimaxi.com'

function asText(value) {
  return typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value)
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

/** 安全解析 JSON 字符串；失败返回 null。 */
function parseJsonObject(raw) {
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) return raw
  if (typeof raw !== 'string' || raw.trim() === '') return null
  try {
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * 按文件头魔数识别图片格式（仅支持 DSH 接受的四类光栅图片）。
 * @param {Buffer | Uint8Array} buffer
 * @returns {'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' | null}
 */
export function detectImageMediaType(buffer) {
  if (!buffer || typeof buffer.length !== 'number' || buffer.length < 12) return null
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer)
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png'
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  // GIF: GIF87a / GIF89a
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38
    && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return 'image/gif'
  // WebP: RIFF....WEBP
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp'
  return null
}

/** 图片媒体类型对应的扩展名；未知类型返回 'bin'。 */
export function imageExtension(mediaType) {
  return IMAGE_EXTENSIONS[mediaType] ?? 'bin'
}

/**
 * 清洗附件文件名：去掉路径部分与控制字符，空名回退为 fallback，超长时保留扩展名截断。
 * 仅用于展示名与临时文件保存路径，不用于任何 shell 拼接。
 * @param {unknown} name
 * @param {string} [fallback]
 */
export function sanitizeInboundFilename(name, fallback = 'file.bin') {
  const raw = asText(name)
  const lastSegment = raw.replace(/\\/g, '/').split('/').pop() ?? ''
  let cleaned = lastSegment.replace(/[\u0000-\u001f\u007f]/g, '').trim()
  if (cleaned === '' || cleaned === '.' || cleaned === '..') cleaned = fallback
  if (cleaned.length > MAX_FILENAME_CHARS) {
    const dot = cleaned.lastIndexOf('.')
    const ext = dot > 0 && cleaned.length - dot <= 16 ? cleaned.slice(dot) : ''
    const stem = ext === '' ? cleaned : cleaned.slice(0, dot)
    cleaned = `${stem.slice(0, Math.max(1, MAX_FILENAME_CHARS - ext.length))}${ext}`
  }
  return cleaned
}

/**
 * 解析飞书原始消息内容为统一条目列表。
 *
 * 返回 { items, preview, unsupported? }：
 * - text：{ type:'text', text }
 * - image：{ type:'image', key }
 * - file：{ type:'file', key, name, kind: 'file' | 'media' }
 * - audio：{ type:'audio', key, durationMs }
 * - 其余无法投递的类型（sticker、folder、share_chat 等）返回 unsupported=messageType。
 *
 * @param {string} messageType 飞书消息类型（image / file / audio / media / post 等）
 * @param {string} rawContent 消息原始 body.content（JSON 字符串）
 */
export function parseInboundMessage(messageType, rawContent) {
  const type = asText(messageType)
  const payload = parseJsonObject(rawContent)
  const unsupported = () => ({ items: [], preview: '', unsupported: type })

  if (type === 'image') {
    const key = asText(payload?.image_key).trim()
    if (key === '') return unsupported()
    return { items: [{ type: 'image', key, name: 'image' }], preview: '[图片]' }
  }
  if (type === 'file') {
    const key = asText(payload?.file_key).trim()
    if (key === '') return unsupported()
    const name = asText(payload?.file_name).trim() || '文件'
    return { items: [{ type: 'file', key, name, kind: 'file' }], preview: name }
  }
  if (type === 'audio') {
    const key = asText(payload?.file_key).trim()
    if (key === '') return unsupported()
    const duration = Number(payload?.duration)
    return {
      items: [{ type: 'audio', key, durationMs: Number.isFinite(duration) && duration > 0 ? duration : 0 }],
      preview: '[语音消息]',
    }
  }
  if (type === 'media') {
    const key = asText(payload?.file_key).trim()
    if (key === '') return unsupported()
    const name = asText(payload?.file_name).trim() || '视频'
    return { items: [{ type: 'file', key, name, kind: 'media' }], preview: `[视频] ${name}` }
  }
  if (type === 'post') return parsePostMessage(payload)
  // 表情包无法通过 API 下载；文件夹与名片类消息不投递为附件，直接提示不支持。
  return unsupported()
}

/** 解析富文本 post 消息（兼容 content / content_v2 与多语言包裹结构）。 */
function parsePostMessage(payload) {
  let body = payload
  if (body !== null && typeof body === 'object' && !Array.isArray(body?.content) && !Array.isArray(body?.content_v2)) {
    for (const key of ['zh_cn', 'en_us', 'ja_jp']) {
      if (body[key] !== null && typeof body[key] === 'object') {
        body = body[key]
        break
      }
    }
  }
  const title = asText(body?.title).trim()
  const paragraphs = Array.isArray(body?.content)
    ? body.content
    : (Array.isArray(body?.content_v2) ? body.content_v2 : null)
  if (paragraphs === null) return { items: [], preview: '', unsupported: 'post' }

  const items = []
  let buffer = title === '' ? '' : `${title}\n`
  let mediaIndex = 0
  const flush = () => {
    const text = buffer.trim()
    if (text !== '') items.push({ type: 'text', text })
    buffer = ''
  }
  const pushText = (value) => {
    const text = asText(value)
    if (text !== '') buffer += text
  }

  for (const paragraph of paragraphs) {
    if (!Array.isArray(paragraph)) continue
    for (const element of paragraph) {
      if (element === null || typeof element !== 'object') continue
      const tag = asText(element.tag)
      if (tag === 'text' || tag === 'md') {
        pushText(element.text)
      } else if (tag === 'a') {
        const href = asText(element.href).trim()
        pushText(href === '' ? element.text : `${asText(element.text)}（${href}）`)
      } else if (tag === 'at') {
        const name = asText(element.user_name).trim() || asText(element.user_id).trim()
        if (name !== '') pushText(`@${name}`)
      } else if (tag === 'code_block') {
        const language = asText(element.language).trim()
        pushText(`\n\`\`\`${language}\n${asText(element.text)}\n\`\`\`\n`)
      } else if (tag === 'emotion') {
        pushText('[表情]')
      } else if (tag === 'hr') {
        pushText('\n———\n')
      } else if (tag === 'img') {
        const key = asText(element.image_key).trim()
        if (key !== '') {
          flush()
          items.push({ type: 'image', key, name: 'image' })
        }
      } else if (tag === 'media') {
        const key = asText(element.file_key).trim()
        if (key !== '') {
          mediaIndex += 1
          flush()
          items.push({ type: 'file', key, name: `media-${mediaIndex}`, kind: 'media' })
        }
      }
    }
    buffer += '\n'
  }
  flush()
  const firstText = items.find((item) => item.type === 'text')
  const preview = contentPreview(title || firstText?.text || '[富文本消息]')
  return { items, preview }
}

/** 富文本预览（标题/首段文本）：压缩空白并截断 60 字。 */
function contentPreview(text) {
  return asText(text).replace(/\s+/g, ' ').trim().slice(0, 60)
}

/**
 * 调用 MiniMax 语音转文字接口把音频转成文本。
 *
 * MiniMax 文档：POST {origin}/v1/speech_to_text（multipart/form-data，model=asr-1.0）。
 * 支持 ogg / opus / mp3 / wav 等容器格式，时长上限 500 秒、大小上限 50MB。
 *
 * @param {{ buffer: Buffer, filename?: string, baseUrl?: string, apiKey: string, model?: string, timeoutMs?: number, signal?: AbortSignal }} params
 * @returns {Promise<{ text: string, duration?: number }>}
 */
export async function transcribeWithMiniMax({
  buffer,
  filename = 'voice.ogg',
  baseUrl = '',
  apiKey,
  model = DEFAULT_ASR_MODEL,
  timeoutMs = 60_000,
  signal,
}) {
  if (typeof apiKey !== 'string' || apiKey === '') throw new Error('未配置语音转写凭据')
  if (!buffer || typeof buffer.length !== 'number' || buffer.length === 0) throw new Error('语音文件为空')
  const origin = String(baseUrl || DEFAULT_ASR_BASE_URL).replace(/\/+$/, '')
  const name = sanitizeInboundFilename(filename, 'voice.ogg')
  const form = new FormData()
  form.append('model', model)
  form.append('response_format', 'json')
  form.append('file', new Blob([buffer], { type: 'audio/ogg' }), name)
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  let response
  try {
    response = await fetch(`${origin}/v1/speech_to_text`, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}` },
      body: form,
      signal: signal === undefined ? timeoutSignal : AbortSignal.any([signal, timeoutSignal]),
    })
  } catch (error) {
    if (signal?.aborted) throw error
    throw new Error(`语音转写请求失败：${error?.name ?? 'Error'}`)
  }
  if (!response.ok) throw new Error(`语音转写请求失败：HTTP ${response.status}`)
  let payload
  try {
    payload = await response.json()
  } catch {
    throw new Error('语音转写返回的不是 JSON')
  }
  const statusCode = payload?.base_resp?.status_code
  if (statusCode !== undefined && statusCode !== 0) {
    throw new Error(`语音转写失败：${asText(payload?.base_resp?.status_msg) || statusCode}`)
  }
  if (payload?.error !== undefined && payload?.error !== null) {
    throw new Error(`语音转写失败：${asText(payload.error?.message ?? payload.error) || '未知错误'}`)
  }
  const text = asText(payload?.text).trim()
  if (text === '') throw new Error('语音转写结果为空')
  return { text, ...(typeof payload?.duration === 'number' ? { duration: payload.duration } : {}) }
}
