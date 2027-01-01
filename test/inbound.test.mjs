/**
 * 入站多模态辅助模块单元测试。
 * 运行：node --test test/
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import {
  detectImageMediaType,
  imageExtension,
  sanitizeInboundFilename,
  parseInboundMessage,
  transcribeWithMiniMax,
} from '../inbound.js'

test('detectImageMediaType 按魔数识别 PNG/JPEG/WebP/GIF', () => {
  assert.equal(detectImageMediaType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])), 'image/png')
  assert.equal(detectImageMediaType(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])), 'image/jpeg')
  assert.equal(detectImageMediaType(Buffer.from('GIF89a000000', 'ascii')), 'image/gif')
  assert.equal(detectImageMediaType(Buffer.from('RIFF0000WEBP', 'ascii')), 'image/webp')
  assert.equal(detectImageMediaType(Buffer.from('not an image at all', 'utf8')), null)
  assert.equal(detectImageMediaType(Buffer.alloc(4)), null)
  assert.equal(imageExtension('image/png'), 'png')
  assert.equal(imageExtension('image/jpeg'), 'jpg')
  assert.equal(imageExtension('application/octet-stream'), 'bin')
})

test('sanitizeInboundFilename 去除路径与控制字符并保留扩展名截断', () => {
  assert.equal(sanitizeInboundFilename('../../etc/passwd', 'x.bin'), 'passwd')
  assert.equal(sanitizeInboundFilename('C:\\temp\\报告.pdf', 'x.bin'), '报告.pdf')
  assert.equal(sanitizeInboundFilename('', 'fallback.txt'), 'fallback.txt')
  assert.equal(sanitizeInboundFilename('..', 'fallback.txt'), 'fallback.txt')
  assert.equal(sanitizeInboundFilename('a\u0000b\nc.txt', 'x.bin'), 'abc.txt')
  const longName = `${'长'.repeat(200)}.docx`
  const cleaned = sanitizeInboundFilename(longName, 'x.bin')
  assert.ok(cleaned.length <= 120)
  assert.ok(cleaned.endsWith('.docx'))
})

test('parseInboundMessage 解析 image/file/audio/media 消息', () => {
  assert.deepEqual(
    parseInboundMessage('image', JSON.stringify({ image_key: 'img_key_1' })),
    { items: [{ type: 'image', key: 'img_key_1', name: 'image' }], preview: '[图片]' },
  )
  assert.deepEqual(
    parseInboundMessage('file', JSON.stringify({ file_key: 'file_key_1', file_name: '历史笔记.pdf' })),
    { items: [{ type: 'file', key: 'file_key_1', name: '历史笔记.pdf', kind: 'file' }], preview: '历史笔记.pdf' },
  )
  assert.deepEqual(
    parseInboundMessage('audio', JSON.stringify({ file_key: 'voice_key_1', duration: 3200 })),
    { items: [{ type: 'audio', key: 'voice_key_1', durationMs: 3200 }], preview: '[语音消息]' },
  )
  assert.deepEqual(
    parseInboundMessage('media', JSON.stringify({ file_key: 'video_key_1', file_name: '课程片段.mp4', duration: 6000 })),
    { items: [{ type: 'file', key: 'video_key_1', name: '课程片段.mp4', kind: 'media' }], preview: '[视频] 课程片段.mp4' },
  )
})

test('parseInboundMessage 对缺少关键字段与不支持类型返回 unsupported', () => {
  assert.equal(parseInboundMessage('image', '{}').unsupported, 'image')
  assert.equal(parseInboundMessage('file', '{}').unsupported, 'file')
  assert.equal(parseInboundMessage('sticker', JSON.stringify({ file_key: 'x' })).unsupported, 'sticker')
  assert.equal(parseInboundMessage('folder', JSON.stringify({ file_key: 'x' })).unsupported, 'folder')
  assert.equal(parseInboundMessage('share_chat', '{}').unsupported, 'share_chat')
})

test('parseInboundMessage 解析富文本 post 的文本、图片与视频顺序', () => {
  const content = JSON.stringify({
    title: '历史资料',
    content: [
      [{ tag: 'text', text: '第一段：' }, { tag: 'a', href: 'https://example.com', text: '链接' }],
      [{ tag: 'img', image_key: 'img_1' }],
      [{ tag: 'text', text: '第二段' }, { tag: 'at', user_name: '小明' }],
      [{ tag: 'media', file_key: 'file_media_1', image_key: 'img_2' }],
      [{ tag: 'code_block', language: 'txt', text: 'code' }],
    ],
  })
  const parsed = parseInboundMessage('post', content)
  assert.equal(parsed.unsupported, undefined)
  assert.deepEqual(parsed.items, [
    { type: 'text', text: '历史资料\n第一段：链接（https://example.com）' },
    { type: 'image', key: 'img_1', name: 'image' },
    { type: 'text', text: '第二段@小明' },
    { type: 'file', key: 'file_media_1', name: 'media-1', kind: 'media' },
    { type: 'text', text: '```txt\ncode\n```' },
  ])
  assert.equal(parsed.preview, '历史资料')
})

test('parseInboundMessage 兼容多语言包裹的 post 内容', () => {
  const content = JSON.stringify({
    zh_cn: { title: '', content: [[{ tag: 'text', text: '你好' }]] },
  })
  const parsed = parseInboundMessage('post', content)
  assert.deepEqual(parsed.items, [{ type: 'text', text: '你好' }])
  assert.equal(parsed.preview, '你好')
})

test('transcribeWithMiniMax 发送 multipart 请求并解析识别文本', async () => {
  const captured = {}
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      captured.method = req.method
      captured.url = req.url
      captured.authorization = req.headers.authorization
      captured.contentType = req.headers['content-type']
      captured.body = Buffer.concat(chunks).toString('latin1')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ text: ' 语音内容转写 ', duration: 2.5 }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    const result = await transcribeWithMiniMax({
      buffer: Buffer.from('fake-ogg-bytes'),
      filename: 'voice-1.ogg',
      baseUrl: `http://127.0.0.1:${port}`,
      apiKey: 'test-key',
    })
    assert.deepEqual(result, { text: '语音内容转写', duration: 2.5 })
    assert.equal(captured.method, 'POST')
    assert.equal(captured.url, '/v1/speech_to_text')
    assert.equal(captured.authorization, 'Bearer test-key')
    assert.ok(captured.contentType.startsWith('multipart/form-data; boundary='))
    assert.ok(captured.body.includes('name="model"'))
    assert.ok(captured.body.includes('asr-1.0'))
    assert.ok(captured.body.includes('filename="voice-1.ogg"'))
    assert.ok(captured.body.includes('fake-ogg-bytes'))
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('transcribeWithMiniMax 对非 2xx 与空文本抛出明确错误', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ text: '' }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    await assert.rejects(
      transcribeWithMiniMax({ buffer: Buffer.from('x'), baseUrl: `http://127.0.0.1:${port}`, apiKey: 'k' }),
      /语音转写结果为空/,
    )
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
  // 非 2xx
  const server2 = http.createServer((req, res) => {
    res.writeHead(500)
    res.end('oops')
  })
  await new Promise((resolve) => server2.listen(0, '127.0.0.1', resolve))
  const port2 = server2.address().port
  try {
    await assert.rejects(
      transcribeWithMiniMax({ buffer: Buffer.from('x'), baseUrl: `http://127.0.0.1:${port2}`, apiKey: 'k' }),
      /HTTP 500/,
    )
  } finally {
    await new Promise((resolve) => server2.close(resolve))
  }
  await assert.rejects(
    transcribeWithMiniMax({ buffer: Buffer.from('x'), apiKey: '' }),
    /未配置语音转写凭据/,
  )
})
