/**
 * Legacy Zoteus migration + explicit settings-page index actions, fully offline.
 * Creates a small old-format database in a temp dir; never reads or writes the
 * user's real Zotero/Zoteus files and never calls an embedding service.
 * Run: node test/check-semantic-migration.mjs
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { inspectOwnIndex, manageIndex, metadataTextOf, semanticSearch, resolveIndexDir } from '../host/semantic.js'
import { inspectLegacyMigration, importLegacyIndex } from '../host/semantic-legacy.js'
import { createIndexJob } from '../host/semantic-jobs.js'

const results = []
const check = (name, ok, detail = '') => {
  results.push(Boolean(ok))
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`)
}
const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'zr-semantic-migration-test-'))
const key = 'sk-migration-test-secret-not-real'
const settingsBase = {
  embeddingApiKey: key, embeddingApiKeyEnv: 'ZR_MIGRATION_TEST_KEY',
  embeddingModel: 'BAAI/bge-m3', embeddingBaseUrl: 'https://api.siliconflow.cn/v1',
  embeddingBatchSize: 2, semanticIndexFulltext: false, semanticIndexPath: '', semanticAutoUpdate: true,
}
const dim = 4
const vector = (v) => Buffer.from(Float32Array.from(v).buffer)
const items = [
  { itemKey: 'AAAA1111', title: '猫的因果知觉', abstract: '关于猫的因果知觉研究', year: '2024', publication: '视觉研究', creators: ['Alice Zhang'], fulltext: '猫的正文：因果知觉实验。' },
  { itemKey: 'BBBB2222', title: '狗的注意控制', abstract: '关于狗的注意控制研究', year: '2023', publication: '注意期刊', creators: ['Bob Li'], fulltext: '狗的正文：注意控制实验，当前版本已更新。' },
  { itemKey: 'CCCC3333', title: '量子猫的新论文', abstract: '关于量子猫的新研究', year: '2026', publication: '新期刊', creators: ['Carol Wu'] },
]
function makeLegacyDb(file, rows, metaOverride = {}) {
  const db = new DatabaseSync(file)
  db.exec(`
    CREATE TABLE items (item_key TEXT PRIMARY KEY, title TEXT NOT NULL);
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE passages (pid INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, item_key TEXT NOT NULL, title TEXT NOT NULL, text TEXT NOT NULL, source TEXT, vector BLOB);
  `)
  const ins = db.prepare('INSERT INTO passages(id,item_key,title,text,source,vector) VALUES(?,?,?,?,?,?)')
  const seenItems = new Set()
  for (const r of rows) {
    if (!seenItems.has(r.item_key)) {
      seenItems.add(r.item_key)
      db.prepare('INSERT INTO items(item_key,title) VALUES(?,?)').run(r.item_key, r.title)
    }
    ins.run(r.id, r.item_key, r.title, r.text, r.source, r.vector)
  }
  for (const [k, v] of Object.entries({ schemaVersion: '2', embedderId: 'openai:BAAI/bge-m3', codeDim: String(dim), ...metaOverride })) {
    db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run(k, v)
  }
  db.close()
}
const legacyRows = [
  { id: 'AAAA1111#0', item_key: 'AAAA1111', title: items[0].title, text: '猫的因果知觉. 关于猫的因果知觉研究. 2024. 视觉研究', source: null, vector: vector([1, 0, 0, 0]) },
  { id: 'AAAA1111#f0', item_key: 'AAAA1111', title: items[0].title, text: '猫的正文：因果知觉实验。', source: 'fulltext', vector: vector([0, 1, 0, 0]) },
  { id: 'BBBB2222#0', item_key: 'BBBB2222', title: items[1].title, text: '狗的注意控制. 关于狗的注意控制研究. 2023. 注意期刊', source: null, vector: vector([0, 1, 0, 0]) },
  { id: 'BBBB2222#f0', item_key: 'BBBB2222', title: items[1].title, text: '狗的正文：注意控制实验。', source: 'fulltext', vector: vector([0, 1, 0, 0]) },
  { id: 'DDDD4444#0', item_key: 'DDDD4444', title: '已删文献', text: '已删文献. 2020. 旧期刊', source: null, vector: vector([0, 0, 1, 0]) },
  { id: 'AAAA1111#bad', item_key: 'AAAA1111', title: items[0].title, text: '坏向量', source: 'note', vector: Buffer.alloc(3) },
  { id: 'AAAA1111#note', item_key: 'AAAA1111', title: items[0].title, text: '旧笔记', source: 'note', vector: vector([0, 1, 0, 0]) },
]
const legacyFile = path.join(root, 'zoteus-search-index.sqlite')
makeLegacyDb(legacyFile, legacyRows)
const before = { bytes: fs.readFileSync(legacyFile), mtime: fs.statSync(legacyFile).mtimeMs, entries: fs.readdirSync(root) }

try {
  const dir = path.join(root, 'data')
  const settings = { ...settingsBase, semanticIndexDir: root }
  let calls = 0
  const stub = async (url, init) => {
    calls += 1
    const input = JSON.parse(init.body).input
    return { ok: true, status: 200, text: async () => JSON.stringify({ data: input.map((text, index) => ({ index, embedding: /猫/.test(text) ? [1, 0, 0, 0] : [0, 1, 0, 0] })) }) }
  }
  const provider = async () => ({ items: structuredClone(items), dataDir: path.join(root, 'zotero') })
  const inspected = inspectLegacyMigration({ settings, dataDir: dir })
  check('发现兼容旧索引并报告文献/段落/全文计数', inspected?.available === true && inspected.items === 3 && inspected.passages === 6 && inspected.fulltextPassages === 2, JSON.stringify(inspected))
  check('预览不创建自建索引', !fs.existsSync(path.join(settings.semanticIndexDir, 'index.sqlite')) && inspectOwnIndex(settings.semanticIndexDir).exists === false)
  const imported = await importLegacyIndex({ settings, dataDir: dir, libraryProvider: provider })
  check('关闭全文时迁移不调用 embedding，只复用元数据向量', calls === 0 && imported.importedItems === 2 && imported.importedPassages === 2 && imported.importedFulltextPassages === 0 && imported.remainingItems === 1, JSON.stringify(imported))
  check('关闭全文时不导入旧全文，非自建索引来源与坏向量被跳过，已删文献不导入', imported.importedFulltextPassages === 0 && imported.skippedRows === 2 && imported.skippedLegacyItems === 1)
  const info = inspectOwnIndex(settings.semanticIndexDir)
  check('新索引是本插件格式，嵌入器归一到当前 siliconflow，维度保留', info.ownFormat === true && info.indexedPassages === 2 && info.items === 2 && info.embedderId === 'siliconflow:BAAI/bge-m3' && info.dim === dim && info.fulltext === false)
  check('旧文件字节与 mtime 不变，原目录文件未丢失', Buffer.compare(before.bytes, fs.readFileSync(legacyFile)) === 0 && before.mtime === fs.statSync(legacyFile).mtimeMs && before.entries.every((name) => fs.existsSync(path.join(root, name))))
  check('索引元数据记录来源', new DatabaseSync(path.join(settings.semanticIndexDir, 'index.sqlite'), { readOnly: true }).prepare('SELECT value FROM meta WHERE key=?').get('migratedFrom')?.value === legacyFile)
  const searched = await semanticSearch({ settings, dataDir: dir, args: { query: '猫', mode: 'semantic', limit: 5 }, fetchImpl: stub })
  check('迁移后立即可做语义检索，旧全文不参与', searched.results[0]?.itemKey === 'AAAA1111' && searched.results.every((r) => r.passageSource === 'metadata'), JSON.stringify(searched))
  let rejected = false
  try { await importLegacyIndex({ settings, dataDir: dir, libraryProvider: provider }) } catch { rejected = true }
  check('已有建成自建索引时拒绝覆盖', rejected && inspectOwnIndex(settings.semanticIndexDir).indexedPassages === 2)

  calls = 0
  const updated = await manageIndex({ settings, dataDir: dir, args: { action: 'update' }, fetchImpl: stub, libraryProvider: provider })
  check('关闭全文时，增量更新只为未迁移的新文献调用 embedding', calls === 1 && updated.embeddedPassages === 1 && updated.processedItems === 1 && updated.items === 3 && updated.passages === 3, JSON.stringify(updated))
  const st = await manageIndex({ settings, dataDir: dir, args: { action: 'status' } })
  check('更新后显示完整索引', st.exists === true && st.items === 3 && st.passages === 3)
  const fullDir = path.join(root, 'full-index')
  await fsp.mkdir(fullDir, { recursive: true })
  await fsp.copyFile(legacyFile, path.join(fullDir, 'zoteus-search-index.sqlite'))
  const fullSettings = { ...settingsBase, semanticIndexDir: fullDir, semanticIndexFulltext: true }
  calls = 0
  const fullImported = await importLegacyIndex({ settings: fullSettings, dataDir: dir, libraryProvider: provider })
  check('开启全文时只复用与当前正文一致的旧全文向量，过期全文不导入', calls === 0 && fullImported.importedItems === 2 && fullImported.importedPassages === 3 && fullImported.importedFulltextPassages === 1, JSON.stringify(fullImported))
  const fullSearch = await semanticSearch({ settings: fullSettings, dataDir: dir, args: { query: '猫', mode: 'semantic', limit: 5 }, fetchImpl: stub })
  check('迁移后旧全文立即可检索，且条目去重保留元数据与全文两段', fullSearch.results[0]?.itemKey === 'AAAA1111' && fullSearch.results.find((r) => r.itemKey === 'AAAA1111')?.passages === 2 && fullSearch.results.every((r) => r.itemKey !== 'DDDD4444'), JSON.stringify(fullSearch))
  const fullDb = new DatabaseSync(path.join(fullDir, 'index.sqlite'), { readOnly: true })
  const legacyId = fullDb.prepare("SELECT id FROM passages WHERE item_key = 'AAAA1111' AND source = 'fulltext'").get()?.id
  fullDb.close()
  check('迁移时保留旧分段的原始 ID 与文本', legacyId === 'AAAA1111#f0')
  calls = 0
  const filled = await manageIndex({ settings: fullSettings, dataDir: dir, args: { action: 'update' }, fetchImpl: stub, libraryProvider: provider })
  check('增量更新补入未迁移的新文献和正文已更新的旧文献，不重嵌未变的旧分段', calls === 2 && filled.embeddedPassages === 3 && filled.processedItems === 2 && filled.skippedItems === 1 && filled.items === 3 && filled.passages === 5 && filled.fulltext === true, JSON.stringify(filled))
  const st2 = await manageIndex({ settings: fullSettings, dataDir: dir, args: { action: 'status' } })
  check('迁移后的状态为可检索的已建成自建索引', st2.exists === true && st2.items === 3 && st2.passages === 5 && st2.fulltext === true && st2.stale !== true)
  calls = 0
  const unchanged = await manageIndex({ settings: fullSettings, dataDir: dir, args: { action: 'update' }, fetchImpl: stub, libraryProvider: provider })
  check('再次更新不再调用 embedding', calls === 0 && unchanged.embeddedPassages === 0 && unchanged.skippedItems === 3)
  // Metadata changes on a migrated item must not leave stale legacy chunks behind.
  const changedItems = structuredClone(items)
  changedItems[0].abstract = '关于猫的因果知觉研究（更新后的摘要）'
  calls = 0
  const changedProvider = async () => ({ items: changedItems, dataDir: path.join(root, 'zotero') })
  const refreshed = await manageIndex({ settings: fullSettings, dataDir: dir, args: { action: 'update' }, fetchImpl: stub, libraryProvider: changedProvider })
  check('旧条目元数据变化时按当前格式重嵌其元数据与全文，替换旧分段且不增加条目数', calls === 1 && refreshed.processedItems === 1 && refreshed.embeddedPassages === 2 && refreshed.items === 3 && refreshed.passages === 5, JSON.stringify(refreshed))
  const updatedB = new DatabaseSync(path.join(fullDir, 'index.sqlite'), { readOnly: true }).prepare("SELECT text FROM passages WHERE item_key='BBBB2222' AND source='fulltext'").all()
  check('正文已更新的旧条目不会保留过期全文向量', updatedB.length === 1 && updatedB[0].text.includes('当前版本已更新'))
  // Full-text-only changes: metadata fingerprint stays the same, so the current
  // full-text fingerprint must notice the change and replace the old chunks.
  const ftOnlyItems = structuredClone(items)
  ftOnlyItems[0].fulltext = '猫的正文：因果知觉实验，现已更新。'
  calls = 0
  const ftOnlyProvider = async () => ({ items: ftOnlyItems, dataDir: path.join(root, 'zotero') })
  const ftOnly = await manageIndex({ settings: fullSettings, dataDir: dir, args: { action: 'update' }, fetchImpl: stub, libraryProvider: ftOnlyProvider })
  const ftOnlyRows = new DatabaseSync(path.join(fullDir, 'index.sqlite'), { readOnly: true }).prepare("SELECT id, text FROM passages WHERE item_key='AAAA1111' AND source='fulltext'").all()
  check('仅 PDF 正文变化时旧条目会重新嵌入并替换旧分段', calls === 1 && ftOnly.processedItems === 1 && ftOnly.embeddedPassages === 2 && ftOnly.passages === 5 && ftOnlyRows.length === 1 && ftOnlyRows[0].text.includes('现已更新') && ftOnlyRows[0].id.startsWith('AAAA1111#ft-'), JSON.stringify({ ftOnly, ftOnlyRows }))
  calls = 0
  const ftOnlyAgain = await manageIndex({ settings: fullSettings, dataDir: dir, args: { action: 'update' }, fetchImpl: stub, libraryProvider: ftOnlyProvider })
  check('仅正文变化重嵌后再次更新不再调用 embedding', calls === 0 && ftOnlyAgain.embeddedPassages === 0 && ftOnlyAgain.skippedItems === 3)
  const inspectDb = new DatabaseSync(path.join(fullDir, 'index.sqlite'), { readOnly: true })
  const stored = inspectDb.prepare('SELECT id, text, source FROM passages WHERE item_key = ? ORDER BY id').all('AAAA1111')
  inspectDb.close()
  check('更新后库中替换为当前分段的全文，而不是保留旧的全文 ID', stored.length === 2 && stored.some((r) => r.source === 'fulltext' && r.text.includes('因果知觉实验') && r.id.startsWith('AAAA1111#ft-')) && !stored.some((r) => r.id === 'AAAA1111#f0'), JSON.stringify(stored))

  // Read-only reuse configuration: candidate must not be shown as a migration.
  const reuseSettings = { ...settingsBase, semanticIndexDir: path.join(root, 'reuse-index'), semanticIndexPath: legacyFile }
  check('已显式配置只读复用时不提供迁移入口', inspectLegacyMigration({ settings: reuseSettings, dataDir: path.join(root, 'data') }) === null)

  // Incompatible legacy model is not offered.
  const badDir = path.join(root, 'bad-index')
  await fsp.mkdir(badDir, { recursive: true })
  makeLegacyDb(path.join(badDir, 'zoteus-search-index.sqlite'), legacyRows, { embedderId: 'ollama:other-model' })
  check('嵌入器不兼容的旧索引不可迁移', inspectLegacyMigration({ settings: { ...settingsBase, semanticIndexDir: badDir }, dataDir: dir }) === null)

  // Old file named index.sqlite is not a valid own index; migration refuses to treat it as built.
  const wrongDir = path.join(root, 'wrong-own')
  await fsp.mkdir(wrongDir, { recursive: true })
  const wrongPath = path.join(wrongDir, 'index.sqlite')
  makeLegacyDb(wrongPath, legacyRows)
  check('旧格式即使名为 index.sqlite 也不算自建建成', inspectOwnIndex(wrongDir).ownFormat === false && inspectOwnIndex(wrongDir).indexedPassages === 0)

  // Background job controller: only one task at once, failure is readable, no unhandled rejection.
  const job = createIndexJob()
  let release
  const blocker = new Promise((resolve) => { release = resolve })
  const firstStarted = job.start('migrate-legacy', async () => { await blocker; return { importedItems: 2 } })
  const secondStarted = job.start('build', async () => ({ items: 9 }))
  check('同时只允许一个索引任务', firstStarted === true && secondStarted === false && job.status().running === true && job.status().action === 'migrate-legacy')
  release()
  await new Promise((resolve) => setTimeout(resolve, 0))
  check('迁移完成结果可读取', job.status().running === false && job.status().result?.importedItems === 2 && job.status().error === '')
  job.start('build', async () => { throw new Error('额度不足') })
  await new Promise((resolve) => setTimeout(resolve, 0))
  check('任务失败会保留可读错误而不是抛出未处理异常', job.status().running === false && /额度不足/.test(job.status().error))
  job.start('build', async () => ({ items: 3 }))
  check('失败后可重新启动', job.status().running === true && job.status().error === '' && job.status().result === null)
  await new Promise((resolve) => setTimeout(resolve, 0))

  // settings.js itself never exposes vectors; metadata is used for fingerprint matching.
  check('迁移后的指纹基于当前 Zotero 元数据', metadataTextOf(items[0]).includes('猫的因果知觉') && metadataTextOf(items[0]).includes('视觉研究'))
  check('索引目录由设置决定', resolveIndexDir(settings, dir) === settings.semanticIndexDir)
} finally {
  await fsp.rm(root, { recursive: true, force: true }).catch(() => {})
}
const failed = results.filter((ok) => !ok).length
console.log(`\n${failed === 0 ? 'OK' : 'FAILED'}  ${results.length - failed}/${results.length} checks passed`)
if (failed) process.exitCode = 1
