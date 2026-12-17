/**
 * zotero_annotate：给 Zotero 条目加 / 删批注（迁移自 Zotero MCP 的 annotate）。
 *
 * 复用现有手动批注链路：
 *   - 本地 Zotero 10+ 本地 API：host/annotations.js 的 createAnnotation / deleteAnnotation
 *   - 本地通道不可用时：host/annotations-fallback.js 的 writeAnnotationViaCloud / deleteAnnotationViaCloud
 * 新增的只有两件事：
 *   1. 文本定位：MCP 的 annotate 允许模型只给原文 text，由服务端在 PDF 文字层里找到并算出 rects。
 *      这里用 pdf.js 的 getTextContent() 做子串匹配，按字符比例换算成 PDF 坐标矩形（左下原点）。
 *   2. 工具外壳：参数校验、批量循环、把结果/失败翻译成模型可读的文本。
 *
 * 不实现 image 型批注（需要位图附件，当前手动链路不支持）。
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { defineTool } from './define-tool.js'
import { openConfiguredSnapshot, resolveAttachmentPath } from './zotero.js'
import { createAnnotation, deleteAnnotation } from './annotations.js'
import { localChannelAbsent, writeAnnotationViaCloud, deleteAnnotationViaCloud, errorText } from './annotations-fallback.js'

let pdfjsPromise
async function getPdfjs() {
  if (!pdfjsPromise) pdfjsPromise = import('pdfjs-dist/legacy/build/pdf.mjs')
  return pdfjsPromise
}

const textOut = (text) => [{ type: 'text', text }]
const ANNOT_TYPES = new Set(['highlight', 'underline', 'note'])
const COLOR_RE = /^#[0-9a-fA-F]{6}$/

/** 归一化批注类型：kind 优先，其次 type；默认 highlight。 */
export function normalizeAnnotKind(value) {
  const k = String(value ?? 'highlight').trim().toLowerCase()
  if (k === 'freetext' || k === 'sticky') return 'note'
  if (k === 'ink') return 'ink'
  if (k === 'image' || k === 'underline' || k === 'highlight' || k === 'note') return k
  return 'unknown'
}

/**
 * 在已取到的文本项上定位一段文字，返回 PDF 坐标矩形（左下原点）。
 *
 * @param {Array<{str:string,x:number,y:number,w:number,h:number}>} items  屏幕坐标（viewport scale=1，y 向下，y 是基线）
 * @param {number} pageHeight  viewport 高度（pt）
 * @param {string} needle
 * @param {number} occurrence  第几次出现（1 基）
 * @returns {{rects:number[][], pageHeightPt:number}|null}
 */
export function locateTextRects(items, pageHeight, needle, occurrence = 1) {
  const want = String(needle ?? '').replace(/\s+/g, '').toLowerCase()
  if (!want) return null
  const which = Math.max(1, Math.trunc(Number(occurrence)) || 1)
  const flat = []
  // 把每个文本项的非空白字符展平成一维数组，并记录它属于哪个 item、在该 item 中的字符下标
  for (let i = 0; i < items.length; i += 1) {
    const s = String(items[i].str ?? '')
    for (let c = 0; c < s.length; c += 1) {
      if (/\s/.test(s[c])) continue
      flat.push({ item: i, ch: c, low: s[c].toLowerCase() })
    }
  }
  const text = flat.map((f) => f.low).join('')
  let from = 0
  let idx = -1
  for (let n = 0; n < which; n += 1) {
    idx = text.indexOf(want, from)
    if (idx < 0) return null
    from = idx + 1
  }
  const end = idx + want.length
  // 按 item 聚合命中的字符
  const byItem = new Map()
  for (let k = idx; k < end; k += 1) {
    const f = flat[k]
    const rec = byItem.get(f.item) ?? { first: Infinity, last: -Infinity }
    rec.first = Math.min(rec.first, f.ch)
    rec.last = Math.max(rec.last, f.ch)
    byItem.set(f.item, rec)
  }
  const rects = []
  for (const [i, rec] of [...byItem.entries()].sort((a, b) => a[0] - b[0])) {
    const it = items[i]
    const len = Math.max(1, String(it.str ?? '').length)
    // 有 pdf.js 的 text transform 时按字形边界换算；字符比例只作为旧接口的兼容兜底。
    let x1 = it.x + it.w * (rec.first / len)
    let x2 = it.x + it.w * ((rec.last + 1) / len)
    // 屏幕坐标 y 是基线、向下；PDF 坐标原点在左下：bottom = pageHeight - y，top = bottom + h
    const bottom = pageHeight - it.y
    const top = bottom + it.h
    rects.push([round(x1), round(Math.min(bottom, top)), round(x2), round(Math.max(bottom, top))])
  }
  return { rects, pageHeightPt: round(pageHeight) }
}

