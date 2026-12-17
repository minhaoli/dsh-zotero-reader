/**
 * 云端元数据写入工具（迁移自 Zotero MCP 的写入类工具，只支持个人库）。
 *
 * 通道说明（这是 Zotero API 的能力边界，不是实现取舍）：
 *   - 条目元数据、专题、标签、合并、回收站：走 Zotero Web API（api.zotero.org），
 *     需要带写权限的 ZOTERO_API_KEY。只写数据，不传 PDF 文件，不占 Zotero 文件存储配额。
 *   - 批注（zotero_annotate）在 host/tools-annotate.js：本地优先、云端回退。
 *   - 附件上传（attachment upload / attach_file）与文件下载：按用户决策不做，不占云文件配额。
 *   - 永久清除（zotero_delete_items）：保守禁用执行。默认禁用，需要管理员在插件配置里
 *     显式开启 toolsAllowPermanentDelete === true 且 confirm:true；但本实现不把
 *     Zotero Web API 的 DELETE 当作永久 purge（它无法确认是永久清除），开启后也会拒绝并提示用回收站。
 *   - 群组库跳过，只支持个人库。
 *   - 合并/批量操作不是原子事务：各请求顺序发送，部分失败时会如实列出，不自动回滚。
 */
import fs from 'node:fs'
import { defineTool } from './define-tool.js'
import {
  createCloudItems, updateCloudItem, getCloudItem, cloudRequest, CloudApiError, ERROR_CODES,
} from './zotero-cloud.js'
import { resolveCloudIdentity, errorText } from './annotations-fallback.js'
import { openConfiguredSnapshot } from './zotero.js'

const textOut = (text) => [{ type: 'text', text }]

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

/** 本地库不可用时的兜底字段表（常见条目类型 + 常用字段）。 */
const FALLBACK_TYPES = {
  journalArticle: ['title', 'abstractNote', 'date', 'language', 'shortTitle', 'url', 'accessDate', 'rights', 'extra', 'volume', 'issue', 'pages', 'publicationTitle', 'DOI', 'ISSN', 'journalAbbreviation', 'archive', 'archiveLocation', 'libraryCatalog', 'callNumber', 'series', 'seriesTitle', 'seriesText', 'number', 'edition', 'place', 'publisher', 'ISBN', 'PMID'],
  book: ['title', 'abstractNote', 'date', 'language', 'shortTitle', 'url', 'accessDate', 'rights', 'extra', 'volume', 'numberOfVolumes', 'edition', 'place', 'publisher', 'ISBN', 'series', 'seriesNumber', 'numPages'],
  bookSection: ['title', 'abstractNote', 'date', 'language', 'shortTitle', 'url', 'accessDate', 'rights', 'extra', 'bookTitle', 'edition', 'place', 'publisher', 'ISBN', 'pages', 'series', 'seriesNumber', 'volume', 'numberOfVolumes'],
  conferencePaper: ['title', 'abstractNote', 'date', 'language', 'shortTitle', 'url', 'accessDate', 'rights', 'extra', 'proceedingsTitle', 'conferenceName', 'place', 'publisher', 'volume', 'issue', 'pages', 'DOI', 'ISBN', 'series', 'ISSN'],
  preprint: ['title', 'abstractNote', 'date', 'language', 'shortTitle', 'url', 'accessDate', 'rights', 'extra', 'repository', 'archiveID', 'DOI', 'number', 'volume', 'issue', 'pages', 'series', 'seriesNumber'],
  report: ['title', 'abstractNote', 'date', 'language', 'shortTitle', 'url', 'accessDate', 'rights', 'extra', 'reportNumber', 'reportType', 'place', 'institution', 'pages', 'seriesTitle', 'volume', 'number', 'DOI', 'ISBN'],
  thesis: ['title', 'abstractNote', 'date', 'language', 'shortTitle', 'url', 'accessDate', 'rights', 'extra', 'thesisType', 'university', 'place', 'numPages', 'series', 'seriesNumber', 'DOI', 'ISBN'],
  webpage: ['title', 'abstractNote', 'date', 'language', 'shortTitle', 'url', 'accessDate', 'rights', 'extra', 'websiteTitle', 'websiteType', 'website', 'place', 'publisher', 'ISSN', 'volume', 'issue', 'pages'],
  dataset: ['title', 'abstractNote', 'date', 'language', 'shortTitle', 'url', 'accessDate', 'rights', 'extra', 'repository', 'repositoryLocation', 'versionNumber', 'DOI', 'ISBN', 'publisher', 'place', 'numPages'],
  document: ['title', 'abstractNote', 'date', 'language', 'shortTitle', 'url', 'accessDate', 'rights', 'extra', 'publisher', 'place', 'pages', 'series', 'volume', 'number', 'DOI', 'ISBN'],
  manuscript: ['title', 'abstractNote', 'date', 'language', 'shortTitle', 'url', 'accessDate', 'rights', 'extra', 'manuscriptType', 'place', 'publisher', 'pages', 'series', 'volume', 'number', 'DOI', 'ISBN'],
  patent: ['title', 'abstractNote', 'date', 'language', 'shortTitle', 'url', 'accessDate', 'rights', 'extra', 'patentNumber', 'patentType', 'place', 'issuingAuthority', 'pages', 'series', 'volume', 'number', 'DOI', 'ISBN'],
  newspaperArticle: ['title', 'abstractNote', 'date', 'language', 'shortTitle', 'url', 'accessDate', 'rights', 'extra', 'publicationTitle', 'place', 'edition', 'section', 'pages', 'ISSN', 'volume', 'issue', 'number'],
  magazineArticle: ['title', 'abstractNote', 'date', 'language', 'shortTitle', 'url', 'accessDate', 'rights', 'extra', 'publicationTitle', 'place', 'edition', 'volume', 'issue', 'pages', 'ISSN', 'number'],
  blogPost: ['title', 'abstractNote', 'date', 'language', 'shortTitle', 'url', 'accessDate', 'rights', 'extra', 'blogTitle', 'websiteType', 'website', 'place', 'publisher', 'ISSN', 'volume', 'issue', 'pages', 'postType'],
  dictionaryEntry: ['title', 'abstractNote', 'date', 'language', 'shortTitle', 'url', 'accessDate', 'rights', 'extra', 'dictionaryTitle', 'place', 'publisher', 'edition', 'volume', 'numberOfVolumes', 'pages', 'series', 'seriesNumber', 'ISBN', 'ISSN'],
  encyclopediaArticle: ['title', 'abstractNote', 'date', 'language', 'shortTitle', 'url', 'accessDate', 'rights', 'extra', 'encyclopediaTitle', 'place', 'publisher', 'edition', 'volume', 'numberOfVolumes', 'pages', 'series', 'seriesNumber', 'ISBN', 'ISSN'],
  computerProgram: ['title', 'abstractNote', 'date', 'language', 'shortTitle', 'url', 'accessDate', 'rights', 'extra', 'versionNumber', 'system', 'company', 'place', 'programmingLanguage', 'ISBN', 'DOI'],
}

/** 新建/更新时允许的元数据键（不是条目字段，但属于可写数据）。 */
const WRITABLE_META_KEYS = new Set(['creators', 'tags', 'collections', 'relations'])
/** 只读、服务器维护或危险键：禁止从新建条目或更新补丁原样回传。 */
const RESERVED_KEYS = new Set([
  'key', 'version', 'dateAdded', 'dateModified', 'deleted', 'itemID', 'id', 'uri', 'links', 'meta',
  'synced', 'clientDateModified', 'extra_fields', 'parentItem', 'itemType', 'itemTypeID',
])
const AUTH_FATAL_CODES = new Set([ERROR_CODES.NO_KEY, ERROR_CODES.INVALID_KEY, ERROR_CODES.FORBIDDEN, ERROR_CODES.READ_ONLY])
const LINK_MODE_NAMES = { 0: 'imported_file', 1: 'imported_url', 2: 'linked_file', 3: 'linked_url' }

function typeFieldSet(typeFields, itemType) {
  if (typeFields instanceof Map) {
    const v = typeFields.get(itemType)
    if (v instanceof Set) return v
    if (Array.isArray(v)) return new Set(v)
    return undefined
  }
  if (isPlainObject(typeFields)) {
    const v = typeFields[itemType]
    if (v instanceof Set) return v
    if (Array.isArray(v)) return new Set(v)
  }
  return undefined
}

/** 从本地 Zotero 库读类型与字段白名单；不可用时退回内置兜底。返回 Map<typeName, Set<fieldName>>。 */
async function loadTypeFields(settings, cacheDir) {
  const out = new Map()
  try {
    const { db } = await openConfiguredSnapshot(settings, cacheDir)
    try {
      const types = db.prepare('SELECT itemTypeID, typeName FROM itemTypesCombined').all()
      const fields = db.prepare('SELECT itf.itemTypeID, f.fieldName FROM itemTypeFieldsCombined itf JOIN fieldsCombined f ON f.fieldID = itf.fieldID').all()
      const byType = new Map()
      for (const r of fields) { if (!byType.has(r.itemTypeID)) byType.set(r.itemTypeID, new Set()); byType.get(r.itemTypeID).add(r.fieldName) }
      for (const t of types) out.set(t.typeName, byType.get(t.itemTypeID) ?? new Set())
    } finally { try { db.close() } catch { /* ignore */ } }
  } catch { /* 本地库不可用：走兜底 */ }
  for (const [t, fields] of Object.entries(FALLBACK_TYPES)) if (!out.has(t)) out.set(t, new Set(fields))
  // 兜底类型额外允许的通用字段
  for (const fields of out.values()) for (const k of ['title', 'abstractNote', 'date', 'url', 'accessDate', 'rights', 'extra', 'language', 'shortTitle', 'DOI', 'ISBN', 'ISSN', 'place', 'publisher', 'pages', 'volume', 'issue', 'number', 'series', 'seriesTitle', 'seriesNumber', 'edition', 'archive', 'archiveLocation', 'libraryCatalog', 'callNumber']) fields.add(k)
  return out
}

/* ----------------------------- 输入校验 ----------------------------- */

