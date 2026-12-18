/**
 * 语义检索与本地向量索引（迁移自 Zoteus 的 semantic_search / index）。
 *
 * 组成：
 *   - 纯函数：cosine / rrfFuse / validateZoteusMeta / chunkText
 *   - Embedding 客户端：embedTexts（硅基流动等 OpenAI 兼容 /embeddings，429 退避重试）
 *   - 只读复用：openReadonlyZoteusIndex（打开 Zoteus 已有索引，绝不写入）
 *   - 自建索引：semanticIndexDir/index.sqlite（node:sqlite）+ state.json，支持断点续建
 *
 * 返回给工具层的数据全部是可无损 JSON 往返的纯数据：不返回向量、不含 undefined 字段。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { openConfiguredSnapshot, resolveAttachmentPath, detectZoteroDataDir } from './zotero.js'
import { searchFulltext, enrichWithPages, readFtCache } from './fulltext.js'
import { withIndexLock, CONTROL, controlOf } from './semantic-lock.js'
import { requestSemanticWorker, sendSemanticWorkerControl } from './semantic-worker-client.js'
import { DEFAULT_AUTO_UPDATE_INTERVAL, parseAutoUpdateInterval } from './semantic-interval.js'

export const DEFAULT_EMBEDDING_MODEL = 'BAAI/bge-m3'
export const DEFAULT_EMBEDDING_BASE_URL = 'https://api.siliconflow.cn/v1'
export const OWN_SCHEMA_VERSION = '1'
export const NOT_BUILT_NOTE = '还没有语义索引，请先调用 zotero_index action:"build"'

const FT_CHUNK_SIZE = 1200
const FT_CHUNK_OVERLAP = 120
const FT_MAX_CHUNKS = 400

/* --------------------------------------------------------- 基础工具 */

function clampInt(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

function finiteOr(value, fallback = 0) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function round6(n) {
  const v = finiteOr(n, 0)
  return Math.round(v * 1e6) / 1e6
}

export function sha1Short(text) {
  return crypto.createHash('sha1').update(String(text ?? '')).digest('hex').slice(0, 16)
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error ?? '')
}

function mergeNotes(...notes) {
  const parts = notes.filter((n) => typeof n === 'string' && n.trim()).map((n) => n.trim())
  if (parts.length === 0) return ''
  return [...new Set(parts)].join(' ')
}

/** 从设置里解析模型 / 地址 / 索引目录 / 数据目录。 */
export function resolveModel(settings) {
  const m = typeof settings?.embeddingModel === 'string' ? settings.embeddingModel.trim() : ''
  return m || DEFAULT_EMBEDDING_MODEL
}

export function resolveBaseUrl(settings) {
  const b = typeof settings?.embeddingBaseUrl === 'string' ? settings.embeddingBaseUrl.trim() : ''
  return b || DEFAULT_EMBEDDING_BASE_URL
}

export function resolveDataDir(dataDir) {
  const d = typeof dataDir === 'string' ? dataDir.trim() : ''
  return d || path.join(os.homedir(), '.dsh-zotero-reader')
}

export function resolveIndexDir(settings, dataDir) {
  const configured = typeof settings?.semanticIndexDir === 'string' ? settings.semanticIndexDir.trim() : ''
  const dir = configured || path.join(resolveDataDir(dataDir), 'semantic-index')
  return path.resolve(dir)
}

export function indexDbPath(indexDir) {
  return path.join(indexDir, 'index.sqlite')
}

/* --------------------------------------------------------- 向量数学 */

function blobToFloat32(blob) {
  if (!blob) return null
  if (blob instanceof Float32Array) return blob
  let u8 = null
  if (ArrayBuffer.isView(blob)) u8 = new Uint8Array(blob.buffer, blob.byteOffset, blob.byteLength)
  else if (blob instanceof ArrayBuffer) u8 = new Uint8Array(blob)
  if (!u8) return null
  const len = Math.floor(u8.byteLength / 4)
  if (len === 0) return null
  const copy = new Uint8Array(len * 4)
  copy.set(u8.subarray(0, len * 4))
  return new Float32Array(copy.buffer)
}

/**
 * 余弦相似度。接受数组或 Float32Array；长度按较短者计算，零向量 / 空输入返回 0。
 */
export function cosine(a, b) {
  if (!a || !b) return 0
  const n = Math.min(a.length ?? 0, b.length ?? 0)
  if (!n) return 0
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < n; i += 1) {
    const x = Number(a[i])
    const y = Number(b[i])
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue
    dot += x * y
    na += x * x
    nb += y * y
  }
  if (na === 0 || nb === 0) return 0
  const v = dot / (Math.sqrt(na) * Math.sqrt(nb))
  return Number.isFinite(v) ? v : 0
}

/**
 * Reciprocal Rank Fusion：把向量结果与关键词结果按 1/(k+rank) 融合并去重。
 * 每个列表内按出现顺序计 rank（1 起）；同时出现在两边的条目标记 source:'both'，保留关键词的 page。
 */
export function rrfFuse(vectorResults, keywordResults, limit = 10, k = 60) {
  const max = clampInt(limit, 1, 1000, 10)
  const kk = Number.isFinite(Number(k)) && Number(k) >= 0 ? Number(k) : 60
  const entries = new Map()
  let order = 0
  const add = (list, kind) => {
    if (!Array.isArray(list)) return
    const seen = new Set()
    let rank = 0
    for (const r of list) {
      const key = String(r?.itemKey ?? '').trim()
      if (!key || seen.has(key)) continue
      seen.add(key)
      rank += 1
      let e = entries.get(key)
      if (!e) {
        e = { itemKey: key, vector: null, keyword: null, order: order++, score: 0 }
        entries.set(key, e)
      }
      e[kind] = r
      e.score += 1 / (kk + rank)
    }
  }
  add(vectorResults, 'vector')
  add(keywordResults, 'keyword')

  const out = []
  for (const e of entries.values()) {
    const v = e.vector
    const kw = e.keyword
    const source = v && kw ? 'both' : (v ? 'vector' : 'keyword')
    const title = String((v?.title || kw?.title || '') || '')
    let snippet = ''
    if (v && kw) snippet = String(kw.snippet || v.snippet || '')
    else if (v) snippet = String(v.snippet || '')
    else snippet = String(kw?.snippet || '')
    const pageNum = Number(kw?.page)
    const item = {
      itemKey: e.itemKey,
      title,
      snippet,
      score: round6(e.score),
      source,
    }
    // passageSource 描述向量最佳段落的原始类型（metadata/fulltext/note/annotation）；
    // 关键词通道若自带 passageSource 则以其为准。两端都没有时省略该字段。
    const passageSource = v ? (v.passageSource || kw?.passageSource) : kw?.passageSource
    if (passageSource) item.passageSource = String(passageSource)
    if (v && kw) item.snippetFrom = String(kw.snippet || '') ? 'keyword' : 'vector'
    const passageCount = Number(v?.passages)
    if (Number.isFinite(passageCount) && passageCount > 0) item.passages = Math.trunc(passageCount)
    if (Number.isFinite(pageNum) && pageNum > 0) item.page = Math.trunc(pageNum)
    out.push({ item, order: e.order })
  }
  out.sort((a, b) => b.item.score - a.item.score || a.order - b.order || a.item.itemKey.localeCompare(b.item.itemKey))
  return out.slice(0, max).map((x) => x.item)
}

/* --------------------------------------------------------- 只读复用（Zoteus 索引） */

/**
 * 嵌入器身份：provider + 模型名共同决定向量空间（维度另算）。
 * 默认要求 provider 相同；已知别名会做规范化（如 sf / silicon-flow → siliconflow）。
 * 唯一的例外在 zoteusLegacy 通道：只读复用 Zoteus 远程索引且它标记为 openai: 时，
 * 仅在当前端点确为 SiliconFlow、模型名完全相同时放行，由调用方给出兼容说明。
 */
const KNOWN_PROVIDERS = new Set(['openai', 'siliconflow', 'sf', 'ollama', 'gemini', 'google', 'deepseek', 'dashscope', 'zhipu'])

export function canonicalProvider(raw) {
  const compact = String(raw ?? '').trim().toLowerCase().replace(/[\s_-]+/g, '')
  if (!compact) return ''
  if (compact === 'sf' || compact === 'siliconflow' || compact === 'siliconflowcn') return 'siliconflow'
  if (compact === 'google' || compact === 'generativelanguage') return 'gemini'
  return compact
}

/** 模型名可显式写成 `provider:model`（如 openai:BAAI/bge-m3）；只把已知 provider 当作前缀。 */
export function splitModelSpec(model) {
  const raw = String(model ?? '').trim()
  const match = raw.match(/^([A-Za-z][A-Za-z0-9_-]*):(.+)$/)
  if (match && KNOWN_PROVIDERS.has(match[1].toLowerCase())) {
    return { provider: canonicalProvider(match[1]), model: match[2].trim() }
  }
  return { provider: '', model: raw }
}

/** 从 embeddingBaseUrl 推断 provider（默认地址 api.siliconflow.cn → siliconflow）。 */
export function providerFromBaseUrl(baseUrl) {
  const raw = String(baseUrl ?? '').trim()
  if (!raw) return ''
  let url
  try { url = new URL(raw) } catch { return '' }
  const host = url.hostname.toLowerCase()
  if (host.endsWith('siliconflow.cn') || host.endsWith('siliconflow.com')) return 'siliconflow'
  if (host === 'api.openai.com' || host.endsWith('.openai.com')) return 'openai'
  if (host.includes('ollama') || url.port === '11434') return 'ollama'
  if (host.includes('deepseek')) return 'deepseek'
  if (host.includes('googleapis.com') || host.includes('generativelanguage')) return 'gemini'
  if (host.includes('dashscope') || host.includes('aliyuncs.com')) return 'dashscope'
  if (host.includes('zhipu') || host.includes('bigmodel')) return 'zhipu'
  return canonicalProvider(host)
}

/** 当前嵌入器的完整标识：`provider:model`（保留模型原始大小写便于展示）。 */
export function embedderIdentityOf(model, baseUrl) {
  const m = String(model ?? '').trim() || DEFAULT_EMBEDDING_MODEL
  const spec = splitModelSpec(m)
  // 实际请求发往的 baseUrl 优先决定 provider；显式写在模型名里的已知 provider 仅作回退
  const fromUrl = providerFromBaseUrl(baseUrl || DEFAULT_EMBEDDING_BASE_URL)
  const provider = fromUrl || spec.provider
  return provider ? `${provider}:${spec.model}` : spec.model
}

/** 调 API 时模型名要去掉我们自己的 provider 前缀（请求 body 只认裸模型名）。 */
export function apiModelName(model) {
  const m = String(model ?? '').trim() || DEFAULT_EMBEDDING_MODEL
  return splitModelSpec(m).model
}

