/**
 * Zotero 本地库只读查询层（迁移自 Zotero MCP 的本地只读工具）。
 *
 * 只做「个人库」：群组库按用户决策跳过（不实现 groups / library_type / library_id 寻址）。
 * 所有查询都在 host/zotero.js 的 SQLite 快照上做，不直接碰正在运行的 Zotero 数据库。
 * 本文件不注册工具，也不抛带 HTTP 语义的错误 —— 上层 tools 层负责把异常翻成工具错误文本。
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { openConfiguredSnapshot, resolveAttachmentPath } from './zotero.js'

/** 非文献的条目类型：工具默认过滤，除非显式按 itemType 指定。 */
export const NON_BIBLIOGRAPHIC_TYPES = ['attachment', 'note', 'annotation']

function likeEscape(s) {
  return String(s ?? '').replace(/[\\%_]/g, (m) => '\\' + m)
}

function parseArgsLimit(value, fallback = 25, max = 100) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(1, Math.trunc(n)))
}

/** 取顶层（非子项、非回收站）条目的通用条件片段。 */
const NOT_CHILD = `i.itemID NOT IN (SELECT itemID FROM itemNotes WHERE parentItemID IS NOT NULL)
  AND i.itemID NOT IN (SELECT itemID FROM itemAnnotations)`

function baseItemRows(db, opts = {}) {
  return db.prepare(`
    SELECT i.itemID, i.key, i.itemTypeID, i.dateAdded, i.dateModified, i.version,
           t.typeName, i.synced, i.libraryID
    FROM items i JOIN itemTypesCombined t ON t.itemTypeID = i.itemTypeID
    LEFT JOIN deletedItems d ON d.itemID = i.itemID
    WHERE ${opts.includeDeleted ? '1=1' : 'd.itemID IS NULL'}
    ORDER BY i.dateModified DESC
  `).all()
}

/** 取条目所有字段：fieldName → value（只取该类型允许的字段）。 */
function fieldsFor(db, itemID) {
  const rows = db.prepare(`
    SELECT f.fieldName AS name, v.value AS value
    FROM itemData d JOIN fieldsCombined f ON f.fieldID = d.fieldID
    JOIN itemDataValues v ON v.valueID = d.valueID
    WHERE d.itemID = ? ORDER BY f.fieldName
  `).all(itemID)
  const out = {}
  for (const r of rows) out[r.name] = r.value
  return out
}

function creatorsForItem(db, itemID) {
  const rows = db.prepare(`
    SELECT c.firstName, c.lastName, c.fieldMode, ic.creatorTypeID, ct.creatorType AS creatorType
    FROM itemCreators ic JOIN creators c ON c.creatorID = ic.creatorID
    LEFT JOIN creatorTypes ct ON ct.creatorTypeID = ic.creatorTypeID
    WHERE ic.itemID = ? ORDER BY ic.orderIndex
  `).all(itemID)
  return rows.map((r) => {
    const name = r.fieldMode === 1 ? (r.lastName || '') : [r.firstName, r.lastName].filter(Boolean).join(' ')
    return { creatorType: r.creatorType ?? 'author', name, ...(r.fieldMode === 1 ? {} : { firstName: r.firstName ?? '', lastName: r.lastName ?? '' }) }
  })
}

function tagsForItem(db, itemID) {
  return db.prepare(`SELECT t.name, it.type FROM itemTags it JOIN tags t ON t.tagID = it.tagID WHERE it.itemID = ? ORDER BY t.name`).all(itemID)
    .map((r) => ({ tag: r.name, type: r.type === 1 ? 'automatic' : 'manual' }))
}

function collectionsForItem(db, itemID) {
  return db.prepare(`
    SELECT c.key, c.collectionName FROM collectionItems ci JOIN collections c ON c.collectionID = ci.collectionID
    WHERE ci.itemID = ? ORDER BY c.collectionName
  `).all(itemID).map((r) => ({ key: r.key, name: r.collectionName }))
}

