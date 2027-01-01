/**
 * 飞书应用凭据保存语义与私有 lark-cli 配置单元测试。
 * 运行：node --test test/
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// 避免测试进程继承的覆盖变量影响默认路径断言。
delete process.env.FEISHU_BOT_LARK_HOME

import {
  SECRETS_RECORD_KEY,
  SOCKET_PATH_MAX_BYTES,
  resolveCredentialsInput,
  preparePrivateLarkHome,
  profileNameForBot,
  removePrivateLarkHome,
  privateLarkHomePath,
  privateLarkSocketPath,
  socketPathProblem,
  larkEnvWithHome,
} from '../credentials.js'

test('resolveCredentialsInput：首次配置需要 App ID 与 App Secret 成对填写', () => {
  assert.throws(() => resolveCredentialsInput({}, {}, { appId: 'cli_test_app', appSecret: '' }), /必须同时填写 App Secret/)
  assert.throws(() => resolveCredentialsInput({}, {}, { appSecret: 'secret-value' }), /先填写 App ID/)
  assert.throws(() => resolveCredentialsInput({}, {}, { appId: 'cli bad', appSecret: 'secret' }), /App ID 格式不正确/)
  assert.throws(() => resolveCredentialsInput({}, {}, { appId: 'cli_test_app', appSecret: 'has space' }), /App Secret 格式不正确/)
  const ok = resolveCredentialsInput({}, {}, { appId: ' cli_test_app ', appSecret: ' secret-value ' })
  assert.deepEqual(ok, { appId: 'cli_test_app', secret: 'secret-value', credentialChanged: true })
})

test('resolveCredentialsInput：未改 App ID 且留空 Secret 时沿用已保存凭据', () => {
  const result = resolveCredentialsInput(
    { appId: 'cli_test_app' },
    { appId: 'cli_test_app', appSecret: 'saved-secret' },
    { appId: 'cli_test_app' },
  )
  assert.deepEqual(result, { appId: 'cli_test_app', secret: 'saved-secret', credentialChanged: false })
})

test('resolveCredentialsInput：App ID 变更但未填新 Secret 时拒绝', () => {
  assert.throws(
    () => resolveCredentialsInput({ appId: 'cli_test_app' }, { appId: 'cli_test_app', appSecret: 'saved-secret' }, { appId: 'cli_other_app' }),
    /App ID 已变更/,
  )
  const changed = resolveCredentialsInput(
    { appId: 'cli_test_app' },
    { appId: 'cli_test_app', appSecret: 'saved-secret' },
    { appId: 'cli_other_app', appSecret: 'new-secret' },
  )
  assert.deepEqual(changed, { appId: 'cli_other_app', secret: 'new-secret', credentialChanged: true })
})

test('resolveCredentialsInput：清空 App ID 即清除整套凭据，回退默认配置', () => {
  const cleared = resolveCredentialsInput({ appId: 'cli_test_app' }, { appId: 'cli_test_app', appSecret: 'saved-secret' }, { appId: '' })
  assert.deepEqual(cleared, { appId: '', secret: '', credentialChanged: true })
  const alreadyDefault = resolveCredentialsInput({}, {}, { appId: '' })
  assert.deepEqual(alreadyDefault, { appId: '', secret: '', credentialChanged: false })
  assert.throws(() => resolveCredentialsInput({}, {}, { appId: '', appSecret: 'secret' }), /先填写 App ID/)
  const byFlag = resolveCredentialsInput(
    { appId: 'cli_test_app' },
    { appId: 'cli_test_app', appSecret: 'saved-secret' },
    { appId: 'cli_test_app', clearSecret: true },
  )
  assert.deepEqual(byFlag, { appId: '', secret: '', credentialChanged: true })
  assert.throws(
    () => resolveCredentialsInput({}, {}, { appId: 'cli_test_app', appSecret: 'secret', clearSecret: true }),
    /clearSecret 与 appSecret 不能同时使用/,
  )
})

test('preparePrivateLarkHome 写入隔离的 lark-cli 配置（文件权限 0600，内容未变不重写）', () => {
  // 使用短路径根目录：私有 HOME 下的 Unix Socket 路径需不超过 100 字节。
  const root = fs.mkdtempSync('/tmp/fb-home-')
  try {
    const baseDir = path.join(root, 'plugin')
    const override = path.join(root, 'private-home')
    const apps = [{ name: 'default', appId: 'cli_test_app', appSecret: 'secret-value' }]
    const returned = preparePrivateLarkHome({ baseDir, override, apps })
    assert.equal(returned, override)
    const file = path.join(override, '.lark-cli', 'config.json')
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.deepEqual(
      parsed.apps.map((app) => ({ name: app.name, appId: app.appId, appSecret: app.appSecret, brand: app.brand })),
      [{ name: 'fbm-default', appId: 'cli_test_app', appSecret: 'secret-value', brand: 'feishu' }],
    )
    assert.equal(fs.statSync(file).mode & 0o777, 0o600)

    // 多 Bot：两个应用共存于同一 HOME，profile 名按 Bot ID 派生。
    preparePrivateLarkHome({
      baseDir,
      override,
      apps: [
        { name: 'bot-alpha', appId: 'cli_test_app', appSecret: 'secret-updated' },
        { name: 'bot-beta', appId: 'cli_second_app', appSecret: 'second-secret' },
      ],
    })
    const multi = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.deepEqual(multi.apps.map((app) => app.name), ['fbm-bot-alpha', 'fbm-bot-beta'])
    assert.equal(multi.apps[0].appSecret, 'secret-updated')

    // 内容未变时不重写（rename 会更换 inode）。
    preparePrivateLarkHome({
      baseDir,
      override,
      apps: [
        { name: 'bot-alpha', appId: 'cli_test_app', appSecret: 'secret-updated' },
        { name: 'bot-beta', appId: 'cli_second_app', appSecret: 'second-secret' },
      ],
    })
    const before = fs.statSync(file).ino
    preparePrivateLarkHome({
      baseDir,
      override,
      apps: [
        { name: 'bot-alpha', appId: 'cli_test_app', appSecret: 'secret-updated' },
        { name: 'bot-beta', appId: 'cli_second_app', appSecret: 'second-secret' },
      ],
    })
    assert.equal(fs.statSync(file).ino, before)
    // 外部覆盖目录只删除插件写入的配置文件。
    removePrivateLarkHome({ baseDir, override })
    assert.equal(fs.existsSync(file), false)

    // 传入 baseDir 时（测试用）路径为 baseDir/.lark-cli-home，清理时整体移除。
    const defaultHome = preparePrivateLarkHome({ baseDir, apps: [{ name: 'default', appId: 'cli_test_app', appSecret: 'secret-value' }] })
    assert.equal(defaultHome, path.join(baseDir, '.lark-cli-home'))
    assert.equal(privateLarkHomePath({ baseDir }), defaultHome)
    assert.ok(fs.existsSync(path.join(defaultHome, '.lark-cli', 'config.json')))
    removePrivateLarkHome({ baseDir })
    assert.equal(fs.existsSync(defaultHome), false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('preparePrivateLarkHome 拒绝空凭据；环境变量可覆盖私有 HOME 路径', () => {
  const root = fs.mkdtempSync('/tmp/fb-home-')
  const previous = process.env.FEISHU_BOT_LARK_HOME
  try {
    assert.throws(() => preparePrivateLarkHome({ baseDir: root, apps: [] }), /至少需要一个 Bot/)
    assert.throws(() => preparePrivateLarkHome({ baseDir: root, apps: [{ name: 'default', appId: '', appSecret: 'secret' }] }), /不能为空/)
    assert.throws(() => preparePrivateLarkHome({ baseDir: root, apps: [{ name: 'default', appId: 'cli_test_app', appSecret: '' }] }), /不能为空/)
    const override = path.join(root, 'env-home')
    process.env.FEISHU_BOT_LARK_HOME = override
    assert.equal(privateLarkHomePath({ baseDir: path.join(root, 'plugin') }), override)
    preparePrivateLarkHome({ baseDir: path.join(root, 'plugin'), apps: [{ name: 'default', appId: 'cli_test_app', appSecret: 'secret' }] })
    assert.ok(fs.existsSync(path.join(override, '.lark-cli', 'config.json')))
  } finally {
    if (previous === undefined) delete process.env.FEISHU_BOT_LARK_HOME
    else process.env.FEISHU_BOT_LARK_HOME = previous
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('larkEnvWithHome 设置 HOME / USERPROFILE 且不修改原环境', () => {
  const base = { PATH: '/usr/bin', HOME: '/Users/tester' }
  const env = larkEnvWithHome('/private/lark-home', base)
  assert.equal(env.HOME, '/private/lark-home')
  assert.equal(env.USERPROFILE, '/private/lark-home')
  assert.equal(env.PATH, '/usr/bin')
  assert.equal(base.HOME, '/Users/tester')
  const fallback = larkEnvWithHome('', base)
  assert.equal(fallback.HOME, '/Users/tester')
  assert.equal(fallback.USERPROFILE, undefined)
})

test('SECRETS_RECORD_KEY 符合凭据记录键规范', () => {
  assert.match(SECRETS_RECORD_KEY, /^[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/)
})

test('默认私有 HOME 为短路径 ~/.dsh/feishu-bot-lark，事件总线 Socket 路径不超过上限', () => {
  const home = privateLarkHomePath()
  assert.equal(home, path.join(os.homedir(), '.dsh', 'feishu-bot-lark'))
  const socket = privateLarkSocketPath(home, 'cli_a111111111111111')
  assert.ok(Buffer.byteLength(socket, 'utf8') <= SOCKET_PATH_MAX_BYTES)
  assert.equal(socketPathProblem(home, 'cli_a111111111111111'), '')
})

test('Socket 路径超过上限时给出明确错误，避免 daemon 静默启动失败', () => {
  const root = fs.mkdtempSync('/tmp/fb-home-')
  try {
    const longHome = path.join(root, 'x'.repeat(120))
    const problem = socketPathProblem(longHome, 'cli_a111111111111111')
    assert.match(problem, /路径过长/)
    assert.throws(
      () => preparePrivateLarkHome({ override: longHome, apps: [{ name: 'default', appId: 'cli_a111111111111111', appSecret: 'secret' }] }),
      /路径过长/,
    )
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('profileNameForBot：由 Bot ID 派生合法的 lark-cli profile 名', () => {
  assert.equal(profileNameForBot('default'), 'fbm-default')
  assert.equal(profileNameForBot('bot-alpha'), 'fbm-bot-alpha')
  assert.equal(profileNameForBot('Bot_Beta'), 'fbm-bot-beta')
  assert.equal(profileNameForBot('a1b2c3d4-e5f6-7890-abcd-ef1234567890'), 'fbm-a1b2c3d4-e5f6-7890-abcd-ef1234567890')
  assert.throws(() => profileNameForBot(''), /无法派生/)
})