function parseEmbedderIdentity(id) {
  const raw = String(id ?? '').trim()
  const idx = raw.indexOf(':')
  if (idx > 0 && idx < raw.length - 1) {
    const head = raw.slice(0, idx)
    const canonical = canonicalProvider(head)
    if (KNOWN_PROVIDERS.has(canonical)) {
      return { provider: canonical, model: raw.slice(idx + 1).trim().toLowerCase(), raw }
    }
  }
  return { provider: '', model: raw.toLowerCase(), raw }
}

/**
 * 校验索引的嵌入器标识（embedderId = provider:model + 维度）与当前设置是否一致。
 * - 默认要求 provider 相同（不跨 provider 混用 openai:/ollama:/siliconflow: 等向量）；
 *   Zoteus 只读复用通道的显式兼容例外见 zoteusOpenAICompatible
 * - 传 options.dim 时，索引记录的维度也必须一致
 * - 旧版自建索引若只记录裸模型名（无 provider），仅在模型名完全相同时放行
 * 返回纯数据 { compatible, embedderId, currentEmbedderId, model, dim, indexDim, reason }。
 */
/** Zoteus 远程 OpenAI 兼容索引标识迁移：openai:<model> 的向量在显式使用 SiliconFlow 端点时按同模型兼容，并返回兼容说明。 */
function zoteusOpenAICompatible(embedderId, model, baseUrl, options = {}) {
  if (options.zoteusLegacy !== true) return false
  const id = String(embedderId ?? '').trim()
  const idx = parseEmbedderIdentity(id)
  if (idx.provider !== 'openai') return false
  const fromUrl = canonicalProvider(providerFromBaseUrl(baseUrl))
  const cur = splitModelSpec(model)
  return fromUrl === 'siliconflow' && idx.model === String(cur.model || model).trim().toLowerCase()
}

export function validateZoteusMeta(meta, model, options = {}) {
  const raw = meta instanceof Map ? Object.fromEntries(meta) : (meta && typeof meta === 'object' ? meta : {})
  const embedderId = String(raw.embedderId ?? '').trim()
  const current = String(model ?? '').trim() || DEFAULT_EMBEDDING_MODEL
  const baseUrl = typeof options.baseUrl === 'string' ? options.baseUrl : ''
  const rawIndexDim = Number(raw.dim ?? raw.codeDim ?? 0)
  const indexDim = Number.isFinite(rawIndexDim) && rawIndexDim > 0 ? Math.trunc(rawIndexDim) : 0
  const rawDim = Number(options.dim ?? 0)
  const currentDim = Number.isFinite(rawDim) && rawDim > 0 ? Math.trunc(rawDim) : 0
  const currentEmbedderId = embedderIdentityOf(current, baseUrl)
  const base = { compatible: false, embedderId, currentEmbedderId, model: current, dim: currentDim, indexDim }
  if (!embedderId) return { ...base, reason: '索引没有记录 embedderId，无法确认它的嵌入器' }
  if (currentDim && indexDim && currentDim !== indexDim) {
    return { ...base, reason: `索引维度（${indexDim}）与当前模型向量维度（${currentDim}）不一致` }
  }
  const idx = parseEmbedderIdentity(embedderId)
  const cur = parseEmbedderIdentity(currentEmbedderId)
  if (!idx.model) return { ...base, reason: `索引 embedderId（${embedderId}）格式不完整` }
  if (idx.model !== cur.model) {
    return { ...base, reason: `模型不同（索引 ${idx.model} ≠ 当前 ${cur.model}）` }
  }
  const curProvider = canonicalProvider(providerFromBaseUrl(baseUrl || DEFAULT_EMBEDDING_BASE_URL)) || cur.provider
  if (idx.provider) {
    if (!curProvider) {
      return { ...base, reason: `索引由 ${embedderId} 建立，当前未配置 embeddingBaseUrl，无法确认 provider（${idx.provider}）一致` }
    }
    if (idx.provider !== curProvider) {
      if (zoteusOpenAICompatible(embedderId, current, baseUrl || DEFAULT_EMBEDDING_BASE_URL, options)) {
        return { ...base, compatible: true, reason: '兼容 Zoteus 远程索引：索引标记 openai:<model>，当前使用 SiliconFlow 的同一模型（同一远程向量空间）', note: '该 Zoteus 索引用 OpenAI 兼容远程接口建立；当前模型与端点名称相同，按同模型复用。' }
      }
      return { ...base, reason: `provider 不同（索引 ${idx.provider} ≠ 当前 ${curProvider}），不跨 provider 复用向量` }
    }
    return { ...base, compatible: true, reason: '嵌入器标识（provider + 模型 + 维度）一致' }
  }
  // 索引只存了裸模型名（本插件旧版自建索引）：不臆测 provider，模型完全相同才放行
  return { ...base, compatible: true, reason: '索引只记录了模型名（旧版自建索引），模型名完全相同' }
}

/**
 * 只读打开已有索引（Zoteus search-index.sqlite 或自建 index.sqlite）。
 * 绝不写文件、也不在索引同目录留下 -wal / -shm：SQLite 的 readOnly 仍会在 WAL 库旁
 * 创建/修改 sidecar 文件，所以这里用 `?immutable=1` URI 打开（SQLite 保证此模式
 * 绝不打开 WAL/SHM、绝不写任何文件）。调用方负责 close()。
 */
export function openReadonlyZoteusIndex(indexPath) {
  const file = String(indexPath ?? '').trim()
  if (!file) throw new Error('索引路径为空')
  let db
  try {
    const uri = `${pathToFileURL(path.resolve(file)).href}?immutable=1`
    db = new DatabaseSync(uri, { readOnly: true })
  } catch (e) {
    throw new Error(`无法只读打开索引文件 ${file}：${errorMessage(e)}`)
  }
  try {
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name))
    if (!tables.has('passages')) throw new Error('索引文件里没有 passages 表')
    const meta = {}
    if (tables.has('meta')) {
      for (const row of db.prepare('SELECT key, value FROM meta').all()) {
        const k = String(row?.key ?? '')
        if (!k || k === 'codeMean') continue
        meta[k] = row?.value == null ? '' : String(row.value)
      }
    }
    const cols = new Set(db.prepare('PRAGMA table_info(passages)').all().map((c) => String(c.name)))
    if (!cols.has('vector')) throw new Error('索引文件的 passages 表缺少 vector 列')
    const hasItemsTable = tables.has('items')
    const dimRaw = Number(meta.dim ?? meta.codeDim ?? 0)
    const dim = Number.isFinite(dimRaw) && dimRaw > 0 ? Math.trunc(dimRaw) : 0
    return {
      path: file,
      readonly: true,
      db,
      meta,
      embedderId: meta.embedderId ?? '',
      dim,
      close() { try { db.close() } catch { /* ignore */ } },
      countPassages() {
        try { return Number(db.prepare('SELECT COUNT(*) AS c FROM passages').get()?.c ?? 0) } catch { return 0 }
      },
      countItems() {
        try {
          if (hasItemsTable) return Number(db.prepare('SELECT COUNT(*) AS c FROM items').get()?.c ?? 0)
          return Number(db.prepare('SELECT COUNT(DISTINCT item_key) AS c FROM passages').get()?.c ?? 0)
        } catch { return 0 }
      },
    }
  } catch (e) {
    try { db.close() } catch { /* ignore */ }
    throw e instanceof Error ? e : new Error(String(e))
  }
}

/**
 * 在只读索引里按余弦相似度取段落级 top-K。
 * 返回 [{ pid, itemKey, title, source, text, score }]，source 为段落原始来源
 * （metadata / fulltext / note / annotation；旧索引空值按 metadata）。
 */
export function searchVectorPassages(handle, queryVector, options = {}) {
  const limit = clampInt(options.limit, 1, 200, 10)
  const fulltext = options.fulltext === true
  const db = handle?.db
  if (!db) return []
  const cols = new Set(db.prepare('PRAGMA table_info(passages)').all().map((c) => String(c.name)))
  const q = queryVector instanceof Float32Array ? queryVector : Float32Array.from(queryVector ?? [])
  if (q.length === 0) return []
  const where = ['vector IS NOT NULL']
  if (!fulltext && cols.has('source')) where.push("(source IS NULL OR source <> 'fulltext')")
  const sourceExpr = cols.has('source') ? 'source' : 'NULL AS source'
  const rows = db.prepare(`SELECT pid, item_key, title, ${sourceExpr}, vector FROM passages WHERE ${where.join(' AND ')}`).all()
  const scored = []
  for (const row of rows) {
    const vec = blobToFloat32(row.vector)
    if (!vec || vec.length !== q.length) continue
    scored.push({
      pid: Number(row.pid),
      itemKey: String(row.item_key ?? ''),
      title: String(row.title ?? ''),
      source: normalizePassageSource(row.source),
      score: cosine(q, vec),
    })
  }
  scored.sort((a, b) => b.score - a.score || a.pid - b.pid)
  const top = scored.slice(0, limit)
  if (!cols.has('text') || top.length === 0) return top.map((t) => ({ ...t, text: '' }))
  const byPid = new Map()
  try {
    const placeholders = top.map(() => '?').join(',')
    for (const r of db.prepare(`SELECT pid, text FROM passages WHERE pid IN (${placeholders})`).all(...top.map((t) => t.pid))) {
      byPid.set(Number(r.pid), String(r.text ?? ''))
    }
  } catch { /* 没有 text 时给空 */ }
  return top.map((t) => ({ ...t, text: byPid.get(t.pid) ?? '' }))
}

/** 段落来源归一：旧 Zoteus 索引 / 本插件早期索引对元数据段落存 NULL。 */
export function normalizePassageSource(source) {
  const s = String(source ?? '').trim().toLowerCase()
  if (!s || s === 'metadata' || s === 'meta') return 'metadata'
  if (s === 'fulltext' || s === 'note' || s === 'annotation') return s
  return s
}

/**
 * 条目级去重与多段融合：同一 itemKey 只保留一条（最佳段落作 snippet），
 * 其余段落的相似度按名次衰减记入分数（best + Σ 0.3 × score / rank）。
 * 返回 [{ itemKey, title, snippet, passageSource, passages, score }]（纯数据，无向量）。
 */