function relationsForItem(db, itemID) {
  return db.prepare(`
    SELECT p.predicate, ir.object FROM itemRelations ir JOIN relationPredicates p ON p.predicateID = ir.predicateID
    WHERE ir.itemID = ?
  `).all(itemID)
}

function isKey(s) {
  return /^[A-Z0-9]{8}$/.test(String(s ?? '').trim().toUpperCase())
}

/** 在字段值里找满足 include/exclude 的子串（不区分大小写）。 */
function textMatches(hay, needle, mode) {
  const h = String(hay ?? '').toLowerCase()
  const n = String(needle ?? '').toLowerCase()
  if (mode === 'is') return h === n
  if (mode === 'isNot') return h !== n
  if (mode === 'contains') return h.includes(n)
  if (mode === 'doesNotContain') return !h.includes(n)
  if (mode === 'startsWith') return h.startsWith(n)
  return h.includes(n)
}

/**
 * 搜索 / 列出个人库条目（zotero_search_items 的核心）。
 * 参数语义对齐 Zotero MCP 的 search_items，但简化了 qmode 的复杂度：
 *   - qmode 'titleCreatorYear'：只在标题 / 作者 / 年份里找；
 *   - qmode 'everything'（默认）：标题、作者、年份、期刊、摘要、标签、专题名、DOI 都找；
 * 多个词之间是 AND。itemType 支持单个或多个（|| 或数组），tag 支持 tag / -tag / tag1 && tag2。
 */
