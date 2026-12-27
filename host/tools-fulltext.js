/**
 * 全文工具（第 2 层）：zotero_fulltext / zotero_get_fulltext / zotero_pdf_images。
 *
 * 复用：
 *   - host/fulltext.js：Zotero 自己的全文索引（FTS5）与 .zotero-ft-cache 缓存
 *   - host/pdf.js：extractText（逐页文本、大纲）
 *   - pdfjs-dist legacy：页图渲染 / 图片抽取
 *
 * 不实现 OCR（Zotero MCP 的 ocr 参数需要本机有 OCR 引擎，这里不引入新依赖）。
 */
import fsp from 'node:fs/promises'
import path from 'node:path'
import { defineTool } from './define-tool.js'
import { extractText, searchChunks } from './pdf.js'
import { openConfiguredSnapshot } from './zotero.js'
import { searchFulltext, enrichWithPages, readFtCache, fulltextDbPath, hasFulltextIndex } from './fulltext.js'

let pdfjsPromise
async function getPdfjs() {
  if (!pdfjsPromise) pdfjsPromise = import('pdfjs-dist/legacy/build/pdf.mjs')
  return pdfjsPromise
}

const textOut = (text) => [{ type: 'text', text }]
const pageWord = (approx) => (approx ? '约第 N 页' : '第 N 页')

function wrap(prefix, fn) {
  return async (args = {}, exec) => {
    try { return await fn(args, exec) } catch (e) {
      const err = new Error(`${prefix}：${e instanceof Error ? e.message : String(e)}`)
      err.cause = e
      throw err
    }
  }
}

/** 在附件 storage 目录下找 .zotero-ft-cache 文本（按附件 key）。 */
async function ftCacheOf(settings, cacheDir, itemKey) {
  const { db, dataDir } = await openConfiguredSnapshot(settings, cacheDir)
  try {
    const row = db.prepare(`
      SELECT i.key AS attachmentKey, i.itemID AS attachItemID, p.key AS itemKey, t.value AS title
      FROM items i
      LEFT JOIN itemAttachments a ON a.itemID = i.itemID
      LEFT JOIN items p ON p.itemID = COALESCE(a.parentItemID, i.itemID)
      LEFT JOIN itemData d ON d.itemID = p.itemID AND d.fieldID = (SELECT fieldID FROM fieldsCombined WHERE fieldName = 'title' LIMIT 1)
      LEFT JOIN itemDataValues t ON t.valueID = d.valueID
      WHERE i.key = ? LIMIT 1
    `).get(String(itemKey ?? '').trim())
    if (!row) throw new Error(`Zotero 库里找不到条目 ${itemKey}`)
    // 父条目 key 先定位它的 PDF 附件；也允许直接给附件 key。
    // 父条目 key 先定位它的 PDF 附件；也允许直接给附件 key。
    const own = db.prepare('SELECT i.key AS attachmentKey, a.path AS attPath, a.contentType FROM items i JOIN itemAttachments a ON a.itemID = i.itemID WHERE i.key = ? LIMIT 1').get(String(itemKey ?? '').trim())
    const child = own ? null : db.prepare("SELECT c.key AS attachmentKey, ca.path AS attPath, ca.contentType FROM items p JOIN itemAttachments ca ON ca.parentItemID = p.itemID JOIN items c ON c.itemID = ca.itemID WHERE p.key = ? AND (ca.contentType = 'application/pdf' OR lower(coalesce(ca.path,'')) LIKE '%.pdf') ORDER BY ca.itemID LIMIT 1").get(String(itemKey ?? '').trim())
    const att = own ?? child
    let text = att ? await readFtCache(dataDir, att.attachmentKey) : null
    if (!text && att?.attPath?.startsWith('storage:')) {
      const { resolveAttachmentPath } = await import('./zotero.js')
      const pdfFile = resolveAttachmentPath(dataDir, att.attachmentKey, att.attPath)
      if (pdfFile) {
        for (const candidate of [`${pdfFile}.zotero-ft-cache`, `${pdfFile.replace(/\.pdf$/i, '')}.zotero-ft-cache`, path.join(path.dirname(pdfFile), '.zotero-ft-cache')]) {
          try { text = await fsp.readFile(candidate, 'utf8'); if (text) break } catch { /* try next */ }
        }
      }
    }
    return { ...row, text, dataDir }
  } finally { try { db.close() } catch { /* ignore */ } }
}

