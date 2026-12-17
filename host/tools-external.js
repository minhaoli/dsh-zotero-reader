/**
 * 外部学术服务工具（从 Zotero MCP 迁移）：
 *   - zotero_scholar：查询开放学术图谱（OpenAlex，失败时回退 Crossref）。
 *   - zotero_import：把外部信息解析为 Zotero 条目元数据（只解析，不写库、不上传附件）。
 *
 * 本模块不读写 Zotero 数据，也不依赖任何 API key。学术 API 的 polite pool 邮箱按用户偏好
 * 写入 OpenAlex 的 mailto 查询参数和所有请求的 User-Agent。
 */
import { defineTool } from './define-tool.js'

export const POLITE_MAILTO = '12339010@zju.edu.cn'
const USER_AGENT = `dsh-zotero-reader/0.1 (mailto:${POLITE_MAILTO})`
const OPENALEX_BASE = 'https://api.openalex.org'
const CROSSREF_BASE = 'https://api.crossref.org'
const ARXIV_QUERY = 'https://export.arxiv.org/api/query'
const SCHOLAR_ACTIONS = ['lookup', 'references', 'citations', 'related', 'notices']
const FILE_FORMATS = ['auto', 'bibtex', 'ris', 'csljson']

const textOut = (text) => [{ type: 'text', text }]

class ExternalToolError extends Error {
  constructor(message, status) {
    super(message)
    this.name = 'ExternalToolError'
    if (status !== undefined) this.status = status
  }
}

/* ------------------------------------------------------------ 纯数据与文本小工具 */

/** 转成可无损 JSON 往返的纯数据：去掉 undefined/函数，数组里的 undefined 变 null，非有限数变 null。 */
function toPlain(value) {
  if (Array.isArray(value)) return value.map((v) => (v === undefined || typeof v === 'function' || typeof v === 'symbol' ? null : toPlain(v)))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue
      out[k] = toPlain(v)
    }
    return out
  }
  if (typeof value === 'number' && !Number.isFinite(value)) return null
  if (typeof value === 'bigint') return value.toString()
  return value
}

function collapse(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim()
}

function firstString(value) {
  if (Array.isArray(value)) {
    for (const v of value) {
      const s = firstString(v)
      if (s) return s
    }
    return ''
  }
  if (typeof value === 'string') return collapse(value)
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

function shortText(value, max = 160) {
  const s = collapse(value)
  return s.length > max ? `${s.slice(0, max)}…` : s
}

function briefReason(err) {
  const raw = err && typeof err === 'object' && 'message' in err ? String(err.message) : String(err ?? '')
  return shortText(raw) || '未知错误'
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function hostOf(url) {
  try { return new URL(url).host } catch { return '学术服务' }
}

function decodeEntities(text) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
  return String(text ?? '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code) => {
    if (code[0] === '#') {
      const hex = code[1] === 'x' || code[1] === 'X'
      const n = Number.parseInt(code.slice(hex ? 2 : 1), hex ? 16 : 10)
      if (!Number.isFinite(n) || n < 0 || n > 0x10ffff) return match
      try { return String.fromCodePoint(n) } catch { return match }
    }
    const hit = named[code.toLowerCase()]
    return hit === undefined ? match : hit
  })
}

/** 清理 Crossref/CSL 摘要或标题里的 JATS/HTML 标签与实体。 */
function cleanMarkup(value) {
  const s = typeof value === 'string' ? value : firstString(value)
  if (!s) return ''
  return collapse(decodeEntities(s.replace(/<[^>]+>/g, ' ')))
}

function formatDateParts(parts) {
  if (!Array.isArray(parts) || parts.length === 0) return ''
  const year = Number(parts[0])
  if (!Number.isFinite(year)) return ''
  let out = String(Math.trunc(year))
  if (parts.length > 1 && parts[1] !== null && parts[1] !== undefined && parts[1] !== '') {
    const month = Number(parts[1])
    if (Number.isFinite(month) && month >= 1 && month <= 12) {
      out += `-${String(Math.trunc(month)).padStart(2, '0')}`
      if (parts.length > 2 && parts[2] !== null && parts[2] !== undefined && parts[2] !== '') {
        const day = Number(parts[2])
        if (Number.isFinite(day) && day >= 1 && day <= 31) out += `-${String(Math.trunc(day)).padStart(2, '0')}`
      }
    }
  }
  return out
}

function yearOfParts(parts) {
  if (!Array.isArray(parts)) return null
  const year = Number(parts[0])
  return Number.isFinite(year) ? Math.trunc(year) : null
}

/* ------------------------------------------------------------ DOI / 标识符 */

function encodeDoiPath(doi) {
  // 保留已合法的百分号编码（例如 %2F），只编码裸特殊字符；不二次编码。
  const safe = new Set("-._~!$&'()*+,;=:@%")
  return String(doi).split('/').map((part) => [...part].map((c) => (/[A-Za-z0-9]/.test(c) || safe.has(c) ? c : encodeURIComponent(c))).join('')).join('/')
}

function doiDecodeOnce(s) {
  return s.replace(/%[0-9a-fA-F]{2}/g, (m) => { try { return decodeURIComponent(m) } catch { return m } })
}

function bareDoi(value) {
  const s = typeof value === 'string' ? value.trim() : ''
  if (!s) return ''
  return s.replace(/^doi:\s*/i, '').replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '').trim()
}

function normalizeDoiInput(raw) {
  let s = typeof raw === 'string' ? raw.trim() : ''
  if (!s) throw new ExternalToolError('参数 doi 为必填项，请提供 DOI（例如 10.1234/example）。')
  s = bareDoi(s)
  // 不把 %2F 解码成额外的斜杠（那会改变 DOI 分段）；其他百分号编码保留给 encodeDoiPath 统一处理。
  s = s.trim()
  if (!/^10\.\d{4,9}\/\S+$/.test(s) || /\s/.test(s)) {
    throw new ExternalToolError(`无法识别的 DOI：“${shortText(s, 80)}”。请提供形如 10.1234/example 的 DOI。`)
  }
  return s
}

function normalizeOpenAlexId(value) {
  const s = typeof value === 'string' ? value.trim() : ''
  if (!s) return ''
  const m = s.match(/(?:^|\/)([A-Za-z]\d+)$/)
  return m ? m[1].toUpperCase() : s
}

