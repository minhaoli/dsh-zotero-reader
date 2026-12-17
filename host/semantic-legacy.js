/**
 * One-way import of a legacy Zoteus vector snapshot into this plugin's own index.
 *
 * The old SQLite file is only opened with `immutable=1`; it is never modified.
 * Vectors are reused as-is for passages whose item metadata still matches the
 * current Zotero library. Imported items receive fingerprints so the normal
 * incremental updater skips them until their metadata actually changes; new or
 * changed items are then indexed in the current chunk format by that updater.
 * Legacy full-text chunks are kept as-is only when their text still matches the
 * current Zotero full text. Their fingerprints use the current full text so a
 * later change triggers normal re-embedding. Changed or missing full text is
 * not imported and gets embedded by the next incremental update.
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import {
  inspectOwnIndex, validateZoteusMeta, resolveIndexDir, openReadonlyZoteusIndex,
  indexDbPath, openOwnDb, metadataTextOf, sha1Short, loadZoteroItems,
  normalizePassageSource, OWN_SCHEMA_VERSION, embedderIdentityOf, resolveModel,
  resolveBaseUrl, apiModelName, fulltextOf,
} from './semantic.js'
import { withIndexLock } from './semantic-lock.js'

const LEGACY_NAMES = ['zoteus-search-index.sqlite', 'search-index.sqlite', 'zoteus-index.sqlite']
const inspectCache = new Map()

function candidatePaths(settings, indexDir) {
  const paths = []
  const add = (p) => {
    const resolved = path.resolve(String(p))
    if (!paths.some((x) => path.resolve(x) === resolved)) paths.push(resolved)
  }
  const configured = String(settings?.semanticIndexPath ?? '').trim()
  if (configured) add(configured)
  for (const name of LEGACY_NAMES) add(path.join(indexDir, name))
  return paths
}

/**
 * Read-only summary of a compatible legacy Zoteus index in the configured
 * directory (or semanticIndexPath). Returns null when the own index already
 * has vectors, or no compatible legacy candidate exists.
 */
export function inspectLegacyMigration({ settings = {}, dataDir, indexDir, own } = {}) {
  // Explicit legacy read-only reuse remains supported through semanticIndexPath;
  // in that mode the settings page keeps showing that legacy entry instead of
  // offering a second, ambiguous migration path.
  if (String(settings?.semanticIndexPath ?? '').trim()) return null
  const dir = indexDir ?? resolveIndexDir(settings, dataDir)
  const ownInfo = own ?? inspectOwnIndex(dir)
  if (ownInfo.exists && ownInfo.ownFormat && !ownInfo.corrupt && ownInfo.indexedPassages > 0) return null
  const model = resolveModel(settings)
  const baseUrl = resolveBaseUrl(settings)
  for (const file of candidatePaths(settings, dir)) {
    let stat
    try { stat = fs.statSync(file) } catch { continue }
    if (!stat.isFile() || stat.size === 0) continue
    const key = [file, stat.size, stat.mtimeMs, model, baseUrl].join('|')
    if (inspectCache.has(key)) {
      const cached = inspectCache.get(key)
      if (cached?.available) return { ...cached }
      continue
    }
    let handle = null
    let info = null
    try {
      handle = openReadonlyZoteusIndex(file)
      const tables = new Set(handle.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => String(r.name)))
      if (tables.has('item_state')) {
        info = { available: false, reason: '这是本插件的新格式索引，不是旧 Zoteus 索引' }
      } else {
        const dim = handle.dim || Number(handle.meta?.dim ?? 0)
        const compat = validateZoteusMeta({ embedderId: handle.embedderId, dim }, model, { baseUrl, zoteusLegacy: true })
        if (!compat.compatible) {
          info = { available: false, path: file, embedderId: handle.embedderId, reason: compat.reason }
        } else {
          const indexed = dim > 0
            ? Number(handle.db.prepare('SELECT COUNT(*) AS c FROM passages WHERE vector IS NOT NULL AND length(vector) = ?').get(dim * 4)?.c ?? 0)
            : 0
          const fulltextPassages = Number(handle.db.prepare("SELECT COUNT(*) AS c FROM passages WHERE source = 'fulltext'").get()?.c ?? 0)
          info = indexed > 0
            ? {
                available: true, path: file, items: handle.countItems(), passages: indexed,
                fulltextPassages, embedderId: handle.embedderId, dim,
                legacySchemaVersion: String(handle.meta?.schemaVersion ?? ''),
              }
            : { available: false, path: file, reason: '旧索引没有可用的向量' }
        }
      }
    } catch (error) {
      info = { available: false, path: file, reason: String(error?.message ?? error) }
    } finally {
      try { handle?.close?.() } catch { /* ignore */ }
    }
    inspectCache.set(key, info)
    if (info?.available) return { ...info }
  }
  return null
}

