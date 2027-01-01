/**
 * 群协作集成测试：假 lark-cli + 假 DSH 会话，验证：
 * 1) 群聊「仅 @ 我」触发：未 @ 自己的群消息被忽略；
 * 2) /讨论 命令：主持人开场 → 参与者依次发言（@ 下一位）→ 主持人总结（@ 发起人），
 *    公告、发言与总结按顺序发出，并验证后续发言的提示词包含前面发言记录。
 * 运行：node --test test/
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-bot-discussion-state-'))
process.env.FEISHU_BOT_STATE_FILE = path.join(stateDir, 'runtime-state.json')
const runtimeModule = await import('../runtime.js')

test.after(() => {
  fs.rmSync(stateDir, { recursive: true, force: true })
})

const FAKE_CLI = [
  '#!/usr/bin/env node',
  "import fs from 'node:fs'",
  'const argv = process.argv.slice(2)',
  "const profile = argv[0] === '--profile' ? argv[1] : null",
  "const args = argv[0] === '--profile' ? argv.slice(2) : argv",
  "const log = (entry) => fs.appendFileSync(process.env.FAKE_LARK_LOG, JSON.stringify({ ...entry, profile }) + '\\n')",
  "const identities = { 'fbm-host': { open_id: 'ou_host', app_name: '主持人' }, 'fbm-p1': { open_id: 'ou_p1', app_name: '专家甲' }, 'fbm-p2': { open_id: 'ou_p2', app_name: '专家乙' } }",
  "if (args[0] === 'event' && args[1] === 'consume') {",
  "  process.stderr.write('[event] ready event_key=' + args[2] + '\\n')",
  "  let eventLine = null",
  "  if (process.env.FAKE_LARK_EVENTS) {",
  "    const byProfile = JSON.parse(process.env.FAKE_LARK_EVENTS)",
  "    if (byProfile[profile]) eventLine = JSON.stringify(byProfile[profile])",
  "  } else if (process.env.FAKE_LARK_EVENT && (!process.env.FAKE_LARK_EVENT_PROFILE || process.env.FAKE_LARK_EVENT_PROFILE === profile)) {",
  "    eventLine = process.env.FAKE_LARK_EVENT",
  '  }',
  '  if (eventLine) process.stdout.write(eventLine + "\\n")',
  '  process.stdin.resume()',
  "  process.stdin.on('end', () => process.exit(0))",
  '  setInterval(() => {}, 1000)',
  "} else if (args[0] === 'im' && args[1] === '+chat-members-list') {",
  "  process.stdout.write(JSON.stringify({ ok: true, data: {",
  "    users: [{ member_id: 'ou_user', name: '鱼头哥' }],",
  "    bots: [",
  "      { app_id: 'cli_host', member_id: 'ou_host', name: '主持人' },",
  "      { app_id: 'cli_p1', member_id: 'ou_p1', name: '专家甲' },",
  "      { app_id: 'cli_p2', member_id: 'ou_p2', name: '专家乙' },",
  '    ],',
  '  } }) + "\\n")',
  '  process.exit(0)',
  "} else if (args[0] === 'im' && args[1] === '+messages-send') {",
  '  let body = ""',
  "  process.stdin.setEncoding('utf8')",
  "  process.stdin.on('data', (chunk) => { body += chunk })",
  "  process.stdin.on('end', () => {",
  "    log({ kind: 'send', args, body })",
  '    process.stdout.write(JSON.stringify({ ok: true }) + "\\n")',
  '    process.exit(0)',
  '  })',
  "} else if (args[0] === 'api') {",
  "  log({ kind: 'api', args })",
  "  if (args[1] === 'GET' && args[2] === '/open-apis/bot/v3/info') {",
  '    process.stdout.write(JSON.stringify({ ok: true, data: identities[profile] ?? { open_id: "", app_name: "" } }) + "\\n")',
  '  } else {',
  '    process.stdout.write(JSON.stringify({ ok: true, data: { reaction_id: "r" } }) + "\\n")',
  '  }',
  '  process.exit(0)',
  '} else {',
  '  process.exit(1)',
  '}',
].join('\n')

async function waitFor(check, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = check()
    if (value !== undefined && value !== false) return value
    if (Date.now() > deadline) throw new Error('等待条件超时')
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
}

function makeFakeCli(dir) {
  const fakeCli = path.join(dir, 'fake-lark-cli.mjs')
  fs.writeFileSync(fakeCli, FAKE_CLI, 'utf8')
  fs.chmodSync(fakeCli, 0o755)
  return fakeCli
}

function readLog(file) {
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

function assistantRecords(text) {
  return [{ event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } } }]
}

test('群讨论：主持人开场 → 成员依次发言互 @ → 主持人总结并 @ 发起人；上下文逐轮累积', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-bot-discussion-'))
  let runtime = null
  try {
    const fakeCli = makeFakeCli(dir)
    const logFile = path.join(dir, 'calls.log')
    const event = {
      type: 'im.message.receive_v1',
      chat_id: 'oc_group_1',
      message_id: 'om_discuss_1',
      content: '@主持人 /讨论 测试议题：AI 会如何改变协作',
      message_type: 'text',
      sender_type: 'user',
      sender_id: 'ou_user',
      chat_type: 'group',
      mentions: [{ id: 'ou_host', name: '主持人', key: '@_user_1' }],
    }
    const prompts = []
    const lastPrompt = new Map()
    let sessionSeq = 0
    const sessionController = {
      async create() { return { sessionId: `session_${++sessionSeq}` } },
      async state() { return { cursor: 1 } },
      async rename() {},
      async selectModel() {},
      async resolveAgent() { return { error: { message: '测试中无 live agent' } } },
      async prompt(input) {
        prompts.push(input)
        lastPrompt.set(input.sessionId, input.content[0].text)
      },
      async wait(input) {
        const text = lastPrompt.get(input.sessionId) ?? ''
        if (text.includes('主持人开场')) return { reason: 'idle', output: { records: assistantRecords('HOST-OPEN 主持人的开场观点') }, state: { cursor: 2 } }
        if (text.includes('主持人总结')) return { reason: 'idle', output: { records: assistantRecords('HOST-SUMMARY 最终结论') }, state: { cursor: 2 } }
        if (text.includes('你是「专家甲」')) return { reason: 'idle', output: { records: assistantRecords('<at user_id="ou_x">某人</at> P1-观点 专家甲的看法') }, state: { cursor: 2 } }
        if (text.includes('你是「专家乙」')) return { reason: 'idle', output: { records: assistantRecords('P2-观点 专家乙的看法') }, state: { cursor: 2 } }
        return { reason: 'idle', output: { records: assistantRecords('未知') }, state: { cursor: 2 } }
      },
      async cancel() {},
    }
    const larkHome = path.join(dir, 'lark-home')
    runtime = runtimeModule.createRuntime({
      ctx: { get: () => undefined },
      bots: [
        { id: 'host', name: '主持人', enabled: true, appId: 'cli_host', prompt: '', replyMode: 'text', group: { trigger: 'mention', discussion: 'host' }, model: null, workspace: null, skills: [], tools: [], output: {} },
        { id: 'p1', name: '专家甲', enabled: true, appId: 'cli_p1', prompt: '', replyMode: 'text', group: { trigger: 'mention', discussion: 'participant' }, model: null, workspace: null, skills: [], tools: [], output: {} },
        { id: 'p2', name: '专家乙', enabled: true, appId: 'cli_p2', prompt: '', replyMode: 'text', group: { trigger: 'mention', discussion: 'participant' }, model: null, workspace: null, skills: [], tools: [], output: {} },
      ],
      secrets: {
        host: { appId: 'cli_host', appSecret: 'secret_host' },
        p1: { appId: 'cli_p1', appSecret: 'secret_p1' },
        p2: { appId: 'cli_p2', appSecret: 'secret_p2' },
      },
      larkCliPath: fakeCli,
      larkHome,
      sessionController,
      baseEnv: { ...process.env, FAKE_LARK_LOG: logFile, FAKE_LARK_EVENT: JSON.stringify(event), FAKE_LARK_EVENT_PROFILE: 'fbm-host' },
    })
    await runtime.ready
    await waitFor(() => readLog(logFile).filter((entry) => entry.kind === 'send').length >= 5)

    const sends = readLog(logFile).filter((entry) => entry.kind === 'send')
    const bodies = sends.map((entry) => entry.body)
    assert.equal(sends.length, 5, `应发出公告 + 开场 + 2 条成员发言 + 总结，实际：${JSON.stringify(sends.map((s) => [s.profile, s.body]), null, 2)}`)
    assert.match(bodies[0], /群讨论开始/)
    assert.match(bodies[0], /测试议题：AI 会如何改变协作/)
    assert.match(bodies[0], /参与：专家甲、专家乙/)
    assert.equal(sends[0].profile, 'fbm-host')
    // 开场 @ 第一位成员
    assert.ok(bodies[1].startsWith('<at user_id="ou_p1">专家甲</at> '))
    assert.match(bodies[1], /HOST-OPEN 主持人的开场观点/)
    assert.equal(sends[1].profile, 'fbm-host')
    // 专家甲发言：清掉模型自带的 @ 标签，并 @ 下一位专家乙
    assert.equal(sends[2].profile, 'fbm-p1')
    assert.ok(bodies[2].startsWith('<at user_id="ou_p2">专家乙</at> '))
    assert.match(bodies[2], /P1-观点 专家甲的看法/)
    assert.equal(bodies[2].includes('ou_x'), false, '正文里模型自带的 @ 标签应被清理')
    // 专家乙发言：@ 回主持人
    assert.equal(sends[3].profile, 'fbm-p2')
    assert.ok(bodies[3].startsWith('<at user_id="ou_host">主持人</at> '))
    assert.match(bodies[3], /P2-观点 专家乙的看法/)
    // 主持人总结：@ 发起人
    assert.equal(sends[4].profile, 'fbm-host')
    assert.ok(bodies[4].startsWith('<at user_id="ou_user">鱼头哥</at> '))
    assert.match(bodies[4], /HOST-SUMMARY 最终结论/)

    // 4 次生成：主持人开场 → 专家甲 → 专家乙 → 主持人总结；后续提示词能看到前面的发言。
    assert.equal(prompts.length, 4)
    assert.match(prompts[0].content[0].text, /主持人开场/)
    assert.match(prompts[1].content[0].text, /你是「专家甲」/)
    assert.match(prompts[1].content[0].text, /HOST-OPEN 主持人的开场观点/)
    assert.match(prompts[2].content[0].text, /你是「专家乙」/)
    assert.match(prompts[2].content[0].text, /P1-观点 专家甲的看法/)
    assert.match(prompts[3].content[0].text, /主持人总结/)
    assert.match(prompts[3].content[0].text, /P2-观点 专家乙的看法/)
    // 会话按 Bot 各自独立：主持人复用同一会话（开场与总结），两个参与者各用自己的会话。
    assert.equal(prompts[0].sessionId, prompts[3].sessionId)
    assert.notEqual(prompts[0].sessionId, prompts[1].sessionId)
    assert.notEqual(prompts[1].sessionId, prompts[2].sessionId)
    // 只 @ 主持人的消息触发的是主持人的会话（不是参与者）。
    assert.equal(sessionSeq, 3)
  } finally {
    runtime?.dispose()
  }
})

test('群聊「仅 @ 我」：未 @ 自己的群消息被忽略，不调用模型也不发送', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-bot-discussion-ignore-'))
  let runtime = null
  try {
    const fakeCli = makeFakeCli(dir)
    const logFile = path.join(dir, 'calls.log')
    const event = {
      type: 'im.message.receive_v1',
      chat_id: 'oc_group_2',
      message_id: 'om_other_1',
      content: '@专家甲 这是对着别人说的',
      message_type: 'text',
      sender_type: 'user',
      sender_id: 'ou_user',
      chat_type: 'group',
      mentions: [{ id: 'ou_p1', name: '专家甲', key: '@_user_1' }],
    }
    const prompts = []
    const sessionController = {
      async create() { return { sessionId: 'session_ignored' } },
      async state() { return { cursor: 1 } },
      async rename() {},
      async selectModel() {},
      async resolveAgent() { return { error: { message: '测试中无 live agent' } } },
      async prompt(input) { prompts.push(input) },
      async wait() { return { reason: 'idle', output: { records: assistantRecords('不应调用') }, state: { cursor: 2 } } },
      async cancel() {},
    }
    runtime = runtimeModule.createRuntime({
      ctx: { get: () => undefined },
      bots: [
        { id: 'host', name: '主持人', enabled: true, appId: 'cli_host', prompt: '', replyMode: 'text', group: { trigger: 'mention', discussion: 'host' }, model: null, workspace: null, skills: [], tools: [], output: {} },
      ],
      secrets: { host: { appId: 'cli_host', appSecret: 'secret_host' } },
      larkCliPath: fakeCli,
      larkHome: path.join(dir, 'lark-home'),
      sessionController,
      baseEnv: { ...process.env, FAKE_LARK_LOG: logFile, FAKE_LARK_EVENT: JSON.stringify(event), FAKE_LARK_EVENT_PROFILE: 'fbm-host' },
    })
    await runtime.ready
    await waitFor(() => runtime.states.get('host')?.state === 'connected')
    await new Promise((resolve) => setTimeout(resolve, 500))
    assert.equal(prompts.length, 0, '未被 @ 的群消息不应触发模型')
    assert.equal(readLog(logFile).filter((entry) => entry.kind === 'send').length, 0, '未被 @ 的群消息不应发送回复')
  } finally {
    runtime?.dispose()
  }
})

test('同时 @ 主持人与参与者：参与者静默让位，不重复发送“不是主持人”的提示', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-bot-discussion-mentions-'))
  let runtime = null
  try {
    const fakeCli = makeFakeCli(dir)
    const logFile = path.join(dir, 'calls.log')
    const event = {
      type: 'im.message.receive_v1',
      chat_id: 'oc_group_3',
      message_id: 'om_discuss_both_1',
      content: '@主持人 @专家甲 /讨论 双 @ 触发测试',
      message_type: 'text',
      sender_type: 'user',
      sender_id: 'ou_user',
      chat_type: 'group',
      mentions: [
        { id: 'ou_host', name: '主持人', key: '@_user_1' },
        { id: 'ou_p1', name: '专家甲', key: '@_user_2' },
      ],
    }
    const lastPrompt = new Map()
    const prompts = []
    let sessionSeq = 0
    const sessionController = {
      async create() { return { sessionId: `s_${++sessionSeq}` } },
      async state() { return { cursor: 1 } },
      async rename() {},
      async selectModel() {},
      async resolveAgent() { return { error: { message: '测试中无 live agent' } } },
      async prompt(input) { prompts.push(input); lastPrompt.set(input.sessionId, input.content[0].text) },
      async wait(input) {
        const text = lastPrompt.get(input.sessionId) ?? ''
        const reply = text.includes('主持人开场') ? '开场' : text.includes('主持人总结') ? '总结' : '成员观点'
        return { reason: 'idle', output: { records: assistantRecords(reply) }, state: { cursor: 2 } }
      },
      async cancel() {},
    }
    runtime = runtimeModule.createRuntime({
      ctx: { get: () => undefined },
      bots: [
        { id: 'host', name: '主持人', enabled: true, appId: 'cli_host', prompt: '', replyMode: 'text', group: { trigger: 'mention', discussion: 'host' }, model: null, workspace: null, skills: [], tools: [], output: {} },
        { id: 'p1', name: '专家甲', enabled: true, appId: 'cli_p1', prompt: '', replyMode: 'text', group: { trigger: 'mention', discussion: 'participant' }, model: null, workspace: null, skills: [], tools: [], output: {} },
      ],
      secrets: {
        host: { appId: 'cli_host', appSecret: 'secret_host' },
        p1: { appId: 'cli_p1', appSecret: 'secret_p1' },
      },
      larkCliPath: fakeCli,
      larkHome: path.join(dir, 'lark-home'),
      sessionController,
      baseEnv: {
        ...process.env,
        FAKE_LARK_LOG: logFile,
        FAKE_LARK_EVENTS: JSON.stringify({ 'fbm-host': event, 'fbm-p1': event }),
      },
    })
    await runtime.ready
    await waitFor(() => readLog(logFile).filter((entry) => entry.kind === 'send').length >= 4)
    await new Promise((resolve) => setTimeout(resolve, 400))
    const sends = readLog(logFile).filter((entry) => entry.kind === 'send')
    const bodies = sends.map((entry) => entry.body)
    assert.equal(sends.length, 4, `应为公告 + 开场 + 成员发言 + 总结，实际：${JSON.stringify(bodies.map((b) => b.slice(0, 40)))}`)
    assert.equal(bodies.some((body) => body.includes('不是「主持讨论」')), false, '被顺带 @ 的参与者不应发送“不是主持人”的提示')
    // 显式 @ 的成员优先：只邀请专家甲（不是默认名单里的专家乙）。
    assert.equal(prompts.length, 3)
    assert.match(prompts[1].content[0].text, /你是「专家甲」/)
    assert.ok(sends[2].body.startsWith('<at user_id="ou_host">主持人</at> '))
  } finally {
    runtime?.dispose()
  }
})
