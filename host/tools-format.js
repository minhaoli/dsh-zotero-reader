/**
 * 导出 / 引用格式 / 证据表工具（迁移自 Zotero MCP 的 export、bibliography、format_bibliography、styles、evidence_table）。
 *
 * 不引入新依赖：BibTeX/RIS/CSL-JSON/CSV 都是纯字符串生成；引用格式是简化但格式正确的渲染。
 * zotero_word_document（.docx 活字段）未实现，不导出。
 */
import fsp from 'node:fs/promises'
import path from 'node:path'
import { defineTool } from './define-tool.js'
import { searchItems, getItem } from './zotero-read.js'

const textOut = (text) => [{ type: 'text', text }]

/* ------------------------------------------------------------ 样式别名 */

export const STYLE_ALIASES = {
  apa: 'apa', 'apa 7th': 'apa', 'apa7': 'apa', 'apa-7': 'apa',
  ieee: 'ieee',
  vancouver: 'vancouver',
  mla: 'modern-language-association', 'modern-language-association': 'modern-language-association',
  chicago: 'chicago-author-date', 'chicago-author-date': 'chicago-author-date', 'chicago-author-date-17': 'chicago-author-date',
  nature: 'nature',
  science: 'science',
  cell: 'cell',
  harvard: 'harvard-cite-them-right', 'harvard-cite-them-right': 'harvard-cite-them-right',
  'gb-t-7714': 'china-national-standard-gb-t-7714-2015-numeric', 'gb-t-7714-2015': 'china-national-standard-gb-t-7714-2015-numeric',
  'china-national-standard-gb-t-7714-2015-numeric': 'china-national-standard-gb-t-7714-2015-numeric',
  'nature-neuroscience': 'nature',
}
const SUPPORTED = new Set(['apa', 'ieee', 'vancouver', 'modern-language-association', 'chicago-author-date', 'nature', 'science', 'cell', 'harvard-cite-them-right', 'china-national-standard-gb-t-7714-2015-numeric'])

export function resolveStyle(name) {
  const raw = String(name ?? '').trim().toLowerCase()
  const id = Object.hasOwn(STYLE_ALIASES, raw) ? STYLE_ALIASES[raw] : raw
  return { name: String(name ?? ''), styleId: id, supported: SUPPORTED.has(id) }
}

export function listStyles() {
  return [...new Set(Object.keys(STYLE_ALIASES))].sort().map((alias) => ({ alias, styleId: STYLE_ALIASES[alias], supported: SUPPORTED.has(STYLE_ALIASES[alias]) }))
}

/* ------------------------------------------------------------ 条目 → CSL-JSON */

function yearOf(item) {
  const m = String(item?.year ?? item?.date ?? '').match(/\d{4}/)
  return m ? m[0] : ''
}

/** 把 getItem 结果（fields/creators）转成 CSL-JSON 条目。 */
export function itemToCsl(item) {
  const f = item.fields ?? {}
  const typeMap = { journalArticle: 'article-journal', book: 'book', bookSection: 'chapter', conferencePaper: 'paper-conference', thesis: 'thesis', report: 'report', preprint: 'article', webpage: 'webpage', dataset: 'dataset', computerProgram: 'software' }
  const mapName = (c) => {
    if (c.lastName !== undefined) return { family: c.lastName || '', given: c.firstName || '' }
    const parts = String(c.name ?? '').trim().split(/\s+/)
    if (parts.length <= 1) return { literal: parts[0] ?? '' }
    return { family: parts[parts.length - 1], given: parts.slice(0, -1).join(' ') }
  }
  const creators = item.creators ?? []
  const authors = creators.filter((c) => c.creatorType === 'author').map(mapName)
  const editors = creators.filter((c) => c.creatorType === 'editor').map(mapName)
  const year = yearOf({ date: f.date })
  const csl = {
    id: item.key,
    type: typeMap[item.itemType] ?? 'document',
    title: f.title ?? '',
    author: authors,
    ...(editors.length ? { editor: editors } : {}),
    ...(year ? { issued: { 'date-parts': [[Number(year)]] } } : {}),
    ...(f.publicationTitle ? { 'container-title': f.publicationTitle } : {}),
    ...(f.bookTitle ? { 'container-title': f.bookTitle } : {}),
    ...(f.DOI ? { DOI: f.DOI } : {}),
    ...(f.URL || f.url ? { URL: f.URL || f.url } : {}),
    ...(f.volume ? { volume: f.volume } : {}),
    ...(f.issue ? { issue: f.issue } : {}),
    ...(f.pages ? { page: f.pages } : {}),
    ...(f.publisher ? { publisher: f.publisher } : {}),
    ...(f.ISSN ? { ISSN: f.ISSN } : {}),
    ...(f.ISBN ? { ISBN: f.ISBN } : {}),
  }
  return csl
}

