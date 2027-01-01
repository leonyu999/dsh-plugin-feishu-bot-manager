/**
 * 飞书 Bot 运行时单元测试与假 lark-cli 集成测试。
 * 运行：node --test test/
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))

// 在导入运行时之前指定测试专用状态文件，避免污染插件目录。
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-bot-test-'))
process.env.FEISHU_BOT_STATE_FILE = path.join(tmpDir, 'runtime-state.json')
// 私有 lark-cli HOME 同样在导入前固定到测试临时目录：
// 测试里 apply 触发的异步启动/清理可能晚于用例结束执行，若此时环境变量已被删除，
// 默认路径会指向真实的 ~/.dsh/feishu-bot-lark，把线上 Bot 的配置删掉。
const testLarkHome = fs.mkdtempSync('/tmp/fbm-lark-test-')
process.env.FEISHU_BOT_LARK_HOME = testLarkHome

const runtimeModule = await import('../runtime.js')
const { __internals } = runtimeModule
const {
  contentTitle,
  isPlaceholderTitle,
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
} = __internals

test('contentTitle 压缩空白并截断 60 字', () => {
  assert.equal(contentTitle('  你好   世界\n再见 '), '你好 世界 再见')
  assert.equal(contentTitle('a'.repeat(80)).length, 60)
  assert.equal(contentTitle(undefined), '')
})

test('isPlaceholderTitle 识别 /new 占位标题', () => {
  assert.equal(isPlaceholderTitle('新会话 09:30'), true)
  assert.equal(isPlaceholderTitle('新会话'), true)
  assert.equal(isPlaceholderTitle('你好'), false)
})

test('prefixedTitle 给会话标题加 Bot 名称前缀并按 80 字节截断', () => {
  assert.equal(botTitlePrefix('历史老师'), '[历史老师] ')
  assert.equal(botTitlePrefix(''), '')
  assert.equal(prefixedTitle('历史老师', '帮我查下今天最新的ai新闻'), '[历史老师] 帮我查下今天最新的ai新闻')
  assert.equal(prefixedTitle('', '你好'), '你好')
  // 标题整体不超过 DSH 的 80 字节上限，且前缀完整保留。
  const title = prefixedTitle('历史老师', '字'.repeat(100))
  assert.ok(Buffer.byteLength(title, 'utf8') <= 80)
  assert.ok(title.startsWith('[历史老师] '))
  // Bot 名称过长时前缀单独截断，不保留正文。
  const longName = prefixedTitle('名'.repeat(40), '正文')
  assert.ok(Buffer.byteLength(longName, 'utf8') <= 80)
  assert.equal(longName.startsWith('['), true)
  // stripBotPrefix 只剥离指定 Bot 名称的前缀。
  assert.equal(stripBotPrefix('历史老师', '[历史老师] 早'), '早')
  assert.equal(stripBotPrefix('历史老师', '[别的Bot] 早'), '[别的Bot] 早')
  assert.equal(stripBotPrefix('', '早'), '早')
})

test('toReplyText 短文本原样返回，超长文本截断并提示', () => {
  assert.equal(toReplyText('你好'), '你好')
  const long = '字'.repeat(20_000)
  const cut = toReplyText(long)
  assert.ok(cut.includes('回复过长已截断'))
  assert.ok(Buffer.byteLength(cut, 'utf8') < Buffer.byteLength(long, 'utf8'))
})

test('toCardText 超长文本截断到卡片安全上限并提示', () => {
  assert.equal(toCardText('卡片内容'), '卡片内容')
  const cut = toCardText('字'.repeat(20_000))
  assert.ok(cut.includes('回复过长已截断'))
  assert.ok(Buffer.byteLength(cut, 'utf8') < 14_000)
})

test('buildCardJson 开启流式模式并包含 markdown 文本元素', () => {
  const card = buildCardJson('你好')
  assert.equal(card.schema, '2.0')
  assert.equal(card.config.streaming_mode, true)
  assert.equal(card.config.update_multi, true)
  assert.equal(card.config.width_mode, 'fill')
  assert.equal(card.body.elements[0].tag, 'markdown')
  assert.equal(card.body.elements[0].element_id, 'content')
  assert.equal(card.body.elements[0].content, '你好')
  assert.equal(buildCardJson('').body.elements[0].content, '收到，正在处理…')
})

test('streamTextDelta 仅提取 assistant-stream 的 text-delta', () => {
  assert.equal(streamTextDelta({
    type: 'assistant-stream',
    frame: { type: 'chunk', chunk: { type: 'text-delta', index: 0, text: '你好' } },
  }), '你好')
  assert.equal(streamTextDelta({
    type: 'assistant-stream',
    frame: { type: 'chunk', chunk: { type: 'reasoning-delta', text: '思考' } },
  }), null)
  assert.equal(streamTextDelta({ type: 'assistant-stream', frame: { type: 'start' } }), null)
  assert.equal(streamTextDelta({ type: 'event', event: { type: 'assistant/message' } }), null)
})

test('parseEventLine 解析 NDJSON 行', () => {
  assert.deepEqual(parseEventLine('{"a":1}'), { a: 1 })
  assert.equal(parseEventLine(''), null)
  assert.equal(parseEventLine('not-json'), null)
  assert.equal(parseEventLine('[1,2]') !== null, true)
})

test('commandCandidateOf 剥离群聊 @机器人 前缀', () => {
  assert.equal(commandCandidateOf('@Larks /new'), '/new')
  assert.equal(commandCandidateOf('  @机器人   你好 '), '你好')
  assert.equal(commandCandidateOf('/reset'), '/reset')
})

test('normalizeIncomingEvent 过滤非目标事件并抽取字段', () => {
  const base = {
    type: 'im.message.receive_v1',
    chat_id: 'oc_123',
    message_id: 'om_456',
    content: '你好',
    message_type: 'text',
    sender_type: 'user',
  }
  const normalized = normalizeIncomingEvent(base)
  assert.deepEqual(normalized, {
    chatId: 'oc_123',
    messageId: 'om_456',
    text: '你好',
    messageType: 'text',
    chatType: '',
    senderId: '',
    mentions: [],
  })
  assert.deepEqual(
    normalizeIncomingEvent({
      ...base,
      mentions: [{ id: 'ou_1', name: 'AI专家', key: '@_user_1', extra: '忽略' }],
    }).mentions,
    [{ id: 'ou_1', name: 'AI专家', key: '@_user_1' }],
  )
  assert.equal(normalizeIncomingEvent({ ...base, sender_type: 'bot' }), null)
  assert.equal(normalizeIncomingEvent({ ...base, type: 'im.message.reaction.created_v1' }), null)
  assert.equal(normalizeIncomingEvent({ ...base, chat_id: '' }), null)
  assert.equal(normalizeIncomingEvent({ ...base, message_id: undefined, id: 'om_alias' }).messageId, 'om_alias')
})

test('extractAssistantText 取最新助手文本', () => {
  const records = [
    { event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '最新回复' }] } } } },
    { event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '旧回复' }] } } } },
  ]
  assert.equal(extractAssistantText(records), '最新回复')
  assert.equal(extractAssistantText([]), null)
})

test('createRuntime：假 lark-cli 长连接收发消息并桥接 DSH 会话', async () => {
  const logFile = path.join(tmpDir, 'sent.log')
  const envLogFile = path.join(tmpDir, 'env.log')
  const isolatedHome = path.join(tmpDir, 'isolated-home')
  const fakeCli = path.join(tmpDir, 'fake-lark-cli.mjs')
  // 假 lark-cli：event consume 输出就绪标记与一条事件；im +messages-send 记录 stdin 文本。
  // 两个子进程都记录收到的 HOME 与自定义变量，用于验证 larkEnv 传递。
  const script = [
    '#!/usr/bin/env node',
    "import fs from 'node:fs'",
    'const args = process.argv.slice(2)',
    "if (args[0] === 'event' && args[1] === 'consume') {",
    "  fs.appendFileSync(process.env.FAKE_LARK_ENV_LOG, JSON.stringify({ kind: 'consume', home: process.env.HOME, marker: process.env.FAKE_LARK_MARKER }) + '\\n')",
    "  process.stderr.write('[event] ready event_key=' + args[2] + '\\n')",
    '  const event = {',
    "    type: 'im.message.receive_v1',",
    "    chat_id: 'oc_test_chat',",
    "    message_id: 'om_test_msg_1',",
    "    content: '你好，测试一下',",
    "    message_type: 'text',",
    "    sender_type: 'user',",
    "    chat_type: 'p2p',",
    '  }',
    '  process.stdout.write(JSON.stringify(event) + "\\n")',
    '  process.stdin.resume()',
    "  process.stdin.on('end', () => process.exit(0))",
    '  setInterval(() => {}, 1000)',
    "} else if (args[0] === 'im' && args[1] === '+messages-send') {",
    '  let body = ""',
    "  process.stdin.setEncoding('utf8')",
    "  process.stdin.on('data', (chunk) => { body += chunk })",
    "  process.stdin.on('end', () => {",
    "    fs.appendFileSync(process.env.FAKE_LARK_ENV_LOG, JSON.stringify({ kind: 'send', home: process.env.HOME, marker: process.env.FAKE_LARK_MARKER }) + '\\n')",
    '    fs.appendFileSync(process.env.FAKE_LARK_LOG, JSON.stringify({ args, body }) + "\\n")',
    "    process.stdout.write('{\"ok\":true}\\n')",
    '    process.exit(0)',
    '  })',
    "} else if (args[0] === 'api') {",
    '  let body = ""',
    "  process.stdin.setEncoding('utf8')",
    "  process.stdin.on('data', (chunk) => { body += chunk })",
    "  process.stdin.on('end', () => {",
    "    fs.appendFileSync(process.env.FAKE_LARK_ENV_LOG, JSON.stringify({ kind: 'api', home: process.env.HOME, marker: process.env.FAKE_LARK_MARKER }) + '\\n')",
    '    fs.appendFileSync(process.env.FAKE_LARK_LOG, JSON.stringify({ args, body }) + "\\n")',
    "    process.stdout.write('{\"ok\":true,\"data\":{\"reaction_id\":\"reaction_test\"}}\\n')",
    '    process.exit(0)',
    '  })',
    '} else {',
    '  process.exit(1)',
    '}',
  ].join('\n')
  fs.writeFileSync(fakeCli, script, 'utf8')
  fs.chmodSync(fakeCli, 0o755)

  process.env.FAKE_LARK_LOG = logFile
  process.env.FAKE_LARK_ENV_LOG = envLogFile
  const prompts = []
  const sessionController = {
    async create() { return { sessionId: 'session_test_1' } },
    async state() { return { cursor: 5 } },
    async rename() {},
    async selectModel() {},
    async resolveAgent() { return { error: { message: '测试中无 live agent' } } },
    async prompt(input) { prompts.push(input) },
    async wait() {
      return {
        reason: 'idle',
        output: { records: [{ event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '桥接成功' }] } } } }] },
        state: { cursor: 9 },
      }
    },
    async cancel() {},
  }
  const ctx = { get: () => undefined }
  const runtime = runtimeModule.createRuntime({
    ctx,
    bots: [{ id: 'default', name: '测试 Bot', enabled: true, appId: '', prompt: '', replyMode: 'text', model: null, workspace: null, skills: [], tools: [], output: {} }],
    secrets: { default: null },
    larkCliPath: fakeCli,
    sessionController,
    larkHome: '',
    baseEnv: { ...process.env, HOME: isolatedHome, FAKE_LARK_MARKER: 'from-lark-env' },
  })
  await runtime.ready

  // 等待长连接就绪并完成一轮处理。
  const deadline = Date.now() + 5000
  let sent = []
  while (Date.now() < deadline) {
    if (runtime.states.get('default')?.state === 'connected' && fs.existsSync(logFile)) {
      sent = fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
      if (sent.some((entry) => entry.body === '桥接成功') && sent.some((entry) => entry.args?.[0] === 'api')) break
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }

  assert.equal(runtime.states.get('default')?.state, 'connected')
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].sessionId, 'session_test_1')
  assert.equal(prompts[0].content[0].text, '你好，测试一下')
  const reply = sent.find((entry) => entry.body === '桥接成功')
  assert.ok(reply, '应当把助手回复发回飞书会话')
  assert.deepEqual(reply.args.slice(0, 3), ['im', '+messages-send', '--chat-id'])
  assert.ok(reply.args.includes('oc_test_chat'))
  assert.ok(reply.args.includes('bot'))
  // 普通文本模式：给提问消息添加 Get 表情回应，不再发送“收到，正在处理…”文本。
  const reaction = sent.find((entry) => entry.args?.[0] === 'api' && entry.args[1] === 'POST')
  assert.ok(reaction, '应当给用户的提问消息添加表情回应')
  assert.equal(reaction.args[2], '/open-apis/im/v1/messages/om_test_msg_1/reactions')
  assert.deepEqual(JSON.parse(reaction.body), { reaction_type: { emoji_type: 'Get' } })
  assert.equal(sent.some((entry) => entry.body === '收到，正在处理…'), false, '不应再发送处理提示文本')
  const envEntries = fs.readFileSync(envLogFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
  for (const kind of ['consume', 'send', 'api']) {
    const entry = envEntries.find((item) => item.kind === kind)
    assert.ok(entry, `${kind} 子进程应当被启动`)
    assert.equal(entry.home, isolatedHome, `${kind} 子进程应使用传入的 HOME`)
    assert.equal(entry.marker, 'from-lark-env', `${kind} 子进程应继承传入的环境`)
  }
  runtime.dispose()
  assert.equal(runtime.states.get('default')?.state, 'stopped')
})

test('createRuntime：存在凭据配置错误时不启动连接并显示错误', async () => {
  const markerFile = path.join(tmpDir, 'should-not-start.log')
  const fakeCli = path.join(tmpDir, 'never-run-lark-cli.mjs')
  fs.writeFileSync(fakeCli, [
    '#!/usr/bin/env node',
    "import fs from 'node:fs'",
    'fs.appendFileSync(process.env.FAKE_LARK_LOG, "started\\n")',
    'process.exit(1)',
  ].join('\n'), 'utf8')
  fs.chmodSync(fakeCli, 0o755)
  process.env.FAKE_LARK_LOG = markerFile
  const runtime = runtimeModule.createRuntime({
    ctx: { get: () => undefined },
    bots: [{ id: 'default', name: '测试 Bot', enabled: true, appId: 'cli_test_app', prompt: '', replyMode: 'text', model: null, workspace: null, skills: [], tools: [], output: {} }],
    secrets: { default: { appId: 'cli_test_app', appSecret: '' } },
    larkCliPath: fakeCli,
    larkHome: '',
    sessionController: {},
  })
  await runtime.ready
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(runtime.states.get('default')?.state, 'error')
  assert.match(runtime.states.get('default')?.error, /已配置 App ID，但未找到对应的 App Secret/)
  assert.equal(fs.existsSync(markerFile), false, '凭据配置错误时不应启动 lark-cli')
  runtime.dispose()
  assert.equal(runtime.states.get('default')?.state, 'stopped')
})

/** 写入一个支持 event / api / im 发送的假 lark-cli，供流式卡片测试使用。 */
function writeStreamingFakeCli(name, { cardCreateFails = false, cardUpdateFails = false, cardCreateDelayMs = 0 } = {}) {
  const dir = fs.mkdtempSync(path.join(tmpDir, `${name}-`))
  const logFile = path.join(dir, 'calls.log')
  const fakeCli = path.join(dir, 'fake-lark-cli.mjs')
  const script = [
    '#!/usr/bin/env node',
    "import fs from 'node:fs'",
    'const args = process.argv.slice(2)',
    `const CARD_CREATE_FAILS = ${cardCreateFails ? 'true' : 'false'}`,
    `const CARD_UPDATE_FAILS = ${cardUpdateFails ? 'true' : 'false'}`,
    `const CARD_CREATE_DELAY_MS = ${cardCreateDelayMs}`,
    'const log = (entry) => fs.appendFileSync(process.env.FAKE_LARK_LOG, JSON.stringify(entry) + "\\n")',
    "if (args[0] === 'event' && args[1] === 'consume') {",
    "  process.stderr.write('[event] ready event_key=' + args[2] + '\\n')",
    "  const event = { type: 'im.message.receive_v1', chat_id: 'oc_stream_chat', message_id: 'om_stream_msg_1', content: '流式测试', message_type: 'text', sender_type: 'user', chat_type: 'p2p' }",
    '  process.stdout.write(JSON.stringify(event) + "\\n")',
    "  process.stdin.resume()",
    "  process.stdin.on('end', () => process.exit(0))",
    '  setInterval(() => {}, 1000)',
    "} else if (args[0] === 'im' && args[1] === '+messages-send') {",
    '  let raw = ""',
    "  process.stdin.setEncoding('utf8')",
    "  process.stdin.on('data', (chunk) => { raw += chunk })",
    "  process.stdin.on('end', () => {",
    "    log({ kind: 'send', args, body: raw })",
    "    process.stdout.write('{\"ok\":true}\\n')",
    '    process.exit(0)',
    '  })',
    "} else if (args[0] === 'api') {",
    '  let raw = ""',
    "  process.stdin.setEncoding('utf8')",
    "  process.stdin.on('data', (chunk) => { raw += chunk })",
    "  process.stdin.on('end', () => {",
    '    const method = args[1]',
    '    const apiPath = args[2]',
    "    const paramsIndex = args.indexOf('--params')",
    '    const params = paramsIndex >= 0 ? JSON.parse(args[paramsIndex + 1]) : undefined',
    '    let body = undefined',
    '    try { body = raw.trim() === "" ? undefined : JSON.parse(raw) } catch {}',
    "    log({ kind: 'api', args, method, path: apiPath, params, body })",
    '    const respond = (payload, code = 0) => { process.stdout.write(JSON.stringify(payload)); process.exit(code) }',
    "    if (method === 'POST' && apiPath === '/open-apis/cardkit/v1/cards') {",
    "      if (CARD_CREATE_FAILS) return respond({ ok: false, error: { message: 'missing cardkit:card:write' } }, 1)",
    '      if (CARD_CREATE_DELAY_MS > 0) {',
    "        setTimeout(() => respond({ ok: true, data: { card_id: 'card_test_1' } }), CARD_CREATE_DELAY_MS)",
    '        return',
    '      }',
    "      return respond({ ok: true, data: { card_id: 'card_test_1' } })",
    '    }',
    "    if (method === 'POST' && apiPath === '/open-apis/im/v1/messages') return respond({ ok: true, data: { message_id: 'om_card_1' } })",
    "    if (method === 'POST' && apiPath.startsWith('/open-apis/im/v1/messages/') && apiPath.endsWith('/reactions')) return respond({ ok: true, data: { reaction_id: 'reaction_test' } })",
    "    if (method === 'PATCH' && apiPath === '/open-apis/cardkit/v1/cards/card_test_1/settings') return respond({ ok: true, data: {} })",
    "    if (method === 'PUT' && apiPath === '/open-apis/cardkit/v1/cards/card_test_1/elements/content/content') {",
    "      if (CARD_UPDATE_FAILS) return respond({ ok: false, error: { message: 'card update failed' } }, 1)",
    "      return respond({ ok: true, data: {} })",
    '    }',
    "    respond({ ok: false, error: { message: 'unexpected api ' + method + ' ' + apiPath } }, 1)",
    '  })',
    '} else {',
    '  process.exit(1)',
    '}',
  ].join('\n')
  fs.writeFileSync(fakeCli, script, 'utf8')
  fs.chmodSync(fakeCli, 0o755)
  return { fakeCli, logFile }
}

