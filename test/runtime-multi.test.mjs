/**
 * 飞书 Bot 多实例集成测试：两个 Bot 共享同一个假 lark-cli，
 * 验证各自独立长连接、聊天映射按 Bot 隔离、--profile 按凭据注入。
 * 运行：node --test test/
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs from 'node:fs'
import fsSync from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const pluginDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-bot-multi-state-'))
process.env.FEISHU_BOT_STATE_FILE = path.join(stateDir, 'runtime-state.json')
const runtimeModule = await import(pathToFileURL(path.join(pluginDir, 'runtime.js')).href)

test.after(async () => {
  fs.rmSync(stateDir, { recursive: true, force: true })
})

const FAKE_CLI = [
  '#!/usr/bin/env node',
  "import fs from 'node:fs'",
  'const argv = process.argv.slice(2)',
  "const profile = argv[0] === '--profile' ? argv[1] : null",
  "const args = argv[0] === '--profile' ? argv.slice(2) : argv",
  "const log = (entry) => fs.appendFileSync(process.env.FAKE_LARK_LOG, JSON.stringify({ ...entry, profile }) + '\\n')",
  "if (args[0] === 'event' && args[1] === 'consume') {",
  "  log({ kind: 'consume', args })",
  "  process.stderr.write('[event] ready\\n')",
  '  if (process.env.FAKE_LARK_EVENT) process.stdout.write(process.env.FAKE_LARK_EVENT + "\\n")',
  '  process.stdin.resume()',
  "  process.stdin.on('end', () => process.exit(0))",
  '  setInterval(() => {}, 1000)',
  "} else if (args[0] === 'im' && args[1] === '+messages-send') {",
  "  log({ kind: 'send', args, body: '' })",
  '  process.stdout.write(JSON.stringify({ ok: true, data: { message_id: "om_ok" } }) + "\\n")',
  '  process.exit(0)',
  "} else if (args[0] === 'api') {",
  "  log({ kind: 'api', args, body: '' })",
  "  const data = args[2]?.includes('/reactions') ? { reaction_id: 'r' } : {}",
  '  process.stdout.write(JSON.stringify({ ok: true, data }) + "\\n")',
  '  process.exit(0)',
  '} else {',
  '  process.exit(1)',
  '}',
].join('\n')

async function waitFor(check, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = check()
    if (value !== undefined && value !== false) return value
    if (Date.now() > deadline) throw new Error('等待条件超时')
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

test('createRuntime：两个 Bot 并行收发，聊天映射与 profile 按 Bot 隔离', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-bot-multi-'))
  let runtime = null
  try {
    const fakeCli = path.join(dir, 'fake-lark-cli.mjs')
    fs.writeFileSync(fakeCli, FAKE_CLI, 'utf8')
    fs.chmodSync(fakeCli, 0o755)
    const logFile = path.join(dir, 'lark.log')
    const event = JSON.stringify({
      type: 'im.message.receive_v1',
      chat_id: 'oc_shared',
      message_id: 'om_shared_1',
      content: '你们好',
      message_type: 'text',
      sender_type: 'user',
      chat_type: 'p2p',
    })
    const prompts = []
    const renamed = []
    let sessionSeq = 0
    const sessionController = {
      async state() { return { cursor: 5 } },
      async create() { sessionSeq += 1; return { sessionId: `session_${sessionSeq}` } },
      async rename(request) { renamed.push(request); return { title: request.title, seq: 2 } },
      async selectModel() {},
      async resolveAgent() { return { error: { message: '测试中无 live agent' } } },
      async prompt(input) { prompts.push(input) },
      async wait() {
        return {
          reason: 'idle',
          output: { records: [{ event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '回复' }] } } } }] },
          state: { cursor: 9 },
        }
      },
      async cancel() {},
    }
    const ctx = { get: () => undefined }
    runtime = runtimeModule.createRuntime({
      ctx,
      bots: [
        { id: 'bot-a', name: 'Bot A', enabled: true, appId: 'cli_app_a', prompt: '', replyMode: 'text', model: null, workspace: null, skills: [], tools: [], output: {} },
        { id: 'bot-b', name: 'Bot B', enabled: true, appId: '', prompt: '', replyMode: 'text', model: null, workspace: null, skills: [], tools: [], output: {} },
        { id: 'bot-c', name: 'Bot C（缺 Secret）', enabled: true, appId: 'cli_app_c', prompt: '', replyMode: 'text', model: null, workspace: null, skills: [], tools: [], output: {} },
      ],
      secrets: {
        'bot-a': { appId: 'cli_app_a', appSecret: 'secret-a' },
        'bot-b': null,
        'bot-c': { appId: 'cli_app_c', appSecret: '' },
      },
      larkCliPath: fakeCli,
      larkHome: '/tmp/fbm-multi-home',
      sessionController,
      baseEnv: { ...process.env, FAKE_LARK_LOG: logFile, FAKE_LARK_EVENT: event, FEISHU_BOT_LARK_HOME: '/tmp/fbm-multi-home' },
    })
    await runtime.ready

    // bot-c 配置了 App ID 但缺 Secret → error 且不启动；其余两个建立长连接。
    const connected = await waitFor(() => {
      const a = runtime.states.get('bot-a')
      const b = runtime.states.get('bot-b')
      return a?.state === 'connected' && b?.state === 'connected' ? true : false
    })
    assert.equal(connected, true)
    assert.equal(runtime.states.get('bot-c')?.state, 'error')
    assert.match(runtime.states.get('bot-c')?.error ?? '', /未找到对应的 App Secret/)

    // 两个 consume 进程各自收到同一事件，按 Bot 隔离建会话并提交。
    await waitFor(() => prompts.length >= 2)
    await waitFor(() => {
      const entries = fsSync.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
      return entries.filter((entry) => entry.kind === 'send').length >= 2
    })
    assert.equal(prompts.length, 2)
    assert.notEqual(prompts[0].sessionId, prompts[1].sessionId)
    assert.deepEqual(
      renamed.map((item) => item.title).sort(),
      ['[Bot A] 你们好', '[Bot B] 你们好'],
      '每个 Bot 的会话标题应带上各自名称前缀',
    )
    for (const prompt of prompts) {
      assert.equal(prompt.content[0].text, '你们好')
    }

    const entries = fsSync.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
    const consumeProfiles = entries.filter((entry) => entry.kind === 'consume').map((entry) => entry.profile).sort()
    assert.deepEqual(consumeProfiles, ['fbm-bot-a', null], 'bot-a 带 profile，bot-b 用默认配置')
    const sends = entries.filter((entry) => entry.kind === 'send')
    assert.equal(sends.length, 2)
    assert.ok(sends.every((entry) => entry.args.includes('--chat-id') && entry.args.includes('oc_shared')))
    assert.equal(sends.filter((entry) => entry.profile === 'fbm-bot-a').length, 1, '只有 bot-a 的发送带 --profile')

    runtime.dispose()
    assert.equal(runtime.states.get('bot-a')?.state, 'stopped')
    assert.equal(runtime.states.get('bot-b')?.state, 'stopped')
    assert.equal(runtime.states.get('bot-c')?.state, 'stopped')
    } finally {
      runtime?.dispose()
      await new Promise((resolve) => setTimeout(resolve, 80))
      fs.rmSync(dir, { recursive: true, force: true })
    }
})