function classifyIdentifier(raw) {
  const s = String(raw ?? '').trim()
  if (/^pmid\s*:/i.test(s)) return { kind: 'pmid' }
  if (/^isbn(?:\s*-\s*1[03])?\s*:/i.test(s)) return { kind: 'isbn' }

  const doi = bareDoi(s)
  if (/^10\.\d{4,9}\/\S+$/.test(doi)) return { kind: 'doi', value: doi }

  const urlMatch = s.match(/^https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf)\/([^?#\s]+?)(?:\.pdf)?$/i)
  if (urlMatch) return { kind: 'arxiv', value: urlMatch[1].replace(/^arxiv:/i, '') }

  const t = s.replace(/^arxiv\s*:\s*/i, '').trim()
  if (/^\d{4}\.\d{4,5}(?:v\d+)?$/.test(t)) return { kind: 'arxiv', value: t }
  if (/^[a-z][a-z-]*(?:\.[a-z]{2})?\/\d{7}(?:v\d+)?$/i.test(t)) return { kind: 'arxiv', value: t }

  if (/^isbn\b/i.test(s)) return { kind: 'isbn' }
  if (/^pmid\b/i.test(s)) return { kind: 'pmid' }
  const compact = s.replace(/[\s-]/g, '')
  if (/^(?:97[89]\d{10}|\d{9}[\dXx])$/.test(compact)) return { kind: 'isbn' }
  if (/^\d{7,8}$/.test(s)) return { kind: 'pmid' }
  return { kind: 'unknown' }
}

/* ------------------------------------------------------------ 网络请求（可注入 fetch） */

function createRequester(fetchImpl) {
  async function readErrorReason(res) {
    let text = ''
    try { if (res && typeof res.text === 'function') text = await res.text() } catch { /* 忽略读取失败 */ }
    let reason = ''
    if (typeof text === 'string' && text.trim()) {
      const trimmed = text.trim()
      try {
        const parsed = JSON.parse(trimmed)
        if (parsed && typeof parsed === 'object') {
          let candidate = parsed.message ?? parsed.error?.message ?? parsed.error ?? parsed.detail ?? ''
          if (typeof candidate !== 'string') candidate = JSON.stringify(candidate)
          reason = candidate
        } else {
          reason = trimmed
        }
      } catch {
        reason = trimmed
      }
    }
    if (!reason && res && typeof res.statusText === 'string') reason = res.statusText
    return shortText(reason) || '服务返回非成功状态'
  }

  /** 发 GET 请求；仅对网络错误、429、5xx 最多重试 1 次；非 2xx 抛带 HTTP 状态码的错误。 */
  return async function request(url, { headers = {}, retries = 1 } = {}) {
    if (typeof fetchImpl !== 'function') throw new ExternalToolError('未配置可用的网络请求实现（fetch），无法访问外部学术服务。')
    const options = {
      method: 'GET',
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json', ...headers },
    }
    let lastError
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      let res
      try {
        res = await fetchImpl(url, options)
      } catch (err) {
        lastError = new ExternalToolError(`学术服务网络请求失败：无法访问 ${hostOf(url)}（${briefReason(err)}）。`)
        if (attempt < retries) { await delay(200); continue }
        throw lastError
      }
      if (!res || typeof res !== 'object') {
        lastError = new ExternalToolError(`学术服务网络请求失败：${hostOf(url)} 未返回有效响应。`)
        if (attempt < retries) { await delay(200); continue }
        throw lastError
      }
      const status = Number.isFinite(Number(res.status)) ? Number(res.status) : 0
      const ok = typeof res.ok === 'boolean' ? res.ok : status >= 200 && status < 300
      if (ok) return res
      const reason = await readErrorReason(res)
      lastError = new ExternalToolError(`学术服务请求失败（HTTP ${status}）：${reason}`, status)
      if ((status === 429 || status >= 500) && attempt < retries) { await delay(200); continue }
      throw lastError
    }
    throw lastError
  }
}

async function fetchJson(request, url) {
  const res = await request(url)
  let data
  try { data = await res.json() } catch {
    throw new ExternalToolError(`学术服务返回的内容无法解析为 JSON（HTTP ${Number(res?.status) || 200}）。`)
  }
  if (!data || typeof data !== 'object') throw new ExternalToolError('学术服务返回了非预期的 JSON 内容。')
  return data
}

async function fetchText(request, url, accept) {
  const res = await request(url, { headers: accept ? { Accept: accept } : {} })
  try { return String(await res.text()) } catch {
    throw new ExternalToolError(`学术服务返回的内容无法读取为文本（HTTP ${Number(res?.status) || 200}）。`)
  }
}

/* ------------------------------------------------------------ OpenAlex / Crossref 基础访问 */

function openAlexWorkUrl(doi) {
  return `${OPENALEX_BASE}/works/https://doi.org/${encodeDoiPath(doi)}?mailto=${POLITE_MAILTO}`
}

function crossrefWorkUrl(doi) {
  return `${CROSSREF_BASE}/works/${encodeDoiPath(doi)}`
}

async function fetchOpenAlexWork(request, doi) {
  return fetchJson(request, openAlexWorkUrl(doi))
}

async function fetchCrossrefWork(request, doi) {
  const data = await fetchJson(request, crossrefWorkUrl(doi))
  const message = data?.message
  if (!message || typeof message !== 'object') throw new ExternalToolError('Crossref 返回的数据缺少 message 字段。')
  return message
}

/* ------------------------------------------------------------ zotero_scholar */

function mapOpenAlexWork(work) {
  const w = work && typeof work === 'object' ? work : {}
  const authorships = Array.isArray(w.authorships) ? w.authorships : []
  const authors = []
  for (const a of authorships) {
    const name = a?.author?.display_name
    if (typeof name === 'string' && name.trim()) authors.push(name.trim())
  }
  const oa = w.open_access && typeof w.open_access === 'object' ? w.open_access : {}
  return {
    openalexId: normalizeOpenAlexId(w.id) || null,
    title: typeof w.display_name === 'string' ? w.display_name : typeof w.title === 'string' ? w.title : '',
    doi: bareDoi(w.doi) || null,
    publicationYear: Number.isFinite(Number(w.publication_year)) && w.publication_year !== null && w.publication_year !== undefined ? Number(w.publication_year) : null,
    citedByCount: Number.isFinite(Number(w.cited_by_count)) && w.cited_by_count !== null && w.cited_by_count !== undefined ? Number(w.cited_by_count) : null,
    authors,
    journal: typeof w.primary_location?.source?.display_name === 'string' ? w.primary_location.source.display_name : null,
    openAccess: { isOa: Boolean(oa.is_oa), oaUrl: typeof oa.oa_url === 'string' && oa.oa_url ? oa.oa_url : null },
    type: typeof w.type === 'string' ? w.type : null,
  }
}

function mapCrossrefWorkForScholar(message) {
  const msg = message && typeof message === 'object' ? message : {}
  const authors = []
  if (Array.isArray(msg.author)) {
    for (const a of msg.author) {
      if (!a || typeof a !== 'object') continue
      const name = firstString(a.name) || collapse([a.given, a.family].filter((v) => typeof v === 'string' && v.trim()).join(' '))
      if (name) authors.push(name)
    }
  }
  let year = null
  for (const key of ['issued', 'published-print', 'published-online', 'published', 'created']) {
    const parts = msg[key]?.['date-parts']?.[0]
    const y = yearOfParts(parts)
    if (y !== null) { year = y; break }
  }
  return {
    openalexId: null,
    title: firstString(msg.title),
    doi: bareDoi(msg.DOI) || null,
    publicationYear: year,
    citedByCount: Number.isFinite(Number(msg['is-referenced-by-count'])) ? Number(msg['is-referenced-by-count']) : null,
    authors,
    journal: firstString(msg['container-title']) || null,
    openAccess: null,
    type: typeof msg.type === 'string' ? msg.type : null,
  }
}

function openAlexListEntry(work, { withCitations = false } = {}) {
  const w = work && typeof work === 'object' ? work : {}
  const entry = {
    openalexId: normalizeOpenAlexId(w.id),
    title: typeof w.display_name === 'string' ? w.display_name : null,
    year: Number.isFinite(Number(w.publication_year)) && w.publication_year !== null && w.publication_year !== undefined ? Number(w.publication_year) : null,
  }
  const doi = bareDoi(w.doi)
  if (doi) entry.doi = doi
  if (withCitations) entry.citedByCount = Number.isFinite(Number(w.cited_by_count)) ? Number(w.cited_by_count) : null
  return entry
}

function idOnlyEntry(id) {
  return { openalexId: id, title: null, year: null }
}

/** 批量取标题/年份；失败返回 null，由调用方退化为只返回 ID 列表。 */
async function fetchOpenAlexBatch(request, ids, perPage) {
  const url = `${OPENALEX_BASE}/works?filter=openalex_id:${ids.join('|')}&per-page=${perPage}&mailto=${POLITE_MAILTO}`
  try {
    const data = await fetchJson(request, url)
    const found = new Map()
    for (const w of Array.isArray(data.results) ? data.results : []) {
      const id = normalizeOpenAlexId(w?.id)
      if (id) found.set(id, w)
    }
    return found
  } catch {
    return null
  }
}

async function lookupScholar(request, doi) {
  let oaError
  try {
    const work = await fetchOpenAlexWork(request, doi)
    return { action: 'lookup', source: 'openalex', work: mapOpenAlexWork(work) }
  } catch (err) {
    oaError = err
  }
  let crError
  try {
    const message = await fetchCrossrefWork(request, doi)
    return { action: 'lookup', source: 'crossref', work: mapCrossrefWorkForScholar(message) }
  } catch (err) {
    crError = err
  }
  const status = crError?.status ?? oaError?.status
  const combined = new ExternalToolError(`DOI ${doi} 的学术图谱查询失败：OpenAlex：${briefReason(oaError)}；Crossref：${briefReason(crError)}`, status)
  throw combined
}

async function referencesScholar(request, doi, limit) {
  const work = await fetchOpenAlexWork(request, doi)
  const all = Array.isArray(work.referenced_works) ? work.referenced_works.map(normalizeOpenAlexId).filter(Boolean) : []
  const total = all.length
  if (total === 0) {
    return { action: 'references', source: 'openalex', total: 0, works: [], note: 'OpenAlex 记录没有提供 referenced_works，无法列出参考文献。' }
  }
  const ids = all.slice(0, limit)
  const found = await fetchOpenAlexBatch(request, ids, limit)
  if (found === null) {
    return { action: 'references', source: 'openalex', total, works: ids.map(idOnlyEntry), note: '参考文献详情批量获取失败，仅返回前 limit 个 OpenAlex work ID。' }
  }
  let missing = 0
  const works = ids.map((id) => {
    const w = found.get(id)
    if (!w) { missing += 1; return idOnlyEntry(id) }
    return openAlexListEntry(w)
  })
  const result = { action: 'references', source: 'openalex', total, works }
  if (missing > 0) result.note = `有 ${missing} 条参考文献未能取回详情，已仅返回 OpenAlex ID。`
  return result
}

async function citationsScholar(request, doi, limit) {
  const work = await fetchOpenAlexWork(request, doi)
  const openalexId = normalizeOpenAlexId(work.id)
  if (!openalexId) throw new ExternalToolError('OpenAlex 记录缺少 work ID，无法查询被引文献。')
  const url = `${OPENALEX_BASE}/works?filter=cites:${openalexId}&sort=cited_by_count:desc&per-page=${limit}&mailto=${POLITE_MAILTO}`
  const data = await fetchJson(request, url)
  const works = (Array.isArray(data.results) ? data.results : []).slice(0, limit).map((w) => openAlexListEntry(w, { withCitations: true }))
  const total = Number.isFinite(Number(data?.meta?.count)) ? Number(data.meta.count) : works.length
  const result = { action: 'citations', source: 'openalex', total, works }
  if (works.length === 0) result.note = 'OpenAlex 未返回引用该论文的文献。'
  return result
}

async function relatedScholar(request, doi, limit) {
  const work = await fetchOpenAlexWork(request, doi)
  const all = Array.isArray(work.related_works) ? work.related_works.map(normalizeOpenAlexId).filter(Boolean) : []
  const total = all.length
  if (total === 0) {
    return { action: 'related', source: 'openalex', total: 0, works: [], note: 'OpenAlex 记录没有提供 related_works，暂无相关文献。' }
  }
  const ids = all.slice(0, limit)
  const found = await fetchOpenAlexBatch(request, ids, limit)
  if (found === null) {
    return { action: 'related', source: 'openalex', total, works: ids.map(idOnlyEntry), note: '相关文献详情批量获取失败，仅返回前 limit 个 OpenAlex work ID。' }
  }
  let missing = 0
  const works = ids.map((id) => {
    const w = found.get(id)
    if (!w) { missing += 1; return idOnlyEntry(id) }
    return openAlexListEntry(w)
  })
  const result = { action: 'related', source: 'openalex', total, works }
  if (missing > 0) result.note = `有 ${missing} 条相关文献未能取回详情，已仅返回 OpenAlex ID。`
  return result
}

function crossrefNotices(message) {
  const lists = { notices: [], isNoticeFor: [] }
  const parse = (field) => {
    const raw = message?.[field]
    const entries = Array.isArray(raw) ? raw : raw ? [raw] : []
    return entries.map((entry) => {
      if (typeof entry === 'string') {
        const doi = bareDoi(entry)
        return doi ? { source: 'crossref', field, doi, note: `Crossref ${field} 字段` } : null
      }
      if (!entry || typeof entry !== 'object') return null
      const notice = { source: 'crossref', field, type: firstString(entry.type) || field }
      const doi = bareDoi(firstString(entry.DOI ?? entry.doi))
      if (doi) notice.doi = doi
      const date = firstString(entry.updated ?? entry.date ?? entry.created)
      if (date) notice.date = date
      const parts = []
      const comment = firstString(entry.comment)
      if (comment) parts.push(comment)
      if (entry.reason) parts.push(`原因：${firstString(entry.reason)}`)
      if (entry.source) parts.push(`来源：${firstString(entry.source)}`)
      if (entry.record_id) parts.push(`记录：${firstString(entry.record_id)}`)
      if (parts.length) notice.note = parts.join('；')
      return notice
    }).filter(Boolean)
  }
  // updated-by: 本文收到/发布的更正、撤稿等通知记录；update-to: 本文本身就是通知，指向被通知的作品。
  lists.notices.push(...parse('updated-by'))
  lists.isNoticeFor.push(...parse('update-to'))
  return lists
}

async function noticesScholar(request, doi) {
  const [cr, oa] = await Promise.allSettled([fetchCrossrefWork(request, doi), fetchOpenAlexWork(request, doi)])
  if (cr.status === 'rejected' && oa.status === 'rejected') {
    const status = oa.reason?.status ?? cr.reason?.status
    throw new ExternalToolError(`撤稿/更新通知查询失败：Crossref：${briefReason(cr.reason)}；OpenAlex：${briefReason(oa.reason)}`, status)
  }
  const notices = []
  const isNoticeFor = []
  const sources = []
  if (cr.status === 'fulfilled') {
    const parsed = crossrefNotices(cr.value)
    notices.push(...parsed.notices)
    isNoticeFor.push(...parsed.isNoticeFor)
    sources.push({ name: 'crossref', reached: true, found: true })
  } else {
    sources.push({ name: 'crossref', reached: false, found: null, error: briefReason(cr.reason) })
  }
  const openalex = { reached: oa.status === 'fulfilled', found: null, isRetracted: null, workType: null }
  if (oa.status === 'fulfilled') {
    openalex.isRetracted = typeof oa.value?.is_retracted === 'boolean' ? oa.value.is_retracted : null
    openalex.workType = oa.value?.type ?? null
    openalex.found = true
    if (openalex.isRetracted === true) openalex.note = 'OpenAlex 的 is_retracted=true 是来源标记，不等同于本文被撤稿；撤稿声明记录本身也可能被标记。'
    sources.push({ name: 'openalex', reached: true, found: true })
  } else {
    openalex.error = briefReason(oa.reason)
    sources.push({ name: 'openalex', reached: false, found: null, error: openalex.error })
  }
  const failed = sources.filter((x) => !x.reached)
  const result = { action: 'notices', doi, notices, isNoticeFor, openalex, sources, note: '这些是来源的更新/撤稿记录与标记，不是本工具的最终判定。' }
  if (failed.length > 0) result.note += `部分来源查询失败，结果可能不完整：${failed.map((f) => `${f.name}（${f.error}）`).join('；')}。`
  if (notices.length === 0 && isNoticeFor.length === 0 && openalex.isRetracted !== true && failed.length === 0) result.note += '未发现已存缴的更新通知或撤稿标记。'
  if (isNoticeFor.length > 0) result.note += ' 本文本身是更新/撤稿通知（update-to）：其中的 retraction 类型指向被通知作品，不能据此把本文当作被撤稿论文。'
  return result
}

async function runScholar(args, request) {
  const a = args && typeof args === 'object' ? args : {}
  const action = a.action ?? 'lookup'
  if (!SCHOLAR_ACTIONS.includes(action)) {
    throw new ExternalToolError(`参数 action 无效：“${String(action)}”；可选值为 lookup、references、citations、related、notices。`)
  }
  const limit = a.limit ?? 20
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new ExternalToolError('参数 limit 必须是 1–100 之间的整数。')
  const doi = normalizeDoiInput(a.doi)
  switch (action) {
    case 'lookup': return lookupScholar(request, doi)
    case 'references': return referencesScholar(request, doi, limit)
    case 'citations': return citationsScholar(request, doi, limit)
    case 'related': return relatedScholar(request, doi, limit)
    case 'notices': return noticesScholar(request, doi)
    default: throw new ExternalToolError(`不支持的 action：“${String(action)}”。`)
  }
}

/* ------------------------------------------------------------ zotero_import：通用条目工具 */

function putIf(item, key, value) {
  if (value === undefined || value === null) return
  if (typeof value === 'string' && value === '') return
  item[key] = value
}

/** 解析 "Last, First" 或 "First Last" 形式的人名。 */

function parseNameText(text) {
  const s = collapse(text)
  if (!s) return null
  const comma = s.indexOf(',')
  if (comma !== -1) {
    const last = s.slice(0, comma).trim()
    const first = s.slice(comma + 1).trim()
    if (last) return { firstName: first, lastName: last }
  }
  const parts = s.split(/\s+/)
  if (parts.length === 1) return { firstName: '', lastName: parts[0] }
  return { firstName: parts.slice(0, -1).join(' '), lastName: parts[parts.length - 1] }
}

/** OpenAlex 只给 display_name 时，按最后一个词作为姓的简单启发式拆分。 */
function splitDisplayName(name) {
  return parseNameText(name)
}

function addCommonFields(item, { doi, url, abstractNote }) {
  if (doi) item.DOI = doi
  if (url) item.url = url
  if (abstractNote) item.abstractNote = abstractNote
}

/* ------------------------------------------------------------ zotero_import：Crossref / OpenAlex → Zotero item */

const CROSSREF_ITEM_TYPE = {
  'journal-article': 'journalArticle',
  'journal': 'journalArticle',
  'book': 'book',
  'book-chapter': 'bookSection',
  'book-section': 'bookSection',
  'book-part': 'bookSection',
  'monograph': 'book',
  'edited-book': 'book',
  'reference-book': 'book',
  'book-series': 'book',
  'book-set': 'book',
  'proceedings': 'book',
  'proceedings-article': 'conferencePaper',
  'posted-content': 'preprint',
  'report': 'report',
  'report-series': 'report',
  'dissertation': 'thesis',
  'dataset': 'dataset',
  'standard': 'standard',
  'component': 'journalArticle',
  'peer-review': 'journalArticle',
  'journal-issue': 'journalArticle',
  'other': 'journalArticle',
}

function crossrefDate(msg) {
  for (const key of ['issued', 'published-print', 'published-online', 'published', 'created']) {
    const date = formatDateParts(msg?.[key]?.['date-parts']?.[0])
    if (date) return date
  }
  return ''
}

function crossrefCreators(msg) {
  const creators = []
  for (const a of Array.isArray(msg.author) ? msg.author : []) {
    if (!a || typeof a !== 'object') continue
    const given = collapse(a.given ?? '')
    const family = collapse(a.family ?? '')
    if (given || family) {
      creators.push({ creatorType: 'author', firstName: given, lastName: family })
      continue
    }
    const name = collapse(a.name ?? '')
    if (name) creators.push({ creatorType: 'author', name })
  }
  return creators
}

function applyContainerFields(item, itemType, { container, volume, issue, pages, publisher, place, isbn, issn, edition, genre, number }) {
  switch (itemType) {
    case 'book':
      putIf(item, 'publisher', publisher)
      putIf(item, 'place', place)
      putIf(item, 'ISBN', isbn)
      putIf(item, 'edition', edition)
      break
    case 'bookSection':
      putIf(item, 'bookTitle', container)
      putIf(item, 'publisher', publisher)
      putIf(item, 'place', place)
      putIf(item, 'ISBN', isbn)
      putIf(item, 'volume', volume)
      putIf(item, 'pages', pages)
      break
    case 'conferencePaper':
      putIf(item, 'proceedingsTitle', container)
      putIf(item, 'publisher', publisher)
      putIf(item, 'place', place)
      putIf(item, 'volume', volume)
      putIf(item, 'pages', pages)
      break
    case 'preprint':
      putIf(item, 'repository', publisher || container)
      putIf(item, 'archiveID', number)
      putIf(item, 'publicationTitle', container || publisher)
      break
    case 'report':
      putIf(item, 'institution', publisher)
      putIf(item, 'place', place)
      putIf(item, 'reportNumber', number)
      break
    case 'thesis':
      putIf(item, 'university', publisher)
      putIf(item, 'place', place)
      putIf(item, 'thesisType', genre)
      break
    case 'webpage':
      putIf(item, 'websiteTitle', container)
      break
    case 'dataset':
      putIf(item, 'repository', publisher)
      break
    default:
      putIf(item, 'publicationTitle', container)
      putIf(item, 'volume', volume)
      putIf(item, 'issue', issue)
      putIf(item, 'pages', pages)
      putIf(item, 'ISSN', issn)
      break
  }
}

function crossrefToItem(msg) {
  const rawType = collapse(msg?.type ?? '').toLowerCase()
  const itemType = CROSSREF_ITEM_TYPE[rawType] ?? 'journalArticle'
  const item = {
    itemType,
    title: cleanMarkup(msg?.title),
    creators: crossrefCreators(msg ?? {}),
    date: crossrefDate(msg ?? {}),
  }
  const doi = bareDoi(msg?.DOI)
  const url = firstString(msg?.URL) || (doi ? `https://doi.org/${doi}` : '')
  applyContainerFields(item, itemType, {
    container: cleanMarkup(msg?.['container-title']),
    volume: firstString(msg?.volume),
    issue: firstString(msg?.issue),
    pages: firstString(msg?.page),
    publisher: firstString(msg?.publisher),
    place: firstString(msg?.['publisher-location']),
    isbn: firstString(msg?.ISBN),
    issn: firstString(msg?.ISSN),
    edition: firstString(msg?.edition),
    genre: firstString(msg?.degree),
    number: firstString(msg?.number) || firstString(msg?.['article-number']),
  })
  addCommonFields(item, { doi, url, abstractNote: cleanMarkup(msg?.abstract) })
  return item
}

const OPENALEX_ITEM_TYPE = {
  'article': 'journalArticle',
  'review': 'journalArticle',
  'letter': 'journalArticle',
  'editorial': 'journalArticle',
  'erratum': 'journalArticle',
  'retraction': 'journalArticle',
  'preprint': 'preprint',
  'book': 'book',
  'monograph': 'book',
  'book-chapter': 'bookSection',
  'reference-entry': 'bookSection',
  'proceedings-article': 'conferencePaper',
  'dissertation': 'thesis',
  'report': 'report',
  'dataset': 'dataset',
  'standard': 'standard',
}

function abstractFromInvertedIndex(index) {
  if (!index || typeof index !== 'object') return ''
  const positions = []
  for (const [word, indexes] of Object.entries(index)) {
    if (!Array.isArray(indexes)) continue
    for (const pos of indexes) if (Number.isInteger(pos) && pos >= 0) positions.push([pos, word])
  }
  positions.sort((a, b) => a[0] - b[0])
  return collapse(positions.map((p) => p[1]).join(' '))
}

function openAlexToItem(work) {
  const w = work && typeof work === 'object' ? work : {}
  const rawType = collapse(w.type ?? '').toLowerCase()
  const itemType = OPENALEX_ITEM_TYPE[rawType] ?? 'journalArticle'
  const creators = []
  for (const a of Array.isArray(w.authorships) ? w.authorships : []) {
    const name = collapse(a?.author?.display_name ?? '')
    if (!name) continue
    const p = splitDisplayName(name)
    if (p) creators.push({ creatorType: 'author', ...p })
  }
  const source = w.primary_location?.source ?? {}
  const doi = bareDoi(w.doi)
  const url = firstString(w.primary_location?.landing_page_url) || (doi ? `https://doi.org/${doi}` : '')
  const biblio = w.biblio && typeof w.biblio === 'object' ? w.biblio : {}
  let pages = ''
  if (biblio.first_page && biblio.last_page && biblio.first_page !== biblio.last_page) pages = `${biblio.first_page}-${biblio.last_page}`
  else pages = firstString(biblio.first_page) || firstString(biblio.last_page)
  const date = firstString(w.publication_date) || (w.publication_year !== null && w.publication_year !== undefined ? String(w.publication_year) : '')
  const item = {
    itemType,
    title: firstString(w.display_name ?? w.title),
    creators,
    date,
  }
  const sourceName = firstString(source.display_name)
  applyContainerFields(item, itemType, {
    container: sourceName,
    volume: firstString(biblio.volume),
    issue: firstString(biblio.issue),
    pages,
    publisher: firstString(w.publisher ?? source.host_organization_name),
    place: '',
    isbn: '',
    issn: firstString(source.issn_l) || firstString(source.issn),
    edition: '',
    genre: '',
    number: '',
  })
  addCommonFields(item, { doi, url, abstractNote: abstractFromInvertedIndex(w.abstract_inverted_index) })
  return item
}

/* ------------------------------------------------------------ zotero_import：arXiv Atom XML */

function parseArxivXml(xml, requestedId) {
  const text = String(xml ?? '')
  const entryMatch = text.match(/<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/i)
  if (!entryMatch) throw new ExternalToolError(`arXiv 未返回 ID ${requestedId} 对应的条目（响应中没有 <entry>）。`)
  const body = entryMatch[1]
  const tag = (name) => {
    const m = body.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${name}>`, 'i'))
    return m ? collapse(decodeEntities(m[1])) : ''
  }
  const title = tag('title')
  const idUrl = tag('id')
  if (/^error$/i.test(title) || /arxiv\.org\/api\/errors/i.test(idUrl)) {
    throw new ExternalToolError(`arXiv 查询失败：${title || '未知错误'}（ID ${requestedId}）。`)
  }
  if (!title) throw new ExternalToolError(`arXiv 返回的条目缺少标题（ID ${requestedId}）。`)
  const summary = tag('summary')
  const published = tag('published')
  const date = /^\d{4}-\d{2}-\d{2}/.test(published) ? published.slice(0, 10) : published
  const creators = []
  const authorRe = /<author(?:\s[^>]*)?>([\s\S]*?)<\/author>/gi
  let am
  while ((am = authorRe.exec(body)) !== null) {
    const nm = am[1].match(/<name(?:\s[^>]*)?>([\s\S]*?)<\/name>/i)
    if (!nm) continue
    const name = collapse(decodeEntities(nm[1]))
    if (!name) continue
    const p = splitDisplayName(name)
    if (p) creators.push({ creatorType: 'author', ...p })
  }
  const baseId = String(requestedId).replace(/v\d+$/i, '')
  const item = {
    itemType: 'preprint',
    title,
    creators,
    date,
    publicationTitle: 'arXiv',
    repository: 'arXiv',
    archiveID: `arXiv:${baseId}`,
    url: idUrl || `https://arxiv.org/abs/${requestedId}`,
  }
  if (summary) item.abstractNote = summary
  return item
}

async function arxivToItem(request, id) {
  const url = `${ARXIV_QUERY}?id_list=${encodeURIComponent(id)}`
  const xml = await fetchText(request, url, 'application/atom+xml, application/xml;q=0.9, */*;q=0.8')
  return parseArxivXml(xml, id)
}

/* ------------------------------------------------------------ zotero_import：BibTeX */

const BIB_MONTHS = {
  jan: 'January', feb: 'February', mar: 'March', apr: 'April', may: 'May', jun: 'June',
  jul: 'July', aug: 'August', sep: 'September', oct: 'October', nov: 'November', dec: 'December',
}

const ACCENT_MARKS = {
  "'": '\u0301', '`': '\u0300', '^': '\u0302', '"': '\u0308', '~': '\u0303', '=': '\u0304', '.': '\u0307',
  c: '\u0327', v: '\u030c', u: '\u0306', H: '\u030b', k: '\u0328', r: '\u030a',
}

function bibPlain(raw) {
  let s = String(raw ?? '')
  s = s.replace(/\\~/g, ' ')
  // 保护转义的花括号，避免被当作分组花括号剥掉
  s = s.replace(/\\\{/g, '\uE000').replace(/\\\}/g, '\uE001')
  // 常见 LaTeX 重音：\'e、\'{e}、\"{o}、\c{c} 等；也处理 \"{\i}、\'{\i} 这类无点 i/j
  s = s.replace(/\\['`^"~=.]\s*\{?\\?([ij])\}?/g, (m, letter) => {
    const accent = m[1]
    const mark = ACCENT_MARKS[accent]
    return mark ? (letter + mark).normalize('NFC') : letter
  })
  s = s.replace(/\\['`^"~=.]\s*\{?([A-Za-z])\}?/g, (m, letter) => {
    const accent = m[1]
    const mark = ACCENT_MARKS[accent]
    return mark ? (letter + mark).normalize('NFC') : letter
  })
  s = s.replace(/\\([cvuHkr])\s*\{([A-Za-z])\}/g, (m, accent, letter) => {
    const mark = ACCENT_MARKS[accent]
    return mark ? (letter + mark).normalize('NFC') : letter
  })
  // \TeX{} / \LaTeX{} 等文本符号宏（可带空花括号或转义空格）

  s = s.replace(/\\(TeX|LaTeX|BibTeX)\b(?:\{\}|\\ |\s)?/g, '$1')

  // 简单的 \textit{...} / \emph{...} 等命令保留内容
  s = s.replace(/\\[A-Za-z]+\s*\{([^{}]*)\}/g, '$1')
  s = s.replace(/\\([&%_$#])/g, '$1')
  s = s.replace(/[{}]/g, '')
  s = s.replace(/\uE000/g, '{').replace(/\uE001/g, '}')
  s = s.replace(/~/g, ' ')
  return collapse(s)
}

function bibMacroValue(token) {
  return BIB_MONTHS[token.toLowerCase()] ?? token
}

function skipBibWs(text, i) {
  while (i < text.length && /\s/.test(text[i])) i += 1
  return i
}

/** text[start] 是 "{"；返回内部原文（保留嵌套花括号与转义）及闭合后的位置。 */
function readBibBraced(text, start) {
  let i = start + 1
  let depth = 1
  let out = ''
  while (i < text.length) {
    const ch = text[i]
    if (ch === '\\') {
      out += ch
      if (i + 1 < text.length) { out += text[i + 1]; i += 2 } else i += 1
      continue
    }
    if (ch === '{') { depth += 1; out += ch; i += 1; continue }
    if (ch === '}') {
      depth -= 1
      i += 1
      if (depth === 0) return { value: out, end: i }
      out += ch
      continue
    }
    out += ch
    i += 1
  }
  return { value: out, end: i }
}

/** text[start] 是双引号；引号内部允许嵌套花括号，且 \" 不结束字符串。 */
function readBibQuoted(text, start) {
  let i = start + 1
  let depth = 0
  let out = ''
  while (i < text.length) {
    const ch = text[i]
    if (ch === '\\') {
      out += ch
      if (i + 1 < text.length) { out += text[i + 1]; i += 2 } else i += 1
      continue
    }
    if (ch === '{') depth += 1
    else if (ch === '}') depth = Math.max(0, depth - 1)
    else if (ch === '"' && depth === 0) return { value: out, end: i + 1 }
    out += ch
    i += 1
  }
  return { value: out, end: i }
}

/** 跳过注释/@string/@preamble 的整个分组；start 指向开括号之后。 */
function skipBibGroup(text, start, open, close) {
  let i = start
  let depth = 1
  while (i < text.length) {
    const ch = text[i]
    if (ch === '\\') { i += 2; continue }
    if (ch === open) depth += 1
    else if (ch === close) {
      depth -= 1
      if (depth === 0) return i + 1
    }
    i += 1
  }
  return i
}

function readBibValue(text, start, close) {
  let i = start
  const parts = []
  while (i < text.length) {
    i = skipBibWs(text, i)
    const ch = text[i]
    if (ch === '{') {
      const group = readBibBraced(text, i)
      parts.push(group.value)
      i = group.end
    } else if (ch === '"') {
      const group = readBibQuoted(text, i)
      parts.push(group.value)
      i = group.end
    } else {
      let token = ''
      while (i < text.length && !/[\s,#]/.test(text[i]) && text[i] !== close && text[i] !== '}') { token += text[i]; i += 1 }
      if (!token) break
      parts.push(bibMacroValue(token))
    }
    i = skipBibWs(text, i)
    if (text[i] === '#') { i += 1; continue }
    break
  }
  return { value: parts.join(''), end: i }
}

function parseBibtex(text) {
  const source = String(text ?? '')
  const entries = []
  let i = 0
  while (i < source.length) {
    const at = source.indexOf('@', i)
    if (at < 0) break
    i = at + 1
    let type = ''
    while (i < source.length && /[A-Za-z]/.test(source[i])) { type += source[i]; i += 1 }
    type = type.toLowerCase()
    i = skipBibWs(source, i)
    if (source[i] !== '{' && source[i] !== '(') continue
    const open = source[i]
    const close = open === '{' ? '}' : ')'
    i += 1
    if (type === 'comment' || type === 'preamble' || type === 'string') {
      i = skipBibGroup(source, i, open, close)
      continue
    }
    let key = ''
    while (i < source.length && source[i] !== ',' && source[i] !== close) { key += source[i]; i += 1 }
    key = key.trim()
    if (source[i] === ',') i += 1
    const fields = {}
    let closed = false
    while (i < source.length) {
      i = skipBibWs(source, i)
      if (i >= source.length) break
      if (source[i] === close) { i += 1; closed = true; break }
      if (source[i] === ',') { i += 1; continue }
      let name = ''
      while (i < source.length && /[A-Za-z0-9_\-:./+]/.test(source[i])) { name += source[i]; i += 1 }
      i = skipBibWs(source, i)
      if (!name || source[i] !== '=') {
        // 跳过畸形片段，直到下一个顶层逗号或条目结束
        while (i < source.length && source[i] !== ',' && source[i] !== close) {
          if (source[i] === '{') i = readBibBraced(source, i).end
          else if (source[i] === '"') i = readBibQuoted(source, i).end
          else i += 1
        }
        if (source[i] === ',') { i += 1; continue }
        if (source[i] === close) { i += 1; closed = true; break }
        continue
      }
      i += 1
      const val = readBibValue(source, i, close)
      i = val.end
      fields[name.toLowerCase()] = val.value
      i = skipBibWs(source, i)
      if (source[i] === ',') { i += 1; continue }
      if (source[i] === close) { i += 1; closed = true; break }
      if (i < source.length) i += 1
    }
    if (type && closed) entries.push({ type, key, fields })
  }
  return entries
}

/** 只在顶层按 " and " 拆分作者，花括号里的 "and" 不拆。 */
function splitBibAuthors(raw) {
  const text = String(raw ?? '')
  const parts = []
  let depth = 0
  let current = ''
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (ch === '\\' && i + 1 < text.length) { current += ch + text[i + 1]; i += 2; continue }
    if (ch === '{') depth += 1
    else if (ch === '}') depth = Math.max(0, depth - 1)
    if (depth === 0 && /\s/.test(ch)) {
      const m = text.slice(i).match(/^\s+and\s+/i)
      if (m) { parts.push(current); current = ''; i += m[0].length; continue }
    }
    current += ch
    i += 1
  }
  parts.push(current)
  return parts.map((p) => p.trim()).filter(Boolean)
}

/** 整个作者是否被一对花括号包裹（机构作者）。 */
function isWrappedBibGroup(raw) {
  const s = raw.trim()
  if (!s.startsWith('{') || !s.endsWith('}')) return false
  let depth = 0
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i]
    if (ch === '\\') { i += 1; continue }
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0 && i < s.length - 1) return false
    }
  }
  return depth === 0
}

function bibCreators(raw) {
  const creators = []
  for (const part of splitBibAuthors(raw)) {
    if (/^others$/i.test(part)) continue
    if (isWrappedBibGroup(part)) {
      const name = bibPlain(part)
      if (name) creators.push({ creatorType: 'author', name })
      continue
    }
    const name = bibPlain(part)
    if (!name) continue
    const p = parseNameText(name)
    if (p) creators.push({ creatorType: 'author', ...p })
  }
  return creators
}

const BIBTEX_ITEM_TYPE = {
  article: 'journalArticle',
  book: 'book',
  booklet: 'book',
  inbook: 'bookSection',
  incollection: 'bookSection',
  inproceedings: 'conferencePaper',
  conference: 'conferencePaper',
  phdthesis: 'thesis',
  mastersthesis: 'thesis',
  thesis: 'thesis',
  techreport: 'report',
  report: 'report',
  unpublished: 'manuscript',
  manual: 'book',
  online: 'webpage',
  electronic: 'webpage',
  www: 'webpage',
  patent: 'patent',
  dataset: 'dataset',
  misc: 'journalArticle',
}

function bibtexToItem(entry) {
  const f = entry.fields
  let itemType = BIBTEX_ITEM_TYPE[entry.type] ?? 'journalArticle'
  if (entry.type === 'misc' && (f.eprint || /^arxiv$/i.test(collapse(f.archiveprefix ?? '')))) itemType = 'preprint'
  const title = bibPlain(f.title ?? f.titleaddon ?? '')
  const item = {
    itemType,
    title,
    creators: f.author ? bibCreators(f.author) : [],
    date: bibPlain(f.date ?? f.year ?? ''),
  }
  const container = bibPlain(f.journal ?? f.journaltitle ?? f.booktitle ?? '')
  const doi = bareDoi(bibPlain(f.doi ?? ''))
  const url = bibPlain(f.url ?? '') || (doi ? `https://doi.org/${doi}` : '')
  applyContainerFields(item, itemType, {
    container,
    volume: bibPlain(f.volume ?? ''),
    issue: bibPlain(f.number ?? f.issue ?? ''),
    pages: bibPlain(f.pages ?? ''),
    publisher: bibPlain(f.publisher ?? f.organization ?? ''),
    place: bibPlain(f.address ?? ''),
    isbn: bibPlain(f.isbn ?? ''),
    issn: bibPlain(f.issn ?? ''),
    edition: bibPlain(f.edition ?? ''),
    genre: bibPlain(f.type ?? ''),
    number: bibPlain(f.number ?? ''),
  })
  if (itemType === 'thesis' && !item.university) putIf(item, 'university', bibPlain(f.school ?? ''))
  if (itemType === 'report' && !item.institution) putIf(item, 'institution', bibPlain(f.institution ?? f.school ?? ''))
  if (itemType === 'preprint') {
    putIf(item, 'archiveID', bibPlain(f.eprint ?? '') || item.archiveID)
    putIf(item, 'repository', bibPlain(f.archiveprefix ?? '') || item.repository || 'arXiv')
  }
  addCommonFields(item, { doi, url, abstractNote: bibPlain(f.abstract ?? '') })
  return item
}

/* ------------------------------------------------------------ zotero_import：RIS */

const RIS_ITEM_TYPE = {
  JOUR: 'journalArticle', EJOUR: 'journalArticle', GEN: 'journalArticle',
  BOOK: 'book', EBOOK: 'book', CHAP: 'bookSection', ECHAP: 'bookSection',
  CONF: 'conferencePaper', CPAPER: 'conferencePaper', THES: 'thesis', RPRT: 'report',
  ELEC: 'webpage', WEB: 'webpage', COMP: 'computerProgram', DATA: 'dataset', DBASE: 'dataset',
  MGZN: 'magazineArticle', NEWS: 'newspaperArticle', UNPB: 'manuscript', MANSCPT: 'manuscript',
  PAT: 'patent', STD: 'standard', BLOG: 'blogPost', CASE: 'case', HEAR: 'hearing',
  MAP: 'map', MUSIC: 'audioRecording', VIDEO: 'videoRecording', ART: 'artwork',
}

function parseRis(text) {
  const lines = String(text ?? '').replace(/^\uFEFF/, '').split(/\r?\n/)
  const records = []
  let current = null
  let lastTag = null
  const flush = () => {
    if (current) records.push(current)
    current = null
    lastTag = null
  }
  for (const rawLine of lines) {
    if (!rawLine.trim()) continue
    const m = rawLine.match(/^([A-Z][A-Z0-9])\s{1,2}-\s?(.*)$/)
    if (!m) {
      if (current && lastTag) {
        const vals = current.tags[lastTag]
        if (vals && vals.length) vals[vals.length - 1] = collapse(`${vals[vals.length - 1]} ${rawLine.trim()}`)
      }
      continue
    }
    const tag = m[1]
    const val = m[2].trim()
    if (tag === 'TY') { flush(); current = { type: val, tags: {} }; continue }
    if (tag === 'ER') { flush(); continue }
    if (!current) continue
    if (!current.tags[tag]) current.tags[tag] = []
    current.tags[tag].push(val)
    lastTag = tag
  }
  flush()
  return records
}

function normalizeRisDate(value) {
  const s = collapse(value)
  const m = s.match(/^(\d{4})[/-](\d{1,2})(?:[/-](\d{1,2}))?/)
  if (!m) return s
  let out = `${m[1]}-${String(Number(m[2])).padStart(2, '0')}`
  if (m[3]) out += `-${String(Number(m[3])).padStart(2, '0')}`
  return out
}

function risToItem(record) {
  const tags = record.tags
  const first = (tag) => (Array.isArray(tags[tag]) && tags[tag].length ? tags[tag][0] : '')
  const all = (tag) => (Array.isArray(tags[tag]) ? tags[tag] : [])
  const code = String(record.type ?? '').trim().toUpperCase().split(/\s+/)[0]
  const itemType = RIS_ITEM_TYPE[code] ?? 'journalArticle'
  const title = collapse(first('TI') || first('T1') || first('CT'))
  const creators = []
  const rawAuthors = all('AU').length > 0 ? all('AU') : all('A1')
  for (const raw of rawAuthors) {
    const p = parseNameText(raw)
    if (p) creators.push({ creatorType: 'author', ...p })
  }
  const item = {
    itemType,
    title,
    creators,
    date: normalizeRisDate(first('PY') || first('Y1') || first('DA')),
  }
  const doi = bareDoi(first('DO'))
  const url = first('UR') || first('L2') || (doi ? `https://doi.org/${doi}` : '')
  const startPage = first('SP')
  const endPage = first('EP')
  let pages = startPage
  if (startPage && endPage && !startPage.includes('-') && endPage !== startPage) pages = `${startPage}-${endPage}`
  else if (!startPage) pages = endPage
  const issn = itemType === 'book' || itemType === 'bookSection' ? '' : first('SN')
  const isbn = itemType === 'book' || itemType === 'bookSection' ? first('SN') : ''
  applyContainerFields(item, itemType, {
    container: first('JO') || first('JF') || first('T2') || first('JA') || first('J2'),
    volume: first('VL'),
    issue: first('IS'),
    pages,
    publisher: first('PB'),
    place: first('CY'),
    isbn,
    issn,
    edition: first('ET'),
    genre: first('M3'),
    number: first('NV') && itemType === 'report' ? first('NV') : '',
  })
  if (itemType === 'thesis' && !item.university) putIf(item, 'university', first('PB'))
  addCommonFields(item, { doi, url, abstractNote: collapse(first('AB') || first('N2')) })
  return item
}

/* ------------------------------------------------------------ zotero_import：CSL-JSON */

const CSL_ITEM_TYPE = {
  'article-journal': 'journalArticle',
  'article-magazine': 'magazineArticle',
  'article-newspaper': 'newspaperArticle',
  'article': 'journalArticle',
  'book': 'book',
  'chapter': 'bookSection',
  'paper-conference': 'conferencePaper',
  'thesis': 'thesis',
  'report': 'report',
  'webpage': 'webpage',
  'dataset': 'dataset',
  'software': 'computerProgram',
  'manuscript': 'manuscript',
  'patent': 'patent',
  'standard': 'standard',
  'speech': 'presentation',
  'entry-encyclopedia': 'encyclopediaArticle',
  'entry-dictionary': 'dictionaryEntry',
  'post-weblog': 'blogPost',
  'post': 'forumPost',
  'preprint': 'preprint',
  'document': 'document',
  'pamphlet': 'document',
  'graphic': 'artwork',
  'motion_picture': 'film',
}

function cslDate(entry) {
  const parts = entry?.issued?.['date-parts']?.[0]
  const formatted = formatDateParts(parts)
  if (formatted) return formatted
  if (typeof entry?.issued?.literal === 'string' && entry.issued.literal.trim()) return collapse(entry.issued.literal)
  if (entry?.issued !== undefined && entry?.issued !== null && !entry?.issued?.['date-parts']) {
    const y = Number(entry.issued)
    if (Number.isFinite(y) && y > 0) return String(Math.trunc(y))
  }
  return ''
}

function cslToItem(entry) {
  const rawType = collapse(entry.type ?? '').toLowerCase()
  const itemType = CSL_ITEM_TYPE[rawType] ?? 'journalArticle'
  const creators = []
  for (const a of Array.isArray(entry.author) ? entry.author : []) {
    if (!a || typeof a !== 'object') continue
    const given = collapse(a.given ?? '')
    const family = collapse(a.family ?? '')
    if (given || family) {
      creators.push({ creatorType: 'author', firstName: given, lastName: family })
      continue
    }
    const literal = collapse(a.literal ?? a.name ?? '')
    if (literal) creators.push({ creatorType: 'author', name: literal })
  }
  const item = {
    itemType,
    title: firstString(entry.title),
    creators,
    date: cslDate(entry),
  }
  const container = firstString(entry['container-title'])
  const doi = bareDoi(entry.DOI ?? entry.doi ?? '')
  const url = firstString(entry.URL ?? entry.url ?? '') || (doi ? `https://doi.org/${doi}` : '')
  const publisher = firstString(entry.publisher)
  const place = firstString(entry['publisher-place'])
  const isbn = firstString(entry.ISBN)
  const issn = firstString(entry.ISSN)
  applyContainerFields(item, itemType, {
    container,
    volume: firstString(entry.volume),
    issue: firstString(entry.issue),
    pages: firstString(entry.page),
    publisher,
    place,
    isbn,
    issn,
    edition: firstString(entry.edition),
    genre: firstString(entry.genre),
    number: firstString(entry.number),
  })
  if (itemType === 'report' && !item.institution) putIf(item, 'institution', publisher)
  if (itemType === 'thesis' && !item.university) putIf(item, 'university', publisher)
  if (itemType === 'webpage' && container) putIf(item, 'websiteTitle', container)
  addCommonFields(item, { doi, url, abstractNote: cleanMarkup(entry.abstract) })
  return item
}

function parseCslJson(text) {
  let data
  try {
    data = JSON.parse(String(text ?? '').replace(/^\uFEFF/, ''))
  } catch {
    throw new ExternalToolError('CSL-JSON 解析失败：文本不是合法的 JSON。')
  }
  let entries
  if (Array.isArray(data)) entries = data
  else if (data && typeof data === 'object' && Array.isArray(data.items)) entries = data.items
  else throw new ExternalToolError('CSL-JSON 必须是条目数组，或形如 { "items": [...] } 的对象。')
  if (entries.length === 0) throw new ExternalToolError('CSL-JSON 中没有条目。')
  return entries.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new ExternalToolError(`CSL-JSON 第 ${index + 1} 个条目不是对象。`)
    }
    return cslToItem(entry)
  })
}