/** 带 assistant-stream 的假 sessionController：依次吐出快照、尝试开始与文本增量。 */
function makeStreamingSession({ answer, deltas = [], waitMs = 500, cursor = 5 } = {}) {
  const prompts = []
  let followRequest = null
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const sessionController = {
    async create() { return { sessionId: 'session_stream_1' } },
    async state() { return { cursor } },
    async rename() {},
    async selectModel() {},
    async resolveAgent() { return { error: { message: '测试中无 live agent' } } },
    async prompt(input) { prompts.push(input) },
    async wait() {
      await sleep(waitMs)
      return {
        reason: 'idle',
        output: { records: [{ event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: answer }] } } } }] },
        state: { cursor: cursor + 1 },
      }
    },
    async cancel() {},
    follow(request, signal) {
      followRequest = request
      return (async function* () {
        yield { type: 'snapshot', header: {}, cursor, records: [], hasMore: false, projections: {} }
        yield { type: 'assistant-stream', frame: { type: 'start', attemptId: 'attempt_1', revision: 1, startedAfterSeq: cursor, turn: 1, step: 1 } }
        await sleep(10)
        for (const text of deltas) {
          yield {
            type: 'assistant-stream',
            frame: {
              type: 'chunk', attemptId: 'attempt_1', revision: 1, index: 0, time: Date.now(),
              chunk: { type: 'text-delta', index: 0, text },
            },
          }
          await sleep(10)
        }
        await new Promise((resolve) => {
          if (signal.aborted) resolve()
          else signal.addEventListener('abort', resolve, { once: true })
        })
      })()
    },
  }
  return { sessionController, prompts, getFollowRequest: () => followRequest }
}

