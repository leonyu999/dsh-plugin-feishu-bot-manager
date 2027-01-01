/**
 * 飞书群多 Bot 讨论的纯逻辑（不依赖 DSH / lark-cli，便于单元测试）：
 * - 群聊配置归一化（触发方式 + 群讨论角色）；
 * - `/讨论 <议题>` 命令解析；
 * - 群聊触发判定（是否 @ 当前 Bot）；
 * - 参与者选择、讨论提示词构造、发言清理与 @ 渲染。
 *
 * 讨论由插件内协调器统一编排：每个 Bot 用自己身份和 DSH 会话生成发言并发送，
 * 不依赖其他 Bot 开通 include_bot 权限，也不靠事件回环触发。
 */

/** 群聊触发方式：仅 @ 当前机器人 / 所有消息 / 不回复。 */
export const GROUP_TRIGGERS = ['mention', 'all', 'off']

/** 群讨论角色：不参与 / 参与讨论 / 主持讨论（主持也可被其他主持人邀请）。 */
export const DISCUSSION_ROLES = ['off', 'participant', 'host']

/** 默认每场讨论的参与者上限（不含主持人）。 */
export const DEFAULT_MAX_PARTICIPANTS = 3

/** 显式 @ 指定参与者时允许的上限（不含主持人）。 */
export const MAX_EXPLICIT_PARTICIPANTS = 6

/** 议题文本上限（字符）。 */
export const MAX_TOPIC_CHARS = 500

/** 群聊默认配置。 */
export const DEFAULT_GROUP_CONFIG = Object.freeze({ trigger: 'mention', discussion: 'off' })

function asText(value) {
  return typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value)
}

/** 归一化 Bot 的 group 配置；缺省为「仅 @ 才回复 + 不参与讨论」。 */
export function normalizeGroupConfig(input, existing) {
  const source = input !== null && typeof input === 'object' && !Array.isArray(input) ? input : {}
  const base = existing !== null && typeof existing === 'object' && !Array.isArray(existing) ? existing : {}
  const rawTrigger = source.trigger === undefined ? base.trigger : source.trigger
  const rawDiscussion = source.discussion === undefined ? base.discussion : source.discussion
  return {
    trigger: GROUP_TRIGGERS.includes(rawTrigger) ? rawTrigger : 'mention',
    discussion: DISCUSSION_ROLES.includes(rawDiscussion) ? rawDiscussion : 'off',
  }
}

/**
 * 解析 `/讨论` 命令（输入必须是已剥离 @ 前缀的文本）：
 * - `/讨论 <议题>` / `/debate <议题>` → { type: 'start', topic }
 * - `/讨论 停止|结束|取消|stop|end|cancel` → { type: 'stop' }
 * - `/讨论`（无参数）→ { type: 'help' }
 * - 其他 → null
 */
export function parseDiscussionCommand(text) {
  const raw = asText(text).trim()
  const match = /^\/(?:讨论|debate)(?:\s+([\s\S]*))?$/i.exec(raw)
  if (match === null) return null
  const rest = asText(match[1]).trim()
  if (rest === '') return { type: 'help' }
  if (/^(停止|结束|取消|stop|end|cancel)$/i.test(rest)) return { type: 'stop' }
  return { type: 'start', topic: [...rest].slice(0, MAX_TOPIC_CHARS).join('') }
}

/** 消息的 mentions 是否包含当前 Bot（优先按 open_id，open_id 未知时退回显示名）。 */
export function mentionsSelf(mentions, selfOpenId, selfName) {
  if (!Array.isArray(mentions)) return false
  const id = asText(selfOpenId).trim()
  const name = asText(selfName).trim()
  return mentions.some((item) => {
    if (item === null || typeof item !== 'object') return false
    if (id !== '' && asText(item.id).trim() === id) return true
    if (id === '' && name !== '' && asText(item.name).trim() === name) return true
    return false
  })
}

/**
 * 群聊触发判定：私聊始终响应；群聊按 trigger 配置：
 * - off：忽略所有群消息；
 * - all：响应所有群消息；
 * - mention（默认）：仅响应 mentions 中包含当前 Bot 的消息。
 */
export function shouldRespondToIncoming({ chatType, trigger, mentions, selfOpenId, selfName }) {
  if (chatType !== 'group') return true
  if (trigger === 'off') return false
  if (trigger === 'all') return true
  return mentionsSelf(mentions, selfOpenId, selfName)
}

/**
 * 选择本次讨论的参与者（不含主持人），按候选顺序返回：
 * - 用户在触发消息中显式 @ 了其他可参与 Bot 时，用显式名单（上限 explicitMax）；
 * - 否则使用群内所有已开启讨论的 Bot，取前 maxParticipants 个。
 * @param {{ hostId: string, candidates: Array<{ id: string, name?: string, discussion?: string, mentioned?: boolean }>, maxParticipants?: number, explicitMax?: number }} params
 */