function round(n) {
  return Math.round(n * 1000) / 1000
}

/** 从 pdf.js 的 page.getTextContent() 结果提取定位用的 items（已换算到屏幕坐标）。 */
export function textItemsFromContent(content, viewport, util) {
  const out = []
  for (const it of content.items ?? []) {
    if (typeof it.str !== 'string' || !it.str.trim()) continue
    const tx = util.transform(viewport.transform, it.transform)
    out.push({ str: it.str, x: tx[4], y: tx[5], w: it.width, h: it.height || Math.abs(tx[3]) || 10 })
  }
  return out
}

/** 在指定 PDF 的一页里定位文字（真实 pdf.js 路径；测试可 mock 掉）。 */
export async function findTextOnPdf(pdfPath, pageIndex, text, occurrence = 1) {
  const pdfjs = await getPdfjs()
  const data = new Uint8Array(await fsp.readFile(pdfPath))
  const doc = await pdfjs.getDocument({ data, useWorkerFetch: false, isEvalSupported: false, useSystemFonts: true }).promise
  try {
    const page = await doc.getPage(pageIndex + 1)
    try {
      const viewport = page.getViewport({ scale: 1 })
      const content = await page.getTextContent()
      const items = textItemsFromContent(content, viewport, pdfjs.Util)
      return locateTextRects(items, viewport.height, text, occurrence)
    } finally { page.cleanup?.() }
  } finally { try { await doc.destroy?.() } catch { /* ignore */ } }
}

/** 查某条目（父条目或附件 key）的 PDF 附件 key。 */
function pdfAttachmentOf(db, key) {
  const row = db.prepare(`
    SELECT i.key AS attachmentKey, a.path AS attPath
    FROM items it
    LEFT JOIN itemAttachments a ON a.parentItemID = it.itemID AND a.contentType = 'application/pdf'
    LEFT JOIN items i ON i.itemID = a.itemID
    WHERE it.key = ? AND a.itemID IS NOT NULL
    UNION ALL
    SELECT i.key AS attachmentKey, a.path AS attPath
    FROM itemAttachments a JOIN items i ON i.itemID = a.itemID
    WHERE i.key = ? AND a.contentType = 'application/pdf'
    LIMIT 1
  `).get(key, key)
  return row ?? null
}