function readCalls(logFile) {
  if (!fs.existsSync(logFile)) return []
  return fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

async function waitForCalls(logFile, predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  let calls = []
  while (Date.now() < deadline) {
    calls = readCalls(logFile)
    if (predicate(calls)) return calls
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
  return calls
}

test('createRuntime：stream 模式用 CardKit 卡片流式输出并写入最终回答', async () => {
  // 卡片创建较慢时也不应额外发送普通文本提示或添加表情回应。
  const { fakeCli, logFile } = writeStreamingFakeCli('stream-ok', { cardCreateDelayMs: 200 })
  process.env.FAKE_LARK_LOG = logFile
  const fake = makeStreamingSession({ answer: '最终回答：全部完成', deltas: ['你好，', '流式测试'], waitMs: 600 })
  const runtime = runtimeModule.createRuntime({
    ctx: { get: () => undefined },
    bots: [{ id: 'default', name: '测试 Bot', enabled: true, appId: '', prompt: '', replyMode: 'stream', model: null, workspace: null, skills: [], tools: [], output: {} }],
    secrets: { default: null },
    larkCliPath: fakeCli,
    sessionController: fake.sessionController,
    larkHome: '',
    baseEnv: { ...process.env, HOME: path.join(tmpDir, 'stream-ok-home') },
  })
  try {
    await runtime.ready
    const calls = await waitForCalls(logFile, (all) => all.some((c) => c.kind === 'api' && c.method === 'PATCH'))
    assert.equal(runtime.states.get('default')?.state, 'connected')
    assert.equal(fake.prompts.length, 1)
    const followRequest = fake.getFollowRequest()
    assert.deepEqual(followRequest.address, { kind: 'session', sessionId: 'session_stream_1' })
    assert.equal(followRequest.assistantStream, true)

    const apiCalls = calls.filter((c) => c.kind === 'api')
    const create = apiCalls.find((c) => c.method === 'POST' && c.path === '/open-apis/cardkit/v1/cards')
    assert.ok(create, '应创建卡片实体')
    const cardJson = JSON.parse(create.body.data)
    assert.equal(cardJson.schema, '2.0')
    assert.equal(cardJson.config.streaming_mode, true)
    assert.equal(cardJson.config.update_multi, true)
    assert.equal(cardJson.body.elements[0].element_id, 'content')
    assert.equal(cardJson.body.elements[0].content, '收到，正在处理…')

    const sendCard = apiCalls.find((c) => c.method === 'POST' && c.path === '/open-apis/im/v1/messages')
    assert.ok(sendCard, '应发送引用卡片的 interactive 消息')
    assert.equal(sendCard.params.receive_id_type, 'chat_id')
    assert.equal(sendCard.body.receive_id, 'oc_stream_chat')
    assert.equal(sendCard.body.msg_type, 'interactive')
    assert.deepEqual(JSON.parse(sendCard.body.content), { type: 'card', data: { card_id: 'card_test_1' } })

    const updates = apiCalls.filter((c) => c.method === 'PUT' && c.path === '/open-apis/cardkit/v1/cards/card_test_1/elements/content/content')
    assert.ok(updates.length >= 2, `应至少包含流式更新与最终写入（实际 ${updates.length} 次）`)
    assert.ok(updates.some((c) => c.body.content.includes('流式') && !c.body.content.includes('最终回答')), '应先把流式增量写进卡片')
    assert.ok(updates.some((c) => c.body.content === '最终回答：全部完成'), '最终回答应写入卡片')
    const sequences = apiCalls.filter((c) => c.body && typeof c.body.sequence === 'number').map((c) => c.body.sequence)
    assert.deepEqual(sequences, [...sequences].sort((a, b) => a - b))
    assert.equal(new Set(sequences).size, sequences.length, 'sequence 必须严格递增')

    const settings = apiCalls.find((c) => c.method === 'PATCH' && c.path === '/open-apis/cardkit/v1/cards/card_test_1/settings')
    assert.ok(settings, '结束后应关闭流式模式')
    assert.equal(JSON.parse(settings.body.settings).config.streaming_mode, false)
    assert.equal(calls.some((c) => c.kind === 'send'), false, '卡片成功时不应再发送普通文本')
    assert.equal(apiCalls.some((c) => c.path.endsWith('/reactions')), false, '卡片成功时不应再添加表情回应')
  } finally {
    runtime.dispose()
  }
})

test('createRuntime：stream 模式卡片创建失败时回退普通文本', async () => {
  const { fakeCli, logFile } = writeStreamingFakeCli('stream-card-fail', { cardCreateFails: true })
  process.env.FAKE_LARK_LOG = logFile
  const fake = makeStreamingSession({ answer: '回退到普通文本', deltas: ['生成中'], waitMs: 200 })
  const runtime = runtimeModule.createRuntime({
    ctx: { get: () => undefined },
    bots: [{ id: 'default', name: '测试 Bot', enabled: true, appId: '', prompt: '', replyMode: 'stream', model: null, workspace: null, skills: [], tools: [], output: {} }],
    secrets: { default: null },
    larkCliPath: fakeCli,
    sessionController: fake.sessionController,
    larkHome: '',
    baseEnv: { ...process.env, HOME: path.join(tmpDir, 'stream-card-fail-home') },
  })
  try {
    await runtime.ready
    const calls = await waitForCalls(logFile, (all) => all.some((c) => c.kind === 'send' && c.body === '回退到普通文本')
      && all.some((c) => c.kind === 'api' && c.path?.endsWith('/reactions')))
    assert.equal(runtime.states.get('default')?.state, 'connected')
    assert.equal(fake.prompts.length, 1)
    assert.ok(calls.some((c) => c.kind === 'send' && c.body === '回退到普通文本'))
    const reaction = calls.find((c) => c.kind === 'api' && c.path === '/open-apis/im/v1/messages/om_stream_msg_1/reactions')
    assert.ok(reaction, '回退普通文本时应给提问消息加 Get 表情回应')
    assert.deepEqual(reaction.body, { reaction_type: { emoji_type: 'Get' } })
    assert.equal(calls.some((c) => c.kind === 'api' && c.method === 'PUT'), false, '卡片创建失败后不应再更新卡片')
    assert.equal(calls.some((c) => c.kind === 'api' && c.method === 'PATCH'), false)
  } finally {
    runtime.dispose()
  }
})

test('createRuntime：stream 模式卡片更新失败后回退普通文本', async () => {
  const { fakeCli, logFile } = writeStreamingFakeCli('stream-update-fail', { cardUpdateFails: true })
  process.env.FAKE_LARK_LOG = logFile
  const fake = makeStreamingSession({ answer: '更新失败后的最终回答', deltas: ['生成中'], waitMs: 300 })
  const runtime = runtimeModule.createRuntime({
    ctx: { get: () => undefined },
    bots: [{ id: 'default', name: '测试 Bot', enabled: true, appId: '', prompt: '', replyMode: 'stream', model: null, workspace: null, skills: [], tools: [], output: {} }],
    secrets: { default: null },
    larkCliPath: fakeCli,
    sessionController: fake.sessionController,
    larkHome: '',
    baseEnv: { ...process.env, HOME: path.join(tmpDir, 'stream-update-fail-home') },
  })
  try {
    await runtime.ready
    const calls = await waitForCalls(logFile, (all) => all.some((c) => c.kind === 'send' && c.body === '更新失败后的最终回答')
      && all.some((c) => c.kind === 'api' && c.path?.endsWith('/reactions')))
    assert.equal(runtime.states.get('default')?.state, 'connected')
    assert.ok(calls.some((c) => c.kind === 'send' && c.body === '更新失败后的最终回答'))
    assert.ok(calls.some((c) => c.kind === 'api' && c.path === '/open-apis/im/v1/messages/om_stream_msg_1/reactions' && c.body?.reaction_type?.emoji_type === 'Get'))
    assert.ok(calls.some((c) => c.kind === 'api' && c.method === 'PUT'), '应尝试过更新卡片')
    assert.equal(calls.some((c) => c.kind === 'api' && c.method === 'PATCH'), false, '更新失败后不再关闭流式模式')
  } finally {
    runtime.dispose()
  }
})

test('createRuntime：启动时给历史会话标题补 Bot 名称前缀，并保留会话真实标题', async () => {
  // 伪造一个只负责监听长连接的空壳 lark-cli。
  const dir = fs.mkdtempSync(path.join(tmpDir, 'migrate-title-'))
  const fakeCli = path.join(dir, 'fake-lark-cli.mjs')
  fs.writeFileSync(fakeCli, [
    '#!/usr/bin/env node',
    "if (process.argv[2] === 'event') {",
    "  process.stderr.write('[event] ready\\n')",
    '  process.stdin.resume()',
    "  process.stdin.on('end', () => process.exit(0))",
    '  setInterval(() => {}, 1000)',
    '} else { process.exit(1) }',
  ].join('\n'), 'utf8')
  fs.chmodSync(fakeCli, 0o755)

  // 预置旧版映射：本地记录标题不带前缀；DSH 会话真实标题被用户手动改过。
  const stateFile = process.env.FEISHU_BOT_STATE_FILE
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  if (!state.bots || typeof state.bots !== 'object') state.bots = {}
  state.bots['legacy-title-bot'] = {
    chats: {
      'legacy-title-bot:oc_legacy': {
        sessionId: 'session_legacy_title',
        title: '旧版记录的标题',
        createdAt: 1,
        prefsApplied: true,
      },
    },
    ttsPrefs: {},
  }
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2))

  const renamed = []
  const sessionController = {
    async list() {
      return { items: [{ sessionId: 'session_legacy_title', projections: { values: { title: '用户手动改过的标题' } } }] }
    },
    async rename(request) {
      renamed.push(request)
      return { title: request.title, seq: 3 }
    },
  }
  const runtime = runtimeModule.createRuntime({
    ctx: { get: () => undefined },
    bots: [{ id: 'legacy-title-bot', name: '历史老师', enabled: true, appId: '', prompt: '', replyMode: 'text', model: null, workspace: null, skills: [], tools: [], output: {} }],
    secrets: { 'legacy-title-bot': null },
    larkCliPath: fakeCli,
    larkHome: '',
    sessionController,
    baseEnv: process.env,
  })
  try {
    await runtime.ready
    assert.deepEqual(renamed, [{ sessionId: 'session_legacy_title', title: '[历史老师] 用户手动改过的标题' }])
    const migrated = JSON.parse(fs.readFileSync(stateFile, 'utf8')).bots['legacy-title-bot'].chats['legacy-title-bot:oc_legacy']
    assert.equal(migrated.title, '[历史老师] 用户手动改过的标题')
    assert.equal(migrated.titleBotName, '历史老师')
  } finally {
    runtime.dispose()
  }
})