export async function searchItems({ settings, cacheDir, args = {} }) {
  const { db, dataDir } = await openConfiguredSnapshot(settings, cacheDir)
  try {
    const q = String(args.q ?? args.query ?? '').trim()
    const qmode = args.qmode === 'titleCreatorYear' ? 'titleCreatorYear' : 'everything'
    const terms = q.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)
    const typeFilter = String(args.itemType ?? '').trim()
    const wantTypes = typeFilter ? typeFilter.split('||').map((s) => s.trim().toLowerCase()).filter(Boolean) : null
    const top = args.top !== undefined ? args.top === true : !typeFilter
    const includeTrashed = args.includeTrashed === true
    const limit = parseArgsLimit(args.limit, 25, 100)
    const start = Math.max(0, Math.trunc(Number(args.start ?? 0)) || 0)
    const tagFilter = String(args.tag ?? '').trim()
    const collectionKey = String(args.collectionKey ?? args.collection ?? '').trim()
    const since = Number(args.since)

    // 专题范围：给出 collectionKey（8 位 key）或其名字，找出该专题（含子专题）下的条目
    let collectionScope = null
    if (collectionKey) {
      const allCols = db.prepare('SELECT collectionID, collectionName, parentCollectionID, key FROM collections').all()
      const roots = allCols.filter((c) => c.key === collectionKey || c.collectionName === collectionKey)
      if (roots.length === 0) return { total: 0, items: [], note: `找不到专题「${collectionKey}」` }
      const ids = new Set(roots.map((c) => c.collectionID))
      let grew = true
      while (grew) {
        grew = false
        for (const c of allCols) if (c.parentCollectionID !== null && ids.has(c.parentCollectionID) && !ids.has(c.collectionID)) { ids.add(c.collectionID); grew = true }
      }
      collectionScope = ids
    }

    let rows = baseItemRows(db, { includeDeleted: includeTrashed })
    if (top) rows = rows.filter((r) => r.typeName !== 'attachment' && r.typeName !== 'note' && r.typeName !== 'annotation')
    const tagRows = db.prepare('SELECT it.itemID, t.name FROM itemTags it JOIN tags t ON t.tagID = it.tagID').all()
    const tagsByItem = new Map()
    for (const r of tagRows) { if (!tagsByItem.has(r.itemID)) tagsByItem.set(r.itemID, []); tagsByItem.get(r.itemID).push(r.name) }
    const colRows = db.prepare('SELECT ci.itemID, c.collectionID, c.collectionName FROM collectionItems ci JOIN collections c ON c.collectionID = ci.collectionID').all()
    const colsByItem = new Map()
    for (const r of colRows) { if (!colsByItem.has(r.itemID)) colsByItem.set(r.itemID, []); colsByItem.get(r.itemID).push(r) }

    // 预载全部字段：几百到几千条的量级内存完全够用，换取可读的过滤逻辑
    const fieldsByItem = new Map()
    for (const r of db.prepare('SELECT d.itemID, f.fieldName, v.value FROM itemData d JOIN fieldsCombined f ON f.fieldID=d.fieldID JOIN itemDataValues v ON v.valueID=d.valueID').all()) {
      if (!fieldsByItem.has(r.itemID)) fieldsByItem.set(r.itemID, {})
      fieldsByItem.get(r.itemID)[r.fieldName] = r.value
    }

    const filtered = []
    for (const row of rows) {
      if (top && (row.typeName === 'attachment' || row.typeName === 'note' || row.typeName === 'annotation')) continue
      if (wantTypes && wantTypes.length > 0) {
        if (!wantTypes.includes(row.typeName.toLowerCase())) continue
      }
      if (!includeTrashed) {
        const del = db.prepare('SELECT 1 FROM deletedItems WHERE itemID = ?').get(row.itemID)
        if (del) continue
      }
      if (Number.isFinite(since) && args.since !== undefined && args.since !== null && args.since !== '' && row.version <= since) continue
      const f = fieldsByItem.get(row.itemID) ?? {}
      const itemTags = tagsByItem.get(row.itemID) ?? []
      const itemCols = colsByItem.get(row.itemID) ?? []

      if (collectionScope) {
        if (!itemCols.some((c) => collectionScope.has(c.collectionID))) continue
      }
      if (tagFilter) {
        // 支持 tag1 && tag2 与 -tag 排除（对齐 MCP 的布尔 tag 语法）
        const parts = tagFilter.split('&&').map((s) => s.trim())
        if (parts.length === 0 || parts.some((p) => !p || p === '-')) throw new Error('tag 条件不能为空；示例：tag1 && -tag2')
        let ok = true
        for (const p of parts) {
          const neg = p.startsWith('-')
          const name = neg ? p.slice(1) : p
          const has = itemTags.some((t) => t.toLowerCase() === name.toLowerCase())
          if (neg ? has : !has) { ok = false; break }
        }
        if (!ok) continue
      }
      if (terms.length > 0) {
        const creators = creatorsForItem(db, row.itemID).map((c) => c.name).join(' ')
        const year = (String(f.date ?? '').match(/\d{4}/) ?? [''])[0]
        let hay
        if (qmode === 'titleCreatorYear') hay = `${f.title ?? ''} ${creators} ${year}`.toLowerCase()
        else hay = `${f.title ?? ''} ${creators} ${year} ${f.publicationTitle ?? ''} ${f.abstractNote ?? ''} ${f.DOI ?? ''} ${itemTags.join(' ')} ${itemCols.map((c) => c.collectionName).join(' ')}`.toLowerCase()
        if (!terms.every((t) => hay.includes(t))) continue
      }
      filtered.push({ row, f, itemTags, itemCols })
    }

    // 排序：title / dateAdded / dateModified（缺省 = dateModified desc）
    const sort = String(args.sort ?? 'dateModified')
    const dir = String(args.direction ?? 'desc').toLowerCase() === 'asc' ? 1 : -1
    const keyOf = (x) => sort === 'title' ? String(x.f.title ?? '').toLowerCase()
      : sort === 'dateAdded' ? String(x.row.dateAdded ?? '')
      : sort === 'year' ? String(x.f.date ?? '')
      : String(x.row.dateModified ?? '')
    filtered.sort((a, b) => {
      if (sort === 'year') {
        const ya = (String(a.f.date ?? '').match(/\d{4}/) ?? [''])[0]
        const yb = (String(b.f.date ?? '').match(/\d{4}/) ?? [''])[0]
        if (!ya || !yb) return ya ? -1 : yb ? 1 : 0
        return ya < yb ? -dir : ya > yb ? dir : 0
      }
      const ka = keyOf(a); const kb = keyOf(b); return ka < kb ? -dir : ka > kb ? dir : 0
    })

    const page = filtered.slice(start, start + limit)
    return {
      total: filtered.length,
      start,
      limit,
      items: page.map(({ row, f, itemTags, itemCols }) => {
        const year = (String(f.date ?? '').match(/\d{4}/) ?? [''])[0]
        return {
          key: row.key, itemType: row.typeName, title: f.title ?? '(无标题)',
          authors: creatorsForItem(db, row.itemID).filter((c) => c.creatorType === 'author').map((c) => c.name).slice(0, 6),
          year, publication: f.publicationTitle ?? f.bookTitle ?? f.proceedingsTitle ?? '',
          dateAdded: row.dateAdded ?? '', dateModified: row.dateModified ?? '',
          tags: itemTags, collections: itemCols.map((c) => c.collectionName), version: row.version,
        }
      }),
    }
  } finally {
    try { db.close() } catch { /* ignore */ }
  }
}