export function dedupeVectorHits(hits, limit = 10) {
  const max = clampInt(limit, 1, 200, 10)
  const groups = new Map()
  for (const h of Array.isArray(hits) ? hits : []) {
    const key = String(h?.itemKey ?? '').trim()
    if (!key) continue
    let g = groups.get(key)
    if (!g) { g = []; groups.set(key, g) }
    g.push(h)
  }
  const items = []
  for (const [itemKey, list] of groups) {
    list.sort((a, b) => finiteOr(b.score, 0) - finiteOr(a.score, 0) || Number(a.pid ?? 0) - Number(b.pid ?? 0))
    const best = list[0]
    let fused = Math.max(0, finiteOr(best.score, 0))
    for (let i = 1; i < list.length; i += 1) {
      fused += 0.3 * Math.max(0, finiteOr(list[i].score, 0)) / (i + 1)
    }
    items.push({
      itemKey,
      title: String(best.title || list.find((x) => x.title)?.title || '(无标题)'),
      snippet: makeSnippet(best.text),
      passageSource: normalizePassageSource(best.source),
      passages: list.length,
      score: round6(fused),
    })
  }
  items.sort((a, b) => b.score - a.score || a.itemKey.localeCompare(b.itemKey))
  return items.slice(0, max)
}

/* --------------------------------------------------------- Embedding 客户端 */

function sanitizeText(text, apiKey) {
  let s = String(text ?? '')
  if (apiKey) s = s.split(apiKey).join('***')
  s = s.replace(/Bearer\s+[A-Za-z0-9._\-]+/gi, 'Bearer ***')
  s = s.replace(/sk-[A-Za-z0-9_\-]{6,}/g, 'sk-***')
  s = s.replace(/\s+/g, ' ').trim()
  return s.length > 180 ? `${s.slice(0, 180)}…` : s
}

function extractApiMessage(text) {
  if (!text) return ''
  try {
    const json = JSON.parse(text)
    const m = json?.error?.message ?? json?.message ?? json?.error ?? json?.detail ?? ''
    if (typeof m === 'string') return m
    return m ? JSON.stringify(m) : ''
  } catch {
    return typeof text === 'string' ? text : ''
  }
}

function parseRetryAfter(value) {
  if (value == null) return null
  const s = String(value).trim()
  if (!s) return null
  const secs = Number(s)
  if (Number.isFinite(secs)) return Math.min(30000, Math.max(0, Math.round(secs * 1000)))
  const when = Date.parse(s)
  if (Number.isFinite(when)) return Math.min(30000, Math.max(0, when - Date.now()))
  return null
}

const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504])
const DEFAULT_EMBED_TIMEOUT_MS = 30000
const MAX_RETRIES = 3

function httpReason(status, serverMessage, retried = 0) {
  const msg = serverMessage ? `（服务端说明：${serverMessage}）` : ''
  const retryNote = retried > 0 ? `；已退避重试 ${retried} 次仍失败` : ''
  switch (status) {
    case 400: return `请求格式有误${msg}`
    case 401: return `API key 无效或未授权，请检查设置里的 embeddingApiKeyEnv 指向的环境变量${msg}`
    case 402: return `账户余额或额度不足${msg}`
    case 403: return `没有权限访问该 embedding 模型${msg}`
    case 404: return `接口不存在，请检查 embeddingBaseUrl${msg}`
    case 408: return `请求超时${msg}${retryNote}`
    case 413: return `请求内容过大，请调小 embeddingBatchSize${msg}`
    case 429: return `请求过于频繁或额度受限${retryNote || '（未重试）'}${msg}`
    default:
      if (status >= 500) return `Embedding 服务暂时不可用${msg}${retryNote}`
      return (serverMessage || '请求被拒绝') + retryNote
  }
}

function isAbortLike(error) {
  const name = String(error?.name ?? '')
  return name === 'AbortError' || name === 'TimeoutError' || name === 'AbortSignal'
    || error?.code === 'ABORT_ERR' || error?.code === 'ETIMEDOUT'
}

function retryDelayMs(res, attempt) {
  let retryAfter = null
  try { retryAfter = parseRetryAfter(res?.headers?.get?.('retry-after')) } catch { retryAfter = null }
  return retryAfter != null ? retryAfter : Math.min(8000, 500 * (2 ** attempt))
}

async function readResponseText(res) {
  try {
    if (typeof res?.text === 'function') return String(await res.text())
    if (typeof res?.json === 'function') return JSON.stringify(await res.json())
  } catch { /* ignore */ }
  return ''
}

/**
 * 调 OpenAI 兼容 /embeddings，返回向量数组（普通 number[] 的数组）。
 * - 不把 apiKey 写进任何错误文本或日志。
 * - 可重试：429 / 408 / 409 / 425 / 5xx 与网络错误、超时，最多退避重试 3 次
 *   （429/503 优先读 Retry-After；其余指数退避），复用 options.sleep。
 * - 每次请求带超时（options.timeoutMs，默认 30000），用 AbortController/AbortSignal；
 *   也把同一 signal 传给 fetchImpl（测试桩可检查），超时后中止并视为可重试的网络类失败。
 */
export async function embedTexts(texts, options = {}) {
  const list = Array.isArray(texts) ? texts.map((t) => String(t ?? '')) : [String(texts ?? '')]
  if (list.length === 0) return []
  const apiKey = String(options.apiKey ?? '').trim()
  const envName = String(options.apiKeyEnv ?? '').trim() || 'SILICONFLOW_API_KEY'
  if (!apiKey) {
    throw new Error(`还没有配置 embedding API key：请在设置里把环境变量 ${envName} 配上（embeddingApiKeyEnv 指向的变量），然后重试。`)
  }
  const model = apiModelName(options.model)
  const base = String(options.baseUrl ?? '').trim() || DEFAULT_EMBEDDING_BASE_URL
  const url = `${base.replace(/\/+$/, '')}/embeddings`
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : globalThis.fetch
  if (typeof fetchImpl !== 'function') throw new Error('当前环境没有可用的 fetch，无法调用 embedding 服务。')
  const batchSize = clampInt(options.batchSize, 1, 256, 32)
  const wait = typeof options.sleep === 'function'
    ? options.sleep
    : (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)))
  const timeoutMsRaw = Number(options.timeoutMs)
  const timeoutMs = Number.isFinite(timeoutMsRaw) && timeoutMsRaw > 0 ? Math.trunc(timeoutMsRaw) : DEFAULT_EMBED_TIMEOUT_MS
  const maxRetries = clampInt(options.maxRetries, 0, 5, MAX_RETRIES)
  const safeUrl = sanitizeText(url, apiKey)
  const vectors = []

  for (let start = 0; start < list.length; start += batchSize) {
    const input = list.slice(start, start + batchSize)
    let data = null
    for (let attempt = 0; ; attempt += 1) {
      let res = null
      let netError = null
      let timedOut = false
      try {
        // 每个请求独立超时；用 race 同时覆盖「不理会 signal 的 fetchImpl」
        let timer = null
        let controller = null
        const timeoutPromise = new Promise((_resolve, reject) => {
          timer = setTimeout(() => {
            timedOut = true
            try { controller?.abort?.() } catch { /* ignore */ }
            const err = new Error(`timeout after ${timeoutMs}ms`)
            err.name = 'TimeoutError'
            reject(err)
          }, timeoutMs)
          if (typeof timer?.unref === 'function') timer.unref()
        })
        try {
          res = await Promise.race([
            Promise.resolve().then(() => {
              controller = typeof AbortController === 'function' ? new AbortController() : null
              return fetchImpl(url, {
                method: 'POST',
                headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
                body: JSON.stringify({ model, input }),
                signal: controller?.signal,
              })
            }),
            timeoutPromise,
          ])
        } finally {
          clearTimeout(timer)
        }
      } catch (e) {
        netError = e
        if (isAbortLike(e)) timedOut = true
      }
      if (netError) {
        if (attempt < maxRetries) {
          await wait(Math.min(8000, 500 * (2 ** attempt)))
          continue
        }
        const what = timedOut ? `请求超时（超过 ${timeoutMs}ms）` : '网络错误'
        const reason = timedOut ? '' : `：${sanitizeText(errorMessage(netError), apiKey)}`
        throw new Error(`Embedding 请求失败（${what}，已重试 ${attempt} 次仍失败）：${safeUrl}${reason}`)
      }
      const status = Number(res?.status) || 0
      const ok = typeof res?.ok === 'boolean' ? res.ok : (status >= 200 && status < 300)
      if (ok) {
        const raw = await readResponseText(res)
        try {
          data = raw ? JSON.parse(raw) : null
        } catch {
          throw new Error('Embedding 服务返回了无法解析的内容（不是 JSON）。')
        }
        break
      }
      const raw = await readResponseText(res)
      const serverMessage = sanitizeText(extractApiMessage(raw), apiKey)
      if (RETRYABLE_STATUS.has(status) && attempt < maxRetries) {
        await wait(retryDelayMs(res, attempt))
        continue
      }
      throw new Error(`Embedding 请求失败（HTTP ${status || '未知'}）：${httpReason(status, serverMessage, RETRYABLE_STATUS.has(status) ? attempt : 0)}`)
    }
    const arr = data?.data
    if (!Array.isArray(arr) || arr.length !== input.length) {
      throw new Error(`Embedding 服务返回的向量数量与输入不一致（期望 ${input.length} 条）。`)
    }
    const ordered = arr.every((d) => Number.isInteger(d?.index)) ? [...arr].sort((a, b) => a.index - b.index) : arr
    for (const item of ordered) {
      const emb = item?.embedding
      if (!Array.isArray(emb) || emb.length === 0) throw new Error('Embedding 服务返回的向量格式不正确（embedding 应为非空数组）。')
      const vec = []
      for (const v of emb) {
        const n = Number(v)
        if (!Number.isFinite(n)) throw new Error('Embedding 服务返回的向量里包含非数值。')
        vec.push(n)
      }
      vectors.push(vec)
    }
  }
  return vectors
}

/* --------------------------------------------------------- 文本处理 */

export function makeSnippet(text, maxLen = 240) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (clean.length <= maxLen) return clean
  return `${clean.slice(0, maxLen)}…`
}

export function chunkText(text, size = FT_CHUNK_SIZE, overlap = FT_CHUNK_OVERLAP) {
  const clean = String(text ?? '').replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
  if (!clean) return []
  if (clean.length <= size) return [clean]
  const chunks = []
  let start = 0
  while (start < clean.length && chunks.length < FT_MAX_CHUNKS) {
    let end = Math.min(clean.length, start + size)
    if (end < clean.length) {
      const windowStart = start + Math.floor(size * 0.6)
      let cut = -1
      for (let i = end; i > windowStart; i -= 1) {
        const ch = clean[i]
        if (ch === '\n' || ch === ' ') { cut = i; break }
      }
      if (cut > start + Math.floor(size * 0.3)) end = cut
    }
    const piece = clean.slice(start, end).trim()
    if (piece) chunks.push(piece)
    if (end >= clean.length) break
    const next = end - overlap
    start = next > start ? next : end
  }
  return chunks
}