test('createRuntime：/new 不预建空会话，首条消息到达时才创建会话并用消息内容命名', async () => {
  const dir = fs.mkdtempSync(path.join(tmpDir, 'new-title-'))
  const logFile = path.join(dir, 'calls.log')
  const fakeCli = path.join(dir, 'fake-lark-cli.mjs')
  fs.writeFileSync(fakeCli, [
    '#!/usr/bin/env node',
    "import fs from 'node:fs'",
    'const args = process.argv.slice(2)',
    "const log = (entry) => fs.appendFileSync(process.env.FAKE_LARK_LOG, JSON.stringify(entry) + '\\n')",
    "if (args[0] === 'event' && args[1] === 'consume') {",
    "  process.stderr.write('[event] ready\\n')",
    '  const events = [',
    "    { type: 'im.message.receive_v1', chat_id: 'oc_new_title', message_id: 'om_new_1', content: '/new', message_type: 'text', sender_type: 'user', chat_type: 'p2p' },",
    "    { type: 'im.message.receive_v1', chat_id: 'oc_new_title', message_id: 'om_new_2', content: '第一条消息', message_type: 'text', sender_type: 'user', chat_type: 'p2p' },",
    '  ]',
    "  for (const event of events) process.stdout.write(JSON.stringify(event) + '\\n')",
    '  process.stdin.resume()',
    "  process.stdin.on('end', () => process.exit(0))",
    '  setInterval(() => {}, 1000)',
    "} else if (args[0] === 'im' && args[1] === '+messages-send') {",
    '  let body = ""',
    "  process.stdin.setEncoding('utf8')",
    "  process.stdin.on('data', (chunk) => { body += chunk })",
    "  process.stdin.on('end', () => {",
    "    log({ kind: 'send', body })",
    "    process.stdout.write('{\"ok\":true}\\n')",
    '    process.exit(0)',
    '  })',
    '} else {',
    '  process.exit(1)',
    '}',
  ].join('\n'), 'utf8')
  fs.chmodSync(fakeCli, 0o755)

  const renamed = []
  const prompts = []
  let sessionSeq = 0
  const sessionController = {
    async create() { sessionSeq += 1; return { sessionId: `session_new_${sessionSeq}` } },
    async state() { return { cursor: 1 } },
    async cancel() {},
    async rename(request) { renamed.push(request); return { title: request.title, seq: 2 } },
    async selectModel() {},
    async resolveAgent() { return { error: { message: '测试中无 live agent' } } },
    async prompt(input) { prompts.push(input) },
    async wait() {
      return {
        reason: 'idle',
        output: { records: [{ event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '好的' }] } } } }] },
        state: { cursor: 4 },
      }
    },
  }
  const runtime = runtimeModule.createRuntime({
    ctx: { get: () => undefined },
    bots: [{ id: 'new-title-bot', name: '测试 Bot', enabled: true, appId: '', prompt: '', replyMode: 'text', model: null, workspace: null, skills: [], tools: [], output: {} }],
    secrets: { 'new-title-bot': null },
    larkCliPath: fakeCli,
    larkHome: '',
    sessionController,
    baseEnv: { ...process.env, FAKE_LARK_LOG: logFile },
  })
  try {
    await runtime.ready
    const deadline = Date.now() + 5000
    while (prompts.length < 1 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25))
    assert.equal(prompts.length, 1)
    assert.equal(prompts[0].content[0].text, '第一条消息')
    // /new 不应调用 create 预建空会话，否则该空会话会被 DSH Web 端「新会话」复用而串用人设。
    assert.equal(sessionSeq, 1, '/new 不应预建会话，仅在首条真实消息到达时创建一次')
    assert.equal(renamed.length, 1, '只应设置一次标题（首条消息内容），不出现占位标题')
    assert.equal(renamed[0].title, '[测试 Bot] 第一条消息')
    const sends = fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean)
      .map((line) => JSON.parse(line)).filter((entry) => entry.kind === 'send')
    assert.equal(
      sends.some((entry) => entry.body.includes('已开启新会话。发送任意消息即可开始新的对话。')),
      true,
      '/new 应回复确认',
    )
    assert.equal(sends.some((entry) => entry.body.includes('开启新会话失败')), false, '/new 不应报错')
  } finally {
    runtime.dispose()
  }
})