function validateTagsInput(tags, label = 'tags') {
  if (!Array.isArray(tags)) return `${label} 必须是数组`
  for (let i = 0; i < tags.length; i += 1) {
    const t = tags[i]
    if (typeof t === 'string') {
      if (!t.trim()) return `${label}[${i}] 必须是非空字符串或 { tag, type? } 对象`
      continue
    }
    if (!isPlainObject(t)) return `${label}[${i}] 必须是字符串或 { tag, type? } 对象`
    if (typeof t.tag !== 'string' || !t.tag.trim()) return `${label}[${i}] 缺少非空字符串 tag`
    if (t.type !== undefined && t.type !== 0 && t.type !== 1) return `${label}[${i}].type 只能是 0（手动）或 1（自动）`
  }
  return null
}

function validateCreatorsInput(creators) {
  if (!Array.isArray(creators)) return 'creators 必须是数组'
  for (let i = 0; i < creators.length; i += 1) {
    const c = creators[i]
    if (!isPlainObject(c)) return `creators[${i}] 必须是对象`
    if (typeof c.creatorType !== 'string' || !c.creatorType.trim()) return `creators[${i}].creatorType 必须是非空字符串`
    if (c.name !== undefined) {
      if (typeof c.name !== 'string' || !c.name.trim()) return `creators[${i}].name 必须是非空字符串`
      if (c.firstName !== undefined && typeof c.firstName !== 'string') return `creators[${i}].firstName 必须是字符串`
      continue
    }
    if (typeof c.lastName !== 'string' || !c.lastName.trim()) return `creators[${i}] 需要非空 lastName 或 name`
    if (c.firstName !== undefined && typeof c.firstName !== 'string') return `creators[${i}].firstName 必须是字符串`
  }
  return null
}

function validateCollectionsInput(collections) {
  if (!Array.isArray(collections)) return 'collections 必须是字符串数组'
  for (let i = 0; i < collections.length; i += 1) {
    if (typeof collections[i] !== 'string' || !collections[i].trim()) return `collections[${i}] 必须是非空字符串`
  }
  return null
}

function validateRelationsInput(relations) {
  if (!isPlainObject(relations)) return 'relations 必须是对象'
  for (const [pred, val] of Object.entries(relations)) {
    if (!pred.trim()) return 'relations 的键必须是非空字符串'
    if (!Array.isArray(val)) return `relations.${pred} 必须是字符串数组`
    for (let i = 0; i < val.length; i += 1) {
      if (typeof val[i] !== 'string' || !val[i].trim()) return `relations.${pred}[${i}] 必须是非空字符串`
    }
  }
  return null
}

function validateMetaKey(key, value) {
  if (key === 'tags') return validateTagsInput(value)
  if (key === 'creators') return validateCreatorsInput(value)
  if (key === 'collections') return validateCollectionsInput(value)
  if (key === 'relations') return validateRelationsInput(value)
  return null
}

/** 校验新建条目。返回 [{ok, index, error?}]；纯函数，供测试。 */
export function validateNewItems(items, typeFields) {
  const results = []
  if (!Array.isArray(items) || items.length === 0) return [{ ok: false, index: -1, error: 'items 必须是非空数组' }]
  items.forEach((it, index) => {
    if (!isPlainObject(it)) { results.push({ ok: false, index, error: '条目必须是对象' }); return }
    const itemType = typeof it.itemType === 'string' ? it.itemType.trim() : ''
    if (!itemType) { results.push({ ok: false, index, error: '缺少 itemType' }); return }
    const allowed = typeFieldSet(typeFields, itemType)
    if (!allowed) { results.push({ ok: false, index, error: `未知 itemType：${itemType}（可用：${[...typeFields.keys()].slice(0, 12).join(', ')}…）` }); return }
    const bad = []
    const reserved = []
    for (const k of Object.keys(it)) {
      if (k === 'itemType') continue
      if (WRITABLE_META_KEYS.has(k)) { const msg = validateMetaKey(k, it[k]); if (msg) bad.push(msg); continue }
      if (RESERVED_KEYS.has(k)) { reserved.push(k); continue }
      if (!allowed.has(k)) bad.push(`字段 ${k} 不是 ${itemType} 的合法字段`)
    }
    if (reserved.length > 0) bad.unshift(`包含只读/保留键 ${reserved.join(', ')}，不允许写入${reserved.includes('deleted') ? '（deleted 请使用 zotero_trash_items）' : ''}`)
    if (bad.length > 0) { results.push({ ok: false, index, error: bad.join('；') }); return }
    results.push({ ok: true, index })
  })
  return results
}

/** 更新补丁的早期校验：形状、可写元数据、只读/危险键（不需要先读条目）。返回错误文本或 null。 */
function validatePatchEarly(patch) {
  if (!isPlainObject(patch) || Object.keys(patch).length === 0) return 'patch 必须是非空对象'
  const msgs = []
  for (const k of Object.keys(patch)) {
    if (WRITABLE_META_KEYS.has(k)) { const msg = validateMetaKey(k, patch[k]); if (msg) msgs.push(msg); continue }
    if (k === 'itemType') { msgs.push('patch 不能修改 itemType'); continue }
    if (RESERVED_KEYS.has(k)) msgs.push(`patch 不能修改只读/保留键 ${k}${k === 'deleted' ? '（回收站状态请用 zotero_trash_items）' : ''}`)
  }
  return msgs.length ? msgs.join('；') : null
}

/** 更新补丁的完整校验：还需按条目类型核对字段名。返回错误文本或 null。 */
function validateUpdatePatch(patch, itemType, typeFields) {
  const early = validatePatchEarly(patch)
  if (early) return early
  const allowed = typeFieldSet(typeFields, itemType) ?? new Set()
  const msgs = []
  for (const k of Object.keys(patch)) {
    if (k === 'itemType' || WRITABLE_META_KEYS.has(k) || RESERVED_KEYS.has(k)) continue
    if (!allowed.has(k)) msgs.push(`字段 ${k} 不是 ${itemType} 的合法字段`)
  }
  return msgs.length ? msgs.join('；') : null
}

function validateVocabulary(vocabulary) {
  if (!isPlainObject(vocabulary) || !Array.isArray(vocabulary.tags)) return 'vocabulary 必须是包含 tags 数组的对象'
  for (let i = 0; i < vocabulary.tags.length; i += 1) {
    const t = vocabulary.tags[i]
    if (!isPlainObject(t) || typeof t.name !== 'string' || !t.name.trim()) return `vocabulary.tags[${i}] 必须包含非空字符串 name`
    if (t.tier !== undefined && t.tier !== null && typeof t.tier !== 'string') return `vocabulary.tags[${i}].tier 必须是字符串`
  }
  if (vocabulary.tiers !== undefined) {
    if (!Array.isArray(vocabulary.tiers)) return 'vocabulary.tiers 必须是数组'
    for (let i = 0; i < vocabulary.tiers.length; i += 1) {
      const t = vocabulary.tiers[i]
      if (!isPlainObject(t) || typeof t.name !== 'string' || !t.name.trim()) return `vocabulary.tiers[${i}] 必须包含非空字符串 name`
      if (t.required !== undefined && typeof t.required !== 'boolean') return `vocabulary.tiers[${i}].required 必须是布尔值`
    }
  }
  return null
}

function normalizeAuditOptions(opts = {}) {
  if (!isPlainObject(opts)) throw new Error('审计选项必须是对象')
  const includeAuto = opts.includeAuto === undefined ? false : opts.includeAuto
  const limit = opts.limit === undefined ? 50 : opts.limit
  if (typeof includeAuto !== 'boolean') throw new Error('include_auto 必须是布尔值')
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error('limit 必须是 1 到 500 之间的整数')
  let collectionKeys = []
  const scope = opts.scope
  if (scope !== undefined && scope !== null) {
    if (!isPlainObject(scope)) throw new Error('scope 必须是对象，如 { collection_keys: ["COLKEY"] }')
    if ('collection_keys' in scope) {
      const ck = scope.collection_keys
      if (!Array.isArray(ck)) throw new Error('scope.collection_keys 必须是字符串数组')
      for (let i = 0; i < ck.length; i += 1) {
        if (typeof ck[i] !== 'string' || !ck[i].trim()) throw new Error(`scope.collection_keys[${i}] 必须是非空字符串`)
      }
      collectionKeys = ck.map((x) => x.trim())
    }
  }
  return { includeAuto, limit, collectionKeys }
}

/* ----------------------------- 标签审计（纯函数） ----------------------------- */

function normalizeUsageTag(t) {
  if (typeof t === 'string') return t ? { name: t, automatic: false } : null
  if (!isPlainObject(t)) return null
  const name = typeof t.name === 'string' ? t.name : (typeof t.tag === 'string' ? t.tag : '')
  if (!name) return null
  let automatic = false
  if (t.type !== undefined) automatic = Number(t.type) === 1
  else automatic = t.automatic === true || t.automatic === 1
  return { name, automatic }
}

/**
 * 词表审计（纯函数，供测试）。
 * 默认（includeAuto=false）只按“手动标签”审计：某个标签在别的条目上是自动的，不影响本条目手动关联的计数。
 * data.items[].tags 可为字符串（手动）或 { name|tag, type|automatic }（条目级类型）。
 * data.tags 可给 summarised { name, count, automatic } 或条目级聚合 { name, count, manualCount, automaticCount }。
 */