export function metadataTextOf(item) {
  const lines = []
  lines.push(`Title: ${item.title || '(无标题)'}`)
  if (item.creators?.length) lines.push(`Authors: ${item.creators.join(', ')}`)
  const year = item.year || (String(item.date ?? '').match(/\d{4}/) ?? [''])[0]
  if (year) lines.push(`Year: ${year}`)
  if (item.publication) lines.push(`Venue: ${item.publication}`)
  if (item.itemType) lines.push(`Type: ${item.itemType}`)
  if (item.tags?.length) lines.push(`Tags: ${item.tags.join(', ')}`)
  if (item.abstract) lines.push(`Abstract: ${item.abstract}`)
  return lines.join('\n')
}

/* --------------------------------------------------------- Zotero 本地库读取 */

function creatorName(c) {
  if (typeof c === 'string') return c.trim()
  if (!c || typeof c !== 'object') return ''
  return String(c.name || [c.firstName, c.lastName].filter(Boolean).join(' ')).trim()
}

function normalizeItem(raw) {
  if (!raw || typeof raw !== 'object') return null
  const itemKey = String(raw.itemKey ?? raw.key ?? '').trim()
  if (!itemKey) return null
  const arr = (v) => (Array.isArray(v) ? v.map(creatorName).filter(Boolean) : [])
  const out = {
    itemKey,
    title: String(raw.title ?? '').trim() || '(无标题)',
    abstract: String(raw.abstract ?? raw.abstractNote ?? ''),
    date: String(raw.date ?? ''),
    year: String(raw.year ?? ''),
    publication: String(raw.publication ?? raw.publicationTitle ?? ''),
    doi: String(raw.doi ?? raw.DOI ?? ''),
    language: String(raw.language ?? ''),
    url: String(raw.url ?? ''),
    itemType: String(raw.itemType ?? ''),
    creators: arr(raw.creators),
    tags: arr(raw.tags),
    version: finiteOr(raw.version, 0),
    dateModified: String(raw.dateModified ?? ''),
  }
  if (typeof raw.fulltext === 'string') out.fulltext = raw.fulltext
  if (raw.pdfPath) out.pdfPath = String(raw.pdfPath)
  if (raw.attachmentKey) out.attachmentKey = String(raw.attachmentKey)
  return out
}

async function defaultLibrary({ settings = {}, cacheDir = '' }) {
  const { dataDir, db } = await openConfiguredSnapshot(settings ?? {}, cacheDir)
  try {
    const safeAll = (sql, ...params) => { try { return db.prepare(sql).all(...params) } catch { return [] } }
    const base = safeAll(`
      SELECT i.itemID AS itemID, i.key AS key, i.dateModified AS dateModified, i.version AS version,
             COALESCE(t.typeName, '') AS typeName
      FROM items i
      LEFT JOIN itemTypesCombined t ON t.itemTypeID = i.itemTypeID
      LEFT JOIN deletedItems d ON d.itemID = i.itemID
      WHERE d.itemID IS NULL
    `)
    const byId = new Map()
    for (const r of base) {
      const typeName = String(r.typeName || '')
      if (typeName === 'attachment' || typeName === 'note' || typeName === 'annotation') continue
      if (!r.key) continue
      byId.set(Number(r.itemID), {
        itemKey: String(r.key), title: '', abstract: '', date: '', publication: '', doi: '', language: '', url: '',
        itemType: typeName, creators: [], tags: [], pdfPath: null, attachmentKey: '',
        version: finiteOr(r.version, 0), dateModified: String(r.dateModified ?? ''),
      })
    }
    if (byId.size === 0) return { items: [], zoteroDataDir: dataDir }
    for (const r of safeAll(`
      SELECT d.itemID AS itemID, f.fieldName AS fieldName, v.value AS value
      FROM itemData d
      JOIN fieldsCombined f ON f.fieldID = d.fieldID
      JOIN itemDataValues v ON v.valueID = d.valueID
      WHERE f.fieldName IN ('title','abstractNote','date','publicationTitle','DOI','language','url')
    `)) {
      const it = byId.get(Number(r.itemID))
      if (!it) continue
      const val = r.value == null ? '' : String(r.value)
      switch (r.fieldName) {
        case 'title': it.title = val; break
        case 'abstractNote': it.abstract = val; break
        case 'date': it.date = val; break
        case 'publicationTitle': it.publication = val; break
        case 'DOI': it.doi = val; break
        case 'language': it.language = val; break
        case 'url': it.url = val; break
        default: break
      }
    }
    for (const r of safeAll(`
      SELECT ic.itemID AS itemID, c.firstName AS firstName, c.lastName AS lastName, c.fieldMode AS fieldMode
      FROM itemCreators ic JOIN creators c ON c.creatorID = ic.creatorID
      ORDER BY ic.itemID, ic.orderIndex
    `)) {
      const it = byId.get(Number(r.itemID))
      if (!it) continue
      const name = Number(r.fieldMode) === 1 ? String(r.lastName || '') : [r.firstName, r.lastName].filter(Boolean).join(' ')
      if (name) it.creators.push(name)
    }
    for (const r of safeAll(`SELECT it.itemID AS itemID, t.name AS name FROM itemTags it JOIN tags t ON t.tagID = it.tagID`)) {
      const it = byId.get(Number(r.itemID))
      if (!it) continue
      if (r.name) it.tags.push(String(r.name))
    }
    for (const r of safeAll(`
      SELECT a.parentItemID AS parentItemID, a.path AS path, a.contentType AS contentType, i.key AS attachKey
      FROM itemAttachments a JOIN items i ON i.itemID = a.itemID
      WHERE a.parentItemID IS NOT NULL
    `)) {
      const it = byId.get(Number(r.parentItemID))
      if (!it || it.attachmentKey) continue
      if (r.contentType && String(r.contentType) !== 'application/pdf') continue
      const abs = resolveAttachmentPath(dataDir, String(r.attachKey ?? ''), String(r.path ?? ''))
      if (!abs) continue
      let exists = false
      try { exists = fs.existsSync(abs) } catch { exists = false }
      if (!exists) continue
      it.attachmentKey = String(r.attachKey ?? '')
      it.pdfPath = abs
    }
    const items = [...byId.values()].map((it) => {
      const year = (String(it.date).match(/\d{4}/) ?? [''])[0]
      const out = {
        itemKey: it.itemKey, title: it.title || '(无标题)', abstract: it.abstract, date: it.date, year,
        publication: it.publication, doi: it.doi, language: it.language, url: it.url, itemType: it.itemType,
        creators: it.creators, tags: it.tags, version: it.version, dateModified: it.dateModified,
      }
      if (it.pdfPath) out.pdfPath = it.pdfPath
      if (it.attachmentKey) out.attachmentKey = it.attachmentKey
      return out
    })
    return { items, zoteroDataDir: dataDir }
  } finally {
    try { db.close() } catch { /* ignore */ }
  }
}

export async function loadZoteroItems({ settings = {}, cacheDir = '', libraryProvider }) {
  if (typeof libraryProvider === 'function') {
    const res = await libraryProvider({ settings, cacheDir })
    const raw = Array.isArray(res) ? res : (Array.isArray(res?.items) ? res.items : [])
    const items = []
    for (const r of raw) {
      const it = normalizeItem(r)
      if (it) items.push(it)
    }
    const zdir = typeof res?.dataDir === 'string' ? res.dataDir : String(settings?.zoteroDataDir ?? '')
    return { items, zoteroDataDir: zdir }
  }
  const res = await defaultLibrary({ settings, cacheDir })
  const items = []
  for (const r of res.items) {
    const it = normalizeItem(r)
    if (it) items.push(it)
  }
  return { items, zoteroDataDir: res.zoteroDataDir }
}

export async function fulltextOf(item, zoteroDataDir) {
  if (typeof item.fulltext === 'string') return item.fulltext.trim() ? item.fulltext : null
  let text = null
  if (item.attachmentKey && zoteroDataDir) {
    try { text = await readFtCache(zoteroDataDir, item.attachmentKey) } catch { text = null }
  }
  if (!text && item.pdfPath) {
    try {
      const mod = await import('./pdf.js')
      const doc = await mod.extractText(item.pdfPath)
      text = Array.isArray(doc?.pages) ? doc.pages.join('\n') : ''
    } catch { text = null }
  }
  return typeof text === 'string' && text.trim() ? text : null
}

/* --------------------------------------------------------- 关键词通道 */

function normalizeKeywordResults(raw, limit) {
  const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.results) ? raw.results : [])
  const out = []
  const seen = new Set()
  for (const r of list) {
    const key = String(r?.itemKey ?? '').trim()
    if (!key || seen.has(key)) continue
    seen.add(key)
    const item = {
      itemKey: key,
      title: String(r?.title ?? ''),
      snippet: String(r?.snippet ?? ''),
      score: finiteOr(r?.score, 1),
      source: 'keyword',
    }
    const page = Number(r?.page)
    if (Number.isFinite(page) && page > 0) item.page = Math.trunc(page)
    out.push(item)
    if (out.length >= limit) break
  }
  return out
}

function metadataKeywordSearch(items, query, limit, seen) {
  const q = query.toLowerCase()
  const terms = q.split(/\s+/).filter(Boolean)
  const scored = []
  for (const item of items) {
    if (seen.has(item.itemKey)) continue
    const title = String(item.title ?? '')
    const abstract = String(item.abstract ?? '')
    const hay = [title, abstract, (item.creators ?? []).join(' '), (item.tags ?? []).join(' '), item.publication, item.year, item.doi].join(' ').toLowerCase()
    let score = 0
    if (q && hay.includes(q)) score = title.toLowerCase().includes(q) ? 3 : 1
    else if (terms.length > 1 && terms.every((t) => hay.includes(t))) score = 1
    if (!score) continue
    if (terms.length > 1) {
      for (const t of terms) {
        if (title.toLowerCase().includes(t)) score += 0.5
        if (abstract.toLowerCase().includes(t)) score += 0.25
      }
    }
    let snippet = ''
    const hayText = abstract || [title, (item.creators ?? []).join(', ')].filter(Boolean).join(' — ')
    const idx = q ? hayText.toLowerCase().indexOf(q) : -1
    if (idx >= 0) {
      const from = Math.max(0, idx - 60)
      snippet = `${from > 0 ? '…' : ''}${hayText.slice(from, from + 220)}${from + 220 < hayText.length ? '…' : ''}`
    } else {
      snippet = makeSnippet(hayText, 220)
    }
    scored.push({ itemKey: item.itemKey, title, snippet, score: round6(score), source: 'keyword' })
  }
  scored.sort((a, b) => b.score - a.score || a.itemKey.localeCompare(b.itemKey))
  return scored.slice(0, Math.max(0, limit))
}