test('apply：配置 App ID / App Secret 写入凭据库与私有 lark-cli 配置，接口不回传 Secret', async () => {
  const { apply } = await import('../index.js')
  const workDir = fs.mkdtempSync(path.join(tmpDir, 'apply-'))
  // 私有 HOME 使用短路径：lark-cli 事件总线 Unix Socket 路径需不超过 100 字节。
  const larkHome = testLarkHome

  const cli = path.join(workDir, 'fake-probe-cli.mjs')
  const probeLog = path.join(workDir, 'probe.log')
  fs.writeFileSync(cli, [
    '#!/usr/bin/env node',
    "import fs from 'node:fs'",
    'const args = process.argv.slice(2)',
    "fs.appendFileSync(process.env.FAKE_PROBE_LOG, JSON.stringify({ args, home: process.env.HOME }) + '\\n')",
    "if (args[0] === 'auth' && args[1] === 'status') {",
    "  process.stdout.write(JSON.stringify({ appId: 'cli_test_app', brand: 'feishu', identities: { bot: { status: 'ready' } } }))",
    '  process.exit(0)',
    '}',
    'process.exit(1)',
  ].join('\n'), 'utf8')
  fs.chmodSync(cli, 0o755)
  process.env.FAKE_PROBE_LOG = probeLog

  const store = new Map()
  const credentials = {
    async readRecord(key) { return store.get(key) },
    async modifyRecord(key, modify) {
      const next = await modify(store.get(key))
      if (next !== undefined) store.set(key, next)
      return next
    },
    async deleteRecord(key) { store.delete(key) },
  }
  let apiHandler = null
  const ctx = {
    fiber: { entry: { config: null } },
    get(name) {
      if (name === 'webServer') {
        return { register({ handler }) { apiHandler = handler; return () => { apiHandler = null } } }
      }
      if (name === 'configEditor') {
        return { async edit(entry, mutate) { entry.config = await mutate(entry.config) } }
      }
      if (name === 'credentials') return credentials
      if (name === 'sessionController') return {}
      if (name === 'modelController') {
        return {
          async catalog() {
            return {
              default: { provider: 'minimax-cn', model: 'DeepSeek-Flash', reasoningEffort: 'max' },
              groups: [{
                id: 'minimax-cn',
                name: 'MiniMax',
                models: [{
                  id: 'DeepSeek-Flash',
                  name: 'DeepSeek Flash',
                  reasoning: {
                    efforts: [
                      { id: 'low', name: 'Low' },
                      { id: 'high', name: 'High' },
                      { id: 'max', name: 'Max' },
                    ],
                    defaultEffort: 'high',
                  },
                }],
              }],
            }
          },
        }
      }
      return undefined
    },
    effect(callback) {
      callback()
    },
  }
  const dataDir = path.join(workDir, 'data')
  const storeFile = path.join(dataDir, 'bots.json')
  const initialConfig = { dataDir, enabled: false, prompt: '', model: null, workspace: null, tools: [], larkCliPath: cli }
  ctx.fiber.entry.config = initialConfig
  apply(ctx, initialConfig)
  assert.equal(typeof apiHandler, 'function')

  /** 读取插件落盘的 bots.json（Bot 配置不再存放在补丁里）。 */
  const readStoreBots = () => JSON.parse(fs.readFileSync(storeFile, 'utf8')).bots

  async function callApi(method, pathname, body) {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')])
    req.method = method
    req.url = pathname
    const chunks = []
    let status = 0
    const res = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(Buffer.from(chunk))
        callback()
      },
    })
    res.writeHead = (code) => { status = code }
    await new Promise((resolve, reject) => {
      res.on('finish', resolve)
      res.on('error', reject)
      apiHandler(req, res)
    })
    const text = Buffer.concat(chunks).toString('utf8')
    return { status, json: text === '' ? null : JSON.parse(text) }
  }

  // 首次保存：编辑迁移出来的 default Bot，App ID 与 App Secret 成对写入。
  const saved = await callApi('POST', '/feishu-bot/api/bots', {
    id: 'default', name: '测试 Bot', enabled: false, prompt: '', model: null, workspace: null, tools: [], skills: [],
    appId: 'cli_test_app', appSecret: 'cli_secret_value',
    output: { enabled: true, fileTypes: ['.PNG', 'md'], tts: { enabled: true, voiceId: 'Robot_Armor' } },
  })
  assert.equal(saved.status, 200)
  assert.equal(saved.json.ok, true)
  assert.equal(saved.json.bot.appId, 'cli_test_app')
  assert.equal(saved.json.bot.hasAppSecret, true)
  assert.equal(saved.json.bot.output.enabled, true)
  assert.deepEqual(saved.json.bot.output.fileTypes, ['png', 'md'])
  assert.equal(saved.json.bot.output.tts.enabled, true)
  assert.equal(saved.json.bot.output.tts.voiceId, 'Robot_Armor')
  assert.equal(JSON.stringify(saved.json).includes('cli_secret_value'), false)
  assert.equal(readStoreBots()[0].appId, 'cli_test_app')
  assert.deepEqual(store.get('feishu-bot/secrets').payload.bots.default, { appId: 'cli_test_app', appSecret: 'cli_secret_value' })
  assert.equal(JSON.stringify(ctx.fiber.entry.config).includes('cli_secret_value'), false)
  // 模型目录接口返回推理级别档位与目录默认模型。
  const catalogRes = await callApi('GET', '/feishu-bot/api/catalog')
  assert.equal(catalogRes.status, 200)
  assert.deepEqual(catalogRes.json.defaultModel, { provider: 'minimax-cn', model: 'DeepSeek-Flash', reasoningEffort: 'max' })
  assert.equal(catalogRes.json.models[0].value, 'minimax-cn/DeepSeek-Flash')
  assert.deepEqual(catalogRes.json.models[0].reasoningEfforts, [
    { id: 'low', name: 'Low' },
    { id: 'high', name: 'High' },
    { id: 'max', name: 'Max' },
  ])
  assert.equal(catalogRes.json.models[0].defaultEffort, 'high')
  // 旧版补丁字段由插件自动清理（bots.json 已是唯一配置来源），保留 dataDir / larkCliPath。
  const legacyKeys = ['bots', 'credentialsRevision', 'enabled', 'prompt', 'replyMode', 'model', 'workspace', 'tools', 'appId', 'output']
  const cleanupDeadline = Date.now() + 2000
  while (legacyKeys.some((key) => key in (ctx.fiber.entry.config ?? {})) && Date.now() < cleanupDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.equal(ctx.fiber.entry.config.bots, undefined)
  assert.equal(ctx.fiber.entry.config.larkCliPath, cli)

  // 模拟插件重载：用更新后的配置再次 apply，运行时模块准备私有 lark-cli 配置。
  apply(ctx, ctx.fiber.entry.config)
  const larkConfigFile = path.join(larkHome, '.lark-cli', 'config.json')
  const deadline = Date.now() + 3000
  while (!fs.existsSync(larkConfigFile) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25))
  assert.ok(fs.existsSync(larkConfigFile), '应当写入私有 lark-cli 配置')
  const larkConfig = JSON.parse(fs.readFileSync(larkConfigFile, 'utf8'))
  assert.equal(larkConfig.apps[0].name, 'fbm-default')
  assert.equal(larkConfig.apps[0].appId, 'cli_test_app')
  assert.equal(larkConfig.apps[0].appSecret, 'cli_secret_value')

  const fetched = await callApi('GET', '/feishu-bot/api/config')
  assert.equal(fetched.status, 200)
  assert.equal(fetched.json.bots[0].replyMode, 'text')
  assert.equal(fetched.json.bots[0].hasAppSecret, true)
  assert.deepEqual(fetched.json.bots[0].output.fileTypes, ['png', 'md'])
  assert.equal(fetched.json.bots[0].output.tts.enabled, true)
  assert.equal(fetched.json.bots[0].larkCli.credentialMode, 'plugin')
  assert.equal(fetched.json.larkCli.appId, 'cli_test_app')
  assert.equal(JSON.stringify(fetched.json).includes('cli_secret_value'), false)
  const probeEntries = fs.readFileSync(probeLog, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
  assert.ok(probeEntries.some((entry) => entry.home === larkHome && entry.args.includes('auth')))

  // 改 App ID 却不填 Secret → 拒绝且不改动已保存配置。
  const rejected = await callApi('POST', '/feishu-bot/api/bots', {
    id: 'default', name: '测试 Bot', enabled: false, appId: 'cli_other_app',
  })
  assert.equal(rejected.status, 500)
  assert.match(rejected.json.error, /App ID 已变更/)
  assert.equal(readStoreBots()[0].appId, 'cli_test_app')
  assert.equal(store.get('feishu-bot/secrets').payload.bots.default.appId, 'cli_test_app')

  // 仅改其他设置、Secret 留空 → 保持原凭据。
  const kept = await callApi('POST', '/feishu-bot/api/bots', {
    id: 'default', name: '测试 Bot', enabled: false, prompt: '新提示词', replyMode: 'stream', model: null, workspace: null, tools: [], skills: [],
    appId: 'cli_test_app',
  })
  assert.equal(kept.status, 200)
  assert.equal(kept.json.bot.hasAppSecret, true)
  assert.equal(kept.json.bot.prompt, '新提示词')
  assert.equal(kept.json.bot.replyMode, 'stream')
  assert.equal(store.get('feishu-bot/secrets').payload.bots.default.appSecret, 'cli_secret_value')

  // 非法的回复方式归一化为默认 text。
  const invalidMode = await callApi('POST', '/feishu-bot/api/bots', {
    id: 'default', name: '测试 Bot', enabled: false, prompt: '新提示词', replyMode: 'bogus', appId: 'cli_test_app',
  })
  assert.equal(invalidMode.status, 200)
  assert.equal(invalidMode.json.bot.replyMode, 'text')

  // 指定模型未给推理级别时默认 max；显式给值保留；显式空字符串表示该模型不使用推理级别。
  const defaultEffort = await callApi('POST', '/feishu-bot/api/bots', {
    id: 'default', name: '测试 Bot', enabled: false, appId: 'cli_test_app',
    model: { provider: 'minimax-cn', model: 'DeepSeek-Flash' },
  })
  assert.equal(defaultEffort.status, 200)
  assert.deepEqual(defaultEffort.json.bot.model, { provider: 'minimax-cn', model: 'DeepSeek-Flash', reasoningEffort: 'max' })
  const explicitEffort = await callApi('POST', '/feishu-bot/api/bots', {
    id: 'default', name: '测试 Bot', enabled: false, appId: 'cli_test_app',
    model: { provider: 'minimax-cn', model: 'DeepSeek-Flash', reasoningEffort: 'high' },
  })
  assert.equal(explicitEffort.status, 200)
  assert.deepEqual(explicitEffort.json.bot.model, { provider: 'minimax-cn', model: 'DeepSeek-Flash', reasoningEffort: 'high' })
  const noEffort = await callApi('POST', '/feishu-bot/api/bots', {
    id: 'default', name: '测试 Bot', enabled: false, appId: 'cli_test_app',
    model: { provider: 'minimax-cn', model: 'DeepSeek-Flash', reasoningEffort: '' },
  })
  assert.equal(noEffort.status, 200)
  assert.deepEqual(noEffort.json.bot.model, { provider: 'minimax-cn', model: 'DeepSeek-Flash' })

  // 新建第二个 Bot（配置自己的凭据）成功。
  const second = await callApi('POST', '/feishu-bot/api/bots', {
    name: '第二个 Bot', enabled: true, appId: 'cli_second_app', appSecret: 'cli_second_secret',
  })
  assert.equal(second.status, 200)
  assert.notEqual(second.json.id, 'default')
  assert.equal(readStoreBots().length, 2)

  // 清空 App ID 保存（default Bot 回退 lark-cli 默认配置）。
  const cleared = await callApi('POST', '/feishu-bot/api/bots', {
    id: 'default', name: '测试 Bot', enabled: false, appId: '',
  })
  assert.equal(cleared.status, 200)
  assert.equal(cleared.json.bot.appId, '')
  assert.equal(cleared.json.bot.hasAppSecret, false)
  // default Bot 已占用 lark-cli 默认配置：再新建不配凭据的 Bot 会被拒绝。
  const clash = await callApi('POST', '/feishu-bot/api/bots', {
    name: '第三个 Bot', enabled: true, appId: '',
  })
  assert.equal(clash.status, 500)
  assert.match(clash.json.error, /默认配置/)

  // 删除第二个 Bot → 其 Secret 一并清除；只剩 default Bot。
  const removed = await callApi('POST', '/feishu-bot/api/bots/delete', { id: second.json.id })
  assert.equal(removed.status, 200)
  assert.equal(readStoreBots().length, 1)
  assert.equal(store.has('feishu-bot/secrets'), false)
  // 模拟重载：无任何已配置凭据时运行时会清理私有 lark-cli HOME。
  apply(ctx, ctx.fiber.entry.config)
  const clearDeadline = Date.now() + 3000
  while (fs.existsSync(larkConfigFile) && Date.now() < clearDeadline) await new Promise((resolve) => setTimeout(resolve, 25))
  assert.equal(fs.existsSync(larkConfigFile), false)
  // 等待 apply 触发的异步启动/清理收尾；FEISHU_BOT_LARK_HOME 保持指向测试目录直到 test.after，
  // 不能在这里恢复默认路径，否则迟到的清理会删除真实的 ~/.dsh/feishu-bot-lark。
  await new Promise((resolve) => setTimeout(resolve, 150))
  delete process.env.FAKE_PROBE_LOG
})