export function auditTags(vocabulary, data, opts) {
  const vocabErr = validateVocabulary(vocabulary)
  if (vocabErr) throw new Error(vocabErr)
  const rawOpts = opts === undefined || opts === null ? {} : opts
  if (!isPlainObject(rawOpts)) throw new Error('审计选项必须是对象')
  const { includeAuto, limit, collectionKeys } = normalizeAuditOptions({
    includeAuto: rawOpts.includeAuto,
    limit: rawOpts.limit,
    scope: rawOpts.scope,
  })
  if (!isPlainObject(data)) throw new Error('审计数据必须是对象')
  const rawTagSummaries = data.tags === undefined ? [] : data.tags
  const rawItems = data.items === undefined ? [] : data.items
  if (!Array.isArray(rawTagSummaries)) throw new Error('审计数据 tags 必须是数组')
  if (!Array.isArray(rawItems)) throw new Error('审计数据 items 必须是数组')

  const tags = vocabulary.tags.map((t) => ({ ...t, name: t.name.trim() }))
  const vocabNames = new Set(tags.map((t) => t.name))
  const tierNameSets = new Map()
  for (const t of tags) {
    if (!t.tier) continue
    if (!tierNameSets.has(t.tier)) tierNameSets.set(t.tier, new Set())
    tierNameSets.get(t.tier).add(t.name)
  }

  const tagStats = new Map()
  for (const t of rawTagSummaries) {
    if (!isPlainObject(t) || typeof t.name !== 'string' || !t.name) continue
    const rawTotal = Number(t.count)
    const total = Number.isFinite(rawTotal) && rawTotal >= 0 ? rawTotal : 0
    const hasManual = t.manualCount !== undefined && Number.isFinite(Number(t.manualCount))
    const hasAuto = t.automaticCount !== undefined && Number.isFinite(Number(t.automaticCount))
    let manual
    let automatic
    if (hasManual || hasAuto) {
      manual = hasManual ? Math.max(0, Number(t.manualCount)) : Math.max(0, total - (hasAuto ? Number(t.automaticCount) : 0))
      automatic = hasAuto ? Math.max(0, Number(t.automaticCount)) : Math.max(0, total - manual)
    } else if (t.automatic === true) {
      manual = 0
      automatic = total
    } else {
      manual = total
      automatic = 0
    }
    tagStats.set(t.name, { name: t.name, total: manual + automatic, manual, automatic })
  }

  const items = rawItems.map((raw) => {
    const it = isPlainObject(raw) ? raw : {}
    const rawTags = Array.isArray(it.tags) ? it.tags : []
    const usages = rawTags.map(normalizeUsageTag).filter(Boolean)
    return { raw: it, usages }
  })

  // 若 items 带条目级类型而汇总缺少该标签，按条目级补齐（不覆盖已有汇总）。
  const derived = new Map()
  for (const it of items) {
    for (const u of it.usages) {
      if (!derived.has(u.name)) derived.set(u.name, { name: u.name, total: 0, manual: 0, automatic: 0 })
      const s = derived.get(u.name)
      s.total += 1
      if (u.automatic) s.automatic += 1
      else s.manual += 1
    }
  }
  for (const [name, stat] of derived) if (!tagStats.has(name)) tagStats.set(name, stat)

  const itemAuditTags = items.map((it) => {
    const set = new Set()
    for (const u of it.usages) if (includeAuto || !u.automatic) set.add(u.name)
    return set
  })

  const offTaxonomy = []
  for (const stat of tagStats.values()) {
    if (vocabNames.has(stat.name)) continue
    const count = includeAuto ? stat.total : stat.manual
    if (count <= 0) continue
    const entry = { tag: stat.name, count }
    if (includeAuto && stat.manual === 0 && stat.automatic > 0) entry.automatic = true
    offTaxonomy.push(entry)
  }

  const required = (vocabulary.tiers ?? []).filter((t) => t.required === true)
  const missingByTier = []
  for (const tier of required) {
    const names = tierNameSets.get(tier.name) ?? new Set()
    const miss = []
    for (let i = 0; i < items.length; i += 1) {
      const set = itemAuditTags[i]
      let ok = false
      for (const n of names) if (set.has(n)) { ok = true; break }
      if (!ok) miss.push(items[i].raw)
    }
    missingByTier.push({ tier: tier.name, count: miss.length, items: miss.slice(0, limit).map((it) => ({ key: it.itemKey ?? null, title: it.title ?? '(无标题)' })) })
  }

  let collectionCoverage = null
  if (collectionKeys.length > 0) {
    collectionCoverage = collectionKeys.map((ck) => {
      const inCol = []
      for (let i = 0; i < items.length; i += 1) {
        const cols = items[i].raw.collections
        if (Array.isArray(cols) && cols.includes(ck)) inCol.push(i)
      }
      let coveredCount = 0
      for (const idx of inCol) {
        const set = itemAuditTags[idx]
        const covered = required.every((tier) => {
          const names = tierNameSets.get(tier.name) ?? new Set()
          for (const n of names) if (set.has(n)) return true
          return false
        })
        if (covered) coveredCount += 1
      }
      return { collectionKey: ck, total: inCol.length, covered: coveredCount, missing: inCol.length - coveredCount }
    })
  }

  return {
    offTaxonomy,
    missingByTier,
    ...(collectionCoverage ? { collectionCoverage } : {}),
    summary: {
      vocabularySize: vocabNames.size,
      offTaxonomyCount: offTaxonomy.length,
      itemsAudited: items.length,
      auditBasis: includeAuto ? 'manual+automatic' : 'manual',
    },
  }
}

/* ----------------------------- 云端响应归一化 ----------------------------- */

function toVersionNumber(v) {
  if (typeof v === 'number' && Number.isInteger(v) && v >= 0) return v
  if (typeof v === 'string' && /^\d+$/.test(v.trim())) {
    const n = Number(v.trim())
    if (Number.isSafeInteger(n)) return n
  }
  return undefined
}

function readItemVersion(item) {
  if (!isPlainObject(item)) return null
  const n = toVersionNumber(item.version)
  return n === undefined ? null : n
}

function parseVersionArg(value, label) {
  const n = toVersionNumber(value)
  if (n === undefined) throw new Error(`${label} 必须是非负整数版本号（0 也合法）`)
  return n
}

function failureMessage(v) {
  if (typeof v === 'string') return v
  if (isPlainObject(v)) {
    const m = v.message ?? v.error ?? v.reason
    if (typeof m === 'string' && m) return m
    try { return JSON.stringify(v) } catch { return '未知错误' }
  }
  return String(v ?? '未知错误')
}

function parseFailedValue(failed) {
  const out = []
  if (Array.isArray(failed)) {
    failed.forEach((v, pos) => {
      if (v === null || v === undefined) return
      let index = pos
      if (isPlainObject(v) && Number.isInteger(v.index) && v.index >= 0) index = v.index
      out.push({ index, error: failureMessage(v) || '云端拒绝该条目' })
    })
  } else if (isPlainObject(failed)) {
    for (const [k, v] of Object.entries(failed)) {
      const index = /^\d+$/.test(k) ? Number(k) : out.length
      out.push({ index, error: failureMessage(v) || '云端拒绝该条目' })
    }
  }
  return out
}

function parseSuccessfulValue(successful) {
  const out = []
  const one = (v, fallbackIndex) => {
    if (v === null || v === undefined) return
    if (typeof v === 'string') { if (v.trim()) out.push({ index: fallbackIndex, key: v.trim() }); return }
    if (!isPlainObject(v)) return
    const index = Number.isInteger(v.index) && v.index >= 0 ? v.index : fallbackIndex
    const entry = { index }
    const key = typeof v.key === 'string' ? v.key : (isPlainObject(v.data) && typeof v.data.key === 'string' ? v.data.key : '')
    if (key) entry.key = key
    const ver = toVersionNumber(v.version)
    if (ver !== undefined) entry.version = ver
    out.push(entry)
  }
  if (Array.isArray(successful)) successful.forEach((v, pos) => one(v, pos))
  else if (isPlainObject(successful)) {
    let seq = 0
    for (const [k, v] of Object.entries(successful)) {
      const index = /^\d+$/.test(k) ? Number(k) : seq
      seq += 1
      one(v, index)
    }
  }
  return out
}

/**
 * Zotero v3 写响应形状兼容：{successful:{索引:...},failed:{...}}、{successful:[...],failed:[...]}、
 * 顶层数组（按位置对应），以及 204/空响应（不编造成功）。
 */
export function normalizeCloudWriteResponse(json) {
  if (json === null || json === undefined || json === '') return { successful: [], failed: [], unconfirmed: true }
  if (Array.isArray(json)) return { successful: parseSuccessfulValue(json), failed: [], unconfirmed: false }
  if (!isPlainObject(json)) return { successful: [], failed: [], unconfirmed: true }
  const successful = 'successful' in json ? parseSuccessfulValue(json.successful) : []
  const failed = parseFailedValue(json.failed)
  if (successful.length === 0 && typeof json.key === 'string' && json.key.trim()) {
    const entry = { index: 0, key: json.key.trim() }
    const ver = toVersionNumber(json.version)
    if (ver !== undefined) entry.version = ver
    successful = [entry]
  }
  const unconfirmed = !Array.isArray(json) && !('successful' in json) && !('failed' in json) && successful.length === 0
  return { successful, failed, unconfirmed }
}

function extractWriteVersion(out) {
  if (out === null || out === undefined) return undefined
  // 响应可能是 JSON 数组（按位置对应）：元素里带 version 时取首个合法值。
  if (Array.isArray(out)) {
    for (const c of out) {
      if (!isPlainObject(c)) continue
      const v = toVersionNumber(c.version)
      if (v !== undefined) return v
    }
    return undefined
  }
  if (!isPlainObject(out)) return undefined
  const direct = toVersionNumber(out.version)
  if (direct !== undefined) return direct
  const candidates = []
  if (Array.isArray(out.successful)) candidates.push(...out.successful)
  else if (isPlainObject(out.successful)) candidates.push(...Object.values(out.successful))
  if (isPlainObject(out.data)) candidates.push(out.data)
  for (const c of candidates) {
    if (!isPlainObject(c)) continue
    const v = toVersionNumber(c.version)
    if (v !== undefined) return v
  }
  return undefined
}

/** PATCH 的结果：204/空 body 视为 HTTP 成功但版本未知；明确 failed 则抛错。 */
function buildUpdateOutcome(out, itemKey) {
  if (isPlainObject(out)) {
    const fails = parseFailedValue(out.failed)
    if (fails.length > 0) throw new Error(`云端拒绝更新 ${itemKey}：${fails.map((f) => f.error).join('；')}`)
  }
  const version = extractWriteVersion(out)
  if (version !== undefined) return { version, versionKnown: true, reloadNeeded: false }
  return { version: 'unknown', versionKnown: false, reloadNeeded: true }
}

/* ----------------------------- 其他辅助 ----------------------------- */