export function createFulltextTools({ settings, cacheDir, findItem, documentOf, hooks = {} }) {
  const markRead = (exec, itemKey) => {
    const sessionId = exec?.sessionId ?? exec?.agent?.id ?? exec?.agent?.session?.id ?? exec?.agentId ?? ''
    if (sessionId && itemKey) hooks.onRead?.(sessionId, itemKey)
  }
  return [
    defineTool({
      name: 'zotero_fulltext',
      host: 'independent',
      description: '读取或检查某个附件在 Zotero 里已抽取的全文缓存（.zotero-ft-cache）。action=get 返回文本与统计；action=since 返回版本号大于 since 的已索引附件；action=set 不支持（只读，Zotero 自己管理索引）。',
      parameters: {
        action: { type: 'string', enum: ['get', 'since'], description: '默认 get。' },
        itemKey: { type: 'string', description: 'get 时给：条目或附件的 8 位 key。' },
        since: { type: 'integer', description: 'since 时给：只返回版本号大于它的附件。', minimum: 0 },
        maxChars: { type: 'integer', description: 'get 时返回正文字符上限，默认 8000。', minimum: 200, maximum: 100000 },
        limit: { type: 'integer', description: 'since 时每页最多返回多少条，默认 100，最多 500。', minimum: 1, maximum: 500 },
        offset: { type: 'integer', description: 'since 时分页偏移，默认 0。', minimum: 0 },
      },
      output: {
        schema: { type: 'object', properties: {} },
        render: (_a, v) => v.action === 'since'
          ? textOut(`自版本 ${v.since} 以来全文有变化的附件：共 ${v.total ?? v.attachments.length} 条，显示 ${v.offset + 1}–${v.offset + v.attachments.length}${v.hasMore ? '（还有更多，用 offset 继续）' : ''}：\n` + (v.attachments.length === 0 ? '（无）' : v.attachments.map((a) => `- ${a.attachmentKey} ${a.title ?? ''}（v${a.version}，${a.indexedPages ?? '?'}/${a.totalPages ?? '?'} 页）`).join('\n')))
          : (v.text ? textOut(`《${v.title ?? v.itemKey}》全文缓存（${v.chars} 字符${v.truncated ? `，已截断为前 ${v.maxChars}` : ''}）：\n\n${v.text}`) : textOut(`《${v.title ?? v.itemKey}》没有可用的全文缓存（附件可能在 Zotero 里还没索引过）。`)),
      },
      execute: wrap('读取 Zotero 全文缓存失败', async (args, exec) => {
        if (args.action === 'since') {
          const { db, dataDir } = await openConfiguredSnapshot(settings, cacheDir)
          try {
            const since = Math.max(0, Math.trunc(Number(args.since ?? 0)) || 0)
            const limit = Math.min(500, Math.max(1, Math.trunc(Number(args.limit)) || 100))
            const offset = Math.max(0, Math.trunc(Number(args.offset)) || 0)
            const total = db.prepare('SELECT COUNT(*) AS c FROM fulltextItems f JOIN items i ON i.itemID = f.itemID WHERE i.version > ?').get(since).c
            const rows = db.prepare(`
              SELECT i.key AS attachmentKey, i.version, f.indexedPages, f.totalPages, p.key AS itemKey, t.value AS title
              FROM fulltextItems f JOIN items i ON i.itemID = f.itemID
              LEFT JOIN itemAttachments a ON a.itemID = f.itemID
              LEFT JOIN items p ON p.itemID = COALESCE(a.parentItemID, f.itemID)
              LEFT JOIN itemData d ON d.itemID = p.itemID AND d.fieldID = (SELECT fieldID FROM fieldsCombined WHERE fieldName = 'title' LIMIT 1)
              LEFT JOIN itemDataValues t ON t.valueID = d.valueID
              WHERE i.version > ? ORDER BY i.version DESC, i.itemID DESC LIMIT ? OFFSET ?
            `).all(since, limit, offset)
            return { action: 'since', since, dataDir, indexed: hasFulltextIndex(dataDir), total, limit, offset, hasMore: offset + rows.length < total, attachments: rows.map((r) => ({ attachmentKey: r.attachmentKey, itemKey: r.itemKey, title: r.title ?? '', version: r.version, indexedPages: r.indexedPages, totalPages: r.totalPages })) }
          } finally { try { db.close() } catch { /* ignore */ } }
        }
        const row = await ftCacheOf(settings, cacheDir, args.itemKey)
        if (!row.text) return { action: 'get', itemKey: row.itemKey, title: row.title ?? '', chars: 0, text: '', truncated: false }
        if (args.maxChars !== undefined && (!Number.isFinite(Number(args.maxChars)) || Number(args.maxChars) < 200)) throw new Error('maxChars 必须是不小于 200 的数字')
        const maxChars = Math.min(100000, Math.trunc(Number(args.maxChars) || 8000))
        markRead(exec, row.itemKey)
        return { action: 'get', itemKey: row.itemKey, title: row.title ?? '', chars: row.text.length, maxChars, truncated: row.text.length > maxChars, text: row.text.slice(0, maxChars) }
      }),
    }),

    defineTool({
      name: 'zotero_get_fulltext',
      host: 'independent',
      description:
        '读取 Zotero 条目的 PDF 正文，供带依据的回答：给 itemKey（文献或附件 key），可用 query 定位最相关段落、page_range 读指定页范围、outline 只取目录、不传则返回开头正文。'
        + '扫描件会自动走 MinerU（如已启用）；也可 useMineru 强制。'
        + '页码来自 PDF 页序，MinerU 来源时会标记为估算；引用时用「第 N 页」标注。本工具不实现 OCR。',
      parameters: {
        itemKey: { type: 'string', required: true, description: 'Zotero 条目或附件的 8 位 key。' },
        query: { type: 'string', description: '要查找的内容关键词；给了就只返回最相关片段。' },
        page_range: { type: 'string', description: '只读指定页范围，如 "3-7" 或 "5"。' },
        outline: { type: 'boolean', description: '只返回目录/大纲。' },
        maxChars: { type: 'integer', description: '返回正文字符上限，默认 12000。', minimum: 500, maximum: 40000 },
        max_passages: { type: 'integer', description: 'query 模式最多返回的片段数，默认 6。', minimum: 1, maximum: 20 },
        useMineru: { type: 'boolean', description: '强制用 MinerU 解析。' },
      },
      output: {
        schema: { type: 'object', properties: {} },
        render: (_a, v) => {
          const approx = Boolean(v.pageNumbersApproximate)
          const head = `《${v.title}》共 ${v.pageCount} 页（来源：${v.source}）`
          if (v.mode === 'outline') return textOut(`${head}\n目录：\n` + (v.outline.length === 0 ? '（没有可提取的大纲）' : v.outline.map((o) => `${'  '.repeat(o.depth ?? 0)}- ${pageWord(approx).replace('N', String(o.page))} ${o.title}`).join('\n')))
          if (v.mode === 'query') return textOut(`${head}\n\n` + (v.matches.length === 0 ? '没有找到相关段落。' : v.matches.map((m) => `【${pageWord(approx).replace('N', String(m.page))}】${m.text}`).join('\n\n')))
          if (v.mode === 'pages') return textOut(`${head}\n\n` + v.pages.map((p) => `【${pageWord(approx).replace('N', String(p.page))}】${p.text}`).join('\n\n'))
          return textOut(`${head}\n\n` + v.pages.map((p) => `【${pageWord(approx).replace('N', String(p.page))}】${p.text}`).join('\n\n') + (v.truncated ? '\n\n（已截断，用 query / page_range 继续读）' : ''))
        },
      },
      execute: wrap('读取论文全文失败', async (args, exec) => {
        const item = await findItem(String(args.itemKey ?? '').trim().toUpperCase())
        const doc = await documentOf(item, { forceMineru: args.useMineru === true })
        markRead(exec, item.itemKey)
        const head = { itemKey: item.itemKey, title: item.title, pageCount: doc.pageCount, source: doc.source, ...(doc.approxPages ? { pageNumbersApproximate: true } : {}) }
        if (args.outline) return { ...head, mode: 'outline', outline: Array.isArray(doc.outline) ? doc.outline : [] }
        const query = String(args.query ?? '').trim()
        if (query && args.page_range) throw new Error('query 与 page_range 不能同时使用；请分两次调用')
        if (query) {
          const hits = searchChunks(doc.chunks, query, Math.min(20, Math.max(1, Number(args.max_passages) || 6)))
          return { ...head, mode: 'query', matches: hits.map((h) => ({ page: h.page, text: h.text.slice(0, 2200) })) }
        }
        const maxChars = Math.min(40000, Math.max(500, Number(args.maxChars) || 12000))
        let lo = 1; let hi = doc.pages.length
        if (args.page_range) {
          const m = String(args.page_range).match(/^(\d+)(?:\s*-\s*(\d+))?$/)
          if (!m) throw new Error('page_range 格式应为 "3-7" 或 "5"')
          lo = Number(m[1]); hi = m[2] ? Number(m[2]) : lo
          if (lo < 1 || hi < lo || hi > doc.pages.length) throw new Error(`page_range 无效或超出范围（全文 ${doc.pages.length} 页）`)
        }
        let used = 0; const pages = []; let truncated = false
        for (let p = lo; p <= hi; p += 1) {
          const text = doc.pages[p - 1] ?? ''
          if (!text) continue
          if (used + text.length > maxChars) { truncated = true; const room = maxChars - used; if (room > 150) pages.push({ page: p, text: text.slice(0, room) }); break }
          used += text.length; pages.push({ page: p, text })
        }
        return { ...head, mode: args.page_range ? 'pages' : 'head', pages, truncated }
      }),
    }),

    defineTool({
      name: 'zotero_pdf_images',
      host: 'independent',
      description: '把 PDF 当读者看：mode=pages 把指定页渲染为整页图片（返回本机文件路径）；mode=figures 抽取页面内嵌图片的元数据与尺寸。适合看图、表、公式、扫描页；纯文字用 zotero_get_fulltext。',
      parameters: {
        itemKey: { type: 'string', required: true, description: 'Zotero 条目或附件的 8 位 key。' },
        mode: { type: 'string', enum: ['pages', 'figures'], description: '默认 pages。' },
        pages: { type: 'string', description: '页码范围，如 "3" 或 "3-7"，默认第 1 页。' },
        dpi: { type: 'integer', description: 'pages 模式的渲染分辨率，36–200，默认 110。', minimum: 36, maximum: 200 },
        max_pages: { type: 'integer', description: '最多处理几页，默认 4。', minimum: 1, maximum: 8 },
        max_images: { type: 'integer', description: 'figures 模式最多返回几张图，默认 12。', minimum: 1, maximum: 40 },
        min_size: { type: 'integer', description: 'figures 模式忽略任一边小于此像素的图，默认 48。', minimum: 1, maximum: 4096 },
      },
      output: {
        schema: { type: 'object', properties: {} },
        render: (_a, v) => v.mode === 'figures'
          ? textOut(`《${v.title}》第 ${v.pagesProcessed.join(', ')} 页里抽到 ${v.figures.length} 张内嵌图：\n` + (v.figures.length === 0 ? '（没有符合条件的内嵌位图）' : v.figures.map((f) => `- 第 ${f.page} 页：${f.width}×${f.height}px（${f.bytes} 字节）`).join('\n')))
          : textOut(`《${v.title}》已渲染 ${v.rendered.length} 页为 PNG（保存在本机插件缓存目录，可直接用看图工具打开）：\n` + v.rendered.map((r) => `- 第 ${r.page} 页 → ${r.path}（${r.width}×${r.height}px）`).join('\n')),
      },
      execute: wrap('渲染 PDF 图片失败', async (args, exec) => {
        const item = await findItem(String(args.itemKey ?? '').trim().toUpperCase())
        const pdfjs = await getPdfjs()
        const bytes = new Uint8Array(await fsp.readFile(item.pdfPath))
        const doc = await pdfjs.getDocument({ data: bytes, useWorkerFetch: false, isEvalSupported: false, useSystemFonts: true }).promise
        markRead(exec, item.itemKey)
        try {
          const total = doc.numPages
          let lo = 1; let hi = 1
          if (args.pages) { const m = String(args.pages).match(/^(\d+)(?:\s*-\s*(\d+))?$/); if (!m) throw new Error('pages 格式应为 "3" 或 "3-7"'); lo = Number(m[1]); hi = m[2] ? Number(m[2]) : lo }
          if (lo < 1 || hi < lo || hi > total) throw new Error(`页码范围无效（全文 ${total} 页）`)
          if (args.max_pages !== undefined && (!Number.isFinite(Number(args.max_pages)) || Number(args.max_pages) < 1)) throw new Error('max_pages 必须是不小于 1 的数字')
          const maxPages = Math.min(8, Math.trunc(Number(args.max_pages) || 4))
          const pageNos = []; for (let p = lo; p <= hi && pageNos.length < maxPages; p += 1) pageNos.push(p)
          if (args.mode === 'figures') {
            const minSize = Math.min(4096, Math.max(1, Number(args.min_size) || 48))
            const maxImages = Math.min(40, Math.max(1, Number(args.max_images) || 12))
            const figures = []
            for (const p of pageNos) {
              const page = await doc.getPage(p)
              try {
                const ops = await page.getOperatorList()
                for (let i = 0; i < ops.fnArray.length; i += 1) {
                  const fn = ops.fnArray[i]
                  if (fn !== pdfjs.OPS.paintImageXObject && fn !== pdfjs.OPS.paintInlineImageXObject) continue
                  const arg = ops.argsArray[i]?.[0]
                  let img = null
                  if (typeof arg === 'string') { try { img = page.objs.get(arg) } catch { img = null } } else if (arg && typeof arg === 'object') img = arg
                  if (!img || !img.width || !img.height) continue
                  if (img.width < minSize || img.height < minSize) continue
                  figures.push({ page: p, width: img.width, height: img.height, bytes: img.data?.length ?? img.bitmap?.width ?? 0 })
                  if (figures.length >= maxImages) break
                }
              } finally { page.cleanup?.() }
              if (figures.length >= maxImages) break
            }
            return { mode: 'figures', itemKey: item.itemKey, title: item.title, pageCount: total, pagesProcessed: pageNos, figures }
          }
          if (args.dpi !== undefined && (!Number.isFinite(Number(args.dpi)) || Number(args.dpi) < 36)) throw new Error('dpi 必须是不小于 36 的数字')
          const dpi = Math.min(200, Math.trunc(Number(args.dpi) || 110))
          const outDir = path.join(cacheDir, 'pdf-images'); await fsp.mkdir(outDir, { recursive: true })
          const rendered = []
          for (const p of pageNos) {
            const page = await doc.getPage(p)
            try {
              const base = page.getViewport({ scale: 1 })
              const vp = page.getViewport({ scale: dpi / 72 })
              const canvasFactory = doc.canvasFactory
              const { canvas, context } = canvasFactory.create(Math.ceil(vp.width), Math.ceil(vp.height))
              await page.render({ canvasContext: context, viewport: vp, canvas }).promise
              const png = canvas.toBuffer('image/png')
              const file = path.join(outDir, `${item.itemKey}-p${p}.png`)
              await fsp.writeFile(file, png)
              rendered.push({ page: p, path: file, width: Math.ceil(vp.width), height: Math.ceil(vp.height), pageWidthPt: base.width, pageHeightPt: base.height })
            } finally { page.cleanup?.() }
          }
          return { mode: 'pages', itemKey: item.itemKey, title: item.title, pageCount: total, rendered }
        } finally { await doc.destroy?.() }
      }),
    }),
  ]
}

export { searchFulltext, enrichWithPages }
