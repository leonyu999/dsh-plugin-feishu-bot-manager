/**
 * Bot 配置存储 — <dataDir>/bots.json
 *
 * Bot 列表不再存放在 profile 主补丁（cordis.patch.yml）里，由插件自行持久化到独立
 * 配置文件（默认 ~/.dsh/feishu-bot-manager/bots.json，可用补丁配置 dataDir 覆盖）：
 * - 初始化：读取 bots.json；文件缺失时用 seedBots() 播种（补丁旧配置迁移或默认 Bot）；
 * - 保存：内存态先行，串行原子写（tmp + rename），后写覆盖先写，失败保留内存态并记日志；
 * - 损坏：解析失败时把原文件备份为 bots.json.corrupt-<时间戳> 后重新播种，不清空数据。
 */

import fs from 'node:fs'
import path from 'node:path'

/**
 * @param {{
 *   dataDir: string,
 *   seedBots?: () => Array<Record<string, unknown>>,
 *   normalize?: (bot: Record<string, unknown>) => Record<string, unknown>,
 *   logger?: Pick<Console, 'error'>,
 * }} options
 */
export function createBotStore({ dataDir, seedBots, normalize, logger = console }) {
  const file = path.join(dataDir, 'bots.json')
  let bots = []
  let chain = Promise.resolve()

  /** 校验 bot 条目（必须有非空字符串 id），可选归一化，并按 id 去重。 */
  function sanitizeList(list) {
    const seen = new Set()
    return (Array.isArray(list) ? list : [])
      .filter((bot) => bot !== null && typeof bot === 'object' && !Array.isArray(bot)
        && typeof bot.id === 'string' && bot.id !== '')
      .filter((bot) => (!seen.has(bot.id) && seen.add(bot.id)))
      .map((bot) => (typeof normalize === 'function' ? normalize(bot) : bot))
  }

  /** 从磁盘读取 bot 列表；文件缺失返回 null（由调用方播种）。 */
  function readFromDisk() {
    let raw
    try {
      raw = fs.readFileSync(file, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return null
      throw error
    }
    try {
      const parsed = JSON.parse(raw)
      return sanitizeList(parsed?.bots)
    } catch (error) {
      const backup = `${file}.corrupt-${Date.now()}`
      try { fs.renameSync(file, backup) } catch { /* 备份失败也继续重新播种 */ }
      logger.error(`[bot-store] ${file} 解析失败，已备份为 ${path.basename(backup)} 并重新播种:`, error)
      return null
    }
  }

  function persistSync() {
    fs.mkdirSync(dataDir, { recursive: true })
    const tmp = `${file}.tmp`
    fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, updatedAt: Date.now(), bots }, null, 2)}\n`, 'utf8')
    fs.renameSync(tmp, file)
  }

  const fromDisk = readFromDisk()
  if (fromDisk !== null) {
    bots = fromDisk
  } else {
    bots = sanitizeList(seedBots?.())
    try {
      persistSync()
    } catch (error) {
      logger.error(`[bot-store] 播种 ${file} 失败（内存态继续生效）:`, error)
    }
  }

  /** 当前 bot 列表（内存态；write 会同步更新内存，再串行落盘）。 */
  function read() {
    return bots
  }

  /** 覆盖保存 bot 列表；返回落盘完成的 Promise（串行化，后写覆盖先写）。 */
  function write(next) {
    bots = sanitizeList(next)
    chain = chain.then(() => {
      persistSync()
    })
    return chain
  }

  return {
    get file() { return file },
    read,
    write,
  }
}