/** 读取单条完整记录（zotero_get_item 的核心）。itemKey 接受父条目或附件 key。 */
export async function getItem({ settings, cacheDir, args = {} }) {
  const key = String(args.itemKey ?? args.key ?? '').trim().toUpperCase()
  if (!isKey(key)) throw new Error('itemKey 必须是 Zotero 的 8 位 key（字母与数字）')
  const { db } = await openConfiguredSnapshot(settings, cacheDir)
  try {
    let row = db.prepare(`
      SELECT i.itemID, i.key, i.itemTypeID, i.dateAdded, i.dateModified, i.version, t.typeName, i.libraryID
      FROM items i JOIN itemTypesCombined t ON t.itemTypeID = i.itemTypeID WHERE i.key = ?
    `).get(key)
    if (!row) throw new Error(`Zotero 库里找不到条目 ${key}`)
    // 若给的是附件 key，返回它所属的父条目（MCP 语义：附件 key 也能定位到文献）
    if (row.typeName === 'attachment') {
      const parent = db.prepare('SELECT parentItemID FROM itemAttachments WHERE itemID = ?').get(row.itemID)
      if (parent?.parentItemID) {
        row = db.prepare(`
          SELECT i.itemID, i.key, i.itemTypeID, i.dateAdded, i.dateModified, i.version, t.typeName, i.libraryID
          FROM items i JOIN itemTypesCombined t ON t.itemTypeID = i.itemTypeID WHERE i.itemID = ?
        `).get(parent.parentItemID) ?? row
      }
    }
    const deleted = Boolean(db.prepare('SELECT 1 FROM deletedItems WHERE itemID = ?').get(row.itemID))
    const f = fieldsFor(db, row.itemID)
    const out = {
      key: row.key, itemType: row.typeName, version: row.version,
      dateAdded: row.dateAdded, dateModified: row.dateModified, inTrash: deleted,
      fields: f,
      creators: creatorsForItem(db, row.itemID).map((c) => ({ creatorType: c.creatorType, name: c.name, ...(c.firstName !== undefined ? { firstName: c.firstName, lastName: c.lastName } : {}) })),
      tags: tagsForItem(db, row.itemID),
      collections: collectionsForItem(db, row.itemID),
      relations: relationsForItem(db, row.itemID),
    }
    if (args.include_children !== false) {
      out.attachments = db.prepare(`
        SELECT i.key AS key, a.contentType, a.path, a.linkMode, i.dateAdded FROM itemAttachments a JOIN items i ON i.itemID = a.itemID
        WHERE a.parentItemID = ? ORDER BY i.dateAdded
      `).all(row.itemID).map((r) => ({ key: r.key, contentType: r.contentType, title: r.path ? String(r.path).replace(/^storage:/, '') : '', linkMode: r.linkMode === 0 ? 'imported_file' : r.linkMode === 1 ? 'imported_url' : r.linkMode === 2 ? 'linked_file' : r.linkMode === 3 ? 'linked_url' : r.linkMode === 4 ? 'embedded_image' : 'unknown', dateAdded: r.dateAdded }))
      out.notes = db.prepare(`
        SELECT i.key AS key, n.title, n.note, i.dateAdded FROM itemNotes n JOIN items i ON i.itemID = n.itemID WHERE n.parentItemID = ? ORDER BY i.dateAdded
      `).all(row.itemID).map((r) => ({ key: r.key, title: r.title ?? '', note: String(r.note ?? '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(), dateAdded: r.dateAdded }))
    }
    if (args.include_children === true) {
      out.children = db.prepare(`
        SELECT i.key AS key, t.typeName FROM items i JOIN itemTypesCombined t ON t.itemTypeID = i.itemTypeID
        WHERE i.itemID IN (
          SELECT itemID FROM itemAttachments WHERE parentItemID = ? UNION SELECT itemID FROM itemNotes WHERE parentItemID = ?
        ) ORDER BY i.dateAdded
      `).all(row.itemID, row.itemID)
    }
    return out
  } finally { try { db.close() } catch { /* ignore */ } }
}

/** 列出个人库专题（树形路径 + 条目数）。 */
export async function listCollections({ settings, cacheDir, args = {} }) {
  const { db } = await openConfiguredSnapshot(settings, cacheDir)
  try {
    const rows = db.prepare(`
      SELECT c.collectionID, c.key, c.collectionName, c.parentCollectionID,
             (SELECT COUNT(DISTINCT ci.itemID) FROM collectionItems ci JOIN items i ON i.itemID = ci.itemID
              LEFT JOIN deletedItems d ON d.itemID = ci.itemID
              LEFT JOIN itemAttachments a ON a.itemID = ci.itemID AND a.parentItemID IS NULL
              WHERE ci.collectionID = c.collectionID AND d.itemID IS NULL) AS itemCount
      FROM collections c ORDER BY c.collectionName
    `).all()
    const byId = new Map(rows.map((r) => [r.collectionID, r]))
    const pathOf = (r) => {
      const parts = []
      let cur = r; const guard = new Set()
      while (cur && !guard.has(cur.collectionID)) { guard.add(cur.collectionID); parts.unshift(cur.collectionName); cur = cur.parentCollectionID !== null ? byId.get(cur.parentCollectionID) : null }
      return parts.join(' / ')
    }
    const q = String(args.q ?? '').trim().toLowerCase()
    let list = rows.map((r) => ({ key: r.key, name: r.collectionName, path: pathOf(r), parentKey: r.parentCollectionID !== null ? byId.get(r.parentCollectionID)?.key ?? null : null, itemCount: r.itemCount, topLevel: r.parentCollectionID === null }))
    if (q) list = list.filter((c) => c.name.toLowerCase().includes(q) || c.path.toLowerCase().includes(q))
    const limit = parseArgsLimit(args.limit, 200, 1000)
    const start = Math.max(0, Number(args.start) || 0)
    return { total: list.length, collections: list.slice(start, start + limit) }
  } finally { try { db.close() } catch { /* ignore */ } }
}

/** 列出个人库标签及使用次数。 */
export async function listTags({ settings, cacheDir, args = {} }) {
  const { db } = await openConfiguredSnapshot(settings, cacheDir)
  try {
    const rows = db.prepare(`
      SELECT t.name, COUNT(DISTINCT it.itemID) AS count,
             SUM(CASE WHEN it.type = 1 THEN 1 ELSE 0 END) AS automatic
      FROM tags t LEFT JOIN itemTags it ON it.tagID = t.tagID
      LEFT JOIN deletedItems d ON d.itemID = it.itemID
      WHERE d.itemID IS NULL
      GROUP BY t.tagID HAVING count > 0 ORDER BY count DESC, t.name
    `).all()
    const q = String(args.q ?? '').trim().toLowerCase()
    const list = (q ? rows.filter((r) => r.name.toLowerCase().includes(q)) : rows).map((r) => ({ name: r.name, count: r.count, automatic: r.automatic > 0 }))
    const limit = parseArgsLimit(args.limit, 100, 500)
    return { total: list.length, tags: list.slice(0, limit) }
  } finally { try { db.close() } catch { /* ignore */ } }
}

/** 当前身份与后端可用性（只读本地库能拿到的信息，不含云端校验）。 */
export async function whoami({ settings, cacheDir }) {
  const { db, dataDir } = await openConfiguredSnapshot(settings, cacheDir)
  try {
    // Zotero 的 settings 表是 (setting, key, value) 三段：account / username、account / userID、account / emails
    const getSetting = (setting, key) => {
      const r = db.prepare('SELECT value FROM settings WHERE setting = ? AND key = ?').get(setting, key)
      return r ? r.value : null
    }
    const userID = getSetting('account', 'userID')
    const username = getSetting('account', 'username')
    const emailRaw = getSetting('account', 'emails')
    let email = ''
    try { const arr = JSON.parse(emailRaw ?? '[]'); email = Array.isArray(arr) ? arr[0] ?? '' : '' } catch { /* ignore */ }
    const total = db.prepare('SELECT COUNT(*) c FROM items').get().c
    const trashed = db.prepare('SELECT COUNT(*) c FROM deletedItems').get().c
    return {
      backend: 'local',
      dataDir,
      userID: userID ?? null,
      username: username ?? '',
      email,
      library: 'user',
      itemsTotal: total,
      itemsInTrash: trashed,
      schemaVersion: db.prepare('SELECT version FROM version WHERE schema = ?').get('system')?.version ?? null,
      note: '仅个人库；群组库未启用。云端读写能力需要 ZOTERO_API_KEY。',
    }
  } finally { try { db.close() } catch { /* ignore */ } }
}

/** 保存的搜索：list / create / delete。本地 Zotero 里保存的搜索只读展示；create/delete 写云端 Web API。 */
export async function savedSearches({ settings, cacheDir, args = {}, cloud } = {}) {
  const action = String(args.action ?? 'list').toLowerCase()
  if (action === 'list') {
    const { db } = await openConfiguredSnapshot(settings, cacheDir)
    try {
      const rows = db.prepare('SELECT savedSearchID, savedSearchName, key FROM savedSearches ORDER BY savedSearchName').all()
      const cond = db.prepare('SELECT condition, operator, value FROM savedSearchConditions WHERE savedSearchID = ? ORDER BY searchConditionID')
      return { savedSearches: rows.map((r) => ({ key: r.key, name: r.savedSearchName, conditions: cond.all(r.savedSearchID).map((c) => ({ condition: c.condition, operator: c.operator, value: c.value })) })) }
    } finally { try { db.close() } catch { /* ignore */ } }
  }
  if (!cloud?.request) throw new Error('保存的搜索的创建 / 删除需要 Zotero Web API（云端写权限）；本地只支持 list')
  if (action === 'create') {
    const name = String(args.name ?? '').trim()
    if (!name) throw new Error('create 需要 name')
    if (!Array.isArray(args.conditions) || args.conditions.length === 0) throw new Error('create 需要非空 conditions 数组（每项 {condition, operator, value}）')
    const body = [{ savedSearchName: name, conditions: args.conditions.map((c) => ({ condition: String(c.condition), operator: String(c.operator ?? 'contains'), value: String(c.value ?? '') })) }]
    const out = await cloud.request({ method: 'POST', path: '/searches', body })
    const json = out?.json ?? out
    const ok = Array.isArray(json?.successful) ? json.successful[0] : (json?.successful?.['0'] ?? null)
    if (!ok || !ok.key) throw new Error('云端没有确认保存搜索：' + JSON.stringify(json?.failed ?? json ?? '').slice(0, 200))
    return { ok: true, savedSearch: { key: String(ok.key), ...(ok.version !== undefined ? { version: ok.version } : {}), name } }
  }
  if (action === 'delete') {
    const key = String(args.key ?? '').trim().toUpperCase()
    if (!/^[A-Z0-9]{8,}$/.test(key)) throw new Error('delete 需要 saved search 的 key（至少 8 位字母或数字）')
    await cloud.request({ method: 'DELETE', path: `/searches/${encodeURIComponent(key)}` })
    return { ok: true }
  }
  throw new Error(`未知 action：${action}（可用 list / create / delete）`)
}

/** 返回 Zotero 数据模型：不带 itemType 时返回所有类型名；带 itemType 时返回该类型的字段与创建者类型。 */
export async function schema({ settings, cacheDir, args = {} }) {
  const { db } = await openConfiguredSnapshot(settings, cacheDir)
  try {
    if (!args.itemType) {
      const types = db.prepare('SELECT typeName FROM itemTypesCombined ORDER BY typeName').all().map((r) => r.typeName)
      return { itemTypes: types }
    }
    const want = String(args.itemType).trim()
    const type = db.prepare('SELECT itemTypeID, typeName FROM itemTypesCombined WHERE typeName = ? COLLATE NOCASE').get(want)
    if (!type) throw new Error(`未知 itemType：${want}`)
    const fields = db.prepare(`SELECT f.fieldName FROM itemTypeFieldsCombined itf JOIN fieldsCombined f ON f.fieldID = itf.fieldID WHERE itf.itemTypeID = ? ORDER BY itf.orderIndex`).all(type.itemTypeID).map((r) => r.fieldName)
    const creatorTypes = db.prepare(`SELECT ct.creatorType FROM itemTypeCreatorTypes itc JOIN creatorTypes ct ON ct.creatorTypeID = itc.creatorTypeID WHERE itc.itemTypeID = ? ORDER BY itc.primaryField DESC`).all(type.itemTypeID).map((r) => r.creatorType)
    return { itemType: type.typeName, fields, creatorTypes }
  } finally { try { db.close() } catch { /* ignore */ } }
}

/** 增量同步：读本地库各对象的 key → version，并给出「自 since 之后变化」的列表。只读本地快照。 */
export async function sync({ settings, cacheDir, args = {} }) {
  const { db } = await openConfiguredSnapshot(settings, cacheDir)
  try {
    const since = Math.max(0, Math.trunc(Number(args.since ?? 0)) || 0)
    const pick = (table, keyCol, verCol = 'version') => db.prepare(`SELECT ${keyCol} AS k, ${verCol} AS v FROM ${table}`).all()
      .reduce((acc, r) => { acc[r.k] = r.v; return acc }, {})
    const items = pick('items', 'key')
    const collections = pick('collections', 'key')
    const searches = pick('savedSearches', 'key')
    const changed = (map) => Object.fromEntries(Object.entries(map).filter(([, v]) => Number(v) > since))
    return {
      backend: 'local',
      since,
      latestVersion: Math.max(0, ...Object.values(items).map(Number), ...Object.values(collections).map(Number)),
      items: since ? changed(items) : items,
      collections: since ? changed(collections) : collections,
      savedSearches: since ? changed(searches) : searches,
      tags: null,
      deletionLog: { note: '本地快照不提供云端删除日志；请用 Zotero Web API 获取。' },
    }
  } finally { try { db.close() } catch { /* ignore */ } }
}

export { fieldsFor, creatorsForItem, tagsForItem, collectionsForItem, relationsForItem, isKey }