/** 校验并归一化单条批注参数。返回 {ok, value|error}。 */
export function normalizeAnnotationSpec(spec) {
  if (!spec || typeof spec !== 'object') return { ok: false, error: '批注必须是对象' }
  const kind = normalizeAnnotKind(spec.type ?? spec.kind ?? spec.annotationKind)
  if (!ANNOT_TYPES.has(kind)) {
    return { ok: false, error: kind === 'image' ? '暂不支持 image 型批注（需要位图附件，当前手动链路没有）' : `不支持的批注类型：${kind}（可用 highlight / underline / note）` }
  }
  const text = String(spec.text ?? '').trim()
  const comment = String(spec.comment ?? '').trim()
  const color = spec.color === undefined || spec.color === null || spec.color === '' ? '#ffd400' : String(spec.color).trim()
  if (!COLOR_RE.test(color)) return { ok: false, error: `颜色格式不对（要 #rrggbb）：${color.slice(0, 40)}` }
  const hasPageIndex = spec.pageIndex !== undefined && spec.pageIndex !== null && spec.pageIndex !== ''
  const hasPage = spec.page !== undefined && spec.page !== null && spec.page !== ''
  if (hasPageIndex && !Number.isInteger(Number(spec.pageIndex))) return { ok: false, error: 'pageIndex 必须是非负整数' }
  if (hasPage && (!Number.isInteger(Number(spec.page)) || Number(spec.page) < 1)) return { ok: false, error: 'page 必须是从 1 开始的整数' }
  const pageIndex = hasPageIndex ? Number(spec.pageIndex) : hasPage ? Number(spec.page) - 1 : 0
  if (pageIndex < 0) return { ok: false, error: '页码不能小于 1' }
  const hasRects = Array.isArray(spec.rects) && spec.rects.length > 0
  const rects = hasRects ? spec.rects.filter((r) => Array.isArray(r) && r.length === 4 && r.every((n) => n !== null && n !== '' && Number.isFinite(Number(n)))).map((r) => r.map(Number)) : []
  if (hasRects && rects.length !== spec.rects.length) return { ok: false, error: 'rects 必须是 [[x1,y1,x2,y2], ...] 数字数组' }
  if (spec.rects !== undefined && spec.rects !== null && !Array.isArray(spec.rects)) return { ok: false, error: 'rects 必须是数字矩形数组' }
  const validCoord = (v) => v !== undefined && v !== null && v !== '' && typeof v !== 'boolean' && Number.isFinite(Number(v))
  const hasXY = validCoord(spec.x) && validCoord(spec.y)
  if (hasPageIndex && hasPage && Number(spec.pageIndex) !== Number(spec.page) - 1) return { ok: false, error: 'page 与 pageIndex 指向不同页，请只给一种' }
  if ((kind === 'highlight' || kind === 'underline') && !text) return { ok: false, error: `${kind} 批注必须有 text（要标出的原文文字）` }
  if (kind === 'note' && !hasRects && !hasXY && !(text && spec.text !== undefined)) {
    return { ok: false, error: '便签需要 rects 或有效的 x/y 坐标；只给 comment 不能生成可见批注' }
  }
  const out = { kind, text, comment, color, pageIndex, rects }
  if (spec.pageHeightPt !== undefined && spec.pageHeightPt !== null && spec.pageHeightPt !== '' && Number.isFinite(Number(spec.pageHeightPt)) && Number(spec.pageHeightPt) > 0) out.pageHeightPt = Number(spec.pageHeightPt)
  if (spec.pageLabel !== undefined && spec.pageLabel !== null && spec.pageLabel !== '') out.pageLabel = String(spec.pageLabel)
  if (spec.occurrence !== undefined) out.occurrence = Math.max(1, Math.trunc(Number(spec.occurrence)) || 1)
  if (hasXY) { out.x = Number(spec.x); out.y = Number(spec.y) }
  return { ok: true, value: out }
}

function wrap(fn) {
  return async (args = {}, exec) => {
    try { return await fn(args, exec) } catch (e) {
      const err = new Error(`批注操作失败：${e instanceof Error ? e.message : String(e)}`)
      err.cause = e
      throw err
    }
  }
}