export function selectDiscussionParticipants({
  hostId,
  candidates,
  maxParticipants = DEFAULT_MAX_PARTICIPANTS,
  explicitMax = MAX_EXPLICIT_PARTICIPANTS,
}) {
  const pool = (Array.isArray(candidates) ? candidates : []).filter((item) => (
    item !== null && typeof item === 'object'
    && typeof item.id === 'string' && item.id !== ''
    && item.id !== hostId
    && item.discussion !== 'off'
  ))
  const explicit = pool.filter((item) => item.mentioned === true)
  const soft = Number.isInteger(maxParticipants) && maxParticipants > 0 ? maxParticipants : DEFAULT_MAX_PARTICIPANTS
  const hard = Number.isInteger(explicitMax) && explicitMax > 0 ? explicitMax : MAX_EXPLICIT_PARTICIPANTS
  return (explicit.length > 0 ? explicit : pool).slice(0, Math.max(1, explicit.length > 0 ? hard : soft))
}

/** 生成真正的飞书 @ 标签（文本消息用）；open_id 不合法时返回空串。 */
export function renderAt(openId, name = '') {
  const id = asText(openId).trim()
  if (!/^(ou|on)_[A-Za-z0-9]+$/.test(id)) return ''
  const label = asText(name).replace(/[<>&"]/g, '').trim().slice(0, 40)
  return `<at user_id="${id}">${label}</at>`
}

/** 把讨论记录整理成提示词里的对话文本；单条过长截断，总量超限时保留最近的发言。 */
export function formatTranscript(transcript, { maxEntryChars = 700, maxTotalChars = 8000 } = {}) {
  const lines = []
  for (const item of Array.isArray(transcript) ? transcript : []) {
    if (item === null || typeof item !== 'object') continue
    const text = asText(item.text).trim()
    if (text === '') continue
    const chars = [...text]
    const one = chars.length > maxEntryChars ? `${chars.slice(0, maxEntryChars).join('')}…` : text
    lines.push(`${asText(item.name).trim() || '成员'}：${one}`)
  }
  let joined = lines.join('\n\n')
  if ([...joined].length > maxTotalChars) {
    joined = `（更早的发言已省略）\n${[...joined].slice(-maxTotalChars).join('')}`
  }
  return joined === '' ? '（暂无发言）' : joined
}

/**
 * 构造一次发言的提示词。
 * phase：opening（主持人开场）/ statement（成员发言）/ summary（主持人总结）。
 * position / total：当前发言在整个流程中的序号（1 起）。
 */
export function buildDiscussionPrompt({
  phase,
  topic,
  botName,
  hostName,
  participants = [],
  transcript = [],
  position = 1,
  total = 1,
  maxChars = 900,
}) {
  const topicText = asText(topic).trim()
  const names = [hostName, ...participants].filter((name) => asText(name).trim() !== '').join('、')
  const limit = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : 900
  const history = formatTranscript(transcript)
  if (phase === 'opening') {
    return [
      '【群讨论 · 主持人开场】',
      `议题：${topicText}`,
      `你是本次讨论的主持人「${botName}」，参与讨论的成员：${names}。`,
      `现在轮到你首先发言（第 ${position}/${total} 位）。请：`,
      '1. 用 2-4 句话界定议题和关键分歧；',
      '2. 给出你此刻的初步判断；',
      '3. 点出你希望其他成员重点回应的问题。',
      `控制在 ${limit} 字以内。只输出发言正文，不要 @ 任何人，不要输出思考过程。`,
    ].join('\n')
  }
  if (phase === 'summary') {
    return [
      '【群讨论 · 主持人总结】',
      `议题：${topicText}`,
      `你是本次讨论的主持人「${botName}」。全部发言记录：`,
      history,
      `现在轮到你做总结（第 ${position}/${total} 位）。请综合各方观点，给出：`,
      '1. 共识与主要分歧；',
      '2. 关键风险或前提；',
      '3. 可执行的建议与明确结论。',
      `控制在 ${limit} 字以内。只输出总结正文，不要 @ 任何人，不要输出思考过程。`,
    ].join('\n')
  }
  return [
    '【群讨论 · 成员发言】',
    `议题：${topicText}`,
    `你是「${botName}」，本次讨论由「${hostName}」主持，参与成员：${names}。`,
    `现在轮到你发言（第 ${position}/${total} 位）。已有发言记录：`,
    history,
    '要求：',
    '- 以你的专业角色给出独立、具体、有依据的看法，避免复述他人；',
    '- 如与前面观点不同，请明确说明分歧与理由；',
    '- 最后用一句话给出你的结论。',
    `控制在 ${limit} 字以内。只输出发言正文，不要 @ 任何人，不要输出思考过程。`,
  ].join('\n')
}

/**
 * 清理模型生成的发言：去掉 @ 标签、@所有人、开头的 @ 前缀，压缩空行并按字符上限截断。
 * 真正的 @ 由协调器在消息头部统一渲染，正文里不允许再出现 @。
 */
export function sanitizeDiscussionSpeech(text, maxChars = 900) {
  let value = asText(text)
  value = value.replace(/<at\b[^>]*>[\s\S]*?<\/at>/gi, '')
  value = value.replace(/<at\b[^>]*\/>/gi, '')
  value = value.replace(/@(?:所有人|all)\b/gi, '')
  value = value.replace(/^(?:\s*@[^\s@]+\s+)+/, '')
  value = value.replace(/\r\n/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  const limit = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : 900
  const chars = [...value]
  if (chars.length > limit) value = `${chars.slice(0, limit).join('')}…`
  return value
}