/* ------------------------------------------------------------ 导出格式 */

const TYPE_TO_BIBTEX = { 'article-journal': 'article', article: 'article', book: 'book', chapter: 'incollection', 'paper-conference': 'inproceedings', thesis: 'phdthesis', report: 'techreport', webpage: 'misc', dataset: 'misc', software: 'misc', document: 'misc' }
const TYPE_TO_RIS = { 'article-journal': 'JOUR', article: 'JOUR', book: 'BOOK', chapter: 'CHAP', 'paper-conference': 'CONF', thesis: 'THES', report: 'RPRT', webpage: 'ELEC', dataset: 'DATA', software: 'COMP', document: 'GEN' }

function bibEscape(s) { return String(s ?? '').replace(/[\\{}]/g, '\\$&') }
function namesBibtex(names) {
  return (names ?? []).map((a) => {
    if (a.literal) return `{${bibEscape(a.literal)}}`
    return a.family ? `${bibEscape(a.family)}, ${bibEscape(a.given ?? '')}`.replace(/, $/, '') : bibEscape(a.given ?? '')
  }).join(' and ')
}

export function toBibTeX(cslItems, { biblatex = false } = {}) {
  return cslItems.map((c) => {
    const type = TYPE_TO_BIBTEX[c.type] ?? 'misc'
    const key = String(c.id ?? 'item').replace(/[^A-Za-z0-9_-]/g, '_')
    const lines = [`  title = {${bibEscape(c.title ?? '')}}`]
    const authors = namesBibtex(c.author)
    const editors = namesBibtex(c.editor)
    if (authors) lines.push(`  author = {${authors}}`)
    if (editors) lines.push(`  editor = {${editors}}`)
    if (c['container-title']) lines.push(`  ${biblatex ? 'journaltitle' : 'journal'} = {${bibEscape(c['container-title'])}}`)
    if (c.volume) lines.push(`  volume = {${bibEscape(c.volume)}}`)
    if (c.issue) lines.push(`  number = {${bibEscape(c.issue)}}`)
    if (c.page) lines.push(`  pages = {${bibEscape(c.page)}}`)
    const year = c.issued?.['date-parts']?.[0]?.[0]
    if (year) lines.push(`  year = {${year}}`)
    if (c.publisher) lines.push(`  publisher = {${bibEscape(c.publisher)}}`)
    if (c.DOI) lines.push(`  doi = {${bibEscape(c.DOI)}}`)
    if (c.URL) lines.push(`  url = {${bibEscape(c.URL)}}`)
    return `@${type}{${key},\n${lines.join(',\n')}\n}`
  }).join('\n\n') + (cslItems.length ? '\n' : '')
}

export function toRIS(cslItems) {
  return cslItems.map((c) => {
    const lines = [`TY  - ${TYPE_TO_RIS[c.type] ?? 'GEN'}`]
    for (const a of c.author ?? []) lines.push(`AU  - ${a.literal ?? `${a.family ?? ''}, ${a.given ?? ''}`.replace(/, $/, '')}`)
    for (const a of c.editor ?? []) lines.push(`A2  - ${a.literal ?? `${a.family ?? ''}, ${a.given ?? ''}`.replace(/, $/, '')}`)
    if (c.title) lines.push(`TI  - ${c.title}`)
    if (c['container-title']) lines.push(`JO  - ${c['container-title']}`)
    const y = c.issued?.['date-parts']?.[0]?.[0]
    if (y) lines.push(`PY  - ${y}`)
    if (c.volume) lines.push(`VL  - ${c.volume}`)
    if (c.issue) lines.push(`IS  - ${c.issue}`)
    if (c.page) lines.push(`SP  - ${c.page}`)
    if (c.DOI) lines.push(`DO  - ${c.DOI}`)
    if (c.URL) lines.push(`UR  - ${c.URL}`)
    lines.push('ER  - ')
    return lines.join('\n')
  }).join('\n\n')
}

export function toCSV(cslItems) {
  const esc = (v) => { const s = String(v ?? ''); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s }
  const header = ['key', 'itemType', 'title', 'authors', 'year', 'publication', 'doi', 'tags', 'collections']
  const rows = cslItems.map((c) => {
    const authors = (c.author ?? []).map((a) => a.literal ?? `${a.family ?? ''}${a.given ? ', ' + a.given : ''}`).join('; ')
    return [c.id ?? '', c.type ?? '', c.title ?? '', authors, c.issued?.['date-parts']?.[0]?.[0] ?? '', c['container-title'] ?? '', c.DOI ?? '', c.tags ?? '', c.collections ?? ''].map(esc).join(',')
  })
  return [header.join(','), ...rows].join('\r\n')
}