test('createRuntime：Bot 指定模型时传入推理级别，不支持时回退模型默认', async () => {
  const fakeCli = path.join(tmpDir, 'fake-model-cli.mjs')
  const script = [
    '#!/usr/bin/env node',
    "const args = process.argv.slice(2)",
    "if (args[0] === 'event' && args[1] === 'consume') {",
    "  process.stderr.write('[event] ready event_key=' + args[2] + '\\n')",
    '  const event = {',
    "    type: 'im.message.receive_v1',",
    "    chat_id: 'oc_model_chat',",
    "    message_id: 'om_model_1',",
    "    content: '你好',",
    "    message_type: 'text',",
    "    sender_type: 'user',",
    "    chat_type: 'p2p',",
    '  }',
    '  process.stdout.write(JSON.stringify(event) + "\\n")',
    '  process.stdin.resume()',
    "  process.stdin.on('end', () => process.exit(0))",
    '  setInterval(() => {}, 1000)',
    '} else {',
    "  process.stdin.resume()",
    "  process.stdin.on('data', () => {})",
    "  process.stdin.on('end', () => { process.stdout.write('{\"ok\":true,\"data\":{\"reaction_id\":\"r\"}}\\n'); process.exit(0) })",
    '}',
  ].join('\n')
  fs.writeFileSync(fakeCli, script, 'utf8')
  fs.chmodSync(fakeCli, 0o755)
  const selections = []
  const sessionController = {
    async create() { return { sessionId: 'session_model_1' } },
    async state() { return { cursor: 1 } },
    async rename() {},
    async selectModel(input) {
      selections.push(input)
      if (input.reasoningEffort !== undefined) throw new Error('模型不支持该推理级别')
    },
    async resolveAgent() { return { error: { message: '测试中无 live agent' } } },
    async prompt() {},
    async wait() { return { reason: 'idle', output: { records: [] }, state: { cursor: 2 } } },
    async cancel() {},
  }
  const runtime = runtimeModule.createRuntime({
    ctx: { get: () => undefined },
    bots: [{
      id: 'model-bot', name: '模型测试 Bot', enabled: true, appId: '', prompt: '', replyMode: 'text',
      model: { provider: 'minimax-cn', model: 'DeepSeek-Flash', reasoningEffort: 'max' },
      workspace: null, skills: [], tools: [], output: {},
    }],
    secrets: { 'model-bot': null },
    larkCliPath: fakeCli,
    sessionController,
    larkHome: '',
    baseEnv: { ...process.env },
  })
  try {
    await runtime.ready
    const deadline = Date.now() + 5000
    while (selections.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25))
    assert.equal(selections.length, 2)
    assert.deepEqual(selections[0], {
      sessionId: 'session_model_1', provider: 'minimax-cn', model: 'DeepSeek-Flash', reasoningEffort: 'max',
    })
    assert.deepEqual(selections[1], {
      sessionId: 'session_model_1', provider: 'minimax-cn', model: 'DeepSeek-Flash',
    })
  } finally {
    runtime.dispose()
  }
})

