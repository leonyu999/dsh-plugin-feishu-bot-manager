/**
 * 飞书 Bot 多模态输出纯函数单元测试（node --test test/）。
 * 不访问真实网络：TTS 请求使用桩 fetch 验证请求体与响应解析。
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import {
  DEFAULT_OUTPUT_FILE_TYPES,
  DEFAULT_TTS_API_KEY_REF,
  DEFAULT_TTS_MAX_CHARS,
  DEFAULT_TTS_MODEL,
  DEFAULT_TTS_VOICE,
  DEFAULT_OUTPUT_MAX_FILES,
  OUTPUT_MEDIA_LIMITS,
  classifyOutputFile,
  collectPresentedFiles,
  convertAudioToOpus,
  extractMarkdownImagePaths,
  extractVideoCover,
  formatBytes,
  normalizeOutputConfig,
  preprocessMarkdown,
  synthesizeMiniMaxSpeech,
  truncateAtSentence,
  truncateUtf8,
} from '../outputs.js'

test('normalizeOutputConfig：缺省值', () => {
  const config = normalizeOutputConfig(undefined)
  assert.equal(config.enabled, true)
  assert.deepEqual(config.fileTypes, DEFAULT_OUTPUT_FILE_TYPES)
  assert.equal(config.maxFiles, DEFAULT_OUTPUT_MAX_FILES)
  assert.equal(config.tts.enabled, false)
  assert.equal(config.tts.voiceId, DEFAULT_TTS_VOICE)
  assert.equal(config.tts.model, DEFAULT_TTS_MODEL)
  assert.equal(config.tts.apiKeyRef, DEFAULT_TTS_API_KEY_REF)
  assert.equal(config.tts.baseUrl, '')
  assert.equal(config.tts.maxChars, DEFAULT_TTS_MAX_CHARS)
})

test('normalizeOutputConfig：扩展名归一化与显式空列表', () => {
  const config = normalizeOutputConfig({ fileTypes: ['.PNG', ' JPG ', 'md', '', 'md', 'bad ext'] })
  assert.deepEqual(config.fileTypes, ['png', 'jpg', 'md'])

  const none = normalizeOutputConfig({ fileTypes: [] }, { fileTypes: ['png'] })
  assert.deepEqual(none.fileTypes, [])
  assert.equal(none.enabled, true)
})

test('normalizeOutputConfig：保留已有 TTS 隐藏字段', () => {
  const existing = {
    enabled: false,
    fileTypes: ['png'],
    maxFiles: 3,
    ffmpegPath: '/custom/ffmpeg',
    tts: {
      enabled: false,
      voiceId: 'old-voice',
      model: 'speech-2.8-hd',
      apiKeyRef: 'CUSTOM_KEY',
      baseUrl: 'https://example.test',
      maxChars: 222,
    },
  }
  const config = normalizeOutputConfig({
    enabled: true,
    fileTypes: ['html'],
    tts: { enabled: true, voiceId: 'new-voice' },
  }, existing)
  assert.equal(config.enabled, true)
  assert.deepEqual(config.fileTypes, ['html'])
  assert.equal(config.maxFiles, 3)
  assert.equal(config.ffmpegPath, '/custom/ffmpeg')
  assert.equal(config.tts.enabled, true)
  assert.equal(config.tts.voiceId, 'new-voice')
  assert.equal(config.tts.model, 'speech-2.8-hd')
  assert.equal(config.tts.apiKeyRef, 'CUSTOM_KEY')
  assert.equal(config.tts.baseUrl, 'https://example.test')
  assert.equal(config.tts.maxChars, 222)
})

test('normalizeOutputConfig：空音色回退已有值，再回退默认值', () => {
  const fromExisting = normalizeOutputConfig(
    { tts: { enabled: true, voiceId: '' } },
    { tts: { voiceId: 'existing-voice' } },
  )
  assert.equal(fromExisting.tts.voiceId, 'existing-voice')

  const fromDefault = normalizeOutputConfig({ tts: { enabled: true, voiceId: '   ' } })
  assert.equal(fromDefault.tts.voiceId, DEFAULT_TTS_VOICE)
})

test('normalizeOutputConfig：maxChars 与 maxFiles 边界', () => {
  const clamped = normalizeOutputConfig({ maxFiles: 999, tts: { maxChars: 10 } })
  assert.equal(clamped.maxFiles, 50)
  assert.equal(clamped.tts.maxChars, 50)

  const big = normalizeOutputConfig({ tts: { maxChars: 999999 } })
  assert.equal(big.tts.maxChars, 5000)
})

test('classifyOutputFile：按扩展名映射飞书消息类型', () => {
  const types = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'mp4', 'mov', 'opus', 'ogg', 'html', 'md', 'csv']
  assert.deepEqual(classifyOutputFile('/tmp/a.PNG', types), { kind: 'image', ext: 'png' })
  assert.deepEqual(classifyOutputFile('/tmp/a.jpg', types), { kind: 'image', ext: 'jpg' })
  assert.deepEqual(classifyOutputFile('/tmp/a.webp', types), { kind: 'image', ext: 'webp' })
  assert.deepEqual(classifyOutputFile('/tmp/a.bmp', types), { kind: 'image', ext: 'bmp' })
  assert.deepEqual(classifyOutputFile('/tmp/a.mp4', types), { kind: 'video', ext: 'mp4' })
  assert.deepEqual(classifyOutputFile('/tmp/a.mov', types), { kind: 'video', ext: 'mov' })
  assert.deepEqual(classifyOutputFile('/tmp/a.opus', types), { kind: 'voice', ext: 'opus' })
  assert.deepEqual(classifyOutputFile('/tmp/a.ogg', types), { kind: 'voice', ext: 'ogg' })
  assert.deepEqual(classifyOutputFile('/tmp/a.html', types), { kind: 'file', ext: 'html' })
  assert.deepEqual(classifyOutputFile('/tmp/a.tar.gz', ['tar.gz', 'gz']), { kind: 'file', ext: 'tar.gz' })
  assert.equal(classifyOutputFile('/tmp/a.png.exe', ['png']), null)
  assert.equal(classifyOutputFile('/tmp/a.exe', types), null)
  assert.equal(classifyOutputFile('/tmp/a', types), null)
})

test('collectPresentedFiles：按游标过滤、去重并保留说明', () => {
  const records = [
    { type: 'event', event: { type: 'deliverables/presented', seq: 3, data: { files: [{ path: '/tmp/a.png', description: '旧说明' }] } } },
    { type: 'event', event: { type: 'deliverables/presented', seq: 4, data: { files: [{ path: '/tmp/b.html' }] } } },
    { type: 'event', event: { type: 'deliverables/presented', seq: 5, data: { files: [{ path: '/tmp/a.png', description: '新说明' }] } } },
    { type: 'event', event: { type: 'assistant/message', seq: 6, data: {} } },
  ]
  assert.deepEqual(collectPresentedFiles(records, 3), [
    { path: '/tmp/b.html', description: '' },
    { path: '/tmp/a.png', description: '新说明' },
  ])
  assert.deepEqual(collectPresentedFiles(records, 99), [])
})

test('extractMarkdownImagePaths：只识别本地图片语法并跳过远程链接', () => {
  const text = [
    '![图表](/tmp/chart.png)',
    '[报告](./out/报告.html "标题")',
    '![空格路径](</tmp/a b.csv>)',
    '[远程](https://example.com/a.png)',
    '![远程图片](https://example.com/a.png)',
    '[数据](data:text/plain,abc)',
    '[锚点](#section)',
    '[本地文件](file:///tmp/%E6%B5%8B%E8%AF%95.md)',
    '![本地图片](file:///tmp/%E6%B5%8B%E8%AF%95.png)',
    '```md',
    '![代码块示例](/tmp/code-only.png)',
    '```',
    '行内代码中的 `![示例](/tmp/inline-only.png)` 不算输出。',
    '    ![缩进代码示例](/tmp/indented-only.png)',
    '纯文本 /tmp/not-a-link.png',
  ].join('\n')
  assert.deepEqual(extractMarkdownImagePaths(text), [
    '/tmp/chart.png',
    '/tmp/a b.csv',
    '/tmp/测试.png',
  ])
})

test('preprocessMarkdown：清洗朗读文本', () => {
  const raw = [
    '## 标题',
    '',
    '**加粗**与*斜体*，[链接文字](https://example.com)与 `代码`。',
    '',
    '![图片](/tmp/a.png)',
    '',
    '```js',
    'console.log("not spoken")',
    '```',
    '',
    '| a | b |',
    '| - | - |',
    '',
    '- 列表项一',
    '2. 列表项二',
  ].join('\n')
  const cleaned = preprocessMarkdown(raw)
  assert.ok(!cleaned.includes('not spoken'))
  assert.ok(!cleaned.includes('| a |'))
  assert.ok(!cleaned.includes('图片'))
  assert.ok(cleaned.includes('链接文字'))
  assert.ok(cleaned.includes('加粗与斜体'))
  assert.ok(cleaned.includes('列表项一'))
})

test('truncateAtSentence：句末截断与超长硬截断', () => {
  assert.equal(truncateAtSentence('短句。', 10), '短句。')
  assert.equal(truncateAtSentence('第一句。第二句。第三句。', 8), '第一句。第二句。后续内容已省略。')
  assert.equal(truncateAtSentence('没有句号的超长文本', 4), '没有句号后续内容已省略。')
})

test('formatBytes 与媒体上限', () => {
  assert.equal(formatBytes(512), '512 B')
  assert.equal(formatBytes(2048), '2.0 KB')
  assert.equal(formatBytes(10 * 1024 * 1024), '10.0 MB')
  assert.equal(OUTPUT_MEDIA_LIMITS.image, 10 * 1024 * 1024)
  assert.equal(OUTPUT_MEDIA_LIMITS.video, 30 * 1024 * 1024)
  assert.equal(OUTPUT_MEDIA_LIMITS.file, 30 * 1024 * 1024)
})

test('truncateUtf8：按字节截断且不切坏多字节字符', () => {
  assert.equal(truncateUtf8('abcdef', 4), 'abcd')
  assert.equal(truncateUtf8('中文中文', 7), '中文')
  assert.equal(truncateUtf8('中文', 6), '中文')
  assert.equal(truncateUtf8('', 10), '')
})

test('synthesizeMiniMaxSpeech：解析 hex 音频并传递参数', async () => {
  const originalFetch = globalThis.fetch
  let captured
  globalThis.fetch = async (url, init) => {
    captured = { url, init, body: JSON.parse(init.body) }
    return new Response(JSON.stringify({
      base_resp: { status_code: 0, status_msg: 'success' },
      data: { audio: '494433' },
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  try {
    const result = await synthesizeMiniMaxSpeech({
      text: '你好。',
      voiceId: 'voice-1',
      model: 'speech-2.8-turbo',
      baseUrl: 'https://api.example.test/',
      apiKey: 'key-123',
    })
    assert.equal(captured.url, 'https://api.example.test/v1/t2a_v2')
    assert.equal(captured.init.method, 'POST')
    assert.equal(captured.init.headers.authorization, 'Bearer key-123')
    assert.equal(captured.body.output_format, 'hex')
    assert.equal(captured.body.audio_setting.format, 'mp3')
    assert.equal(captured.body.voice_setting.voice_id, 'voice-1')
    assert.equal(captured.body.text, '你好。')
    assert.equal(result.format, 'mp3')
    assert.equal(result.buffer.toString('hex'), '494433')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('synthesizeMiniMaxSpeech：错误响应抛出中文错误', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({
    base_resp: { status_code: 1004, status_msg: 'authentication failed' },
  }), { status: 200, headers: { 'content-type': 'application/json' } })
  try {
    await assert.rejects(
      () => synthesizeMiniMaxSpeech({
        text: '你好。',
        voiceId: 'voice-1',
        model: 'speech-2.8-turbo',
        baseUrl: 'https://api.example.test',
        apiKey: 'bad',
      }),
      /语音合成服务返回错误（1004：authentication failed）/,
    )
  } finally {
    globalThis.fetch = originalFetch
  }
})

/** 构造一段正弦波 PCM WAV，用于测试真实的音频转码。 */
function buildSineWav(sampleRate = 8000, seconds = 0.3) {
  const samples = new Int16Array(Math.floor(sampleRate * seconds))
  for (let i = 0; i < samples.length; i++) {
    samples[i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 12000)
  }
  const pcm = Buffer.from(samples.buffer)
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + pcm.length, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([header, pcm])
}

test('convertAudioToOpus：缺少 ffmpeg 或输入无效时安全返回 null', async () => {
  assert.equal(await convertAudioToOpus(Buffer.alloc(0)), null)
  const missing = await convertAudioToOpus(Buffer.from('not audio'), { ffmpegPath: '/definitely/missing/ffmpeg' })
  assert.equal(missing, null)
})

test('convertAudioToOpus：有带 libopus 的 ffmpeg 时输出 Ogg Opus', async (t) => {
  let hasOpus = false
  try {
    hasOpus = execFileSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' }).includes('libopus')
  } catch {
    hasOpus = false
  }
  if (!hasOpus) {
    t.skip('当前环境没有带 libopus 的 ffmpeg')
    return
  }
  const opus = await convertAudioToOpus(buildSineWav(), { inputExtension: 'wav' })
  assert.ok(opus !== null, '应当转码为 Ogg Opus')
  assert.equal(opus.subarray(0, 4).toString('ascii'), 'OggS')
})

test('extractVideoCover：无效视频返回 null，不抛出', async () => {
  assert.equal(await extractVideoCover(Buffer.from('not a video'), { inputExtension: 'mp4' }), null)
})