function normalizeLegacyText(text) {
  return String(text ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim()
}

function legacyItemMatches(item, rows) {
  const metadataRows = rows.filter((r) => normalizePassageSource(r.source) === 'metadata')
  if (metadataRows.length === 0) return false
  const old = normalizeLegacyText(metadataRows.map((r) => r.text).join(' '))
  const title = normalizeLegacyText(item.title)
  if (!title || !old.includes(title)) return false
  const abstract = normalizeLegacyText(item.abstract)
  if (abstract.length >= 20 && !old.includes(abstract.slice(0, 80))) return false
  const year = normalizeLegacyText(item.year)
  if (year && !old.includes(year)) return false
  const publication = normalizeLegacyText(item.publication)
  if (publication && !old.includes(publication.slice(0, 15))) return false
  return true
}

function validVector(blob, dim) {
  if (!(blob instanceof Uint8Array) || blob.byteLength !== dim * 4 || dim <= 0) return false
  const values = new Float32Array(blob.buffer, blob.byteOffset, blob.byteLength / 4)
  let norm = 0
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i]
    if (!Number.isFinite(value)) return false
    norm += value * value
  }
  return norm > 1e-12
}

async function writeStateFile(indexDir, state) {
  const file = path.join(indexDir, 'state.json')
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  await fsp.writeFile(tmp, JSON.stringify(state, null, 2), 'utf8')
  try { await fsp.rename(tmp, file) } catch (error) { try { await fsp.unlink(tmp) } catch { /* ignore */ } throw error }
}