test('createRuntime：入站图片/文件/语音与富文本多模态投递到 DSH 会话', async () => {
  const logFile = path.join(tmpDir, 'media-sent.log')
  const fakeCli = path.join(tmpDir, 'fake-lark-cli-media.mjs')
  const script = [
    '#!/usr/bin/env node',
    "import fs from 'node:fs'",
    'const args = process.argv.slice(2)',
    'const envLog = process.env.FAKE_LARK_LOG',
    "if (args[0] === 'event' && args[1] === 'consume') {",
    "  process.stderr.write('[event] ready event_key=' + args[2] + '\\n')",
    '  const events = [',
    "    { type: 'im.message.receive_v1', chat_id: 'oc_media_chat', message_id: 'om_img_1', content: '[Image: img_test]', message_type: 'image', sender_type: 'user', chat_type: 'p2p' },",
    "    { type: 'im.message.receive_v1', chat_id: 'oc_media_chat', message_id: 'om_file_1', content: '[File]', message_type: 'file', sender_type: 'user', chat_type: 'p2p' },",
    "    { type: 'im.message.receive_v1', chat_id: 'oc_media_chat', message_id: 'om_audio_1', content: '[Audio]', message_type: 'audio', sender_type: 'user', chat_type: 'p2p' },",
    "    { type: 'im.message.receive_v1', chat_id: 'oc_media_chat', message_id: 'om_sticker_1', content: '[Sticker]', message_type: 'sticker', sender_type: 'user', chat_type: 'p2p' },",
    '  ]',
    "  for (const event of events) process.stdout.write(JSON.stringify(event) + '\\n')",
    '  process.stdin.resume()',
    '  setInterval(() => {}, 1000)',
    "} else if (args[0] === 'api' && args[1] === 'GET') {",
    "  const id = args[2].split('/').pop()",
    '  const raw = {',
    "    om_img_1: { msg_type: 'image', body: { content: JSON.stringify({ image_key: 'img_test' }) } },",
    "    om_file_1: { msg_type: 'file', body: { content: JSON.stringify({ file_key: 'file_test', file_name: '历史笔记.pdf' }) } },",
    "    om_audio_1: { msg_type: 'audio', body: { content: JSON.stringify({ file_key: 'voice_test', duration: 3200 }) } },",
    "    om_sticker_1: { msg_type: 'sticker', body: { content: JSON.stringify({ file_key: 'sticker_key' }) } },",
    '  }[id]',
    "  process.stdout.write(JSON.stringify(raw ? { ok: true, data: { items: [raw] } } : { ok: false, error: { message: 'not found' } }) + '\\n')",
    '  process.exit(0)',
    "} else if (args[0] === 'im' && args[1] === '+messages-resources-download') {",
    "  const out = args[args.indexOf('--output') + 1]",
    "  const key = args[args.indexOf('--file-key') + 1]",
    '  let target = out',
    '  let bytes = null',
    "  if (key === 'img_test') { target = out + '.png'; bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]) }",
    "  else if (key === 'file_test') { bytes = Buffer.from('%PDF-1.4\\n历史测试文件\\n', 'utf8') }",
    "  else if (key === 'voice_test') { bytes = Buffer.from('OggS-fake-voice-bytes', 'utf8') }",
    "  if (bytes === null) { process.stdout.write(JSON.stringify({ ok: false, error: { message: 'unexpected key ' + key } }) + '\\n'); process.exit(1) }",
    '  fs.writeFileSync(target, bytes)',
    "  process.stdout.write(JSON.stringify({ ok: true, data: { saved_path: target, size_bytes: bytes.length } }) + '\\n')",
    '  process.exit(0)',
    "} else if (args[0] === 'api' && args[1] === 'POST') {",
    "  process.stdout.write(JSON.stringify({ ok: true, data: { reaction_id: 'reaction_test' } }) + '\\n')",
    '  process.exit(0)',
    "} else if (args[0] === 'im' && args[1] === '+messages-send') {",
    "  let body = ''",
    "  process.stdin.setEncoding('utf8')",
    "  process.stdin.on('data', (chunk) => { body += chunk })",
    "  process.stdin.on('end', () => {",
    "    fs.appendFileSync(envLog, JSON.stringify({ args, body }) + '\\n')",
    "    process.stdout.write('{\"ok\":true}\\n')",
    '    process.exit(0)',
    '  })',
    '} else {',
    '  process.exit(1)',
    '}',
  ].join('\n')
  fs.writeFileSync(fakeCli, script, 'utf8')
  fs.chmodSync(fakeCli, 0o755)
  fs.writeFileSync(logFile, '')
  process.env.FAKE_LARK_LOG = logFile

  const prompts = []
  const renamed = []
  const uploads = []
  const asrCalls = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    asrCalls.push({ url: String(url), authorization: init?.headers?.authorization })
    return new Response(JSON.stringify({ text: '蔡伦是哪个时期的人？', duration: 3.2 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  const fileUploads = {
    async uploadStream(request) {
      const chunks = []
      for await (const chunk of request.data) chunks.push(Buffer.from(chunk))
      uploads.push({ sessionId: request.sessionId, name: request.name, buffer: Buffer.concat(chunks) })
      return { receiptId: `receipt-${uploads.length}` }
    },
  }
  const sessionController = {
    async create() { return { sessionId: 'session_media_1' } },
    async state() { return { cursor: 5 } },
    async rename(input) { renamed.push(input) },
    async selectModel() {},
    async resolveAgent() { return { error: { message: '测试中无 live agent' } } },
    async prompt(input) { prompts.push(input) },
    async wait() {
      return {
        reason: 'idle',
        output: { records: [{ event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '收到' }] } } } }] },
        state: { cursor: 9 },
      }
    },
    async cancel() {},
  }
  const ctx = {
    get: (name) => {
      if (name === 'fileUploads') return fileUploads
      if (name === 'credentials') {
        return {
          resolve: async (ref) => (ref === 'MINIMAX_API_KEY' ? { value: 'test-minimax-key' } : undefined),
        }
      }
      return undefined
    },
  }
  const runtime = runtimeModule.createRuntime({
    ctx,
    bots: [{
      id: 'media-bot', name: '媒体测试', enabled: true, appId: '', prompt: '', replyMode: 'text',
      model: null, workspace: null, skills: [], tools: [],
      output: { tts: { enabled: false, apiKeyRef: 'MINIMAX_API_KEY' } },
    }],
    secrets: { 'media-bot': null },
    larkCliPath: fakeCli,
    sessionController,
    larkHome: '',
    baseEnv: { ...process.env },
  })
  try {
    await runtime.ready
    const deadline = Date.now() + 8000
    let sent = []
    while (Date.now() < deadline) {
      if (prompts.length === 3) {
        sent = fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
        if (sent.some((entry) => entry.body.includes('暂不支持该类型的消息'))) break
      }
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    assert.equal(prompts.length, 3)

    // 1) 图片：base64 图片内容块
    assert.equal(prompts[0].content.length, 1)
    assert.equal(prompts[0].content[0].type, 'image')
    assert.equal(prompts[0].content[0].mediaType, 'image/png')
    assert.equal(prompts[0].content[0].name, 'image-1.png')
    assert.equal(Buffer.from(prompts[0].content[0].data, 'base64')[0], 0x89)

    // 2) 文件：上传回执文件块，保留原始文件名
    assert.equal(prompts[1].content.length, 1)
    assert.deepEqual(prompts[1].content[0], { type: 'file', receiptId: 'receipt-1' })
    assert.equal(uploads.length, 1)
    assert.equal(uploads[0].sessionId, 'session_media_1')
    assert.equal(uploads[0].name, '历史笔记.pdf')
    assert.ok(uploads[0].buffer.equals(Buffer.from('%PDF-1.4\n历史测试文件\n', 'utf8')))

    // 3) 语音：MiniMax 转写文本
    assert.deepEqual(prompts[2].content, [{ type: 'text', text: '蔡伦是哪个时期的人？' }])
    assert.equal(asrCalls.length, 1)
    assert.equal(asrCalls[0].url, 'https://api.minimaxi.com/v1/speech_to_text')
    assert.equal(asrCalls[0].authorization, 'Bearer test-minimax-key')

    // 4) 表情包：提示暂不支持
    assert.ok(sent.some((entry) => entry.body.includes('暂不支持该类型的消息（sticker）')), '应当回复表情包暂不支持')

    // 首条消息（图片）用于会话标题
    assert.equal(renamed[0]?.title, '[媒体测试] [图片]')
  } finally {
    globalThis.fetch = originalFetch
    runtime.dispose()
  }
})

test.after(async () => {
  await new Promise((resolve) => setTimeout(resolve, 150))
  delete process.env.FEISHU_BOT_LARK_HOME
  delete process.env.FAKE_LARK_ENV_LOG
  fs.rmSync(testLarkHome, { recursive: true, force: true })
  fs.rmSync(tmpDir, { recursive: true, force: true })
})