/* ------------------------------------------------------------ zotero_import：入口与动作 */

function importByFile(args) {
  const text = typeof args.text === 'string' ? args.text : ''
  if (!text.trim()) throw new ExternalToolError('by_file 需要提供 text（BibTeX / RIS / CSL-JSON 文本）。')
  const format = args.format ?? 'auto'
  if (!FILE_FORMATS.includes(format)) {
    throw new ExternalToolError(`参数 format 无效：“${String(format)}”；可选值为 auto、bibtex、ris、csljson。`)
  }
  let detected = format
  const trimmed = text.replace(/^\uFEFF/, '').trim()
  if (format === 'auto') {
    detected = ''
    if (/^[\[{]/.test(trimmed)) {
      try { JSON.parse(trimmed); detected = 'csljson' } catch { /* 交给后续格式探测 */ }
    }
    if (!detected && /^TY\s{1,2}-/m.test(trimmed)) detected = 'ris'
    if (!detected && /^@\s*[A-Za-z]+\s*[{(]/m.test(trimmed)) detected = 'bibtex'
    if (!detected) {
      throw new ExternalToolError('无法自动识别文本格式；请将 format 指定为 bibtex、ris 或 csljson，并确认文本符合对应格式。')
    }
  }
  if (detected === 'bibtex') {
    const entries = parseBibtex(text)
    if (entries.length === 0) throw new ExternalToolError('BibTeX 解析失败：未找到有效的 @类型{key, ...} 条目。')
    return { ok: true, source: 'bibtex', items: entries.map(bibtexToItem) }
  }
  if (detected === 'ris') {
    const records = parseRis(text)
    if (records.length === 0) throw new ExternalToolError('RIS 解析失败：未找到 TY  - ... ER  - 记录。')
    return { ok: true, source: 'ris', items: records.map(risToItem) }
  }
  return { ok: true, source: 'csljson', items: parseCslJson(text) }
}

async function importByIdentifier(identifier, request) {
  const raw = typeof identifier === 'string' ? identifier.trim() : ''
  if (!raw) throw new ExternalToolError('by_identifier 需要提供 identifier（DOI 或 arXiv ID，如 10.1234/example 或 2401.12345）。')
  const classified = classifyIdentifier(raw)
  if (classified.kind === 'pmid') throw new ExternalToolError('暂不支持按 PMID 解析元数据（当前仅支持 DOI 与 arXiv ID）。')
  if (classified.kind === 'isbn') throw new ExternalToolError('暂不支持按 ISBN 解析元数据（当前仅支持 DOI 与 arXiv ID）。')
  if (classified.kind === 'unknown') {
    throw new ExternalToolError(`无法识别的标识符“${shortText(raw, 80)}”：当前仅支持 DOI（如 10.1234/example）与 arXiv ID（如 2401.12345）。`)
  }
  if (classified.kind === 'arxiv') {
    const item = await arxivToItem(request, classified.value)
    return { ok: true, source: 'arxiv', item }
  }

  const doi = classified.value
  let crError
  try {
    const message = await fetchCrossrefWork(request, doi)
    return { ok: true, source: 'crossref', item: crossrefToItem(message) }
  } catch (err) {
    crError = err
    if (err?.status !== 404) throw err
  }
  try {
    const work = await fetchOpenAlexWork(request, doi)
    return { ok: true, source: 'openalex', item: openAlexToItem(work) }
  } catch (oaError) {
    const status = oaError?.status ?? crError?.status
    throw new ExternalToolError(`无法解析 DOI ${doi}：Crossref：${briefReason(crError)}；OpenAlex 回退：${briefReason(oaError)}`, status)
  }
}

async function runImport(args, request) {
  const a = args && typeof args === 'object' ? args : {}
  if (a.save_to_library !== undefined && a.save_to_library !== false) {
    throw new ExternalToolError('本工具只解析元数据，不写入 Zotero 库（保存需要云端写权限，当前版本不提供）')
  }
  if (a.attach_url || a.find_oa === true) {
    throw new ExternalToolError('本工具不上传附件到 Zotero 云存储，不支持 attach_url / find_oa；只解析条目元数据。')
  }
  const action = a.action ?? 'by_identifier'
  if (action === 'by_url') {
    throw new ExternalToolError('zotero_import 暂不支持 action="by_url"：当前版本不抓取网页元数据，请改用 by_identifier 或 by_file。')
  }
  if (action === 'by_pdf') {
    throw new ExternalToolError('zotero_import 暂不支持 action="by_pdf"：当前版本不从 PDF 提取元数据，请改用 by_identifier 或 by_file。')
  }
  if (action === 'by_identifier') return importByIdentifier(a.identifier, request)
  if (action === 'by_file') return importByFile(a)
  throw new ExternalToolError(`不支持的 action：“${String(action)}”。可选值为 by_identifier、by_file；by_url、by_pdf 尚未实现。`)
}

/* ------------------------------------------------------------ 渲染（人读文本） */

function renderScholar(_args, value) {
  const v = value && typeof value === 'object' ? value : {}
  const lines = []
  if (v.action === 'lookup') {
    const w = v.work && typeof v.work === 'object' ? v.work : {}
    lines.push(`学术图谱（来源：${v.source === 'crossref' ? 'Crossref 回退' : 'OpenAlex'}）`)
    lines.push(`标题：${w.title || '(无标题)'}`)
    lines.push(`作者：${Array.isArray(w.authors) && w.authors.length ? w.authors.join('、') : '(未知)'}`)
    lines.push(`期刊/来源：${w.journal || '(未知)'}`)
    lines.push(`年份：${w.publicationYear ?? '未知'}；被引次数：${w.citedByCount ?? '未知'}；类型：${w.type || '未知'}`)
    lines.push(`DOI：${w.doi || '(无)'}`)
    const oa = w.openAccess
    const oaText = !oa || typeof oa !== 'object'
      ? '未知'
      : oa.isOa ? `是${oa.oaUrl ? `（${oa.oaUrl}）` : ''}` : '否'
    lines.push(`开放获取：${oaText}`)
    return textOut(lines.join('\n'))
  }
  if (v.action === 'notices') {
    const notices = Array.isArray(v.notices) ? v.notices : []
    const isNoticeFor = Array.isArray(v.isNoticeFor) ? v.isNoticeFor : []
    const fmt = (n) => { let line = `- [${n.source}] ${n.type}`; if (n.doi) line += ` DOI：${n.doi}`; if (n.date) line += `（${n.date}）`; if (n.note) line += `：${n.note}`; return line }
    lines.push(notices.length > 0 ? `本文收到的更新/撤稿通知（${notices.length} 条）：` : '未发现本文收到的更新/撤稿通知。')
    for (const n of notices) lines.push(fmt(n))
    if (isNoticeFor.length > 0) {
      lines.push(`本文本身是更新通知（${isNoticeFor.length} 条 update-to）：`)
      for (const n of isNoticeFor) lines.push(fmt(n))
    }
    if (v.openalex?.reached && v.openalex.isRetracted === true) lines.push(`OpenAlex is_retracted=true${v.openalex.workType ? `（work type: ${v.openalex.workType}）` : ''}；需结合通知类型阅读，不是本工具裁决。`)
    else if (v.openalex?.reached && v.openalex.isRetracted === false) lines.push('OpenAlex is_retracted=false。')
    if (v.sources?.length) lines.push(`来源：${v.sources.map((x) => `${x.name} ${x.reached ? '已返回' : '查询失败'}`).join('；')}`)
    if (v.note) lines.push(`说明：${v.note}`)
    return textOut(lines.join('\n'))
  }
  const labels = { references: '参考文献', citations: '被引文献', related: '相关文献' }
  const works = Array.isArray(v.works) ? v.works : []
  const totalText = Number.isFinite(v.total) ? `，共 ${v.total} 条` : ''
  lines.push(`${labels[v.action] ?? '文献列表'}（显示 ${works.length} 条${totalText}；来源：OpenAlex）`)
  if (works.length === 0) lines.push('（无）')
  for (const w of works) {
    const meta = []
    if (w.year !== null && w.year !== undefined) meta.push(String(w.year))
    if (w.citedByCount !== null && w.citedByCount !== undefined) meta.push(`被引 ${w.citedByCount}`)
    if (w.doi) meta.push(`DOI：${w.doi}`)
    if (w.openalexId) meta.push(w.openalexId)
    lines.push(`- ${w.title || '(仅 OpenAlex ID，未取回标题)'}${meta.length ? `（${meta.join('；')}）` : ''}`)
  }
  if (v.note) lines.push(`说明：${v.note}`)
  return textOut(lines.join('\n'))
}

function creatorLabel(creator) {
  if (!creator || typeof creator !== 'object') return ''
  if (creator.name) return String(creator.name)
  return [creator.firstName, creator.lastName].filter(Boolean).join(' ')
}

function renderZoteroItem(item, index) {
  const lines = []
  const prefix = index === undefined ? '' : `${index + 1}. `
  lines.push(`${prefix}${item.title || '(无标题)'} [${item.itemType || '未知类型'}]`)
  const creators = Array.isArray(item.creators) ? item.creators.map(creatorLabel).filter(Boolean) : []
  if (creators.length) lines.push(`   作者：${creators.join('；')}`)
  const bits = []
  if (item.date) bits.push(`日期：${item.date}`)
  const container = item.publicationTitle || item.bookTitle || item.proceedingsTitle || item.repository || item.websiteTitle || item.university || item.institution || ''
  if (container) bits.push(`来源：${container}`)
  if (item.volume) bits.push(`卷：${item.volume}`)
  if (item.issue) bits.push(`期：${item.issue}`)
  if (item.pages) bits.push(`页：${item.pages}`)
  if (bits.length) lines.push(`   ${bits.join('；')}`)
  if (item.DOI) lines.push(`   DOI：${item.DOI}`)
  if (item.url) lines.push(`   URL：${item.url}`)
  if (item.abstractNote) {
    const abs = String(item.abstractNote)
    lines.push(`   摘要：${abs.length > 240 ? `${abs.slice(0, 240)}…` : abs}`)
  }
  return lines
}

function renderImport(_args, value) {
  const v = value && typeof value === 'object' ? value : {}
  const sourceLabels = { crossref: 'Crossref', openalex: 'OpenAlex', arxiv: 'arXiv', bibtex: 'BibTeX', ris: 'RIS', csljson: 'CSL-JSON' }
  const source = sourceLabels[v.source] ?? v.source ?? '未知'
  const lines = []
  if (Array.isArray(v.items)) {
    lines.push(`已解析 ${v.items.length} 条元数据（来源：${source}）。仅解析，未写入 Zotero 库。`)
    v.items.forEach((item, idx) => { lines.push(...renderZoteroItem(item && typeof item === 'object' ? item : {}, idx)) })
  } else {
    lines.push(`已解析条目元数据（来源：${source}）。仅解析，未写入 Zotero 库。`)
    lines.push(...renderZoteroItem(v.item && typeof v.item === 'object' ? v.item : {}, undefined))
  }
  return textOut(lines.join('\n'))
}

/* ------------------------------------------------------------ 对外导出 */

function wrapToolError(toolName, err) {
  const message = err instanceof ExternalToolError
    ? `${toolName} 执行失败：${err.message}`
    : `${toolName} 执行失败：${briefReason(err)}`
  const wrapped = new Error(message)
  if (err && typeof err === 'object' && err.status !== undefined) wrapped.status = err.status
  return wrapped
}

/**
 * 创建外部学术服务工具定义。
 * @param {{ settings?: object, cacheDir?: string, fetchImpl?: typeof fetch }} [deps]
 * @returns {object[]} defineTool 定义数组：[zotero_scholar, zotero_import]
 */
export function createExternalTools(deps = {}) {
  const fetchImpl = deps?.fetchImpl ?? globalThis.fetch
  const request = createRequester(fetchImpl)

  const scholar = defineTool({
    name: 'zotero_scholar',
    host: 'independent',
    description: '查询论文的开放学术图谱（OpenAlex，失败时回退 Crossref），不读取或写入用户的 Zotero 库。支持元数据 lookup、参考文献 references、被引文献 citations、相关文献 related 与撤稿/更新通知 notices。',
    parameters: {
      type: 'object',
      properties: {
        doi: { type: 'string', description: '论文 DOI，必填；允许带 https://doi.org/ 或 doi: 前缀，会自动归一化。' },
        action: {
          type: 'string',
          enum: SCHOLAR_ACTIONS,
          default: 'lookup',
          description: '查询动作：lookup 元数据（默认）、references 参考文献、citations 被引文献、related 相关文献、notices 撤稿/更新通知。',
        },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 20, description: '列表类动作返回的文献条数上限（1–100，默认 20）。' },
      },
      required: ['doi'],
    },
    output: {
      schema: { type: 'object', properties: {} },
      render: renderScholar,
    },
    async execute(args) {
      try {
        return toPlain(await runScholar(args, request))
      } catch (err) {
        throw wrapToolError('zotero_scholar', err)
      }
    },
  })

  const importer = defineTool({
    name: 'zotero_import',
    host: 'independent',
    description: '把外部信息解析为 Zotero 条目元数据（只解析，不保存进库、不上传附件到 Zotero 云存储）：支持 DOI/arXiv 的 by_identifier 与 BibTeX/RIS/CSL-JSON 文本的 by_file；by_url、by_pdf 暂不支持。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['by_identifier', 'by_file'],
          default: 'by_identifier',
          description: '解析方式：by_identifier 按 DOI/arXiv ID（默认）、by_file 解析 BibTeX/RIS/CSL-JSON 文本；by_url、by_pdf 尚未实现，直接传会返回错误。',
        },
        identifier: { type: 'string', description: 'by_identifier 时必填：DOI（如 10.1234/example）或 arXiv ID（如 2401.12345、arXiv:2401.12345）。ISBN/PMID 暂不支持。' },
        text: { type: 'string', description: 'by_file 时必填：BibTeX、RIS 或 CSL-JSON 文本。' },
        format: {
          type: 'string',
          enum: FILE_FORMATS,
          default: 'auto',
          description: 'by_file 的文本格式：auto（默认，自动识别）、bibtex、ris 或 csljson。',
        },
        save_to_library: { type: 'boolean', default: false, description: '必须为 false 或省略；当前版本只解析元数据，不支持保存到 Zotero 库。' },
        attach_url: { type: 'string', description: '不支持：当前版本不上传附件到 Zotero 云存储。' },
        find_oa: { type: 'boolean', default: false, description: '不支持：当前版本不查找或上传开放获取 PDF 到 Zotero 云存储。' },
      },
    },
    output: {
      schema: { type: 'object', properties: {} },
      render: renderImport,
    },
    async execute(args) {
      try {
        return toPlain(await runImport(args, request))
      } catch (err) {
        throw wrapToolError('zotero_import', err)
      }
    },
  })

  return [scholar, importer]
}