async function readExistingState(indexDir) {
  try {
    const parsed = JSON.parse(await fsp.readFile(path.join(indexDir, 'state.json'), 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch { return {} }
}

/**
 * Import compatible legacy vectors into `<indexDir>/index.sqlite` without any
 * embedding calls. Refuses to overwrite a built own index.
 */
export async function importLegacyIndex({ settings = {}, cacheDir = '', dataDir, libraryProvider } = {}) {
  const indexDir = resolveIndexDir(settings, dataDir)
  return withIndexLock(indexDir, async () => {
    const own = inspectOwnIndex(indexDir)
    if (own.exists && own.ownFormat && !own.corrupt && own.indexedPassages > 0) {
      throw new Error('本插件的自建索引已经建成；迁移只用于首次建立索引，不会覆盖现有向量。')
    }
    const candidate = inspectLegacyMigration({ settings, dataDir, indexDir, own })
    if (!candidate?.available) throw new Error('没有找到与当前嵌入器兼容、且尚未建成的旧 Zoteus 索引可迁移。')
    const model = resolveModel(settings)
    const baseUrl = resolveBaseUrl(settings)
    const effectiveFulltext = settings.semanticIndexFulltext === true
    const now = new Date().toISOString()
    const previousState = await readExistingState(indexDir)
    const legacy = openReadonlyZoteusIndex(candidate.path)
    let db = null
    let tempPath = ''
    try {
      const dim = legacy.dim || Number(legacy.meta?.dim ?? 0)
      const compat = validateZoteusMeta({ embedderId: legacy.embedderId, dim }, model, { baseUrl, zoteusLegacy: true })
      if (!compat.compatible) throw new Error(`旧索引与当前嵌入器不兼容：${compat.reason}`)
      const rows = legacy.db.prepare('SELECT pid, id, item_key, title, text, source, vector FROM passages ORDER BY pid').all()
      const byItem = new Map()
      for (const row of rows) {
        const key = String(row.item_key ?? '')
        if (!key) continue
        if (!byItem.has(key)) byItem.set(key, [])
        byItem.get(key).push(row)
      }
      const { items, zoteroDataDir } = await loadZoteroItems({ settings, cacheDir, libraryProvider })
      const current = new Map(items.map((item) => [item.itemKey, item]))

      await fsp.mkdir(indexDir, { recursive: true })
      tempPath = path.join(indexDir, `.index.migrate-${process.pid}-${Date.now()}.sqlite`)
      db = openOwnDb(tempPath)
      const insertPassage = db.prepare('INSERT INTO passages(id, item_key, title, text, source, vector) VALUES(?,?,?,?,?,?)')
      const insertState = db.prepare('INSERT INTO item_state(item_key, fingerprint) VALUES(?,?)')
      const setMeta = db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      const embedderId = embedderIdentityOf(model, baseUrl)

      let importedItems = 0
      let importedPassages = 0
      let importedFulltextPassages = 0
      let skippedLegacyItems = 0
      let skippedRows = 0
      const importedKeys = new Set()
      db.exec('BEGIN')
      try {
        for (const [itemKey, legacyRows] of byItem) {
          const item = current.get(itemKey)
          if (!item || !legacyItemMatches(item, legacyRows)) { skippedLegacyItems += 1; continue }
          const accepted = []
          let skippedNonOwn = 0
          for (const row of legacyRows) {
            const source = normalizePassageSource(row.source)
            if (source !== 'metadata' && source !== 'fulltext') { skippedNonOwn += 1; continue }
            if (!validVector(row.vector, dim)) { skippedRows += 1; continue }
            accepted.push({ row, source })
          }
          if (!accepted.some((entry) => entry.source === 'metadata')) { skippedLegacyItems += 1; continue }
          const fulltextRows = accepted.filter((entry) => entry.source === 'fulltext')
          const hasAttachment = Boolean(item.attachmentKey || item.pdfPath || typeof item.fulltext === 'string')
          let ftPart = 'ft:none'
          let keepFulltext = false
          if (hasAttachment) {
            ftPart = 'ft:skipped'
            if (effectiveFulltext && fulltextRows.length > 0) {
              // 只有当前 Zotero 正文与旧全文确实一致时才保留旧全文分段。
              // 不一致或当前没有正文时不导入旧全文向量，标为待补；
              // 下一次增量更新会按当前正文重新嵌入，避免沿用过期内容。
              const currentFulltext = await fulltextOf(item, zoteroDataDir)
              // 旧库每个全文块带重叠，不能直接首尾拼接后整体匹配。
              // 逐块比较（仅归一空白）；当前正文包含全部旧块才复用旧全文。
              const oldChunks = fulltextRows.map((entry) => String(entry.row.text ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean)
              const nowText = String(currentFulltext ?? '').replace(/\s+/g, ' ').trim()
              if (currentFulltext && oldChunks.length > 0 && oldChunks.every((chunk) => nowText.includes(chunk))) {
                keepFulltext = true
                // 指纹用当前正文的原始文本计算，与正常增量更新一致：
                // 当前正文未变时下次 update 会跳过旧分段；正文以后变化时
                // 指纹不匹配，会自动重嵌并替换旧分段。
                ftPart = `ft:${sha1Short(currentFulltext)}`
              }
            }
          }
          for (const { row, source } of accepted) {
            if (source === 'fulltext' && !keepFulltext) continue
            insertPassage.run(
              String(row.id), itemKey, String(row.title || item.title || '(无标题)'), String(row.text ?? ''),
              source, Buffer.from(row.vector),
            )
            importedPassages += 1
            if (source === 'fulltext') importedFulltextPassages += 1
          }
          insertState.run(itemKey, `${sha1Short(metadataTextOf(item))}|${ftPart}`)
          importedKeys.add(itemKey)
          importedItems += 1
          skippedRows += skippedNonOwn
        }
        if (importedItems === 0) throw new Error('旧索引中没有与当前 Zotero 库及元数据匹配的条目，未写入新索引。')
        setMeta.run('embedderId', embedderId)
        setMeta.run('model', apiModelName(model))
        setMeta.run('fulltext', importedFulltextPassages > 0 ? 'true' : 'false')
        setMeta.run('schemaVersion', OWN_SCHEMA_VERSION)
        setMeta.run('dim', String(dim))
        setMeta.run('updatedAt', now)
        setMeta.run('lastBuiltAt', now)
        setMeta.run('migratedFrom', candidate.path)
        setMeta.run('legacyEmbedderId', legacy.embedderId || '')
        setMeta.run('migratedAt', now)
        db.exec('COMMIT')
      } catch (error) {
        try { db.exec('ROLLBACK') } catch { /* ignore */ }
        throw error
      }
      db.close()
      db = null
      legacy.close()

      // Validate the new file before replacing anything in the index directory.
      const check = openReadonlyZoteusIndex(tempPath)
      const newCount = check.countPassages()
      check.close()
      if (newCount !== importedPassages) throw new Error(`迁移校验失败：预期 ${importedPassages} 段，新索引实际 ${newCount} 段。`)

      const destination = indexDbPath(indexDir)
      let backup = ''
      if (fs.existsSync(destination)) {
        backup = `${destination}.before-migration-${Date.now()}.bak`
        fs.renameSync(destination, backup)
      }
      try {
        fs.renameSync(tempPath, destination)
        tempPath = ''
      } catch (error) {
        if (backup) { try { fs.renameSync(backup, destination) } catch { /* ignore */ } }
        throw error
      }
      await writeStateFile(indexDir, {
        paused: previousState.paused === true, running: false, stopped: previousState.stopped === true,
        updatedAt: now, lastBuiltAt: now,
        migratedFrom: candidate.path, migratedAt: now,
      })
      const remainingItems = Math.max(0, current.size - importedKeys.size)
      return {
        action: 'migrate-legacy', sourcePath: candidate.path, indexDir,
        importedItems, importedPassages, importedFulltextPassages,
        skippedLegacyItems, skippedRows, remainingItems,
        embedderId, dim, fulltext: importedFulltextPassages > 0, lastBuiltAt: now,
        note: `已导入 ${importedItems} 篇文献、${importedPassages} 段向量${importedFulltextPassages > 0 ? `（其中旧全文分段 ${importedFulltextPassages} 段，保持原分段）` : ''}；旧文件未改动。${remainingItems > 0 ? `当前 Zotero 还有 ${remainingItems} 篇未导入，后续增量更新会补入。` : ''}如需按当前分段方式重建全文，可稍后手动执行重建。`,
      }
    } finally {
      try { legacy.close() } catch { /* ignore */ }
      try { db?.close?.() } catch { /* ignore */ }
      if (tempPath) { try { await fsp.unlink(tempPath) } catch { /* ignore */ } }
    }
  })
}