function normalizeKeyList(v, field, { allowSingleString = false } = {}) {
  if (v === undefined || v === null) return []
  const out = []
  const add = (raw) => {
    if (typeof raw !== 'string') throw new Error(`${field} 的每一项必须是字符串`)
    const s = raw.trim()
    if (!s) throw new Error(`${field} 不能包含空字符串`)
    if (!out.includes(s)) out.push(s)
  }
  if (Array.isArray(v)) { v.forEach(add); return out }
  if (allowSingleString && typeof v === 'string') { add(v); return out }
  throw new Error(`${field} 必须是字符串数组`)
}

function normalizeStringList(v, field) {
  if (!Array.isArray(v)) throw new Error(`${field} 必须是字符串数组`)
  const out = []
  for (const raw of v) {
    if (typeof raw !== 'string') throw new Error(`${field} 的每一项必须是字符串`)
    const s = raw.trim()
    if (!s) throw new Error(`${field} 不能包含空字符串`)
    if (!out.includes(s)) out.push(s)
  }
  return out
}

function normalizeTagForWrite(t) {
  if (typeof t === 'string') return t ? { tag: t, type: 0 } : null
  if (isPlainObject(t) && typeof t.tag === 'string' && t.tag) {
    return { tag: t.tag, type: Number(t.type) === 1 ? 1 : 0 }
  }
  return null
}

function isEmptyValue(v) {
  if (v === undefined || v === null || v === '') return true
  if (Array.isArray(v)) return v.length === 0
  if (isPlainObject(v)) return Object.keys(v).length === 0
  return false
}

async function fetchCloudChildren(base, key) {
  const out = []
  const limit = 100
  let start = 0
  for (let page = 0; page < 100; page += 1) {
    const res = await cloudRequest({ ...base, method: 'GET', path: `/items/${encodeURIComponent(key)}/children`, query: { limit, start } })
    const rows = Array.isArray(res.json) ? res.json : []
    for (const row of rows) {
      if (!isPlainObject(row)) continue
      const d = isPlainObject(row.data) ? row.data : {}
      let title = typeof d.title === 'string' && d.title.trim() ? d.title.trim() : ''
      if (!title && typeof d.note === 'string') title = d.note.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80)
      out.push({
        parentKey: key,
        key: typeof row.key === 'string' ? row.key : '',
        itemType: typeof d.itemType === 'string' ? d.itemType : 'unknown',
        title: title || '(无标题)',
      })
    }
    if (rows.length < limit) break
    start += rows.length
  }
  return out
}

function statusLine(err, prefix) {
  const msg = errorText(err)
  return msg ? `${prefix}：${msg}` : prefix
}

function wrap(prefix, fn) {
  return async (args = {}, exec) => {
    try { return await fn(args, exec) } catch (e) {
      const err = new Error(`${prefix}：${errorText(e)}`)
      err.cause = e
      throw err
    }
  }
}

const requireKey = (settings) => {
  if (!settings?.cloudApiKey) {
    throw new Error('未配置 Zotero 云端 API key：把 zotero.org/settings/keys 生成的 key 放进环境变量（默认 ZOTERO_API_KEY），并确认插件设置里 cloudApiKeyEnv 指向它，然后重启 DSH。')
  }
}

async function cloudIdentity(settings, fetchImpl) {
  requireKey(settings)
  const identity = await resolveCloudIdentity(settings, fetchImpl ? { fetchImpl } : {})
  if (identity.canWrite !== true) {
    throw new Error('Zotero API key 只有读权限，无法写入。请到 zotero.org/settings/keys 给这个 key 勾选「允许写入访问 / Allow write access」，或换一个有写权限的 key。')
  }
  return identity
}

