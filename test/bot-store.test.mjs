/**
 * bot-store 单元测试：bots.json 的播种、加载、原子落盘、损坏自愈与归一化。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createBotStore } from '../bot-store.js'

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbm-store-'))

test.after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

test('bots.json 缺失时按 seedBots 播种并落盘', () => {
  const dir = fs.mkdtempSync(path.join(tmpDir, 'seed-'))
  const store = createBotStore({ dataDir: dir, seedBots: () => [{ id: 'default', name: '飞书 Bot' }] })
  assert.deepEqual(store.read().map((bot) => bot.id), ['default'])
  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'bots.json'), 'utf8'))
  assert.equal(raw.version, 1)
  assert.deepEqual(raw.bots.map((bot) => bot.id), ['default'])
})

test('已有 bots.json 时读磁盘；write 覆盖保存并按 id 去重', async () => {
  const dir = fs.mkdtempSync(path.join(tmpDir, 'load-'))
  fs.writeFileSync(path.join(dir, 'bots.json'), JSON.stringify({ version: 1, bots: [{ id: 'a' }] }))
  const store = createBotStore({ dataDir: dir })
  assert.deepEqual(store.read().map((bot) => bot.id), ['a'])
  await store.write([{ id: 'b' }, { id: 'a' }, { id: 'b' }])
  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'bots.json'), 'utf8'))
  assert.deepEqual(raw.bots.map((bot) => bot.id), ['b', 'a'])
})

test('无效条目（缺 id / 非对象）被过滤', async () => {
  const dir = fs.mkdtempSync(path.join(tmpDir, 'filter-'))
  const store = createBotStore({ dataDir: dir })
  await store.write([{ id: 'ok' }, null, 'text', { id: '' }, { id: 'ok' }])
  assert.deepEqual(store.read().map((bot) => bot.id), ['ok'])
})

test('损坏的 bots.json 自动备份并重新播种', () => {
  const dir = fs.mkdtempSync(path.join(tmpDir, 'corrupt-'))
  fs.writeFileSync(path.join(dir, 'bots.json'), '{oops')
  const store = createBotStore({ dataDir: dir, seedBots: () => [{ id: 'default' }] })
  assert.deepEqual(store.read().map((bot) => bot.id), ['default'])
  const backup = fs.readdirSync(dir).find((name) => name.startsWith('bots.json.corrupt-'))
  assert.ok(backup, '应当生成损坏备份文件')
  assert.equal(fs.readFileSync(path.join(dir, backup), 'utf8'), '{oops')
})

test('normalize 钩子应用于磁盘加载与写入结果', async () => {
  const dir = fs.mkdtempSync(path.join(tmpDir, 'norm-'))
  fs.writeFileSync(path.join(dir, 'bots.json'), JSON.stringify({ bots: [{ id: 'a', prompt: 'hi' }] }))
  const store = createBotStore({ dataDir: dir, normalize: (bot) => ({ ...bot, prompt: bot.prompt ?? '' }) })
  assert.equal(store.read()[0].prompt, 'hi')
  await store.write([{ id: 'b' }])
  assert.equal(store.read()[0].prompt, '')
})