/* ------------------------------------------------------------ 引用渲染 */
/* ------------------------------------------------------------ 引用渲染 */

const LOCALE_ETAL = (locale) => (String(locale ?? '').toLowerCase().startsWith('zh') ? '等' : 'et al.')
const clean = (value) => String(value ?? '').trim()
const ENDS_PUNCT = /[.?!。？！…]["'”’)\]]*$/
const END_QUOTED_COMMA = /,"$/
const terminalText = (text) => { const s = clean(text); return ENDS_PUNCT.test(s) ? s : s + '.' }
const yearText = (y) => { const s = String(y); return /[.?!]$/.test(s) ? s : `${s}.` }
const yearGroup = (y) => { const s = String(y); return s === 'n.d.' ? `(${s})` : `(${s.replace(/[.?!]$/, '')}).` }
const plain = (text) => ({ text: String(text ?? ''), italic: false })
const italic = (text) => ({ text: String(text ?? ''), italic: true })

function initials(given) {
  return String(given ?? '').split(/[\s.]+/).filter(Boolean).map((p) => p[0].toUpperCase() + '.').join(' ')
}
function apaAuthors(authors, locale) {
  const list = authors ?? []
  const fmt = (a) => a.literal ? a.literal : `${a.family ?? ''}${a.given ? ', ' + initials(a.given) : ''}`.trim()
  if (list.length === 0) return ''
  if (list.length === 1) return fmt(list[0])
  if (list.length <= 20) return list.slice(0, -1).map(fmt).join(', ') + ', & ' + fmt(list[list.length - 1])
  const head = list.slice(0, 19).map(fmt).join(', ')
  const tail = fmt(list[list.length - 1])
  return LOCALE_ETAL(locale) === '等' ? `${head}, … ${tail}, 等` : `${head}, … ${tail}`
}
function ieeeAuthors(authors) {
  const fmt = (a) => a.literal ? a.literal : `${initials(a.given)} ${a.family ?? ''}`.trim()
  const list = (authors ?? []).map(fmt)
  if (list.length <= 1) return list[0] ?? ''
  if (list.length === 2) return `${list[0]} and ${list[1]}`
  return list.slice(0, -1).join(', ') + ', and ' + list[list.length - 1]
}
function vancouverAuthors(authors, locale) {
  const fmt = (a) => a.literal ? a.literal : `${a.family ?? ''} ${String(a.given ?? '').split(/\s+/).filter(Boolean).map((p) => p[0].toUpperCase()).join('')}`.trim()
  const list = (authors ?? []).map(fmt)
  return list.length > 6 ? list.slice(0, 6).join(', ') + ', ' + LOCALE_ETAL(locale) : list.join(', ')
}
function mlaAuthors(authors, locale) {
  const list = authors ?? []
  const a = list[0]
  if (!a) return ''
  let s = a.literal ? a.literal : `${a.family ?? ''}, ${a.given ?? ''}`.trim()
  if (list.length === 2) { const b = list[1]; s += `, and ${b.literal ?? `${b.given ?? ''} ${b.family ?? ''}`.trim()}` }
  else if (list.length > 2) s += ', ' + LOCALE_ETAL(locale)
  return s
}
function yearOfCsl(c) { const v = c?.issued?.['date-parts']?.[0]?.[0]; return v === undefined || v === null || String(v).trim() === '' ? 'n.d.' : String(v).trim() }
function doiSuffix(c) {
  const doi = clean(c.DOI)
  if (doi) return ` https://doi.org/${doi}`
  const url = clean(c.URL)
  return url ? ` ${url}` : ''
}

// 斜体等格式只通过内部片段表示，任何外部文本都按当前输出格式整体转义。
const escapeHtml = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const escapeRtf = (s) => String(s ?? '').replace(/[\\{}]/g, '\\$&')
function serialize(tokens, format) {
  return tokens.map((t) => {
    const text = t.text ?? ''
    if (format === 'html') return t.italic ? `<i>${escapeHtml(text)}</i>` : escapeHtml(text)
    if (format === 'rtf') return t.italic ? `{\\i ${escapeRtf(text)}}` : escapeRtf(text)
    return t.italic ? `*${text}*` : text
  }).join('')
}
function appendTerminal(tokens) {
  const last = tokens[tokens.length - 1]
  if (!last || !last.text || ENDS_PUNCT.test(last.text)) return tokens
  if (last.italic) tokens.push(plain('.'))
  else last.text = last.text.replace(/\s+$/, '') + '.'
  return tokens
}
function appendLocation(tokens, c) {
  const suffix = doiSuffix(c)
  if (suffix) tokens.push(plain(suffix))
  return tokens
}
function quoteTitle(title) { const s = clean(title); return s ? `"${terminalText(s)}"` : '' }
function ieeeTitle(title) {
  let s = clean(title)
  if (!s) return ''
  if (/[?!]$/.test(s)) return `"${s}"`
  s = s.replace(/[.,;:]+$/, '')
  return `"${s},"`
}

function citationTokens(c, styleId, locale) {
  const y = yearOfCsl(c)
  const title = clean(c.title)
  const container = clean(c['container-title'])
  const vol = clean(c.volume)
  const issue = clean(c.issue)
  const page = clean(c.page)
  const tokens = []
  const etal = LOCALE_ETAL(locale)
  switch (styleId) {
    case 'ieee': {
      const authors = ieeeAuthors(c.author)
      const bits = []
      if (title) bits.push(plain(ieeeTitle(title)))
      if (container) bits.push(italic(container))
      if (vol) bits.push(plain(`vol. ${vol}`))
      if (issue) bits.push(plain(`no. ${issue}`))
      if (page) bits.push(plain(`pp. ${page}`))
      bits.push(plain(String(y)))
      if (authors) tokens.push(plain(authors + ', '))
      bits.forEach((b, i) => { if (i) tokens.push(plain(END_QUOTED_COMMA.test(tokens[tokens.length - 1]?.text ?? '') ? ' ' : ', ')); tokens.push(b) })
      appendTerminal(tokens)
      return appendLocation(tokens, c)
    }
    case 'vancouver': {
      const authors = vancouverAuthors(c.author, locale)
      if (authors) { tokens.push(plain(authors)); appendTerminal(tokens) }
      const addText = (text) => {
        if (!text) return
        if (tokens.length) tokens.push(plain(' '))
        tokens.push(plain(text))
      }
      if (title) { addText(title); appendTerminal(tokens) }
      if (container) { addText(container); appendTerminal(tokens) }
      const journalTail = container
        ? `${y}${vol ? `;${vol}` : ''}${issue ? `(${issue})` : ''}${page ? `:${page}` : ''}`
        : String(y)
      addText(journalTail); appendTerminal(tokens)
      return appendLocation(tokens, c)
    }
    case 'modern-language-association': {
      const authors = mlaAuthors(c.author, locale)
      if (authors) { tokens.push(plain(authors)); appendTerminal(tokens) }
      if (title) { if (tokens.length) tokens.push(plain(' ')); tokens.push(plain(quoteTitle(title))) }
      if (tokens.length) tokens.push(plain(' '))
      if (container) { tokens.push(italic(container)); tokens.push(plain(', ')) }
      tokens.push(plain(yearText(y)))
      return appendLocation(tokens, c)
    }
    case 'chicago-author-date': {
      const authors = apaAuthors(c.author, locale)
      if (authors) { tokens.push(plain(authors)); appendTerminal(tokens); tokens.push(plain(' ')) }
      tokens.push(plain(yearText(y)))
      if (title) tokens.push(plain(` ${quoteTitle(title)}`))
      if (container) {
        tokens.push(plain(' ')); tokens.push(italic(container))
        if (vol) tokens.push(plain(` ${vol}`))
        if (issue) tokens.push(plain(` (${issue})`))
        if (page) tokens.push(plain(`: ${page}`))
        appendTerminal(tokens)
      }
      return appendLocation(tokens, c)
    }
    case 'nature': {
      const first = (c.author ?? [])[0]
      const total = (c.author ?? []).length
      const lead = first ? (first.literal ? first.literal : `${first.family ?? ''}${total > 1 ? `, ${clean(first.given).split(/\s+/)[0]?.[0] ?? ''}.` : ''}${total > 2 ? ` ${etal}` : ''}`) : ''
      if (lead) tokens.push(plain(lead))
      if (title) { if (tokens.length) tokens.push(plain(' ')); tokens.push(plain(terminalText(title))) }
      if (container) {
        if (tokens.length) tokens.push(plain(' '))
        tokens.push(italic(container))
        if (vol) tokens.push(plain(` ${vol}`))
        if (page) tokens.push(plain(`, ${page}`))
        appendTerminal(tokens)
      }
      if (tokens.length) tokens.push(plain(' '))
      tokens.push(plain(yearGroup(y)))
      return appendLocation(tokens, c)
    }
    case 'science':
    case 'cell': {
      const authors = apaAuthors(c.author, locale)
      tokens.push(plain(`${authors ? authors + ' ' : ''}${yearGroup(y)}`))
      if (title) { tokens.push(plain(' ' + title)); appendTerminal(tokens) }
      if (container) {
        tokens.push(plain(' ')); tokens.push(italic(container))
        if (vol) tokens.push(plain(` ${vol}`))
        if (page) tokens.push(plain(`, ${page}`))
        appendTerminal(tokens)
      }
      return appendLocation(tokens, c)
    }
    case 'harvard-cite-them-right': {
      const authors = apaAuthors(c.author, locale)
      tokens.push(plain(authors ? `${authors} (${y})` : `(${y})`))
      if (title) tokens.push(plain(` '${title}'`))
      if (container) tokens.push(plain(`, ${container}`))
      appendTerminal(tokens)
      return appendLocation(tokens, c)
    }
    case 'china-national-standard-gb-t-7714-2015-numeric': {
      const authors = vancouverAuthors(c.author, locale)
      if (authors) { tokens.push(plain(authors)); appendTerminal(tokens) }
      if (title) {
        if (tokens.length) tokens.push(plain(' '))
        tokens.push(plain(`${title}[J].`))
      }
      if (container) {
        if (tokens.length) tokens.push(plain(' '))
        tokens.push(italic(container))
        let tail = `, ${y}`
        if (vol) tail += `, ${vol}`
        if (issue) tail += `(${issue})`
        if (page) tail += `: ${page}`
        tokens.push(plain(tail))
        appendTerminal(tokens)
      } else {
        if (tokens.length) tokens.push(plain(' '))
        tokens.push(plain(yearText(y)))
      }
      return appendLocation(tokens, c)
    }
    default: {
      // apa：无期刊时只保留作者、年份、标题与链接，不输出孤立标点
      const authors = apaAuthors(c.author, locale)
      tokens.push(plain(`${authors ? authors + ' ' : ''}${yearGroup(y)}`))
      if (title) { tokens.push(plain(' ' + title)); appendTerminal(tokens) }
      if (container) {
        tokens.push(plain(' ')); tokens.push(italic(container))
        if (vol) {
          tokens.push(plain(', ' + vol + (issue ? `(${issue})` : '')))
          if (page) tokens.push(plain(', ' + page))
        } else if (issue) {
          tokens.push(plain(`(${issue})`))
          if (page) tokens.push(plain(', ' + page))
        } else if (page) {
          tokens.push(plain(', ' + page))
        }
        appendTerminal(tokens)
      }
      return appendLocation(tokens, c)
    }
  }
}

/** 渲染单条引用。返回纯文本（含 *斜体* 标记；html/rtf 则对应标记）。 */
export function renderCitation(c, styleId, locale = 'en-US', format = 'text') {
  return serialize(citationTokens(c ?? {}, styleId, locale), format)
}

function compareAuthor(c) { const a = (c.author ?? [])[0]; return String(a?.family ?? a?.literal ?? '').toLowerCase() }
export function formatBibliography(cslItems, style = 'apa', locale = 'en-US', format = 'text') {
  const resolved = resolveStyle(style)
  if (!resolved.supported) throw new Error(`不支持的引用样式「${style}」。可用：${[...SUPPORTED].join(', ')}`)
  const list = [...cslItems]
  if (resolved.styleId === 'apa' || resolved.styleId === 'chicago-author-date' || resolved.styleId === 'harvard-cite-them-right') list.sort((a, b) => compareAuthor(a).localeCompare(compareAuthor(b)) || yearOfCsl(a).toString().localeCompare(yearOfCsl(b).toString()))
  const entries = list.map((c, i) => {
    let s = renderCitation(c, resolved.styleId, locale, format)
    if (resolved.styleId === 'ieee') s = `[${i + 1}] ${s}`
    return s
  })
  return { style: resolved.styleId, styleId: resolved.styleId, count: entries.length, entries, content: entries.join('\n') }
}

/* ------------------------------------------------------------ 证据表 */

const SUPPORT = new Set(['supported', 'contradicted', 'uncertain', 'unverified'])
const COVERAGE = new Set(['passage', 'abstract-only', 'unavailable'])
const csvCell = (v) => {
  let s = String(v ?? '')
  const head = s.trimStart()
  const danger = /^[=+@]/.test(head) || (head.startsWith('-') && !/^-\d+(?:\.\d+)?$/.test(head))
  if (danger) s = "'" + s
  return /[",\n\r]/.test(s) || danger ? `"${s.replace(/"/g, '""')}"` : s
}

export function renderEvidenceTable(question, rows, format = 'markdown') {
  if (!Array.isArray(rows) || rows.length === 0) throw new Error('rows 必须是非空数组')
  const warnings = []
  const normalized = rows.map((r, i) => {
    const n = {
      study: String(r.study ?? r.study_label ?? r.item_key ?? `Row ${i + 1}`),
      finding: String(r.finding ?? ''),
      quotation: clean(r.quotation),
      page: clean(r.page),
      coverage: String(r.coverage ?? 'unavailable'),
      support: String(r.support ?? 'unverified'),
      note: String(r.note ?? ''),
    }
    if (!COVERAGE.has(n.coverage)) warnings.push(`row ${i + 1}: unknown coverage "${n.coverage}" (treated as unavailable)`), n.coverage = 'unavailable'
    if (!SUPPORT.has(n.support)) warnings.push(`row ${i + 1}: unknown support "${n.support}" (treated as unverified)`), n.support = 'unverified'
    const hasQuotation = n.quotation.length > 0
    if (n.coverage === 'passage' && !hasQuotation) warnings.push(`row ${i + 1}: coverage=passage but no quotation`)
    if (n.page && !hasQuotation) warnings.push(`row ${i + 1}: page given but no quotation`)
    if (n.support !== 'unverified' && n.coverage !== 'passage') warnings.push(`row ${i + 1}: support="${n.support}" but coverage is "${n.coverage}" (no retrieved passage)`)
    if (n.support !== 'unverified' && n.coverage === 'passage' && !hasQuotation) warnings.push(`row ${i + 1}: support="${n.support}" lacks a quotation to support it`)
    if (n.coverage === 'passage' && !n.page) warnings.push(`row ${i + 1}: coverage=passage but no page locator`)
    return n
  })
  if (format === 'csv') {
    const header = ['Study', 'Finding', 'Quotation', 'Page', 'Coverage', 'Support', 'Note']
    const lines = [header.map(csvCell).join(','), ...normalized.map((n) => [n.study, n.finding, n.quotation, n.page, n.coverage, n.support, n.note].map(csvCell).join(','))]
    return { question, format, content: lines.join('\r\n'), warnings, rows: normalized.length }
  }
  const md = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n+/g, ' ')
  const lines = [`| Study | Finding | Quotation | Page | Coverage | Support | Note |`, `|---|---|---|---|---|---|---|`, ...normalized.map((n) => `| ${[n.study, n.finding, n.quotation, n.page, n.coverage, n.support, n.note].map(md).join(' | ')} |`)]
  return { question, format: 'markdown', content: lines.join('\n'), warnings, rows: normalized.length }
}

/* ------------------------------------------------------------ 工具定义 */

function wrap(prefix, fn) {
  return async (args = {}, exec) => {
    try { return await fn(args, exec) } catch (e) {
      const err = new Error(`${prefix}：${e instanceof Error ? e.message : String(e)}`)
      err.cause = e
      throw err
    }
  }
}

async function loadCslItems({ settings, cacheDir, args }) {
  if (Array.isArray(args.items) && args.items.length > 0) return args.items.map((x, i) => ({ id: x.id ?? `item${i + 1}`, type: x.type ?? 'article-journal', ...x }))
  const keys = Array.isArray(args.itemKeys) ? args.itemKeys : (args.itemKey ? [args.itemKey] : [])
  if (keys.length > 0) {
    const out = []
    for (const k of keys) { try { out.push(itemToCsl(await getItem({ settings, cacheDir, args: { itemKey: k, include_children: false } }))) } catch { /* skip missing */ } }
    return out
  }
  // 按条件从本地库取条目
  const found = await searchItems({ settings, cacheDir, args: { q: args.q, collectionKey: args.collectionKey, itemType: args.itemType, limit: Math.min(100, Math.max(1, Number(args.limit) || 50)) } })
  const out = []
  for (const it of found.items) { try { out.push(itemToCsl(await getItem({ settings, cacheDir, args: { itemKey: it.key, include_children: false } }))) } catch { /* skip */ } }
  return out
}

export function createFormatTools({ settings, cacheDir }) {
  return [
    defineTool({
      name: 'zotero_export',
      host: 'independent',
      description: '把 Zotero 本地库条目导出为书目文本：format 支持 bibtex / biblatex / ris / csljson / csv。可按 itemKeys、collectionKey（专题 key 或名称）、q（关键词）、itemType 选择；output=file 时写入插件缓存目录并返回路径。只读，不联网。',
      parameters: {
        format: { type: 'string', enum: ['bibtex', 'biblatex', 'ris', 'csljson', 'csv'], description: '默认 bibtex。' },
        itemKeys: { type: 'array', description: '只导出这些条目（8 位 key 数组）。', items: { type: 'string' } },
        collectionKey: { type: 'string', description: '限定专题（key 或名称）。' },
        q: { type: 'string', description: '关键词过滤。' },
        itemType: { type: 'string', description: '条目类型过滤，如 journalArticle。' },
        limit: { type: 'integer', description: '不指定 itemKeys 时最多导出多少条，默认 50，最多 100。', minimum: 1, maximum: 100 },
        output: { type: 'string', enum: ['text', 'file'], description: "默认 'text' 直接返回文本；'file' 写入 cacheDir/exports/。" },
      },
      output: {
        schema: { type: 'object', properties: {} },
        render: (_a, v) => textOut(`已导出 ${v.count} 条（${v.format}）${v.path ? `到 ${v.path}` : ''}：\n${String(v.content ?? '').slice(0, 4000)}${String(v.content ?? '').length > 4000 ? '\n…（已截断）' : ''}`),
      },
      execute: wrap('导出 Zotero 条目失败', async (args) => {
        const format = String(args.format ?? 'bibtex').toLowerCase()
        if (!['bibtex', 'biblatex', 'ris', 'csljson', 'csv'].includes(format)) throw new Error(`未知 format：${format}（可用 bibtex / biblatex / ris / csljson / csv）`)
        const csl = await loadCslItems({ settings, cacheDir, args })
        let content
        if (format === 'bibtex') content = toBibTeX(csl)
        else if (format === 'biblatex') content = toBibTeX(csl, { biblatex: true })
        else if (format === 'ris') content = toRIS(csl)
        else if (format === 'csljson') content = JSON.stringify(csl, null, 2)
        else content = toCSV(csl)
        if (args.output === 'file') {
          const dir = path.join(cacheDir, 'exports'); await fsp.mkdir(dir, { recursive: true })
          const file = path.join(dir, `export-${Date.now()}.${format === 'csljson' ? 'json' : format === 'bibtex' || format === 'biblatex' ? 'bib' : format}`)
          await fsp.writeFile(file, content, 'utf8')
          return { format, count: csl.length, path: file, content: content.slice(0, 4000), truncated: content.length > 4000 }
        }
        return { format, count: csl.length, content }
      }),
    }),

    defineTool({
      name: 'zotero_styles',
      host: 'independent',
      description: 'CSL 引用样式名解析：action=list 列出内置常用别名；action=resolve 把样式名（apa、APA 7th、ieee、vancouver、mla、chicago、nature、harvard、gb-t-7714 等）解析成样式 ID 并确认支持。不联网。',
      parameters: {
        action: { type: 'string', enum: ['list', 'resolve'], description: '默认 list。' },
        name: { type: 'string', description: 'resolve 时给样式名。' },
      },
      output: {
        schema: { type: 'object', properties: {} },
        render: (_a, v) => v.styles ? textOut('内置样式别名：\n' + v.styles.map((s) => `- ${s.alias} → ${s.styleId}${s.supported ? '' : '（不支持）'}`).join('\n'))
          : textOut(`「${v.name}」→ ${v.styleId}（${v.supported ? '支持' : '不支持'}）`),
      },
      execute: wrap('解析引用样式失败', async (args) => {
        const action = String(args.action ?? 'list').toLowerCase()
        if (action === 'list') return { styles: listStyles() }
        if (action === 'resolve') { const r = resolveStyle(args.name); if (!String(args.name ?? '').trim()) throw new Error('resolve 需要 name'); return r }
        throw new Error(`未知 action：${action}（可用 list / resolve）`)
      }),
    }),

    defineTool({
      name: 'zotero_format_bibliography',
      host: 'independent',
      description: '不依赖 Zotero 库：直接拿传入的条目（items，CSL-JSON 数组）或 itemKeys（从本地库取），用指定 CSL 样式渲染参考文献表文本。支持 apa / ieee / vancouver / mla / chicago-author-date / nature / harvard / gb-t-7714 等简化格式；format 可 text / html / rtf。',
      parameters: {
        style: { type: 'string', description: '样式名或别名，默认 apa。' },
        locale: { type: 'string', description: '语言（影响 et al./等 等少量文案），默认 en-US。' },
        format: { type: 'string', enum: ['text', 'html', 'rtf'], description: '输出格式，默认 text。' },
        items: { type: 'array', description: 'CSL-JSON 条目数组（与 itemKeys 二选一）。', items: { type: 'object' } },
        itemKeys: { type: 'array', description: '从本地 Zotero 库取这些 key 的条目。', items: { type: 'string' } },
      },
      output: {
        schema: { type: 'object', properties: {} },
        render: (_a, v) => textOut(`参考文献表（${v.style}，${v.count} 条）：\n\n${v.content}`),
      },
      execute: wrap('渲染参考文献失败', async (args) => {
        const style = String(args.style ?? 'apa')
        const resolved = resolveStyle(style)
        if (!resolved.supported) throw new Error(`不支持的引用样式「${style}」。可用：${[...SUPPORTED].join(', ')}`)
        const format = String(args.format ?? 'text').toLowerCase()
        if (!['text', 'html', 'rtf'].includes(format)) throw new Error(`未知 format：${format}（可用 text / html / rtf）`)
        const csl = await loadCslItems({ settings, cacheDir, args })
        return formatBibliography(csl, style, String(args.locale ?? 'en-US'), format)
      }),
    }),

    defineTool({
      name: 'zotero_bibliography',
      host: 'independent',
      description: '为本地 Zotero 库中已有的一组 itemKeys（最多 150）按指定 CSL 样式渲染参考文献表。',
      parameters: {
        itemKeys: { type: 'array', required: true, description: '条目 key 数组（最多 150）。', items: { type: 'string' }, maxItems: 150 },
        style: { type: 'string', description: '样式名或别名，默认 apa。' },
        locale: { type: 'string', description: '默认 en-US。' },
        format: { type: 'string', enum: ['text', 'html', 'rtf'], description: '默认 text。' },
      },
      output: {
        schema: { type: 'object', properties: {} },
        render: (_a, v) => textOut(`参考文献表（${v.style}，${v.count} 条）：\n\n${v.content}`),
      },
      execute: wrap('生成参考文献失败', async (args) => {
        const keys = Array.isArray(args.itemKeys) ? args.itemKeys : []
        if (keys.length === 0) throw new Error('itemKeys 不能为空')
        if (keys.length > 150) throw new Error('itemKeys 最多 150 个')
        return formatBibliography(await loadCslItems({ settings, cacheDir, args: { itemKeys: keys } }), String(args.style ?? 'apa'), String(args.locale ?? 'en-US'), String(args.format ?? 'text'))
      }),
    }),

    defineTool({
      name: 'zotero_evidence_table',
      host: 'independent',
      description: '只格式化不检索：把已取到的证据行渲染成确定性的 Markdown 或 CSV 表（每行一项研究对应一个问题，含发现、原文引文、页码定位、覆盖级别、支持结论、备注）。自动统计覆盖情况并警告自相矛盾的行；CSV 对可能被当公式的单元格加撇号防注入。',
      parameters: {
        question: { type: 'string', required: true, description: '要回答的研究问题。' },
        rows: { type: 'array', required: true, description: '证据行数组。', items: { type: 'object' } },
        format: { type: 'string', enum: ['markdown', 'csv'], description: '默认 markdown。' },
        save_path: { type: 'string', description: '可选：在 cacheDir/evidence/ 下另存为这个文件名。' },
      },
      output: {
        schema: { type: 'object', properties: {} },
        render: (_a, v) => textOut(`证据表（${v.rows} 行，${v.format}）${v.path ? `已保存到 ${v.path}` : ''}：\n${v.content}${v.warnings.length ? '\n\n警告：\n' + v.warnings.map((w) => `- ${w}`).join('\n') : ''}`),
      },
      execute: wrap('渲染证据表失败', async (args) => {
        const format = String(args.format ?? 'markdown').toLowerCase()
        if (!['markdown', 'csv'].includes(format)) throw new Error(`未知 format：${format}（可用 markdown / csv）`)
        if (typeof args.question !== 'string' || !args.question.trim()) throw new Error('需要 question')
        const out = renderEvidenceTable(args.question, args.rows, format)
        if (args.save_path) {
          const dir = path.join(cacheDir, 'evidence'); await fsp.mkdir(dir, { recursive: true })
          const safe = path.basename(String(args.save_path)).replace(/[^\w.\-]+/g, '_')
          const file = path.join(dir, safe)
          await fsp.writeFile(file, out.content, 'utf8')
          out.path = file
        }
        return out
      }),
    }),
  ]
}

export { textOut }
