/**
 * 群协作纯逻辑单元测试：配置归一化、命令解析、触发判定、参与者选择、
 * 提示词构造、发言清理与 @ 渲染。
 * 运行：node --test test/
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_GROUP_CONFIG,
  MAX_EXPLICIT_PARTICIPANTS,
  MAX_TOPIC_CHARS,
  buildDiscussionPrompt,
  formatTranscript,
  mentionsSelf,
  normalizeGroupConfig,
  parseDiscussionCommand,
  renderAt,
  sanitizeDiscussionSpeech,
  selectDiscussionParticipants,
  shouldRespondToIncoming,
} from '../discussion.js'

test('normalizeGroupConfig：缺省值、非法值回退与继承更新语义', () => {
  assert.deepEqual(normalizeGroupConfig(undefined, undefined), { ...DEFAULT_GROUP_CONFIG })
  assert.deepEqual(normalizeGroupConfig({ trigger: 'all', discussion: 'host' }, undefined), { trigger: 'all', discussion: 'host' })
  assert.deepEqual(normalizeGroupConfig({ trigger: 'bogus', discussion: 'boss' }, undefined), { trigger: 'mention', discussion: 'off' })
  // 更新语义：缺省字段沿用 existing。
  assert.deepEqual(
    normalizeGroupConfig({ discussion: 'participant' }, { trigger: 'off', discussion: 'off' }),
    { trigger: 'off', discussion: 'participant' },
  )
  assert.deepEqual(normalizeGroupConfig(null, { trigger: 'all', discussion: 'host' }), { trigger: 'all', discussion: 'host' })
})

test('parseDiscussionCommand：开始 / 停止 / 帮助 / 非命令', () => {
  assert.deepEqual(parseDiscussionCommand('/讨论 理想汽车值不值得投资'), { type: 'start', topic: '理想汽车值不值得投资' })
  assert.deepEqual(parseDiscussionCommand('/debate  AI 对就业的影响 '), { type: 'start', topic: 'AI 对就业的影响' })
  assert.deepEqual(parseDiscussionCommand('/讨论 停止'), { type: 'stop' })
  assert.deepEqual(parseDiscussionCommand('/讨论 结束'), { type: 'stop' })
  assert.deepEqual(parseDiscussionCommand('/debate stop'), { type: 'stop' })
  assert.deepEqual(parseDiscussionCommand('/讨论'), { type: 'help' })
  assert.equal(parseDiscussionCommand('/讨论会怎么开'), null)
  assert.equal(parseDiscussionCommand('讨论一下'), null)
  assert.equal(parseDiscussionCommand(''), null)
  const long = parseDiscussionCommand(`/讨论 ${'长'.repeat(MAX_TOPIC_CHARS + 20)}`)
  assert.equal(long.type, 'start')
  assert.equal([...long.topic].length, MAX_TOPIC_CHARS)
})

test('mentionsSelf：优先 open_id，open_id 未知时退回名称', () => {
  const mentions = [{ id: 'ou_self', name: '系统架构师' }, { id: 'ou_other', name: 'AI专家' }]
  assert.equal(mentionsSelf(mentions, 'ou_self', ''), true)
  assert.equal(mentionsSelf(mentions, 'ou_nope', '系统架构师'), false)
  assert.equal(mentionsSelf(mentions, '', '系统架构师'), true)
  assert.equal(mentionsSelf(mentions, '', 'AI专家'), true)
  assert.equal(mentionsSelf(mentions, '', ''), false)
  assert.equal(mentionsSelf(undefined, 'ou_self', '系统架构师'), false)
})

test('shouldRespondToIncoming：私聊始终响应，群聊按 trigger 判断', () => {
  const mentions = [{ id: 'ou_self', name: '系统架构师' }]
  assert.equal(shouldRespondToIncoming({ chatType: 'p2p', trigger: 'off', mentions: [], selfOpenId: 'ou_self' }), true)
  assert.equal(shouldRespondToIncoming({ chatType: 'group', trigger: 'off', mentions, selfOpenId: 'ou_self' }), false)
  assert.equal(shouldRespondToIncoming({ chatType: 'group', trigger: 'all', mentions: [], selfOpenId: 'ou_self' }), true)
  assert.equal(shouldRespondToIncoming({ chatType: 'group', trigger: 'mention', mentions, selfOpenId: 'ou_self' }), true)
  assert.equal(shouldRespondToIncoming({ chatType: 'group', trigger: 'mention', mentions: [{ id: 'ou_other' }], selfOpenId: 'ou_self', selfName: '系统架构师' }), false)
  assert.equal(shouldRespondToIncoming({ chatType: 'group', trigger: 'mention', mentions: [], selfOpenId: 'ou_self' }), false)
})

test('selectDiscussionParticipants：显式 @ 优先；否则取群内开启讨论的 Bot，排除宿主与 off', () => {
  const candidates = [
    { id: 'host', name: '主持人', discussion: 'host' },
    { id: 'a', name: 'AI专家', discussion: 'participant', mentioned: false },
    { id: 'b', name: '系统架构师', discussion: 'participant', mentioned: false },
    { id: 'c', name: '产品专家', discussion: 'participant', mentioned: true },
    { id: 'd', name: '开发工程师', discussion: 'participant', mentioned: false },
    { id: 'e', name: '历史老师', discussion: 'off', mentioned: true },
  ]
  const implicit = selectDiscussionParticipants({ hostId: 'host', candidates: candidates.map((x) => ({ ...x, mentioned: false })), maxParticipants: 2 })
  assert.deepEqual(implicit.map((x) => x.id), ['a', 'b'])
  // 显式名单（c）优先于默认顺序。
  const explicit2 = selectDiscussionParticipants({ hostId: 'host', candidates: candidates.map((x) => ({ ...x, mentioned: x.id === 'c' })) })
  assert.deepEqual(explicit2.map((x) => x.id), ['c'])
  // 显式 @ 的 Bot 若未开启讨论则被忽略，退回默认名单。
  const mentionedOffOnly = candidates.map((x) => ({ ...x, mentioned: x.id === 'e' }))
  assert.deepEqual(selectDiscussionParticipants({ hostId: 'host', candidates: mentionedOffOnly, maxParticipants: 2 }).map((x) => x.id), ['a', 'b'])
  // 显式 @ 多人按候选顺序排列，并限制在硬上限内。
  const many = Array.from({ length: 8 }, (_, i) => ({ id: `p${i}`, discussion: 'participant', mentioned: true }))
  assert.equal(selectDiscussionParticipants({ hostId: 'host', candidates: many }).length, MAX_EXPLICIT_PARTICIPANTS)
  // 没有可选参与者时返回空数组。
  assert.deepEqual(selectDiscussionParticipants({ hostId: 'host', candidates: [{ id: 'host', discussion: 'host' }] }), [])
  // 不能把自己选为参与者。
  assert.deepEqual(selectDiscussionParticipants({ hostId: 'a', candidates: [{ id: 'a', discussion: 'host' }] }), [])
})

test('renderAt：合法 open_id 生成飞书 at 标签，非法 id 返回空串，名称做转义', () => {
  assert.equal(renderAt('ou_abc123', '系统架构师'), '<at user_id="ou_abc123">系统架构师</at>')
  assert.equal(renderAt('on_xyz', '余浪'), '<at user_id="on_xyz">余浪</at>')
  assert.equal(renderAt('ou_abc', '坏<名>字"'), '<at user_id="ou_abc">坏名字</at>')
  assert.equal(renderAt('bad id', 'x'), '')
  assert.equal(renderAt('', 'x'), '')
  assert.equal(renderAt('cli_abc', 'x'), '')
  assert.equal(renderAt('ou_abc', ''), '<at user_id="ou_abc"></at>')
  assert.equal(renderAt('ou_abc', 'a'.repeat(60)).length < 90, true)
})

test('formatTranscript：跳过空文本、单条截断、总量截断提示', () => {
  assert.equal(formatTranscript([]), '（暂无发言）')
  assert.equal(formatTranscript(undefined), '（暂无发言）')
  const text = formatTranscript([
    { name: '系统架构师', text: '观点 A' },
    { name: 'AI专家', text: '' },
    { name: '', text: '无名观点' },
  ])
  assert.equal(text, '系统架构师：观点 A\n\n成员：无名观点')
  const long = formatTranscript([{ name: 'A', text: '字'.repeat(100) }], { maxEntryChars: 10 })
  assert.equal([...long].length, 'A：'.length + 11)
  const total = formatTranscript(
    Array.from({ length: 10 }, (_, i) => ({ name: `B${i}`, text: '字'.repeat(50) })),
    { maxEntryChars: 100, maxTotalChars: 120 },
  )
  assert.ok(total.startsWith('（更早的发言已省略）\n'))
  assert.ok([...total].length <= 120 + 11)
})

test('buildDiscussionPrompt：三种阶段包含议题、角色、记录与字数要求', () => {
  const base = {
    topic: '理想汽车值不值得投资',
    botName: 'leon\'s bot',
    hostName: 'leon\'s bot',
    participants: ['AI专家', '系统架构师'],
    transcript: [{ name: 'leon\'s bot', text: '开场观点' }, { name: 'AI专家', text: '技术观点' }],
    position: 2,
    total: 4,
    maxChars: 600,
  }
  const opening = buildDiscussionPrompt({ ...base, phase: 'opening' })
  assert.match(opening, /主持人开场/)
  assert.match(opening, /理想汽车值不值得投资/)
  assert.match(opening, /参与者|参与讨论的成员/)
  assert.match(opening, /600 字/)
  const statement = buildDiscussionPrompt({ ...base, phase: 'statement' })
  assert.match(statement, /成员发言/)
  assert.match(statement, /你是「leon's bot」/)
  assert.match(statement, /已有发言记录/)
  assert.match(statement, /技术观点/)
  assert.match(statement, /2\/4/)
  const summary = buildDiscussionPrompt({ ...base, phase: 'summary' })
  assert.match(summary, /主持人总结/)
  assert.match(summary, /共识与主要分歧/)
  assert.match(summary, /技术观点/)
})

test('sanitizeDiscussionSpeech：清理 @ 标记与开头 @ 前缀，压缩空行并截断', () => {
  assert.equal(sanitizeDiscussionSpeech('<at user_id="ou_x">AI专家</at> 我认为可行'), '我认为可行')
  assert.equal(sanitizeDiscussionSpeech('<at id=ou_x></at> 观点'), '观点')
  assert.equal(sanitizeDiscussionSpeech('@AI专家 @系统架构师 先说结论'), '先说结论')
  assert.equal(sanitizeDiscussionSpeech('@所有人 请发言'), '请发言')
  assert.equal(sanitizeDiscussionSpeech('@all hello'), 'hello')
  assert.equal(sanitizeDiscussionSpeech('第一段\n\n\n\n第二段'), '第一段\n\n第二段')
  assert.equal(sanitizeDiscussionSpeech('  \n '), '')
  const truncated = sanitizeDiscussionSpeech('字'.repeat(20), 10)
  assert.equal([...truncated].length, 11)
  assert.ok(truncated.endsWith('…'))
  assert.equal(sanitizeDiscussionSpeech(null), '')
})