export function createCloudWriteTools({ settings, cacheDir, fetchImpl }) {
  const io = fetchImpl ? { fetchImpl } : {}

  return [
    defineTool({
      name: 'zotero_create_items',
      host: 'independent',
      description: '批量新建 Zotero 条目（书目元数据）。每项给 itemType 与合法字段，可选 creators、tags、collections、relations。只允许可写字段，拒绝 key/version/deleted 等只读或危险键。写入走 Zotero Web API（需要带写权限的 ZOTERO_API_KEY），只写元数据不传 PDF，不占 Zotero 文件存储配额。整批先校验，任何一项不合法则全部不写。',
      parameters: {
        items: { type: 'array', required: true, description: '要新建的条目数组，每项含 itemType 与字段、creators、tags、collections、relations。', items: { type: 'object' } },
      },
      output: {
        schema: { type: 'object', properties: {} },
        render: (_a, v) => {
          const okList = Array.isArray(v.successful) ? v.successful : []
          const failList = Array.isArray(v.failed) ? v.failed : []
          return textOut(`新建条目：成功 ${okList.length} 条${failList.length ? `，失败 ${failList.length} 条` : ''}。` + (okList.length ? '\n' + okList.map((s) => `- ✓ #${s.index} → ${s.key}${s.version !== undefined ? `（版本 ${s.version}）` : ''}`).join('\n') : '') + (failList.length ? '\n' + failList.map((f) => `- ✗ #${f.index}：${f.error}`).join('\n') : '') + (v.note ? `\n${v.note}` : ''))
        },
      },
      execute: wrap('新建 Zotero 条目失败', async (args) => {
        const items = args.items
        const typeFields = await loadTypeFields(settings, cacheDir)
        const checks = validateNewItems(items, typeFields)
        const bad = checks.filter((c) => !c.ok)
        if (bad.length > 0) return { ok: false, successful: [], failed: bad.map((b) => ({ index: b.index, error: b.error })), note: '校验未通过，未发送任何写入请求。' }
        const identity = await cloudIdentity(settings, fetchImpl)
        const successful = []
        const failed = []
        for (let off = 0; off < items.length; off += 50) {
          const chunk = items.slice(off, off + 50)
          const body = chunk.map((it) => {
            const copy = { ...it }
            if (Array.isArray(it.tags)) copy.tags = it.tags.map((t) => normalizeTagForWrite(t)).filter(Boolean)
            return copy
          })
          // 认证/权限/整体 HTTP 错误直接抛给外层 wrap，不吞成 per-item failed。
          // 认证/权限/整体 HTTP 错误直接抛给外层 wrap（带中文可读消息），不吞成 per-item failed。
          const out = await createCloudItems({ apiKey: identity.apiKey, userID: identity.userID, items: body, ...io })
          const norm = normalizeCloudWriteResponse(out)
          const failedIdx = new Set()
          for (const f of norm.failed) {
            if (!Number.isInteger(f.index) || f.index < 0 || f.index >= chunk.length) continue
            if (failedIdx.has(f.index)) continue
            failedIdx.add(f.index)
            failed.push({ index: off + f.index, error: f.error })
          }
          const successIdx = new Set()
          for (const s of norm.successful) {
            if (!Number.isInteger(s.index) || s.index < 0 || s.index >= chunk.length) continue
            if (failedIdx.has(s.index) || successIdx.has(s.index)) continue
            if (typeof s.key !== 'string' || !s.key) {
              failedIdx.add(s.index)
              failed.push({ index: off + s.index, error: '云端响应缺少条目 key，无法确认写入' })
              continue
            }
            successIdx.add(s.index)
            const entry = { index: off + s.index, key: s.key }
            if (s.version !== undefined) entry.version = s.version
            successful.push(entry)
          }
          for (let k = 0; k < chunk.length; k += 1) {
            if (successIdx.has(k) || failedIdx.has(k)) continue
            failed.push({ index: off + k, error: norm.unconfirmed ? '云端没有确认写入（响应缺少 successful/key）' : '云端响应未包含该条目的结果' })
          }
        }
        return {
          ok: failed.length === 0,
          successful,
          failed,
          ...(failed.length ? { note: '存在失败或未确认的条目：云端已确认成功的条目保持创建，其余未写入或状态未确认；批量写入不是原子事务。' } : {}),
        }
      }),
    }),

    defineTool({
      name: 'zotero_update_item',
      host: 'independent',
      description: '部分更新一条 Zotero 条目（PATCH 语义）：只改传入的合法可写字段，其余保留；拒绝 key/version/deleted 等只读或危险键（回收站请用 zotero_trash_items）；自动带版本号做并发保护。先传 dry_run:true 可只预览字段前后差异，不写入。走 Zotero Web API，需要带写权限的 ZOTERO_API_KEY。',
      parameters: {
        itemKey: { type: 'string', required: true, description: '要更新的条目 8 位 key。' },
        patch: { type: 'object', required: true, description: '只含要改的字段的对象，如 { title, date, creators, tags, collections }。不能含只读键或 deleted。' },
        version: { type: 'integer', description: '可选：已知的条目版本号（非负整数，0 也合法）；不传会先读云端当前版本。' },
        dry_run: { type: 'boolean', description: 'true 时只返回将修改的字段前后对比，不发写请求。' },
      },
      output: {
        schema: { type: 'object', properties: {} },
        render: (_a, v) => {
          if (v.dryRun) {
            const changed = Array.isArray(v.changed) ? v.changed : []
            return textOut(`预览更新 ${v.itemKey}（dry_run，未写入）：将修改 ${changed.join(', ') || '（无差异）'}。\n` + changed.map((k) => `- ${k}: ${JSON.stringify(v.before?.[k])} → ${JSON.stringify(v.after?.[k])}`).join('\n'))
          }
          const updated = Array.isArray(v.updated) ? v.updated : []
          return textOut(`已更新条目 ${v.itemKey}（版本 ${v.version ?? 'unknown'}${v.reloadNeeded ? '，需重读确认' : ''}）：${updated.join(', ') || '（无字段变化）'}。` + (v.reloadNeeded ? '\n云端未返回新版本号，请重新读取条目确认版本。' : ''))
        },
      },
      execute: wrap('更新 Zotero 条目失败', async (args) => {
        const itemKey = typeof args.itemKey === 'string' ? args.itemKey.trim() : ''
        if (!itemKey) throw new Error('缺少有效的 itemKey（字符串）')
        const patch = args.patch
        const earlyErr = validatePatchEarly(patch)
        if (earlyErr) throw new Error(earlyErr)
        const identity = await cloudIdentity(settings, fetchImpl)
        const item = await getCloudItem({ ...io, apiKey: identity.apiKey, userID: identity.userID, itemKey })
        if (!isPlainObject(item) || !isPlainObject(item.data)) throw new Error(`云端找不到条目 ${itemKey}`)
        const data = item.data
        const typeFields = await loadTypeFields(settings, cacheDir)
        const itemType = typeof data.itemType === 'string' ? data.itemType.trim() : ''
        const typeErr = validateUpdatePatch(patch, itemType, typeFields)
        if (typeErr) throw new Error(typeErr)
        let version
        if (args.version !== undefined) version = parseVersionArg(args.version, 'version')
        else {
          const v = readItemVersion(item)
          if (v !== null) version = v
        }
        if (args.dry_run === true) {
          const before = {}
          const after = {}
          const changed = []
          for (const k of Object.keys(patch)) {
            before[k] = data[k] ?? null
            after[k] = patch[k] ?? null
            if (JSON.stringify(before[k]) !== JSON.stringify(after[k])) changed.push(k)
          }
          const known = version !== undefined
          return {
            ok: true, dryRun: true, itemKey,
            version: known ? version : 'unknown',
            versionKnown: known,
            before, after, changed,
          }
        }
        if (version === undefined) throw new Error('读不到条目当前版本号，无法安全更新；请传 version 或稍后重试')
        const out = await updateCloudItem({ apiKey: identity.apiKey, userID: identity.userID, itemKey, version, patch, ...io })
        const outcome = buildUpdateOutcome(out, itemKey)
        return {
          ok: true, itemKey,
          version: outcome.version,
          versionKnown: outcome.versionKnown,
          reloadNeeded: outcome.reloadNeeded,
          updated: Object.keys(patch),
        }
      }),
    }),

    defineTool({
      name: 'zotero_trash_items',
      host: 'independent',
      description: '把 Zotero 条目移入回收站（可恢复）或从回收站恢复。itemKeys 为条目 key 数组。action=trash（默认）把条目放入回收站；action=restore 恢复。走 Zotero Web API，需要带写权限的 ZOTERO_API_KEY；不删除任何文件。',
      parameters: {
        itemKeys: { type: 'array', required: true, description: '条目 key 数组。', items: { type: 'string' } },
        action: { type: 'string', enum: ['trash', 'restore'], description: "默认 'trash'；恢复用 'restore'。" },
      },
      output: {
        schema: { type: 'object', properties: {} },
        render: (_a, v) => {
          const list = Array.isArray(v.results) ? v.results : []
          const ok = list.filter((r) => r.ok).length
          return textOut(`${v.action === 'restore' ? '从回收站恢复' : '移入回收站'}：成功 ${ok} 条，失败 ${list.length - ok} 条。` + list.map((r) => `\n- ${r.ok ? '✓' : '✗'} ${r.key}${r.ok ? '' : `：${r.error}`}`).join(''))
        },
      },
      execute: wrap('回收站操作失败', async (args) => {
        const keys = normalizeKeyList(args.itemKeys, 'itemKeys', { allowSingleString: true })
        if (keys.length === 0) throw new Error('itemKeys 不能为空')
        const rawAction = args.action === undefined || args.action === null ? 'trash' : args.action
        if (typeof rawAction !== 'string') throw new Error('action 必须是字符串（可用 trash / restore）')
        const action = rawAction.trim().toLowerCase()
        if (action !== 'trash' && action !== 'restore') throw new Error(`未知 action：${action}（可用 trash / restore）`)
        const identity = await cloudIdentity(settings, fetchImpl)
        const results = []
        for (const key of keys) {
          try {
            const item = await getCloudItem({ ...io, apiKey: identity.apiKey, userID: identity.userID, itemKey: key })
            if (!isPlainObject(item) || !isPlainObject(item.data)) throw new Error('云端找不到该条目')
            const version = readItemVersion(item)
            if (version === null) throw new Error('云端条目缺少有效版本号，无法安全修改回收站状态')
            const out = await updateCloudItem({ apiKey: identity.apiKey, userID: identity.userID, itemKey: key, version, patch: { deleted: action === 'trash' ? 1 : 0 }, ...io })
            buildUpdateOutcome(out, key)
            results.push({ key, ok: true })
          } catch (e) {
            if (e instanceof CloudApiError && AUTH_FATAL_CODES.has(e.code)) throw e
            results.push({ key, ok: false, error: errorText(e) })
          }
        }
        return { ok: results.every((r) => r.ok), action, results }
      }),
    }),

    defineTool({
      name: 'zotero_delete_items',
      host: 'independent',
      description: '永久清除（purge）默认禁用且当前版本保守拒绝执行：Zotero Web API 的 DELETE 不能确认是永久 purge（deleteCloudItem 只是普通云端删除，可能只是移入回收站），本实现不把它描述为永久删除。需要管理员显式开启 toolsAllowPermanentDelete 且 confirm:true 才会进入能力检查，但仍会拒绝并提示改用 zotero_trash_items（回收站可恢复）。',
      parameters: {
        itemKeys: { type: 'array', required: true, description: '要清除的条目 key 数组。', items: { type: 'string' } },
        confirm: { type: 'boolean', required: true, description: '必须显式为 true 才会进入永久清除能力检查（当前仍会保守拒绝）。' },
      },
      output: {
        schema: { type: 'object', properties: {} },
        render: (_a, v) => {
          const deleted = Array.isArray(v.deleted) ? v.deleted : []
          const failed = Array.isArray(v.failed) ? v.failed : []
          return textOut(`永久清除：成功 ${deleted.length} 条，失败 ${failed.length} 条。` + deleted.map((k) => `\n- ✓ ${k}`).join('') + failed.map((f) => `\n- ✗ ${f.key}：${f.error}`).join(''))
        },
      },
      execute: wrap('永久清除 Zotero 条目失败', async (args) => {
        if (settings?.toolsAllowPermanentDelete !== true) throw new Error('永久删除默认禁用：请先在插件配置里显式开启 toolsAllowPermanentDelete（settings.toolsAllowPermanentDelete=true）后才允许使用；普通删除请用 zotero_trash_items（回收站可恢复）')
        if (args.confirm !== true) throw new Error('永久删除不可恢复：必须显式传 confirm:true')
        const keys = normalizeKeyList(args.itemKeys, 'itemKeys')
        if (keys.length === 0) throw new Error('itemKeys 不能为空')
        throw new Error('永久清除保守拒绝：Zotero Web API 的 DELETE /items/<key>（deleteCloudItem）只是普通云端删除接口，本实现无法确认它会真正永久 purge 而不是移入回收站，因此未发送任何请求。请改用 zotero_trash_items（回收站可恢复）；如确需永久清除，请在 Zotero 客户端/网页端手动操作。')
      }),
    }),

    defineTool({
      name: 'zotero_merge_items',
      host: 'independent',
      description: '合并重复的 Zotero 条目：保留 masterKey 为主条目，把重复条目中主条目缺失且主条目类型合法的可写字段补进来，标签（保留自动标签 type:1）与专题、关系取并集。PATCH 只发送可写字段与完整 tags（含 type），不回传只读键。子笔记/附件改挂当前实现未验证安全的 Web API 写入方式：预览会列出 children 与步骤，发现子项时在执行前拒绝，不会只把重复条目移入回收站而丢失子项。各请求非原子，部分失败如实报告。默认 dry_run:true 只返回计划不写入；确认后传 dry_run:false。',
      parameters: {
        masterKey: { type: 'string', required: true, description: '保留的主条目 8 位 key。' },
        duplicateKeys: { type: 'array', required: true, description: '要并入主条目的重复条目 key 数组。', items: { type: 'string' } },
        dry_run: { type: 'boolean', description: '默认 true（只预览）；false 才真正写入。' },
      },
      output: {
        schema: { type: 'object', properties: {} },
        render: (_a, v) => {
          const fields = Array.isArray(v.fieldsToFill) ? v.fieldsToFill : []
          const tags = Array.isArray(v.tags) ? v.tags : []
          const collections = Array.isArray(v.collections) ? v.collections : []
          const duplicates = Array.isArray(v.duplicates) ? v.duplicates : []
          const children = Array.isArray(v.children) ? v.children : []
          if (v.dryRun) {
            const steps = Array.isArray(v.steps) ? v.steps : []
            return textOut(`合并预览（未写入）：主条目 ${v.masterKey}；将补入字段 ${fields.join(', ') || '（无）'}；将合并标签 ${tags.join(', ') || '（无）'}（保留自动标志 type:1）、专题 ${collections.join(', ') || '（无）'}；重复条目的子项 ${children.length} 个${children.length ? `（${children.map((c) => `${c.key}@${c.parentKey}`).join('、')}）` : ''}；将把 ${duplicates.length} 条重复条目移入回收站：${duplicates.join(', ')}。` + (steps.length ? '\n步骤：' + steps.map((s, i) => `${i + 1}. ${s.step}${s.method ? ` ${s.method}` : ''} ${s.itemKey ?? (Array.isArray(s.itemKeys) ? s.itemKeys.join(',') : '')}`).join('；') : '') + (v.canExecute === false ? `\n当前不可执行：${v.blockedReason ?? '存在未满足的前置条件'}` : '') + '\n提示：合并不是原子事务。')
          }
          const trashed = Array.isArray(v.trashed) ? v.trashed : []
          const failed = Array.isArray(v.failed) ? v.failed : []
          return textOut(`已合并到主条目 ${v.masterKey}：补入字段 ${fields.join(', ') || '（无）'}，${trashed.length} 条重复条目移入回收站${failed.length ? `，失败 ${failed.length} 条` : ''}。` + failed.map((f) => `\n- ✗ ${f.key}：${f.error}`).join('') + (v.note ? `\n${v.note}` : ''))
        },
      },
      execute: wrap('合并 Zotero 条目失败', async (args) => {
        const masterKey = typeof args.masterKey === 'string' ? args.masterKey.trim() : ''
        if (!masterKey) throw new Error('缺少有效的 masterKey（字符串）')
        const duplicates = normalizeKeyList(args.duplicateKeys, 'duplicateKeys')
        if (duplicates.length === 0) throw new Error('duplicateKeys 不能为空')
        if (duplicates.includes(masterKey)) throw new Error('duplicateKeys 不能包含 masterKey 自身')
        const dryRun = args.dry_run !== false
        const identity = await cloudIdentity(settings, fetchImpl)
        const base = { apiKey: identity.apiKey, userID: identity.userID, ...io }
        const master = await getCloudItem({ ...io, apiKey: identity.apiKey, userID: identity.userID, itemKey: masterKey })
        if (!isPlainObject(master) || !isPlainObject(master.data)) throw new Error(`云端找不到主条目 ${masterKey}`)
        const masterData = master.data
        const masterVersion = readItemVersion(master)
        const masterType = typeof masterData.itemType === 'string' ? masterData.itemType.trim() : ''
        const typeFields = await loadTypeFields(settings, cacheDir)
        const allowedForMaster = typeFieldSet(typeFields, masterType) ?? new Set()

        const dupRecords = []
        for (const key of duplicates) {
          const dup = await getCloudItem({ ...io, apiKey: identity.apiKey, userID: identity.userID, itemKey: key })
          if (!isPlainObject(dup) || !isPlainObject(dup.data)) throw new Error(`云端找不到重复条目 ${key}`)
          dupRecords.push({ key, data: dup.data, version: readItemVersion(dup) })
        }

        const merged = { ...masterData }
        const fieldsToFill = []
        for (const rec of dupRecords) {
          for (const [k, v] of Object.entries(rec.data)) {
            if (k === 'itemType' || WRITABLE_META_KEYS.has(k) || RESERVED_KEYS.has(k)) continue
            if (!allowedForMaster.has(k)) continue
            if (isEmptyValue(merged[k]) && !isEmptyValue(v)) {
              merged[k] = v
              if (!fieldsToFill.includes(k)) fieldsToFill.push(k)
            }
          }
        }

        // 标签合并：保留 master 现有标签的 type；重复条目的新标签沿用其自身 type；
        // 同名标签若任一侧是手动(type:0)则取手动（避免被 Zotero 自动清理），否则保留自动(type:1)。
        const tagMap = new Map()
        const collectTags = (rawTags, isMaster) => {
          if (!Array.isArray(rawTags)) return
          for (const raw of rawTags) {
            const e = normalizeTagForWrite(raw)
            if (!e) continue
            if (!tagMap.has(e.tag)) tagMap.set(e.tag, e.type)
            else if (isMaster && e.type === 0) tagMap.set(e.tag, 0)
            else if (!isMaster && e.type === 0) tagMap.set(e.tag, 0)
          }
        }
        collectTags(masterData.tags, true)
        for (const rec of dupRecords) collectTags(rec.data.tags, false)
        const tagEntries = [...tagMap.entries()].map(([tag, type]) => ({ tag, type }))
        const tagNames = tagEntries.map((t) => t.tag)

        const colSet = new Set()
        const collectCollections = (rawCols) => {
          if (!Array.isArray(rawCols)) return
          for (const c of rawCols) if (typeof c === 'string' && c) colSet.add(c)
        }
        collectCollections(masterData.collections)
        for (const rec of dupRecords) collectCollections(rec.data.collections)
        const collections = [...colSet]

        const rel = {}
        const collectRelations = (rawRel) => {
          if (!isPlainObject(rawRel)) return
          for (const [pred, val] of Object.entries(rawRel)) {
            const vals = Array.isArray(val) ? val : (typeof val === 'string' ? [val] : [])
            const cur = Array.isArray(rel[pred]) ? rel[pred] : []
            const set = new Set(cur)
            let changed = false
            for (const x of vals) if (typeof x === 'string' && x && !set.has(x)) { set.add(x); changed = true }
            if (changed || pred in rel) rel[pred] = [...set]
          }
        }
        collectRelations(masterData.relations)
        for (const rec of dupRecords) collectRelations(rec.data.relations)

        const children = []
        for (const rec of dupRecords) {
          try {
            const rows = await fetchCloudChildren(base, rec.key)
            for (const row of rows) children.push(row)
          } catch (e) {
            throw new Error(`读取重复条目 ${rec.key} 的子项失败，无法确认是否可安全合并：${errorText(e)}`)
          }
        }

        const versionIssues = []
        if (masterVersion === null) versionIssues.push(`主条目 ${masterKey} 缺少有效版本号`)
        for (const rec of dupRecords) if (rec.version === null) versionIssues.push(`重复条目 ${rec.key} 缺少有效版本号`)

        let blockedReason = null
        if (children.length > 0) {
          const sample = children.slice(0, 8).map((c) => `${c.key}(${c.itemType})@${c.parentKey}`).join('、')
          blockedReason = `重复条目有 ${children.length} 个子项（笔记/附件）需要改挂到主条目：${sample}${children.length > 8 ? ' 等' : ''}。Zotero Web API 没有经本实现验证的“把已有子项改挂到另一父条目”的稳定写入方式（PATCH parentItem 未经验证）；为避免只移入回收站而丢失子项，本实现拒绝自动执行合并。请先在 Zotero 客户端手动合并或迁移子项后再重试。`
        } else if (versionIssues.length > 0) {
          blockedReason = `版本信息不完整，无法安全执行：${versionIssues.join('；')}`
        }

        const masterPatch = {}
        for (const k of fieldsToFill) masterPatch[k] = merged[k]
        masterPatch.tags = tagEntries
        masterPatch.collections = collections
        if (Object.keys(rel).length > 0) masterPatch.relations = rel

        const steps = []
        steps.push({ step: 'update_master', method: 'PATCH', itemKey: masterKey, fields: fieldsToFill, tags: tagNames, collections, relations: Object.keys(rel) })
        if (children.length > 0) steps.push({ step: 'reparent_children', method: null, supported: false, children: children.map((c) => ({ key: c.key, parentKey: c.parentKey, newParentKey: masterKey })) })
        steps.push({ step: 'trash_duplicates', method: 'PATCH', itemKeys: [...duplicates], fields: ['deleted'] })

        const plan = {
          ok: true,
          dryRun,
          masterKey,
          duplicates: [...duplicates],
          fieldsToFill: [...fieldsToFill],
          tags: tagNames,
          tagEntries,
          collections,
          relations: rel,
          children,
          steps,
          canExecute: blockedReason === null,
          ...(blockedReason ? { blockedReason } : {}),
          ...(versionIssues.length > 0 ? { versionIssues } : {}),
          atomic: false,
        }
        if (dryRun) return plan
        if (blockedReason) throw new Error(blockedReason)

        let masterOutcome
        try {
          const out = await updateCloudItem({ ...base, itemKey: masterKey, version: masterVersion, patch: masterPatch })
          masterOutcome = buildUpdateOutcome(out, masterKey)
        } catch (e) {
          // 主条目 PATCH 失败：绝不继续把重复条目移入回收站。
          throw new Error(`更新主条目 ${masterKey} 失败，未将任何重复条目移入回收站：${errorText(e)}`)
        }

        const trashed = []
        const failed = []
        for (const rec of dupRecords) {
          try {
            const out = await updateCloudItem({ ...base, itemKey: rec.key, version: rec.version, patch: { deleted: 1 } })
            buildUpdateOutcome(out, rec.key)
            trashed.push(rec.key)
          } catch (e) {
            failed.push({ key: rec.key, error: errorText(e) })
          }
        }
        const note = failed.length > 0
          ? `部分失败：主条目 ${masterKey} 已更新；已列出的重复条目已移入回收站，失败的重复条目保持原状，主条目不会自动回滚。`
          : '非原子操作：主条目更新与各重复条目移入回收站是依次发送的独立请求，没有事务保证。'
        return {
          ...plan,
          dryRun: false,
          ok: failed.length === 0,
          masterUpdated: true,
          masterVersion: masterOutcome.version,
          masterVersionKnown: masterOutcome.versionKnown,
          masterReloadNeeded: masterOutcome.reloadNeeded,
          trashed,
          failed,
          partial: failed.length > 0,
          note,
        }
      }),
    }),

    defineTool({
      name: 'zotero_manage_collections',
      host: 'independent',
      description: '管理 Zotero 专题（收藏夹）：list 列出（读本地库）；create / rename / reparent / delete 走云端 Web API；add_items / remove_items 通过 PATCH 条目的 collections 字段实现（不是给 /collections/<key>/items 发 POST/DELETE）。reparent 到顶层发送 parentCollection:false（Zotero Web API v3 collection 写格式）。走云端需要带写权限的 ZOTERO_API_KEY；只支持个人库。',
      parameters: {
        action: { type: 'string', enum: ['list', 'create', 'rename', 'reparent', 'delete', 'add_items', 'remove_items'], description: '默认 list。' },
        collectionKey: { type: 'string', description: 'rename / reparent / delete / add_items / remove_items 时的专题 key。' },
        name: { type: 'string', description: 'create / rename 时的专题名称。' },
        parentCollection: { type: 'string', description: 'create / reparent 时的父专题 key；reparent 传空串（或省略）表示移到顶层（请求为 false）。' },
        itemKeys: { type: 'array', description: 'add_items / remove_items 时的条目 key 数组。', items: { type: 'string' } },
        q: { type: 'string', description: 'list 时按名称子串过滤。' },
      },
      output: {
        schema: { type: 'object', properties: {} },
        render: (_a, v) => textOut(v.message ?? `专题操作 ${v.action} 完成。`),
      },
      execute: wrap('管理 Zotero 专题失败', async (args) => {
        const rawAction = args.action === undefined || args.action === null ? 'list' : args.action
        if (typeof rawAction !== 'string') throw new Error('action 必须是字符串')
        const action = rawAction.trim().toLowerCase()
        const allowedActions = ['list', 'create', 'rename', 'reparent', 'delete', 'add_items', 'remove_items']
        // 写入前白名单校验：未知 action 绝不能落入 reparent 的 PATCH 分支。
        if (!allowedActions.includes(action)) throw new Error(`未知 action：${action || '(空)'}（可用 ${allowedActions.join(' / ')}）`)
        if (action === 'list') {
          const { listCollections } = await import('./zotero-read.js')
          const out = await listCollections({ settings, cacheDir, args })
          return { ok: true, action, message: `共 ${out.total} 个专题：\n` + out.collections.map((c) => `- ${c.path}（${c.key}，${c.itemCount} 条）`).join('\n'), collections: out.collections, total: out.total }
        }
        const identity = await cloudIdentity(settings, fetchImpl)
        const base = { apiKey: identity.apiKey, userID: identity.userID, ...io }
        const ck = typeof args.collectionKey === 'string' ? args.collectionKey.trim() : ''
        if (action === 'create') {
          const name = typeof args.name === 'string' ? args.name.trim() : ''
          if (!name) throw new Error('create 需要 name（非空字符串）')
          let parentKey = ''
          if (args.parentCollection !== undefined && args.parentCollection !== null) {
            if (typeof args.parentCollection !== 'string') throw new Error('parentCollection 必须是字符串（父专题 key）')
            parentKey = args.parentCollection.trim()
          }
          const bodyItem = { name, ...(parentKey ? { parentCollection: parentKey } : {}) }
          const out = await cloudRequest({ ...base, method: 'POST', path: '/collections', body: [bodyItem] })
          const norm = normalizeCloudWriteResponse(out.json)
          const first = norm.successful.find((s) => typeof s.key === 'string' && s.key)
          if (!first) {
            const reason = norm.failed[0]?.error ?? (norm.unconfirmed ? '响应为空或缺少 successful/key' : '响应没有确认创建项')
            throw new Error(`云端没有确认创建专题：${reason}`)
          }
          const known = first.version !== undefined
          return {
            ok: true, action,
            message: `已创建专题「${name}」：${first.key}`,
            key: first.key,
            version: known ? first.version : 'unknown',
            versionKnown: known,
            reloadNeeded: !known,
          }
        }
        if (!ck) throw new Error(`${action} 需要 collectionKey（非空字符串）`)
        const colPath = `/collections/${encodeURIComponent(ck)}`

        if (action === 'rename' || action === 'reparent') {
          let patch
          if (action === 'rename') {
            const name = typeof args.name === 'string' ? args.name.trim() : ''
            if (!name) throw new Error('rename 需要 name（非空字符串）')
            patch = { name }
          } else {
            const rawParent = args.parentCollection
            let nextParent
            if (rawParent === undefined || rawParent === null || rawParent === false || rawParent === '') nextParent = false
            else if (typeof rawParent === 'string') nextParent = rawParent.trim() || false
            else throw new Error('reparent 的 parentCollection 必须是字符串（空串表示顶层）或 false')
            if (nextParent === ck) throw new Error('不能把专题移到自己下面（parentCollection 不能等于 collectionKey）')
            patch = { parentCollection: nextParent }
          }
          const cur = await cloudRequest({ ...base, method: 'GET', path: colPath })
          const curJson = isPlainObject(cur.json) ? cur.json : null
          if (!curJson) throw new Error(`读不到专题 ${ck}（云端没有返回专题对象）`)
          const version = toVersionNumber(curJson.version)
          if (version === undefined) throw new Error('读不到专题当前版本号，无法安全更新')
          const res = await cloudRequest({ ...base, method: 'PATCH', path: colPath, body: patch, extraHeaders: { 'If-Unmodified-Since-Version': String(version) } })
          const outcome = buildUpdateOutcome(res.json, ck)
          const msg = action === 'rename'
            ? `已把专题 ${ck} 重命名为「${patch.name}」。`
            : `已把专题 ${ck} 移到${patch.parentCollection === false ? '顶层（parentCollection:false）' : `父专题 ${patch.parentCollection}`}。`
          return { ok: true, action, message: msg, version: outcome.version, versionKnown: outcome.versionKnown, reloadNeeded: outcome.reloadNeeded }
        }

        if (action === 'delete') {
          const cur = await cloudRequest({ ...base, method: 'GET', path: colPath })
          const curJson = isPlainObject(cur.json) ? cur.json : null
          if (!curJson) throw new Error(`读不到专题 ${ck}（云端没有返回专题对象）`)
          const version = toVersionNumber(curJson.version)
          if (version === undefined) throw new Error('读不到专题当前版本号，无法安全删除')
          const res = await cloudRequest({ ...base, method: 'DELETE', path: colPath, extraHeaders: { 'If-Unmodified-Since-Version': String(version) } })
          buildUpdateOutcome(res.json, ck)
          return { ok: true, action, message: `已删除专题 ${ck}（其中的条目不会被删除，只是不再属于这个专题）。` }
        }

        // add_items / remove_items：Zotero Web API 没有 POST/DELETE /collections/<key>/items 写接口；
        // 专题归属是条目数据的一部分，必须逐条 PATCH 条目的 collections 数组（带版本头）。
        const keys = normalizeKeyList(args.itemKeys, 'itemKeys')
        if (keys.length === 0) throw new Error(`${action} 需要 itemKeys（非空字符串数组）`)
        const results = []
        for (const key of keys) {
          try {
            const item = await getCloudItem({ ...io, apiKey: identity.apiKey, userID: identity.userID, itemKey: key })
            if (!isPlainObject(item) || !isPlainObject(item.data)) throw new Error(`云端找不到条目 ${key}`)
            const version = readItemVersion(item)
            if (version === null) throw new Error('云端条目缺少有效版本号，无法安全更新专题归属')
            const cur = Array.isArray(item.data.collections) ? item.data.collections.filter((x) => typeof x === 'string') : []
            const next = action === 'add_items'
              ? (cur.includes(ck) ? cur : [...cur, ck])
              : cur.filter((x) => x !== ck)
            const changed = next.length !== cur.length || next.some((x, i) => x !== cur[i])
            if (changed) {
              const out = await updateCloudItem({ ...base, itemKey: key, version, patch: { collections: next } })
              buildUpdateOutcome(out, key)
            }
            results.push({ key, ok: true, changed })
          } catch (e) {
            if (e instanceof CloudApiError && AUTH_FATAL_CODES.has(e.code)) throw e
            results.push({ key, ok: false, error: errorText(e) })
          }
        }
        const okCount = results.filter((r) => r.ok).length
        const failLines = results.filter((r) => !r.ok).map((r) => `\n- ✗ ${r.key}：${r.error}`).join('')
        return {
          ok: okCount === keys.length,
          action,
          results,
          count: okCount,
          message: `${action === 'add_items' ? '加入' : '移出'}专题 ${ck}：成功 ${okCount} 条${okCount < keys.length ? `，失败 ${keys.length - okCount} 条` : ''}。${failLines}`,
        }
      }),
    }),

    defineTool({
      name: 'zotero_manage_tags',
      host: 'independent',
      description: '管理 Zotero 标签：list 列出标签及使用次数（读本地库）；add / remove 给一批条目批量添加或移除标签（走云端 Web API，需要带写权限的 ZOTERO_API_KEY）。重写 tags 时保留现有条目的 {tag,type}（自动标签 type:1 不会被改成手动或丢失），只增删目标标签。',
      parameters: {
        action: { type: 'string', enum: ['list', 'add', 'remove'], description: '默认 list。' },
        itemKeys: { type: 'array', description: 'add / remove 时的条目 key 数组。', items: { type: 'string' } },
        tags: { type: 'array', description: 'add / remove 时的标签名数组。', items: { type: 'string' } },
        q: { type: 'string', description: 'list 时按名称子串过滤。' },
      },
      output: {
        schema: { type: 'object', properties: {} },
        render: (_a, v) => textOut(v.message ?? `标签操作 ${v.action} 完成。`),
      },
      execute: wrap('管理 Zotero 标签失败', async (args) => {
        const rawAction = args.action === undefined || args.action === null ? 'list' : args.action
        if (typeof rawAction !== 'string') throw new Error('action 必须是字符串')
        const action = rawAction.trim().toLowerCase()
        if (action !== 'list' && action !== 'add' && action !== 'remove') throw new Error(`未知 action：${action || '(空)'}（可用 list / add / remove）`)
        if (action === 'list') {
          const { listTags } = await import('./zotero-read.js')
          const out = await listTags({ settings, cacheDir, args })
          return { ok: true, action, message: `共 ${out.total} 个标签：\n` + out.tags.map((t) => `- ${t.name}（${t.count} 条${t.automatic ? '，含自动标签' : ''}）`).join('\n'), tags: out.tags }
        }
        const keys = normalizeKeyList(args.itemKeys, 'itemKeys')
        const names = normalizeStringList(args.tags, 'tags')
        if (keys.length === 0) throw new Error(`${action} 需要 itemKeys`)
        if (names.length === 0) throw new Error(`${action} 需要 tags（标签名数组）`)
        const identity = await cloudIdentity(settings, fetchImpl)
        const base = { apiKey: identity.apiKey, userID: identity.userID, ...io }
        const results = []
        for (const key of keys) {
          try {
            const item = await getCloudItem({ ...io, apiKey: identity.apiKey, userID: identity.userID, itemKey: key })
            if (!isPlainObject(item) || !isPlainObject(item.data)) throw new Error('云端找不到该条目')
            const existingRaw = Array.isArray(item.data.tags) ? item.data.tags : []
            const entries = existingRaw.map(normalizeTagForWrite).filter(Boolean)
            let next
            if (action === 'add') {
              next = entries.map((e) => ({ tag: e.tag, type: e.type }))
              const have = new Set(next.map((e) => e.tag))
              for (const name of names) if (!have.has(name)) { next.push({ tag: name, type: 0 }); have.add(name) }
            } else {
              const drop = new Set(names)
              next = entries.filter((e) => !drop.has(e.tag)).map((e) => ({ tag: e.tag, type: e.type }))
            }
            const changed = JSON.stringify(next) !== JSON.stringify(entries)
            if (changed) {
              const version = readItemVersion(item)
              if (version === null) throw new Error('云端条目缺少有效版本号，无法安全更新标签')
              const out = await updateCloudItem({ ...base, itemKey: key, version, patch: { tags: next } })
              buildUpdateOutcome(out, key)
            }
            results.push({ key, ok: true, changed })
          } catch (e) {
            if (e instanceof CloudApiError && AUTH_FATAL_CODES.has(e.code)) throw e
            results.push({ key, ok: false, error: errorText(e) })
          }
        }
        const okCount = results.filter((r) => r.ok).length
        const failLines = results.filter((r) => !r.ok).map((r) => `\n- ✗ ${r.key}：${r.error}`).join('')
        return {
          ok: okCount === results.length,
          action,
          message: `${action === 'add' ? '添加' : '移除'}标签：成功 ${okCount} 条，失败 ${results.length - okCount} 条。${failLines}`,
          results,
        }
      }),
    }),

    defineTool({
      name: 'zotero_tag_audit',
      host: 'independent',
      description: '按受控词表审计本地 Zotero 标签（只读、不联网）：默认只按手动标签(type:0)审计，自动标签(type:1)不参与 off-taxonomy 与所需层级覆盖；include_auto:true 时把自动标签也纳入。报告不在词表里的标签、每个必需层级漏标的条目，以及可选按专题的覆盖情况。',
      parameters: {
        vocabulary: { type: 'object', description: '受控词表：{ tags:[{name, tier?}], tiers?:[{name, required?}] }。与 vocabularyPath 二选一。' },
        vocabularyPath: { type: 'string', description: '本地 JSON 文件路径（词表）。与 vocabulary 二选一。' },
        include_auto: { type: 'boolean', description: '是否把 Zotero 自动标签也纳入审计（off-taxonomy 与层级覆盖），默认 false 仅审手动标签。' },
        limit: { type: 'integer', description: '每个报告最多列出的条目数，默认 50。', minimum: 1, maximum: 500 },
        scope: { type: 'object', description: '可选：{ collection_keys:[...] } 按专题报告覆盖。', properties: { collection_keys: { type: 'array', items: { type: 'string' } } } },
      },
      output: {
        schema: { type: 'object', properties: {} },
        render: (_a, v) => {
          const off = Array.isArray(v.offTaxonomy) ? v.offTaxonomy : []
          const missing = Array.isArray(v.missingByTier) ? v.missingByTier : []
          const summary = v.summary ?? {}
          return textOut(`标签审计：审计 ${summary.itemsAudited ?? 0} 条条目，词表 ${summary.vocabularySize ?? 0} 个标签；不在词表里的标签 ${summary.offTaxonomyCount ?? 0} 个（口径：${summary.auditBasis === 'manual+automatic' ? '手动+自动' : '仅手动'}）。` + (off.length ? `\n不在词表：${off.slice(0, 20).map((t) => `${t.tag}(${t.count})`).join('、')}${off.length > 20 ? ' …' : ''}` : '') + (missing.length ? missing.map((m) => `\n缺「${m.tier}」层标签的条目 ${m.count} 条${m.items?.length ? `（如：${m.items.slice(0, 5).map((i) => String(i.title ?? '').slice(0, 30)).join('；')}）` : ''}`).join('') : ''))
        },
      },
      execute: wrap('标签审计失败', async (args) => {
        let vocabulary = args.vocabulary
        if (vocabulary === undefined || vocabulary === null) {
          if (args.vocabularyPath !== undefined && args.vocabularyPath !== null) {
            if (typeof args.vocabularyPath !== 'string' || !args.vocabularyPath.trim()) throw new Error('vocabularyPath 必须是非空字符串')
            try { vocabulary = JSON.parse(fs.readFileSync(args.vocabularyPath, 'utf8')) } catch (e) { throw new Error(`读取词表文件失败：${errorText(e)}`) }
          }
        }
        if (vocabulary === undefined || vocabulary === null) throw new Error('需要 vocabulary（含 tags 数组）或 vocabularyPath')
        const vocabErr = validateVocabulary(vocabulary)
        if (vocabErr) throw new Error(vocabErr)
        if (args.include_auto !== undefined && typeof args.include_auto !== 'boolean') throw new Error('include_auto 必须是布尔值')
        const auditOpts = normalizeAuditOptions({ includeAuto: args.include_auto === true, limit: args.limit, scope: args.scope })
        const { db } = await openConfiguredSnapshot(settings, cacheDir)
        try {
          const rows = db.prepare(`SELECT i.itemID, i.key AS itemKey, t.value AS title FROM items i LEFT JOIN itemData d ON d.itemID = i.itemID AND d.fieldID = (SELECT fieldID FROM fieldsCombined WHERE fieldName='title' LIMIT 1) LEFT JOIN itemDataValues t ON t.valueID = d.valueID LEFT JOIN deletedItems del ON del.itemID = i.itemID WHERE del.itemID IS NULL AND i.itemTypeID NOT IN (SELECT itemTypeID FROM itemTypesCombined WHERE typeName IN ('attachment','note','annotation'))`).all()
          const itemIdSet = new Set(rows.map((r) => r.itemID))
          const tagRows = db.prepare(`SELECT it.itemID, t.name AS name, it.type AS type FROM itemTags it JOIN tags t ON t.tagID = it.tagID`).all()
          const tagsByItem = new Map()
          for (const r of tagRows) {
            if (!itemIdSet.has(r.itemID) || typeof r.name !== 'string' || !r.name) continue
            let m = tagsByItem.get(r.itemID)
            if (!m) { m = new Map(); tagsByItem.set(r.itemID, m) }
            const type = Number(r.type) === 1 ? 1 : 0
            const prev = m.get(r.name)
            // 同一 item+tag 若出现重复行，手动(type:0)优先，避免自动标记抹掉手动关联。
            if (prev === undefined || type === 0) m.set(r.name, type)
          }
          const colRows = db.prepare(`SELECT ci.itemID, c.key FROM collectionItems ci JOIN collections c ON c.collectionID = ci.collectionID`).all()
          const colsBy = new Map()
          for (const r of colRows) {
            if (!itemIdSet.has(r.itemID)) continue
            if (!colsBy.has(r.itemID)) colsBy.set(r.itemID, [])
            colsBy.get(r.itemID).push(r.key)
          }
          const stats = new Map()
          for (const m of tagsByItem.values()) {
            for (const [name, type] of m) {
              let s = stats.get(name)
              if (!s) { s = { name, count: 0, manualCount: 0, automaticCount: 0 }; stats.set(name, s) }
              s.count += 1
              if (type === 1) s.automaticCount += 1
              else s.manualCount += 1
            }
          }
          const tags = [...stats.values()].map((s) => ({ name: s.name, count: s.count, manualCount: s.manualCount, automaticCount: s.automaticCount }))
          const items = rows.map((r) => ({
            itemKey: r.itemKey,
            title: r.title ?? '(无标题)',
            tags: [...(tagsByItem.get(r.itemID) ?? new Map()).entries()].map(([name, type]) => ({ name, type })),
            collections: colsBy.get(r.itemID) ?? [],
          }))
          return auditTags(vocabulary, { tags, items }, auditOpts)
        } finally { try { db.close() } catch { /* ignore */ } }
      }),
    }),

    defineTool({
      name: 'zotero_attachment',
      host: 'independent',
      description: '查看 Zotero 条目的附件信息（只读）：action=info 给 itemKey 列出该条目的附件（key、contentType、路径、linkMode：0 imported_file / 1 imported_url / 2 linked_file / 3 linked_url）；action=list 列出前 N 个附件。不上传、不下载附件文件（不占 Zotero 云存储配额）。',
      parameters: {
        action: { type: 'string', enum: ['info', 'list'], description: '默认 info。' },
        itemKey: { type: 'string', description: 'info 时的条目或附件 8 位 key。' },
        limit: { type: 'integer', description: 'list 时返回条数，默认 20。', minimum: 1, maximum: 200 },
      },
      output: {
        schema: { type: 'object', properties: {} },
        render: (_a, v) => {
          const list = Array.isArray(v.attachments) ? v.attachments : []
          return textOut(`附件信息：\n` + (list.length === 0 ? '（没有附件）' : list.map((a) => `- ${a.key} ${a.contentType ?? ''} ${a.linkMode ?? ''} ${a.path ?? ''}`).join('\n')))
        },
      },
      execute: wrap('读取附件信息失败', async (args) => {
        const rawAction = args.action === undefined || args.action === null ? 'info' : args.action
        if (typeof rawAction !== 'string') throw new Error('action 必须是字符串（可用 info / list）')
        const action = rawAction.trim().toLowerCase()
        if (action === 'upload' || action === 'download') throw new Error('不支持附件上传 / 下载：按用户决策插件不向 Zotero 云存储上传 PDF 等文件（不占文件配额），只读本地附件信息')
        if (action !== 'info' && action !== 'list') throw new Error(`未知 action：${action}（可用 info / list）`)
        const { db } = await openConfiguredSnapshot(settings, cacheDir)
        try {
          let rows
          if (action === 'info') {
            const key = typeof args.itemKey === 'string' ? args.itemKey.trim().toUpperCase() : ''
            if (!key) throw new Error('info 需要 itemKey')
            rows = db.prepare(`
              SELECT i.key AS key, a.contentType, a.path, a.linkMode, a.itemID
              FROM itemAttachments a JOIN items i ON i.itemID = a.itemID
              WHERE i.key = ? OR a.parentItemID = (SELECT itemID FROM items WHERE key = ?)
              ORDER BY i.dateAdded
            `).all(key, key)
          } else {
            const rawLimit = args.limit === undefined ? 20 : args.limit
            if (typeof rawLimit !== 'number' || !Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 200) throw new Error('limit 必须是 1 到 200 之间的整数')
            rows = db.prepare(`SELECT i.key AS key, a.contentType, a.path, a.linkMode, a.itemID FROM itemAttachments a JOIN items i ON i.itemID = a.itemID ORDER BY i.dateModified DESC LIMIT ?`).all(rawLimit)
          }
          const attachments = rows.map((r) => {
            const rawMode = r.linkMode
            const code = rawMode === null || rawMode === undefined || rawMode === '' ? Number.NaN : Number(rawMode)
            const label = Object.prototype.hasOwnProperty.call(LINK_MODE_NAMES, code) ? LINK_MODE_NAMES[code] : `unknown(${r.linkMode ?? ''})`
            return { key: r.key, contentType: r.contentType ?? '', path: r.path ?? '', linkMode: label }
          })
          return { ok: true, action, attachments }
        } finally { try { db.close() } catch { /* ignore */ } }
      }),
    }),
  ]
}

export { textOut }