async function keywordChannel({ settings, cacheDir, dataDir, query, limit, fulltext, libraryProvider, keywordProvider }) {
  const max = Math.max(1, limit)
  if (typeof keywordProvider === 'function') {
    const raw = await keywordProvider({ query, limit: max, fulltext, settings, cacheDir, dataDir })
    return normalizeKeywordResults(raw, max)
  }
  const out = []
  const seen = new Set()
  // 1) Zotero 自己的全文索引（FTS5）——会读用户 Zotero 数据目录；
  //    测试/离线注入 libraryProvider 时不碰真实 Zotero，直接用注入的条目做标题/摘要匹配。
  if (typeof libraryProvider !== 'function') try {
    const zdir = await detectZoteroDataDir(settings?.zoteroDataDir)
    const res = await searchFulltext({ dataDir: zdir, cacheDir, query, limit: max })
    if (res?.indexed && Array.isArray(res.results) && res.results.length) {
      let rows = res.results
      try { rows = await enrichWithPages(zdir, rows, query) } catch { /* 页码/摘要可选 */ }
      for (const r of rows) {
        const key = String(r?.itemKey ?? '').trim()
        if (!key || seen.has(key)) continue
        seen.add(key)
        const item = { itemKey: key, title: String(r?.title ?? ''), snippet: String(r?.snippet ?? ''), score: finiteOr(r?.score, 1), source: 'keyword' }
        const page = Number(r?.page)
        if (Number.isFinite(page) && page > 0) item.page = Math.trunc(page)
        out.push(item)
        if (out.length >= max) break
      }
    }
  } catch { /* 全文索引不可用 → 走元数据回退 */ }
  if (out.length >= max) return out
  // 2) 简单标题/摘要子串匹配
  if (typeof libraryProvider === 'function') try {
    const { items } = await loadZoteroItems({ settings, cacheDir, libraryProvider })
    out.push(...metadataKeywordSearch(items, query, max - out.length, seen))
  } catch { /* 本地库不可用 → 返回已有结果 */ }
  return out
}

/* --------------------------------------------------------- zotero_semantic_search */

async function embedQueryVector(query, { apiKey, apiKeyEnv, model, baseUrl, fetchImpl, timeoutMs }) {
  const vectors = await embedTexts([query], { apiKey, apiKeyEnv, model, baseUrl, fetchImpl, batchSize: 1, timeoutMs, maxRetries: MAX_RETRIES })
  const vec = vectors[0]
  if (!vec) throw new Error('Embedding 服务没有返回查询向量。')
  return Float32Array.from(vec)
}

/**
 * 段落命中 → 条目级唯一点：保留最佳段落作片段，同一条目的其余段落融合进分数，
 * 并保留段落原始来源 passageSource（metadata / fulltext / note / annotation）。
 */
function vectorResultsFromHits(hits, limit = 10) {
  return dedupeVectorHits(hits, limit).map((h) => ({
    itemKey: h.itemKey,
    title: h.title || '(无标题)',
    snippet: h.snippet,
    score: round6(h.score),
    source: 'vector',
    passageSource: h.passageSource,
    passages: h.passages,
  }))
}

async function combineResults({ mode, vectorResults, kw, limit, logNote }) {
  if (mode === 'semantic') {
    return vectorResults.slice(0, limit)
  }
  let keywordResults = []
  try {
    keywordResults = await kw(Math.min(50, Math.max(limit * 2, limit)))
  } catch (e) {
    keywordResults = []
    if (typeof logNote === 'function') logNote(`关键词通道不可用（${errorMessage(e)}），本次只按向量排序。`)
  }
  return rrfFuse(vectorResults, keywordResults, limit)
}

function normalizeSearchMode(mode) {
  if (mode === 'auto') return 'hybrid'
  if (mode === 'semantic' || mode === 'keyword' || mode === 'hybrid') return mode
  return 'hybrid'
}

/** semantic 模式不可用时抛出清晰错误；hybrid/auto 则带 note 降级到关键词。 */
function unavailable({ requestedMode, reason, keywordFallback, notes, modeForKeyword }) {
  if (requestedMode === 'semantic') {
    throw new Error(`语义检索（mode:"semantic"）当前不可用：${reason}。可改用 mode:"auto" 退回关键词检索，或按提示重建索引。`)
  }
  return keywordFallback(reason)
}

function finishSearch({ query, mode, results, note, requestedMode, degraded }) {
  const out = { query, mode: degraded ? 'keyword' : mode, results, total: results.length }
  const n = mergeNotes(note)
  if (n) out.note = n
  if (degraded) out.degraded = true
  return out
}

/**
 * 语义检索主流程。返回 { query, mode, results, total, note? }。
 * options: { settings, cacheDir, dataDir, args, fetchImpl, libraryProvider, keywordProvider }
 */
export async function semanticSearch(options = {}) {
  const { settings = {}, cacheDir = '', dataDir, args = {}, fetchImpl, libraryProvider, keywordProvider, localOnly = false } = options
  const query = String(args?.query ?? '').trim()
  if (!query) throw new Error('query 不能为空')
  const limit = clampInt(args?.limit, 1, 50, 10)
  const requestedRaw = typeof args?.mode === 'string' ? args.mode.trim().toLowerCase() : ''
  const requestedMode = ['auto', 'hybrid', 'semantic', 'keyword'].includes(requestedRaw) ? requestedRaw : 'hybrid'
  const mode = normalizeSearchMode(requestedMode)
  const fulltext = typeof args?.fulltext === 'boolean' ? args.fulltext : settings?.semanticIndexFulltext === true
  const model = resolveModel(settings)
  const baseUrl = resolveBaseUrl(settings)
  const currentEmbedderId = embedderIdentityOf(model, baseUrl)
  const apiKey = String(settings?.embeddingApiKey ?? '').trim()
  const apiKeyEnv = String(settings?.embeddingApiKeyEnv ?? '').trim() || 'SILICONFLOW_API_KEY'
  const resolvedDataDir = resolveDataDir(dataDir)
  const kw = (n) => keywordChannel({ settings, cacheDir, dataDir: resolvedDataDir, query, limit: n, fulltext, libraryProvider: localOnly ? undefined : libraryProvider, keywordProvider })
  let note = ''
  const degrade = async (reason) => {
    const results = await kw(limit)
    return finishSearch({
      query, mode: 'keyword', results, requestedMode,
      degraded: true,
      note: mergeNotes(`${reason}。语义检索已退回关键词（mode:"keyword"）`, note ? `另：${note}` : '', '修正或重建索引后可改用 mode:"semantic" / "auto"。'),
    })
  }

  if (mode === 'keyword') {
    const results = await kw(limit)
    return finishSearch({ query, mode: 'keyword', results, requestedMode })
  }

  const reusePath = String(settings?.semanticIndexPath ?? '').trim()
  if (reusePath) {
    if (fs.existsSync(reusePath)) {
      let handle = null
      let openError = ''
      try { handle = openReadonlyZoteusIndex(reusePath) } catch (e) { openError = errorMessage(e) }
      if (handle) {
        try {
          const compat = validateZoteusMeta(handle.meta, model, { baseUrl, zoteusLegacy: true })
          if (!compat.compatible) {
            return await unavailable({
              requestedMode, notes: note,
              reason: `只读索引 ${reusePath} 由 ${compat.embedderId || '未知嵌入器'} 建立，与当前嵌入器 ${currentEmbedderId} 不兼容（${compat.reason}）`,
              keywordFallback: degrade,
            })
          }
          let qvec
          try {
            qvec = await embedQueryVector(query, { apiKey, apiKeyEnv, model, baseUrl, fetchImpl, timeoutMs: options.timeoutMs })
          } catch (e) {
            return await unavailable({
              requestedMode, notes: note,
              reason: `查询向量生成失败（${errorMessage(e)}）`,
              keywordFallback: degrade,
            })
          }
          if (handle.dim && handle.dim !== qvec.length) {
            return await unavailable({
              requestedMode, notes: note,
              reason: `只读索引维度（${handle.dim}）与当前嵌入器返回的向量维度（${qvec.length}）不一致`,
              keywordFallback: degrade,
            })
          }
          // 先取更宽的段落池，按条目去重后再截到 limit（避免同一文献多段占位）
          const hits = searchVectorPassages(handle, qvec, { limit: Math.min(200, Math.max(limit * 4, limit)), fulltext })
          const vectorResults = vectorResultsFromHits(hits, limit)
          const results = await combineResults({ mode, vectorResults, kw, limit })
          return finishSearch({ query, mode, results, requestedMode })
        } finally {
          handle.close()
        }
      }
      note = `无法读取指定的只读索引 ${reusePath}（${openError}），已改用自建索引。`
    } else {
      note = `设置里的语义索引路径不存在（${reusePath}），已改用自建索引。`
    }
  }

  const indexDir = resolveIndexDir(settings, resolvedDataDir)
  let ownInfo
  try {
    ownInfo = await inspectOwnIndexAsync(indexDir)
  } catch (e) {
    return await unavailable({
      requestedMode, notes: note,
      reason: `自建索引无法读取（${errorMessage(e)}），请调用 zotero_index action:"refresh" 重建`,
      keywordFallback: degrade,
    })
  }
  if (!ownInfo.exists) {
    return await unavailable({
      requestedMode, notes: note,
      reason: `自建索引不存在（${indexDbPath(indexDir)}）。${NOT_BUILT_NOTE}`,
      keywordFallback: degrade,
    })
  }
  if (ownInfo.corrupt) {
    return await unavailable({
      requestedMode, notes: note,
      reason: '自建索引无法读取（索引文件损坏），请调用 zotero_index action:"refresh" 重建',
      keywordFallback: degrade,
    })
  }
  if (Number(ownInfo.passages) === 0) {
    return await unavailable({
      requestedMode, notes: note,
      reason: `自建索引为空。${NOT_BUILT_NOTE}`,
      keywordFallback: degrade,
    })
  }
  const compat = validateZoteusMeta({ embedderId: ownInfo.embedderId, dim: ownInfo.dim }, model, { baseUrl })
  if (!compat.compatible) {
    return await unavailable({
      requestedMode, notes: note,
      reason: `自建索引由 ${compat.embedderId || '未知嵌入器'} 建立，与当前嵌入器 ${currentEmbedderId} 不兼容（${compat.reason}）`,
      keywordFallback: degrade,
    })
  }
  let qvec
  try {
    qvec = await embedQueryVector(query, { apiKey, apiKeyEnv, model, baseUrl, fetchImpl, timeoutMs: options.timeoutMs })
  } catch (e) {
    return await unavailable({
      requestedMode, notes: note,
      reason: `查询向量生成失败（${errorMessage(e)}）`,
      keywordFallback: degrade,
    })
  }
  if (ownInfo.dim && ownInfo.dim !== qvec.length) {
    return await unavailable({
      requestedMode, notes: note,
      reason: `自建索引维度（${ownInfo.dim}）与当前嵌入器返回的向量维度（${qvec.length}）不一致`,
      keywordFallback: degrade,
    })
  }
  // Read-only vector scan also runs off the main thread: it reads potentially
  // tens of thousands of vector blobs and must not race worker writes through
  // a main-thread immutable connection.
  const searched = await requestSemanticWorker('searchOwn', {
    indexDir,
    queryVector: Array.from(qvec),
    // 段落级先取更宽的池（limit*4，至少 40，至多 200），条目去重后再交给融合
    options: { limit: Math.min(200, Math.max(limit * 4, 40)), fulltext },
  })
  if (!searched?.ok) {
    return await unavailable({
      requestedMode, notes: note,
      reason: `自建索引无法读取（${searched?.error?.message ?? '未知错误'}），请调用 zotero_index action:"refresh" 重建`,
      keywordFallback: degrade,
    })
  }
  const vectorResults = vectorResultsFromHits(searched.hits ?? [], limit)
  const extra = []
  const results = await combineResults({ mode, vectorResults, kw, limit, logNote: (m) => extra.push(m) })
  return finishSearch({ query, mode, results, requestedMode, note: mergeNotes(note, ...extra) })
}

