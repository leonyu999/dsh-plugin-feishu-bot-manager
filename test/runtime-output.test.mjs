/**
 * 飞书 Bot 多模态输出集成测试（node --test test/）。
 *
 * 使用假 lark-cli 与假 sessionController 驱动完整轮次，验证：
 * - present 交付文件与回复中的本地 Markdown 图片按白名单、大小限制发送；
 * - 原生图片消息失败后回退为文件消息；
 * - TTS 合成后回退为 MP3 文件消息，/tts only 模式下不发送文本；
 * - /tts 命令会持久化会话级语音模式。
 *
 * 全程使用临时目录，不触碰真实 runtime-state.json 或飞书连接。
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'feishu-bot-output-state-'))
process.env.FEISHU_BOT_STATE_FILE = path.join(stateDir, 'runtime-state.json')

const pluginDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const runtimeModule = await import(pathToFileURL(path.join(pluginDir, 'runtime.js')).href)

test.after(async () => {
  await fs.rm(stateDir, { recursive: true, force: true })
})

const FAKE_CLI = [
  '#!/usr/bin/env node',
  "import fs from 'node:fs'",
  'const args = process.argv.slice(2)',
  "const logPath = process.env.FAKE_LARK_LOG",
  "const log = (entry) => fs.appendFileSync(logPath, JSON.stringify(entry) + '\\n')",
  "if (args[0] === 'event' && args[1] === 'consume') {",
  "  process.stderr.write('[event] ready\\n')",
  '  if (process.env.FAKE_LARK_EVENT) process.stdout.write(process.env.FAKE_LARK_EVENT + "\\n")',
  '  process.stdin.resume()',
  "  process.stdin.on('end', () => process.exit(0))",
  '  setInterval(() => {}, 1000)',
  "} else if (args[0] === 'im' && args[1] === '+messages-send') {",
  '  let body = ""',
  "  process.stdin.setEncoding('utf8')",
  "  process.stdin.on('data', (chunk) => { body += chunk })",
  "  process.stdin.on('end', () => {",
  "    const mediaFlags = ['--image', '--file', '--audio', '--video']",
  '    let flag = null; let value = null',
  '    for (let i = 0; i < args.length; i++) {',
  '      if (mediaFlags.includes(args[i])) { flag = args[i]; value = args[i + 1] }',
  '    }',
  '    const exists = flag === null ? null : fs.existsSync(value)',
  '    log({ kind: "send", args, body, cwd: process.cwd(), exists })',
  '    if (flag !== null && process.env.FAKE_LARK_FAIL_FLAG === flag) {',
  '      process.stdout.write(JSON.stringify({ ok: false, error: { message: "simulated media failure" } }) + "\\n")',
  '      process.exit(1)',
  '    }',
  '    process.stdout.write(JSON.stringify({ ok: true, data: { message_id: "om_sent" } }) + "\\n")',
  '    process.exit(0)',
  '  })',
  "} else if (args[0] === 'api') {",
  '  let body = ""',
  "  process.stdin.setEncoding('utf8')",
  "  process.stdin.on('data', (chunk) => { body += chunk })",
  "  process.stdin.on('end', () => {",
  '    const method = args[1]; const apiPath = args[2]',
  '    let data = {}',
  "    if (apiPath.includes('/cardkit/v1/cards') && method === 'POST') data = { card_id: 'card_test_output' }",
  "    if (apiPath.includes('/reactions')) data = { reaction_id: 'reaction_test' }",
  '    log({ kind: "api", args, body, cwd: process.cwd() })',
  '    process.stdout.write(JSON.stringify({ ok: true, data }) + "\\n")',
  '    process.exit(0)',
  '  })',
  '} else {',
  '  process.exit(1)',
  '}',
].join('\n')

async function waitFor(check, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await check()
    if (value !== undefined && value !== false) return value
    if (Date.now() > deadline) throw new Error('等待条件超时')
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

function readLog(file) {
  if (!fsSync.existsSync(file)) return []
  return fsSync.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

function seedTtsPref(botId, chatId, mode) {
  const file = process.env.FEISHU_BOT_STATE_FILE
  let state = { bots: {} }
  if (fsSync.existsSync(file)) state = JSON.parse(fsSync.readFileSync(file, 'utf8'))
  if (!state.bots || typeof state.bots !== 'object') state.bots = {}
  if (!state.bots[botId] || typeof state.bots[botId] !== 'object') state.bots[botId] = { chats: {}, ttsPrefs: {} }
  if (!state.bots[botId].ttsPrefs || typeof state.bots[botId].ttsPrefs !== 'object') state.bots[botId].ttsPrefs = {}
  state.bots[botId].ttsPrefs[`${botId}:${chatId}`] = mode
  fsSync.writeFileSync(file, JSON.stringify(state, null, 2))
}

async function makeFixture({
  suffix,
  eventText,
  files = {},
  presented = [],
  answer = '',
  output = {},
  failFlag,
}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `feishu-bot-output-${suffix}-`))
  const workdir = path.join(dir, 'work')
  await fs.mkdir(workdir, { recursive: true })
  const absolute = {}
  for (const [name, content] of Object.entries(files)) {
    const filePath = path.isAbsolute(name) ? name : path.join(workdir, name)
    await fs.mkdir(path.dirname(filePath), { recursive: true })
    await fs.writeFile(filePath, content)
    absolute[name] = filePath
  }
  const fakeCli = path.join(dir, 'fake-lark-cli.mjs')
  await fs.writeFile(fakeCli, FAKE_CLI, 'utf8')
  await fs.chmod(fakeCli, 0o755)
  const logFile = path.join(dir, 'lark.log')
  const chatId = `oc_${suffix}`
  const messageId = `om_${suffix}`
  const sessionId = `session_${suffix}`
  const event = JSON.stringify({
    type: 'im.message.receive_v1',
    chat_id: chatId,
    message_id: messageId,
    content: eventText,
    message_type: 'text',
    sender_type: 'user',
    chat_type: 'p2p',
  })

  const presentedRecords = presented.map((name) => ({
    path: absolute[name] ?? path.join(workdir, name),
    description: name,
  }))
  const records = [
    { type: 'event', event: { type: 'deliverables/presented', seq: 6, data: { files: presentedRecords } } },
    { type: 'event', event: { type: 'assistant/message', seq: 7, data: { message: { content: [{ type: 'text', text: answer }] } } } },
  ]
  const prompts = []
  const agent = { ctx: {}, session: { header: { cwd: workdir } } }
  const sessionController = {
    async state() { return { cursor: 5 } },
    async create() { return { sessionId } },
    async rename() {},
    async selectModel() {},
    async resolveAgent() { return { agent } },
    async prompt(input) { prompts.push(input) },
    async wait() {
      return { reason: 'idle', output: { records: records.slice().reverse() }, state: { cursor: 7 } }
    },
    async events() { return { records, hasMore: false, cursor: 7 } },
    async cancel() {},
  }
  const ctx = {
    get(name) {
      if (name === 'agents') return { get: (id) => (id === sessionId ? agent : undefined) }
      if (name === 'credentials') {
        return {
          async resolve(ref) {
            return ref === 'MINIMAX_API_KEY' ? { value: 'test-key' } : undefined
          },
        }
      }
      return undefined
    },
  }
  const runtime = runtimeModule.createRuntime({
    ctx,
    bots: [{
      id: 'bot-1',
      name: '测试 Bot',
      enabled: true,
      appId: '',
      prompt: '',
      replyMode: 'text',
      model: null,
      workspace: null,
      skills: [],
      tools: [],
      output: { enabled: true, fileTypes: [], ...output },
    }],
    secrets: { 'bot-1': null },
    larkCliPath: fakeCli,
    larkHome: '',
    sessionController,
    baseEnv: {
      ...process.env,
      FAKE_LARK_LOG: logFile,
      FAKE_LARK_EVENT: event,
      ...(failFlag === undefined ? {} : { FAKE_LARK_FAIL_FLAG: failFlag }),
    },
  })
  await runtime.ready
  return {
    chatId,
    messageId,
    workdir,
    prompts,
    log: () => readLog(logFile),
    waitForLog: (predicate, timeout = 6000) => waitFor(() => {
      const entries = readLog(logFile)
      return predicate(entries) ? entries : false
    }, timeout),
    async dispose() {
      runtime.dispose()
      await new Promise((resolve) => setTimeout(resolve, 60))
      await fs.rm(dir, { recursive: true, force: true })
    },
  }
}

test('runtime：发送 present 文件与本地 Markdown 图片，忽略白名单外文件并提示超限', async () => {
  const fixture = await makeFixture({
    suffix: 'basic',
    eventText: '请把图表发给我',
    files: {
      'card.png': Buffer.from('png-card'),
      'linked.png': Buffer.from('png-linked'),
      'report.md': Buffer.from('# 报告'),
      'ignored.exe': Buffer.from('exe'),
      'big.png': Buffer.alloc(10 * 1024 * 1024 + 1),
      '../outside.png': Buffer.from('outside'),
    },
    presented: ['card.png', 'report.md', 'ignored.exe', 'big.png'],
    answer: '已完成。\n![链接图](linked.png)\n![外部图](../outside.png)',
    output: { fileTypes: ['png', 'md'] },
  })
  try {
    const log = await fixture.waitForLog((entries) => entries.some((entry) => entry.kind === 'send' && entry.body.includes('部分输出未能发送到飞书')))
    const media = log.filter((entry) => entry.kind === 'send' && entry.args.some((arg) => ['--image', '--file', '--audio', '--video'].includes(arg)))
    const imageCard = media.find((entry) => entry.args.includes('--image') && entry.args.includes('./card.png'))
    const markdownImage = media.find((entry) => entry.args.includes('--image') && entry.args.includes('./linked.png'))
    const reportFile = media.find((entry) => entry.args.includes('--file') && entry.args.includes('./report.md'))
    assert.ok(imageCard, 'present 的 png 应以图片消息发送')
    assert.ok(markdownImage, '回复中的本地 Markdown 图片应以图片消息发送')
    assert.ok(reportFile, 'present 的 md 应以文件消息发送')
    assert.equal(imageCard.exists, true, '图片文件应位于 lark-cli 工作目录内')
    assert.equal(markdownImage.exists, true)
    assert.equal(reportFile.exists, true)
    assert.equal(media.some((entry) => entry.args.some((arg) => String(arg).includes('ignored.exe'))), false, '白名单外文件不应发送')
    assert.equal(media.some((entry) => entry.args.some((arg) => String(arg).includes('outside.png'))), false, '工作区外的 Markdown 图片不应发送')
    assert.equal(media.some((entry) => entry.args.includes('./big.png')), false, '超过图片大小上限的文件不应尝试发送')
    const notice = log.find((entry) => entry.kind === 'send' && entry.body.includes('部分输出未能发送到飞书'))
    assert.match(notice.body, /big\.png.*图片大小超过飞书上限/)
    assert.ok(log.some((entry) => entry.kind === 'send' && entry.body.includes('已完成。')))
  } finally {
    await fixture.dispose()
  }
})

test('runtime：原生图片消息发送失败时回退为文件消息', async () => {
  const fixture = await makeFixture({
    suffix: 'fallback',
    eventText: '发图',
    files: { 'chart.png': Buffer.from('png-data') },
    presented: ['chart.png'],
    answer: '图片在这里。',
    output: { fileTypes: ['png'] },
    failFlag: '--image',
  })
  try {
    const log = await fixture.waitForLog((entries) => {
      const media = entries.filter((entry) => entry.kind === 'send' && entry.args.some((arg) => ['--image', '--file'].includes(arg)))
      return media.some((entry) => entry.args.includes('--image')) && media.some((entry) => entry.args.includes('--file'))
    })
    const media = log.filter((entry) => entry.kind === 'send' && entry.args.some((arg) => ['--image', '--file'].includes(arg)))
    const imageAttempt = media.find((entry) => entry.args.includes('--image'))
    const fileFallback = media.find((entry) => entry.args.includes('--file'))
    assert.ok(imageAttempt, '应先尝试图片消息')
    assert.ok(fileFallback, '图片失败后应回退文件消息')
    assert.ok(fileFallback.args.includes('./chart.png'))
    assert.equal(fileFallback.exists, true)
    assert.equal(log.some((entry) => entry.kind === 'send' && entry.body.includes('部分输出未能发送到飞书')), false, '成功回退不应提示失败')
  } finally {
    await fixture.dispose()
  }
})

test('runtime：TTS 仅语音模式不发送文本，无可用 Opus 时回退 MP3 文件', async () => {
  seedTtsPref('bot-1', 'oc_tts_voice', 'voice')
  const originalFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) })
    return new Response(JSON.stringify({
      base_resp: { status_code: 0, status_msg: 'success' },
      data: { audio: Buffer.from('not-real-mp3').toString('hex') },
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const fixture = await makeFixture({
    suffix: 'tts_voice',
    eventText: '给我讲一句语音',
    answer: '这是语音回复内容。',
    output: { fileTypes: [], tts: { enabled: true, voiceId: 'Robot_Armor' } },
  })
  try {
    const log = await fixture.waitForLog((entries) => entries.some((entry) => entry.kind === 'send' && entry.args.includes('--file') && entry.args.includes('./回复语音.mp3')))
    const media = log.filter((entry) => entry.kind === 'send' && entry.args.some((arg) => ['--audio', '--file'].includes(arg)))
    const voiceFallback = media.find((entry) => entry.args.includes('--file') && entry.args.includes('./回复语音.mp3'))
    assert.ok(voiceFallback, '无法转 Opus 时应发送 MP3 文件')
    assert.equal(voiceFallback.exists, true)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].body.voice_setting.voice_id, 'Robot_Armor')
    assert.equal(calls[0].body.text, '这是语音回复内容。')
    assert.equal(log.some((entry) => entry.kind === 'send' && entry.body.includes('这是语音回复内容。')), false, '仅语音模式下不应发送文本回复')
  } finally {
    globalThis.fetch = originalFetch
    await fixture.dispose()
  }
})

test('runtime：/tts only 切换并持久化会话级语音模式，不触发 Agent 轮次', async () => {
  const fixture = await makeFixture({
    suffix: 'tts_cmd',
    eventText: '/tts only',
    answer: '',
    output: { fileTypes: [], tts: { enabled: true } },
  })
  try {
    const log = await fixture.waitForLog((entries) => entries.some((entry) => entry.kind === 'send' && entry.body.includes('已切换为仅语音模式')))
    const reply = log.find((entry) => entry.kind === 'send' && entry.body.includes('已切换为仅语音模式'))
    assert.ok(reply)
    assert.equal(fixture.prompts.length, 0, '/tts 命令不应发送给会话')
    const state = JSON.parse(fsSync.readFileSync(process.env.FEISHU_BOT_STATE_FILE, 'utf8'))
    assert.equal(state.bots['bot-1'].ttsPrefs[`bot-1:${fixture.chatId}`], 'voice')
  } finally {
    await fixture.dispose()
  }
})