export function createAnnotateTools({ settings, cacheDir, fetchImpl }) {
  return [
    defineTool({
      name: 'zotero_annotate',
      host: 'independent',
      description:
        '给 Zotero 条目添加或删除批注（高亮 / 下划线 / 便签）。优先走本机 Zotero 10+ 本地 API（Zotero 桌面版运行且开启本地 API）；本地通道不可用时才尝试 Zotero 云端 Web API（需要带写权限的 ZOTERO_API_KEY）。'
        + '添加时给 parentItemKey（或 itemKey）+ annotations 数组：每条可给 text（原文文字，highlight/underline 必填）与 page（1 基）或 pageIndex（0 基），不给 rects 时会用 PDF 文字层自动定位；也可以直接给 rects（PDF 坐标，左下原点）。'
        + '删除时给 action:"delete" 与 annotationKeys。批注是数据，不占 Zotero 云文件存储。',
      parameters: {
        action: { type: 'string', enum: ['add', 'delete'], description: "默认 add；删除用 'delete'。" },
        parentItemKey: { type: 'string', description: '文献条目 key 或附件 key（add 时必填；也可用 itemKey）。' },
        itemKey: { type: 'string', description: '同 parentItemKey 的别名。' },
        attachmentKey: { type: 'string', description: '已知 PDF 附件 key 时直接给，省去查找。' },
        annotations: { type: 'array', description: 'add 时必填：要添加的批注数组（也接受单个对象）。每项 { type|kind: highlight|underline|note, text?, comment?, color?, page?|pageIndex?, occurrence?, rects?, x?, y? }。', items: { type: 'object' } },
        annotationKeys: { type: 'array', description: 'delete 时必填：要删除的批注 key 数组。', items: { type: 'string' } },
      },
      output: {
        schema: { type: 'object', properties: {} },
        render: (_a, v) => {
          if (v.action === 'delete') {
            const ok = v.deleted.length
            const fail = v.failed
            const lines = [`删除批注：成功 ${ok} 条${fail ? `，失败 ${fail} 条` : ''}。`]
            for (const d of v.deleted) lines.push(`- ✓ ${d.key}${d.via ? `（${d.via === 'cloud' ? '云端' : '本地'}）` : ''}`)
            for (const d of v.failedDetail ?? []) lines.push(`- ✗ ${d.key}：${d.error}`)
            return textOut(lines.join('\n'))
          }
          const ok = v.added.filter((x) => x.key).length
          const lines = [`添加批注：成功 ${ok} 条${v.failed ? `，失败 ${v.failed} 条` : ''}。`]
          for (const a of v.added) lines.push(a.key ? `- ✓ ${a.key}（${a.via === 'cloud' ? '云端' : '本地'}）${a.page ? `第 ${a.page} 页` : ''}${a.text ? `「${a.text.slice(0, 40)}」` : ''}` : `- ✗ ${a.error}`)
          if (v.note) lines.push(v.note)
          return textOut(lines.join('\n'))
        },
      },
      execute: wrap(async (args) => {
        const action = String(args.action ?? 'add').toLowerCase()
        if (action === 'delete') return deleteFlow(args)
        if (action !== 'add') throw new Error(`未知 action：${args.action}（可用 add / delete）`)
        return addFlow(args)
      }),
    }),
  ]

  async function addFlow(args) {
    const itemKey = String(args.parentItemKey ?? args.itemKey ?? '').trim()
    if (!itemKey) throw new Error('add 需要 parentItemKey（或 itemKey）')
    let list = args.annotations
    if (list && !Array.isArray(list)) list = [list]
    if (!Array.isArray(list) || list.length === 0) throw new Error('add 需要非空的 annotations 数组')

    const { db, dataDir } = await openConfiguredSnapshot(settings, cacheDir)
    let attachmentKey = args.attachmentKey ? String(args.attachmentKey).trim() : ''
    let pdfPath = null
    try {
      if (!attachmentKey) {
        const att = pdfAttachmentOf(db, itemKey)
        if (att?.attachmentKey) {
          attachmentKey = att.attachmentKey
          const p = resolveAttachmentPath(dataDir, att.attachmentKey, att.attPath)
          if (p && fs.existsSync(p)) pdfPath = p
        }
      } else if (pdfPath === null) {
        const att = pdfAttachmentOf(db, attachmentKey)
        if (att?.attPath) {
          const p = resolveAttachmentPath(dataDir, att.attachmentKey, att.attPath)
          if (p && fs.existsSync(p)) pdfPath = p
        }
      }
    } finally { try { db.close() } catch { /* ignore */ } }

    const added = []
    let failed = 0
    const io = fetchImpl ? { fetchImpl } : {}
    for (const raw of list) {
      const norm = normalizeAnnotationSpec(raw)
      if (!norm.ok) { added.push({ error: norm.error }); failed += 1; continue }
      const spec = norm.value
      if (spec.kind === 'image') { added.push({ error: '暂不支持 image 型批注' }); failed += 1; continue }
      let rects = spec.rects
      let pageHeightPt = spec.pageHeightPt
      let pageIndex = spec.pageIndex
      let pageLabel = spec.pageLabel

      // 文字定位：没有 rects 且有 text 时用 PDF 文字层定位
      if ((spec.kind === 'highlight' || spec.kind === 'underline' || (spec.kind === 'note' && spec.text && !rects.length && !(Number.isFinite(spec.x) && Number.isFinite(spec.y)))) && !rects.length) {
        if (!pdfPath) { added.push({ error: `找不到条目 ${itemKey} 的本地 PDF 附件，无法按原文定位；请直接给 rects 或确认 PDF 已下载到本机` }); failed += 1; continue }
        try {
          // 若没指定页（既没 page 也没 pageIndex），先在第 1 页找；找不到再扫前几页
          const pagesToTry = (raw.page !== undefined || raw.pageIndex !== undefined) ? [pageIndex] : [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]
          let found = null
          for (const pi of pagesToTry) {
            const loc = await findTextOnPdf(pdfPath, pi, spec.text, spec.occurrence ?? 1)
            if (loc && loc.rects.length > 0) { found = { ...loc, pageIndex: pi }; break }
          }
          if (!found) { added.push({ error: `在 PDF 文字层里没找到「${spec.text.slice(0, 40)}」，可换 text 或直接给 rects` }); failed += 1; continue }
          rects = found.rects
          pageHeightPt = found.pageHeightPt
          pageIndex = found.pageIndex
          pageLabel = String(pageIndex + 1)
        } catch (e) {
          added.push({ error: `按原文定位失败：${e instanceof Error ? e.message : String(e)}` }); failed += 1; continue
        }
      } else if (spec.kind === 'note' && !rects.length && Number.isFinite(spec.x) && Number.isFinite(spec.y)) {
        // 便签只给坐标点：放一个约 22×22pt 的小矩形（Zotero 便签是 22pt 角标）
        const x = spec.x; const y = spec.y
        rects = [[x, y, x + 22, y + 22]]
        pageHeightPt = pageHeightPt ?? Math.max(y + 22, 1)
      }

      const payload = {
        parentItemKey: itemKey,
        attachmentKey,
        text: spec.text,
        comment: spec.comment,
        color: spec.color,
        pageIndex,
        pageLabel: pageLabel ?? String(pageIndex + 1),
        rects,
        pageHeightPt,
        annotationKind: spec.kind,
      }
      let local
      try { local = await createAnnotation(payload) } catch (e) { local = { ok: false, reason: e instanceof Error ? e.message : String(e) } }
      if (local?.ok) { added.push({ key: local.key, via: 'local', page: pageIndex + 1, text: spec.text.slice(0, 80) }); continue }
      if (local && !localChannelAbsent(local)) { added.push({ error: local.reason ?? '本地写入失败' }); failed += 1; continue }
      // 本地通道不在：尝试云端回退
      try {
        const cloud = await writeAnnotationViaCloud({ settings, itemKey, attachmentKey, text: spec.text, comment: spec.comment, color: spec.color, pageIndex, pageLabel: pageLabel ?? String(pageIndex + 1), rects, pageHeightPt, annotationKind: spec.kind, ...io })
        added.push({ key: cloud.key, via: 'cloud', page: pageIndex + 1, text: spec.text.slice(0, 80) })
      } catch (e) {
        added.push({ error: `本地通道不可用（${local?.reason ?? '未知原因'}）；云端回退也失败：${errorText(e)}` }); failed += 1
      }
    }
    return { ok: failed === 0, action: 'add', added, failed, ...(failed > 0 ? { note: '失败的批注未写入 Zotero。' } : {}) }
  }

  async function deleteFlow(args) {
    let keys = args.annotationKeys
    if (typeof keys === 'string') keys = [keys]
    if (!Array.isArray(keys) || keys.length === 0) throw new Error('delete 需要 annotationKeys（批注 key 数组）')
    const deleted = []
    const failedDetail = []
    const io = fetchImpl ? { fetchImpl } : {}
    for (const k of keys) {
      const key = String(k ?? '').trim()
      if (!key) { failedDetail.push({ key: '', error: '空的批注 key' }); continue }
      let local
      try { local = await deleteAnnotation(key) } catch (e) { local = { ok: false, reason: e instanceof Error ? e.message : String(e) } }
      if (local?.ok) { deleted.push({ key, via: 'local' }); continue }
      if (local && !localChannelAbsent(local)) { failedDetail.push({ key, error: local.reason ?? '本地删除失败' }); continue }
      try {
        await deleteAnnotationViaCloud({ settings, annotationKey: key, ...io })
        deleted.push({ key, via: 'cloud' })
      } catch (e) {
        failedDetail.push({ key, error: `本地通道不可用（${local?.reason ?? '未知原因'}）；云端回退也失败：${errorText(e)}` })
      }
    }
    return { ok: failedDetail.length === 0, action: 'delete', deleted, failed: failedDetail.length, failedDetail }
  }
}

export { textOut }