/* --------------------------------------------------------- zotero_index 管理 */

function statePathOf(indexDir) {
  return path.join(indexDir, 'state.json')
}

async function readState(indexDir) {
  try {
    const parsed = JSON.parse(await fsp.readFile(statePathOf(indexDir), 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch { return {} }
}

async function writeState(indexDir, state) {
  await fsp.mkdir(indexDir, { recursive: true })
  const file = statePathOf(indexDir)
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  await fsp.writeFile(tmp, JSON.stringify(state, null, 2), 'utf8')
  try { await fsp.rename(tmp, file) } catch (e) { try { await fsp.unlink(tmp) } catch { /* ignore */ } throw e }
}

export function openOwnDb(file) {
  const db = new DatabaseSync(file)
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS passages (
      pid INTEGER PRIMARY KEY,
      id TEXT NOT NULL UNIQUE,
      item_key TEXT NOT NULL,
      title TEXT NOT NULL,
      text TEXT NOT NULL,
      source TEXT,
      vector BLOB
    );
    CREATE TABLE IF NOT EXISTS item_state (item_key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS passages_item ON passages(item_key);
  `)
  return db
}

function readMeta(db) {
  const out = {}
  try {
    for (const r of db.prepare('SELECT key, value FROM meta').all()) out[String(r.key)] = r.value == null ? '' : String(r.value)
  } catch { /* ignore */ }
  return out
}

function indexCounts(db) {
  try {
    const row = db.prepare(`SELECT COUNT(*) AS passages, COUNT(DISTINCT item_key) AS items,
      COALESCE(SUM(CASE WHEN vector IS NULL OR length(vector) = 0 THEN 1 ELSE 0 END), 0) AS missing FROM passages`).get()
    return { passages: Number(row?.passages ?? 0), items: Number(row?.items ?? 0), missing: Number(row?.missing ?? 0) }
  } catch { return { passages: 0, items: 0, missing: 0 } }
}

export function inspectOwnIndex(indexDir) {
  const dbPath = indexDbPath(indexDir)
  const empty = { exists: false, passages: 0, items: 0, embedderId: '', dim: 0, fulltext: false, lastBuiltAt: '' }
  if (!fs.existsSync(dbPath)) return empty
  let handle = null
  try { handle = openReadonlyZoteusIndex(dbPath) } catch { return { ...empty, exists: true, corrupt: true } }
  try {
    const meta = handle.meta
    let items = 0
    let passages = 0
    let fulltextPassages = 0
    let indexedPassages = 0
    let ownState = false
    try {
      // 用于设置页区分「旧 Zoteus 索引」与「本插件自建索引」：自建索引有 item_state 与 lastBuiltAt。
      const tables = new Set(handle.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => String(r.name)))
      if (tables.has('item_state')) {
        ownState = true
        // Overview reads are one aggregate scan instead of four full passes;
        // this keeps status/inspection cheap enough for periodic worker checks.
        try {
          const row = handle.db.prepare(`SELECT COUNT(*) AS passages, COUNT(DISTINCT item_key) AS items,
            COALESCE(SUM(CASE WHEN vector IS NOT NULL AND length(vector) > 0 THEN 1 ELSE 0 END), 0) AS indexed,
            COALESCE(SUM(CASE WHEN source = 'fulltext' THEN 1 ELSE 0 END), 0) AS fulltext FROM passages`).get()
          passages = Number(row?.passages ?? 0)
          items = Number(row?.items ?? 0)
          indexedPassages = Number(row?.indexed ?? 0)
          fulltextPassages = Number(row?.fulltext ?? 0)
        } catch {
          indexedPassages = Number(handle.db.prepare('SELECT COUNT(*) AS c FROM passages WHERE vector IS NOT NULL AND length(vector) > 0').get()?.c ?? 0)
          try { fulltextPassages = Number(handle.db.prepare("SELECT COUNT(*) AS c FROM passages WHERE source = 'fulltext'").get()?.c ?? 0) } catch { fulltextPassages = 0 }
          try { items = Number(handle.db.prepare('SELECT COUNT(DISTINCT item_key) AS c FROM passages').get()?.c ?? 0) } catch { items = 0 }
          passages = handle.countPassages()
        }
      } else {
        try { items = Number(handle.db.prepare('SELECT COUNT(DISTINCT item_key) AS c FROM passages').get()?.c ?? 0) } catch { items = 0 }
        passages = handle.countPassages()
      }
    } catch { /* 旧库没有这些列也不影响读取 */ }
    if (!passages) {
      try { passages = handle.countPassages() } catch { passages = 0 }
    }
    // 只有带 item_state 表（本插件自建格式）且至少有一条向量、嵌入器与当前设置一致的库才算可用自建索引；
    // 旧 Zoteus 索引即使叫 index.sqlite 放在同一目录，也不能冒充自建索引。
    return {
      exists: true,
      passages,
      items,
      indexedPassages,
      fulltextPassages,
      ownFormat: ownState,
      embedderId: meta.embedderId ?? '',
      dim: finiteOr(meta.dim ?? handle.dim, 0),
      fulltext: String(meta.fulltext ?? '') === 'true' || fulltextPassages > 0,
      lastBuiltAt: String(meta.lastBuiltAt || meta.updatedAt || ''),
      corrupt: false,
    }
  } finally {
    handle.close()
  }
}

/**
 * Worker-backed read-only overview. Production status/config paths use this
 * instead of the synchronous inspectOwnIndex above so SQLite scans never run
 * on the DSH event loop.
 */
export async function inspectOwnIndexAsync(indexDir) {
  return await requestSemanticWorker('inspect', { indexDir: String(indexDir ?? '') })
}

async function isPausedNow(indexDir, ctl) {
  if (ctl.pause) return true
  const st = await readState(indexDir)
  if (st.paused === true) { ctl.pause = true; return true }
  return false
}

function statusPayload({ settings, dataDir }) {
  const model = resolveModel(settings)
  return { model, embedderId: embedderIdentityOf(model, resolveBaseUrl(settings)), indexDir: resolveIndexDir(settings, dataDir) }
}

async function indexStatus({ settings, dataDir, autoStatus }) {
  const { model, indexDir } = statusPayload({ settings, dataDir })
  const ctl = CONTROL.get(indexDir)
  const st = await readState(indexDir)
  const info = await inspectOwnIndexAsync(indexDir)
  const paused = st.paused === true || ctl?.pause === true
  const stopped = st.stopped === true
  const auto = autoStatus?.() ?? {}
  const out = {
    action: 'status', indexDir, exists: info.exists, passages: info.passages, items: info.items,
    embedderId: info.embedderId, dim: info.dim, fulltext: info.fulltext, paused, stopped,
    ...(typeof ctl?.running === 'boolean' ? { running: ctl.running } : {}),
    ...(auto.running === true ? { running: true } : {}),
    currentEmbedderId: statusPayload({ settings, dataDir }).embedderId,
    lastBuiltAt: info.lastBuiltAt || (typeof st.lastBuiltAt === 'string' ? st.lastBuiltAt : ''),
  }
  if (info.exists && info.passages > 0) {
    const compat = validateZoteusMeta({ embedderId: info.embedderId }, model, { baseUrl: resolveBaseUrl(settings) })
    if (!compat.compatible) {
      out.stale = true
      out.staleReason = `索引由 ${info.embedderId || '未知嵌入器'} 建立，与当前嵌入器 ${compat.currentEmbedderId} 不兼容（${compat.reason}），需要 zotero_index action:"refresh" 重建。`
    }
  }
  if (info.corrupt) out.corrupt = true
  if (info.corrupt) out.note = '索引文件存在但无法读取，请调用 zotero_index action:"refresh" 重建。'
  return out
}

async function librariesPayload({ settings, dataDir }) {
  const model = resolveModel(settings)
  const baseUrl = resolveBaseUrl(settings)
  const indexDir = resolveIndexDir(settings, dataDir)
  const info = await inspectOwnIndexAsync(indexDir)
  const local = {
    id: 'local', path: indexDir, readonly: false, exists: info.exists,
    passages: info.passages, items: info.items, embedderId: info.embedderId, dim: info.dim, fulltext: info.fulltext,
  }
  if (info.exists && info.passages > 0) local.compatible = validateZoteusMeta({ embedderId: info.embedderId }, model, { baseUrl }).compatible
  const libraries = [local]
  const reusePath = String(settings?.semanticIndexPath ?? '').trim()
  if (reusePath && fs.existsSync(reusePath)) {
    let skip = false
    try { skip = path.resolve(reusePath) === path.resolve(indexDbPath(indexDir)) } catch { skip = false }
    if (!skip) {
      let handle = null
      try {
        handle = openReadonlyZoteusIndex(reusePath)
        const compat = validateZoteusMeta(handle.meta, model, { baseUrl })
        libraries.push({
          id: 'zoteus', path: reusePath, readonly: true, exists: true,
          passages: handle.countPassages(), items: handle.countItems(), embedderId: handle.embedderId, dim: handle.dim,
          fulltext: String(handle.meta.fulltext ?? '') !== 'false', compatible: compat.compatible,
          ...(compat.compatible ? {} : { incompatibleReason: compat.reason }),
        })
      } catch (e) {
        libraries.push({
          id: 'zoteus', path: reusePath, readonly: true, exists: true, passages: 0, items: 0,
          embedderId: '', dim: 0, fulltext: false, compatible: false, error: `无法只读打开：${errorMessage(e)}`,
        })
      } finally {
        try { handle?.close?.() } catch { /* ignore */ }
      }
    }
  }
  return { action: 'libraries', indexDir, libraries }
}

export async function runIndexingCore({ action, settings, cacheDir, dataDir, args, fetchImpl, libraryProvider, sleep, timeoutMs, embedImpl, loadLibraryImpl }) {
  const model = resolveModel(settings)
  const baseUrl = resolveBaseUrl(settings)
  const embedderId = embedderIdentityOf(model, baseUrl)
  const apiKey = String(settings?.embeddingApiKey ?? '').trim()
  const apiKeyEnv = String(settings?.embeddingApiKeyEnv ?? '').trim() || 'SILICONFLOW_API_KEY'
  if (!apiKey) {
    throw new Error(`还没有配置 embedding API key：请在设置里把环境变量 ${apiKeyEnv} 配上（embeddingApiKeyEnv 指向的变量），然后重试 zotero_index action:"${action}"。`)
  }
  const effectiveFulltext = typeof args?.fulltext === 'boolean' ? args.fulltext : settings?.semanticIndexFulltext === true
  const limit = Number.isFinite(Number(args?.limit)) && Number(args.limit) > 0 ? Math.trunc(Number(args.limit)) : 0
  const batchSize = clampInt(settings?.embeddingBatchSize, 1, 256, 32)
  const indexDir = resolveIndexDir(settings, dataDir)
  const now = () => new Date().toISOString()
  const ctl = controlOf(indexDir)
  if (action === 'build' || action === 'update') ctl.stop = false
  ctl.pause = false
  await fsp.mkdir(indexDir, { recursive: true })
  const prevState = await readState(indexDir)
  const db = openOwnDb(indexDbPath(indexDir))

  let embeddedPassages = 0
  let processedItems = 0
  let removedItems = 0
  let skippedItems = 0
  let plannedItems = 0

  const summarize = (extra = {}) => {
    const meta = readMeta(db)
    const counts = indexCounts(db)
    return {
      action, indexDir, processedItems, embeddedPassages, removedItems, skippedItems,
      stopped: false, paused: false,
      passages: counts.passages, items: counts.items,
      embedderId: meta.embedderId ?? '', dim: finiteOr(meta.dim, 0),
      fulltext: effectiveFulltext, lastBuiltAt: String(meta.lastBuiltAt || meta.updatedAt || ''),
      ...extra,
    }
  }

  const setMetaStmt = db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
  const upsertPassage = db.prepare(`
    INSERT INTO passages(id, item_key, title, text, source, vector) VALUES(?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET item_key=excluded.item_key, title=excluded.title, text=excluded.text, source=excluded.source, vector=excluded.vector
  `)
  const upsertState = db.prepare('INSERT INTO item_state(item_key, fingerprint) VALUES(?,?) ON CONFLICT(item_key) DO UPDATE SET fingerprint=excluded.fingerprint')
  const deletePassage = db.prepare('DELETE FROM passages WHERE id = ?')
  const deletePassagesOfItem = db.prepare('DELETE FROM passages WHERE item_key = ?')

  try {
    if (prevState.paused === true) {
      ctl.pause = true
      return summarize({ paused: true, note: '索引处于暂停状态；调用 zotero_index action:"resume" 后再次运行 build/update 才会继续。' })
    }
    if (action !== 'refresh') {
      const meta = readMeta(db)
      const existing = indexCounts(db)
      if (existing.passages > 0 && meta.embedderId) {
        const compat = validateZoteusMeta(meta, model, { baseUrl })
        if (!compat.compatible) {
          throw new Error(`现有索引由 ${meta.embedderId} 建立，与当前嵌入器 ${embedderId} 不兼容（${compat.reason}）；请调用 zotero_index action:"refresh" 重建。`)
        }
      }
    }
    if (action === 'refresh') {
      db.exec('DELETE FROM passages; DELETE FROM item_state; DELETE FROM meta;')
    }
    await writeState(indexDir, { ...prevState, paused: false, running: true, stopped: ctl.stop === true, updatedAt: now() })
    ctl.running = true
    ctl.active = true
    setMetaStmt.run('embedderId', embedderId)
    setMetaStmt.run('model', apiModelName(model))
    setMetaStmt.run('fulltext', effectiveFulltext ? 'true' : 'false')
    setMetaStmt.run('schemaVersion', OWN_SCHEMA_VERSION)

    if (ctl.stop || ctl.pause) {
      const stopped = ctl.stop === true
      await writeState(indexDir, { ...prevState, paused: ctl.pause === true, running: false, stopped, updatedAt: now() })
      return summarize({ stopped, paused: !stopped && ctl.pause === true })
    }
    const loaded = typeof loadLibraryImpl === 'function'
      ? await loadLibraryImpl({ settings, cacheDir })
      : await loadZoteroItems({ settings, cacheDir, libraryProvider })
    const { items, zoteroDataDir } = loaded

    // Incremental planning only needs a lightweight per-item summary here.
    // Passage ids/texts are loaded lazily below, only for items that actually
    // have new or changed content to write; a no-op update never pulls the
    // full passage text corpus into JS memory.
    const existingSummary = new Map()
    for (const r of db.prepare(`SELECT item_key AS itemKey, COUNT(*) AS cnt,
      COALESCE(SUM(CASE WHEN vector IS NULL OR length(vector) = 0 THEN 1 ELSE 0 END), 0) AS missing,
      COALESCE(SUM(CASE WHEN source = 'fulltext' THEN 1 ELSE 0 END), 0) AS ftCount
      FROM passages GROUP BY item_key`).all()) {
      existingSummary.set(String(r.itemKey ?? ''), {
        count: finiteOr(r.cnt, 0),
        missingVector: finiteOr(r.missing, 0) > 0,
        ftCount: finiteOr(r.ftCount, 0),
      })
    }
    const storedPrints = new Map()
    for (const r of db.prepare('SELECT item_key, fingerprint FROM item_state').all()) {
      storedPrints.set(String(r.item_key), String(r.fingerprint ?? ''))
    }
    const existingRowsByItem = new Map()
    const getExistingRows = (itemKey) => {
      let rows = existingRowsByItem.get(itemKey)
      if (!rows) {
        rows = { ids: new Map(), ftCount: 0, missingVector: false }
        for (const r of db.prepare('SELECT id, text, source, length(vector) AS vl FROM passages WHERE item_key = ?').all(itemKey)) {
          rows.ids.set(String(r.id), { text: String(r.text ?? ''), vl: finiteOr(r.vl, 0) })
          if (String(r.source ?? '') === 'fulltext') rows.ftCount += 1
          if (!(Number(r.vl) > 0)) rows.missingVector = true
        }
        existingRowsByItem.set(itemKey, rows)
      }
      return rows
    }

    // 清理 Zotero 里已不存在的条目
    const currentKeys = new Set(items.map((it) => it.itemKey))
    const removedKeys = new Set()
    for (const k of storedPrints.keys()) if (!currentKeys.has(k)) removedKeys.add(k)
    for (const k of existingSummary.keys()) if (!currentKeys.has(k)) removedKeys.add(k)
    if (removedKeys.size > 0) {
      const delS = db.prepare('DELETE FROM item_state WHERE item_key = ?')
      db.exec('BEGIN')
      try {
        for (const k of removedKeys) { deletePassagesOfItem.run(k); delS.run(k) }
        db.exec('COMMIT')
      } catch (e) { try { db.exec('ROLLBACK') } catch { /* ignore */ } throw e }
      for (const k of removedKeys) { storedPrints.delete(k); existingSummary.delete(k); existingRowsByItem.delete(k) }
      removedItems = removedKeys.size
    }

    let dim = finiteOr(readMeta(db).dim, 0)
    let stopped = false
    let paused = false
    let finishedAt = ''

    /** 已入队但尚未写库的段落；达到 batchSize 才调一次 embeddings（跨条目合批）。 */
    const inflight = new Map()
    const buffer = []

    const checkGate = async () => {
      if (ctl.stop) { stopped = true; return false }
      if (await isPausedNow(indexDir, ctl)) { paused = true; return false }
      return true
    }

    const embedBatch = async (batch) => {
      if (batch.length === 0) return true
      if (!(await checkGate())) return false
      const input = batch.map((b) => b.passage.text)
      const vectors = typeof embedImpl === 'function'
        ? await embedImpl(input)
        : await embedTexts(input, { apiKey, apiKeyEnv, model, baseUrl, fetchImpl, batchSize, sleep, timeoutMs })
      if (vectors.length !== batch.length) throw new Error('Embedding 服务返回的向量数量与请求不一致。')
      const vecDim = vectors[0]?.length ?? 0
      if (!vecDim) throw new Error('Embedding 服务返回了空向量。')
      if (!dim) { dim = vecDim; setMetaStmt.run('dim', String(dim)) }
      else if (vecDim !== dim) throw new Error(`Embedding 向量维度不一致（索引 ${dim} 维，当前返回 ${vecDim} 维）。请用 refresh 重建索引。`)
      db.exec('BEGIN')
      try {
        for (let j = 0; j < batch.length; j += 1) {
          const p = batch[j].passage
          const vec = Float32Array.from(vectors[j])
          upsertPassage.run(p.id, p.itemKey, p.title, p.text, p.source, Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength))
        }
        setMetaStmt.run('updatedAt', now())
        for (const b of batch) {
          const entry = inflight.get(b.itemKey)
          if (!entry) continue
          entry.remaining -= 1
          if (entry.remaining <= 0) {
            upsertState.run(b.itemKey, entry.newFp)
            storedPrints.set(b.itemKey, entry.newFp)
            inflight.delete(b.itemKey)
            processedItems += 1
          }
        }
        db.exec('COMMIT')
      } catch (e) {
        try { db.exec('ROLLBACK') } catch { /* ignore */ }
        throw e
      }
      embeddedPassages += batch.length
      return true
    }

    const enqueue = async (itemKey, passage) => {
      buffer.push({ itemKey, passage })
      if (buffer.length >= batchSize) {
        const batch = buffer.splice(0, batchSize)
        return embedBatch(batch)
      }
      return true
    }

    for (const item of items) {
      if (ctl.stop) { stopped = true; break }
      if (await isPausedNow(indexDir, ctl)) { paused = true; break }

      const summary = existingSummary.get(item.itemKey)
      const metaText = metadataTextOf(item)
      const metaHash = sha1Short(metaText)
      const storedFp = storedPrints.get(item.itemKey) ?? ''
      const bar = storedFp.indexOf('|')
      const storedMeta = bar >= 0 ? storedFp.slice(0, bar) : ''
      const storedFt = bar >= 0 ? storedFp.slice(bar + 1) : ''
      const hasAttachment = Boolean(item.attachmentKey || item.pdfPath || typeof item.fulltext === 'string')
      const isNew = !storedFp || !summary || summary.missingVector
      const metaChanged = storedFp ? storedMeta !== metaHash : true
      const ftPending = effectiveFulltext && hasAttachment && (storedFt === 'ft:skipped' || storedFt === 'ft:none') && ((summary?.ftCount ?? 0) === 0)
      if (!isNew && !metaChanged && !ftPending) { skippedItems += 1; continue }

      if (limit > 0 && plannedItems >= limit) break

      let ftText = null
      if (effectiveFulltext && hasAttachment) ftText = await fulltextOf(item, zoteroDataDir)
      let ftPart
      if (effectiveFulltext) {
        ftPart = ftText ? `ft:${sha1Short(ftText)}` : (hasAttachment ? 'ft:unavailable' : 'ft:none')
      } else if (!hasAttachment) {
        ftPart = 'ft:none'
      } else {
        ftPart = storedFt && storedFt !== 'ft:skipped' && storedFt !== 'ft:none' ? storedFt : 'ft:skipped'
      }
      const newFp = `${metaHash}|${ftPart}`
      plannedItems += 1

      if (!isNew && !metaChanged && ftPending && !ftText) {
        // 没有正文可加：只更新指纹标记，避免每次 update 重复读取
        upsertState.run(item.itemKey, newFp)
        storedPrints.set(item.itemKey, newFp)
        processedItems += 1
        continue
      }
      if (!isNew && !metaChanged && storedFp === newFp) { processedItems += 1; continue }

      const existingRows = getExistingRows(item.itemKey)
      const title = item.title || '(无标题)'
      const desired = [{ id: `${item.itemKey}#meta`, itemKey: item.itemKey, title, text: metaText, source: 'metadata' }]
      if (effectiveFulltext && ftText) {
        const chunks = chunkText(ftText)
        for (let i = 0; i < chunks.length; i += 1) {
          desired.push({ id: `${item.itemKey}#ft-${i}`, itemKey: item.itemKey, title, text: chunks[i], source: 'fulltext' })
        }
      }
      const desiredById = new Map(desired.map((d) => [d.id, d]))
      // 删除不再需要的 / 文本已变化的旧段落
      for (const [id, old] of existingRows.ids) {
        const d = desiredById.get(id)
        if (!d || d.text !== old.text) deletePassage.run(id)
      }
      const pending = []
      for (const d of desired) {
        const old = existingRows.ids.get(d.id)
        if (old && old.text === d.text && old.vl > 0) continue
        pending.push(d)
      }
      if (pending.length === 0) {
        upsertState.run(item.itemKey, newFp)
        storedPrints.set(item.itemKey, newFp)
        processedItems += 1
        continue
      }

      inflight.set(item.itemKey, { newFp, remaining: pending.length })
      let ok = true
      for (const passage of pending) {
        ok = await enqueue(item.itemKey, passage)
        if (!ok) break
      }
      if (!ok) break
    }

    if (!stopped && !paused && buffer.length > 0) {
      const rest = buffer.splice(0, buffer.length)
      await embedBatch(rest)
    }

    finishedAt = now()
    setMetaStmt.run('updatedAt', finishedAt)
    if (dim) setMetaStmt.run('dim', String(dim))
    if (ctl.stop) stopped = true
    if (ctl.pause) paused = true
    if (!stopped && !paused) setMetaStmt.run('lastBuiltAt', finishedAt)
    const lastBuiltAt = (!stopped && !paused) ? finishedAt : (typeof prevState.lastBuiltAt === 'string' ? prevState.lastBuiltAt : '')
    await writeState(indexDir, {
      paused, running: false, stopped, updatedAt: finishedAt,
      ...(lastBuiltAt ? { lastBuiltAt } : {}),
    })
    const summary = summarize({ stopped, paused })
    if (stopped) summary.note = '已按 stop 请求停止；已写入的段落会保留，手动 build/update 会从断点继续。'
    else if (paused) summary.note = '索引已暂停；已写入的段落会保留，调用 zotero_index action:"resume" 后再次运行 build/update 继续。'
    return summary
  } catch (e) {
    try {
      await writeState(indexDir, {
        ...prevState, paused: prevState.paused === true, running: false, stopped: ctl.stop === true, updatedAt: now(),
      })
    } catch { /* ignore */ }
    throw e instanceof Error ? e : new Error(String(e))
  } finally {
    ctl.running = false
    ctl.active = false
    try { db.close() } catch { /* ignore */ }
  }
}

/**
 * zotero_index 的管理入口。
 * options: { settings, cacheDir, dataDir, args, fetchImpl, libraryProvider, sleep }
 */
export async function manageIndex(options = {}) {
  const { settings = {}, cacheDir = '', dataDir, args = {}, fetchImpl, libraryProvider, sleep, timeoutMs } = options
  const allowed = ['build', 'update', 'refresh', 'status', 'stop', 'pause', 'resume', 'libraries']
  const action = allowed.includes(args?.action) ? args.action : 'status'
  const resolvedDataDir = resolveDataDir(dataDir)
  const indexDir = resolveIndexDir(settings, resolvedDataDir)
  const parsedInterval = parseAutoUpdateInterval(settings?.semanticAutoUpdateInterval ?? DEFAULT_AUTO_UPDATE_INTERVAL)
  const intervalMeta = parsedInterval.ok
    ? { interval: parsedInterval.value, intervalMs: parsedInterval.intervalMs, once: parsedInterval.once }
    : { interval: DEFAULT_AUTO_UPDATE_INTERVAL, intervalMs: 3_600_000, once: false }

  const withAuto = (status) => settings.semanticAutoUpdate === true && status.action !== 'stop'
    ? { ...status, autoUpdate: options.autoStatus?.() ?? { enabled: true, indexDir, state: 'unavailable', running: false, nextRunAt: 0, ...intervalMeta } }
    : status
  if (action === 'status') {
    const status = options.autoStatus
      ? await withIndexLock(indexDir, () => indexStatus({ settings, dataDir: resolvedDataDir, autoStatus: options.autoStatus }))
      : await indexStatus({ settings, dataDir: resolvedDataDir })
    return withAuto(status)
  }
  if (action === 'libraries') return await librariesPayload({ settings, dataDir: resolvedDataDir })
  if (action === 'pause' || action === 'stop' || action === 'resume') {
    const ctl = controlOf(indexDir)
    const nowIso = new Date().toISOString()
    if (action === 'pause') ctl.pause = true
    else if (action === 'resume') { ctl.pause = false; ctl.stop = false }
    else ctl.stop = true
    // The job and its node:sqlite connection live in the worker; notify its
    // process-local control state immediately, in addition to state.json.
    sendSemanticWorkerControl(indexDir, ctl)
    const prev = await readState(indexDir)
    await writeState(indexDir, { ...prev, paused: ctl.pause === true, ...(action === 'stop' && !ctl.running ? { stopped: true, running: false } : {}), updatedAt: nowIso })
    if (ctl.running) {
      return { action, indexDir, ...(action === 'pause' ? { paused: true } : action === 'stop' ? { stopped: true, paused: ctl.pause === true } : { paused: false }), running: ctl.active === true,
        note: action === 'pause' ? '已请求暂停，将在当前批次结束后停下。' : action === 'stop' ? '已请求停止，已完成的批次会保留；手动 build/update 可继续。' : '已取消暂停，正在进行的更新会继续。' }
    }
    if (action === 'pause') return { action, indexDir, paused: true, running: false, note: '索引已暂停；定时更新也会暂停，调用 zotero_index action:"resume" 后继续。' }
    if (action === 'resume') return { action, indexDir, paused: false, running: false, note: '已取消暂停；定时更新将在下一个周期检查，也可用 zotero_index action:"build" 或 "update" 继续未完成的索引。' }
    return { action, indexDir, stopped: true, paused: ctl.pause === true, note: '已停止索引；已完成的批次会保留。手动 build/update 会清除停止标记，定时更新不会自动恢复。' }
  }

  return withIndexLock(indexDir, async () => {
    const ctl = controlOf(indexDir)
    if (action === 'build' || action === 'update') ctl.stop = false
    ctl.pause = false
    ctl.running = true
    ctl.active = true
    // Only non-secret settings cross to the worker. Embedding network calls
    // run back on the host event loop via RPC, so fetch stubs/abort timers and
    // credentials never enter the worker.
    const workerSettings = {
      embeddingApiKey: String(settings?.embeddingApiKey ?? '').trim() ? '__host_rpc__' : '',
      embeddingApiKeyEnv: settings?.embeddingApiKeyEnv,
      embeddingModel: settings?.embeddingModel,
      embeddingBaseUrl: settings?.embeddingBaseUrl,
      embeddingBatchSize: settings?.embeddingBatchSize,
      semanticIndexDir: settings?.semanticIndexDir,
      semanticIndexFulltext: settings?.semanticIndexFulltext,
      semanticAutoUpdate: settings?.semanticAutoUpdate,
      semanticAutoUpdateInterval: settings?.semanticAutoUpdateInterval,
      zoteroDataDir: settings?.zoteroDataDir,
    }
    try {
      const result = await requestSemanticWorker('manage', {
        settings: workerSettings,
        cacheDir,
        dataDir: resolvedDataDir,
        args,
        useHostLibrary: typeof libraryProvider === 'function',
        timeoutMs,
      }, async (method, payload) => {
        if (method === 'embed') {
          const texts = Array.isArray(payload?.texts) ? payload.texts.map((t) => String(t ?? '')) : []
          const apiKey = String(settings?.embeddingApiKey ?? '').trim()
          const apiKeyEnv = String(settings?.embeddingApiKeyEnv ?? '').trim() || 'SILICONFLOW_API_KEY'
          return await embedTexts(texts, {
            apiKey,
            apiKeyEnv,
            model: resolveModel(settings),
            baseUrl: resolveBaseUrl(settings),
            fetchImpl,
            batchSize: clampInt(settings?.embeddingBatchSize, 1, 256, 32),
            sleep,
            timeoutMs,
          })
        }
        if (method === 'loadLibrary') {
          return await loadZoteroItems({ settings, cacheDir, libraryProvider })
        }
        throw new Error(`未知的语义索引后台请求：${String(method)}`)
      })
      return withAuto(result)
    } finally {
      ctl.running = false
      ctl.active = false
      sendSemanticWorkerControl(indexDir, ctl)
    }
  })
}
