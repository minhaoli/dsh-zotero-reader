/**
 * 迁移后的 Zotero 工具集合（统一 zotero_* 命名）。
 *
 * 本文件只负责「工具外壳」：参数 schema、把异常翻成可读错误、把结果 render 成模型可读文本。
 * 真正的读写逻辑在：
 *   - host/zotero-read.js  本地 SQLite 快照只读查询（whoami / search_items / get_item / ...）
 *   - host/zotero.js       既有整库索引与快照
 *   - host/fulltext.js     Zotero 自建 FTS 全文索引
 *   - host/annotations.js + annotations-fallback.js  既有批注本地优先 / 云端回退写入
 *   - host/semantic.js     向量索引与语义检索（可选）
 *   - host/zotero-cloud.js 云端 Web API 原语
 *
 * 约束：所有输出必须是可无损 JSON 往返的纯数据（不含 undefined / 函数 / BigInt）。
 */
import { defineTool } from './define-tool.js'
import * as read from './zotero-read.js'

const ZKEY = 'itemKey 是 Zotero 的 8 位 key。回答里引用某篇文献时，写成 zotero://<itemKey>（例如 zotero://ABCD1234），前端会渲染成可点击的「打开阅读」入口。'

/** 把任意异常翻成带分类前缀的 Error（工具层统一错误出口）。 */
export function toolError(prefix, error) {
  const message = error instanceof Error ? error.message : String(error)
  const e = new Error(`${prefix}：${message}`)
  e.cause = error
  return e
}

function textOut(text) {
  return [{ type: 'text', text }]
}

function metaLine(item) {
  return [item.authors?.slice(0, 3).join(', '), item.year, item.publication].filter(Boolean).join(' · ')
}

function sessionIdOf(exec) {
  return exec?.sessionId ?? exec?.agent?.id ?? exec?.agent?.session?.id ?? exec?.agentId ?? ''
}

/* ============================================================ 本地只读 */

export function createReadTools({ settings, cacheDir, hooks = {} }) {
  const wrap = (fn) => async (args = {}, exec) => {
    try { return await fn(args, exec) } catch (e) { throw toolError('Zotero 本地库查询失败', e) }
  }

  return [
    defineTool({
      name: 'zotero_whoami',
      host: 'independent',
      description: '查看当前 Zotero 身份与本地库状态：userID、用户名、邮箱、条目总数、回收站条目数、数据目录与 schema 版本。只读。',
      parameters: {},
      output: {
        schema: { type: 'object', properties: {} },
        render: (_a, v) => textOut(`Zotero 身份：${v.username || '(未登录)'}${v.userID ? ` (userID ${v.userID})` : ''}${v.email ? ` <${v.email}>` : ''}\n本地库：${v.itemsTotal} 条记录，回收站 ${v.itemsInTrash} 条；数据目录 ${v.dataDir}；schema v${v.schemaVersion ?? '?'}\n仅个人库；群组库未启用。`),
      },
      execute: wrap(async () => read.whoami({ settings, cacheDir })),
    }),

    defineTool({
      name: 'zotero_search_items',
      host: 'independent',
      description:
        '搜索或列出本机 Zotero 文献库里的条目，返回带 itemKey 的条目摘要。用户让你找文献、问「我库里有没有 X」「有哪些讲 Y 的论文」时用它。'
        + '数据来自 Zotero 本地库本身（不是联网搜索），只返回用户真正收藏的文献。'
        + '它搜索整个文献库，命中不会进入「本次已读」；如果用户限定在本次对话已经读过的文章里找，不要用本工具，改用 zotero_search_read_items。'
        + '支持 q / qmode / itemType / tag / collectionKey / since / sort / direction / start / limit / top / includeTrashed。'
        + ZKEY,
      parameters: {
        q: { type: 'string', description: '关键词（匹配标题、作者、年份、期刊、摘要、标签、专题名；多个词是 AND）。留空则列出条目。' },
        qmode: { type: 'string', enum: ['everything', 'titleCreatorYear'], description: '搜索范围：everything（默认，含摘要/标签/专题）或 titleCreatorYear（只搜标题/作者/年份）。' },
        itemType: { type: 'string', description: '按条目类型过滤，如 journalArticle、book、preprint；多个用 || 连接。不填默认只列顶层文献（排除附件/笔记/批注）。' },
        tag: { type: 'string', description: '按标签名精确过滤（忽略大小写）：tag、-tag（排除）、tag1 && tag2（同时具备）。' },
        collectionKey: { type: 'string', description: '限定在某个 Zotero 专题（8 位 key 或专题名）内，含其子专题。' },
        since: { type: 'integer', description: '只返回版本号大于 since 的条目（增量同步用）。' },
        sort: { type: 'string', enum: ['dateModified', 'dateAdded', 'title', 'year'], description: '排序字段，默认 dateModified。' },
        direction: { type: 'string', enum: ['asc', 'desc'], description: '排序方向，默认 desc。' },
        start: { type: 'integer', description: '分页起点，默认 0。', minimum: 0 },
        limit: { type: 'integer', description: '返回条数，默认 25，最多 100。', minimum: 1, maximum: 100 },
        top: { type: 'boolean', description: '只列顶层文献，不含附件/笔记/子项（默认不限制；显式给 top:true 时开启）。' },
        includeTrashed: { type: 'boolean', description: '是否包含回收站里的条目，默认 false。' },
      },
      output: {
        schema: { type: 'object', properties: {} },
        render: (_a, v) => {
          if (v.items.length === 0) return textOut(v.note ? `Zotero：${v.note}` : 'Zotero 库里没有匹配的条目。')
          const lines = v.items.map((item) => `- [${item.title}](zotero://${item.key})${metaLine(item) ? ` — ${metaLine(item)}` : ''}`)
          return textOut(`在 Zotero 库里找到 ${v.total} 条，显示第 ${v.start + 1}–${v.start + v.items.length} 条：\n${lines.join('\n')}`)
        },
      },
      execute: wrap(async (args) => read.searchItems({ settings, cacheDir, args })),
    }),

    defineTool({
      name: 'zotero_search_read_items',
      host: 'independent',
      description:
        '只搜索或列出当前对话里已经阅读过的 Zotero 文章（本次已读）：包括在右侧栏打开过 PDF 的文章，以及助手用 zotero_get_fulltext / zotero_ask_paper / zotero_pdf_images 实际读取过的文章。'
        + '范围仅限当前会话的已读记录，不会搜索整个 Zotero 文献库，也不会命中本次对话之外的文章；普通 zotero_search_items / zotero_semantic_search 的搜索命中不会加入这里。'
        + '用户说「在本次搜索范围内找」「从本次对话读过的文章里找」「已读文章有哪些」时用本工具，不要用 zotero_search_items 代替。'
        + '支持 q（只在这批已读文章内按关键词过滤，留空则列出全部已读）和 limit（默认 50，最多 200）。' + ZKEY,
      parameters: {
        q: { type: 'string', description: '只在当前对话已读的文章里过滤：匹配标题、作者、年份、期刊、专题（多个词是 AND）。留空返回全部已读。' },
        limit: { type: 'integer', description: '返回条数，默认 50，最多 200。', minimum: 1, maximum: 200 },
      },
      output: {
        schema: { type: 'object', properties: {} },
        render: (_a, v) => {
          if (v.items.length === 0) {
            return textOut(v.q
              ? `本次对话已读的文章里没有匹配「${v.q}」的条目。`
              : '本次对话还没有已读的 Zotero 文章。先在右侧栏打开一篇 PDF，或让助手读取全文/问答/看图；普通的 zotero_search_items 搜索命中不会加入已读列表。')
          }
          const lines = v.items.map((item) => {
            const when = item.readAt ? ` · 阅读于 ${new Date(item.readAt).toISOString().replace('T', ' ').slice(0, 16)} UTC` : ''
            return `- [${item.title}](zotero://${item.key})${metaLine(item) ? ` — ${metaLine(item)}` : ''}${when}`
          })
          return textOut(`本次对话已读 ${v.total} 篇${v.q ? `（匹配「${v.q}」）` : ''}，显示 ${v.items.length} 篇：\n${lines.join('\n')}`)
        },
      },
      execute: wrap(async (args, exec) => {
        const sessionId = sessionIdOf(exec)
        if (!sessionId) throw new Error('zotero_search_read_items 只能在会话内调用（缺少当前 agent 上下文）')
        const records = (await hooks.readItems?.(sessionId)) ?? []
        const q = String(args.q ?? '').trim()
        if (records.length === 0) return { total: 0, items: [], q }
        if (typeof hooks.library !== 'function') throw new Error('读取 Zotero 文献库失败：缺少 library 提供者')
        const lib = await hooks.library()
        const byKey = new Map((lib.items ?? []).map((item) => [item.itemKey, item]))
        const terms = q.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)
        let items = records
          .map((record) => {
            const item = byKey.get(record.key)
            if (!item) return null
            return {
              key: item.itemKey,
              title: item.title,
              authors: (item.creators ?? []).slice(0, 4),
              year: item.year,
              publication: item.publication,
              collections: item.collections ?? [],
              dateAdded: item.dateAdded ?? '',
              readAt: record.readAt ?? null,
            }
          })
          .filter(Boolean)
        if (terms.length > 0) {
          items = items.filter((item) => {
            const hay = `${item.title} ${item.publication} ${item.authors.join(' ')} ${item.collections.join(' ')} ${item.year}`.toLowerCase()
            return terms.every((term) => hay.includes(term))
          })
        }
        items.sort((a, b) => (b.readAt ?? 0) - (a.readAt ?? 0))
        const limit = Math.min(200, Math.max(1, Math.trunc(Number(args.limit)) || 50))
        return { total: items.length, items: items.slice(0, limit), q }
      }),
    }),

    defineTool({
      name: 'zotero_get_item',
      host: 'independent',
      description: '读取 Zotero 单条条目的完整记录：全部字段、作者（含 creatorType）、标签、专题、关系、版本、回收站状态、附件与子笔记。itemKey 给父条目或附件 key 均可。',
      parameters: {
        itemKey: { type: 'string', required: true, description: 'Zotero 8 位条目 key。' },
        include_children: { type: 'boolean', description: '是否带附件与子笔记（默认 true）。' },
      },
      output: {
        schema: { type: 'object', properties: {} },
        render: (_a, v) => {
          const lines = [`# ${v.fields.title ?? '(无标题)'}`, `key: ${v.key} · 类型: ${v.itemType} · 版本: ${v.version}${v.inTrash ? ' · 在回收站' : ''}`]
          if (v.creators.length) lines.push(`作者: ${v.creators.map((c) => `${c.name}（${c.creatorType}）`).join('; ')}`)
          const skip = new Set(['title', 'abstractNote'])
          for (const [k, val] of Object.entries(v.fields)) if (!skip.has(k)) lines.push(`${k}: ${val}`)
          if (v.tags.length) lines.push(`标签: ${v.tags.map((t) => t.tag + (t.type === 'automatic' ? '(自动)' : '')).join(', ')}`)
          if (v.collections.length) lines.push(`专题: ${v.collections.map((c) => c.name).join(' / ')}`)
          if (v.attachments?.length) lines.push(`附件: ${v.attachments.map((a) => `${a.key} ${a.title} [${a.contentType}]`).join('; ')}`)
          if (v.notes?.length) lines.push(`笔记: ${v.notes.map((n) => `${n.key} ${n.title}`).join('; ')}`)
          return textOut(lines.join('\n'))
        },
      },
      execute: wrap(async (args) => read.getItem({ settings, cacheDir, args })),
    }),

    defineTool({
      name: 'zotero_list_collections',
      host: 'independent',
      description: '列出 Zotero 个人库的专题（收藏夹）：key、名称、完整层级路径、父专题 key、条目数。支持按名称子串过滤与分页。',
      parameters: {
        q: { type: 'string', description: '只列名称或路径包含该子串的专题。' },
        limit: { type: 'integer', description: '默认 200，最多 1000。', minimum: 1, maximum: 1000 },
        start: { type: 'integer', description: '分页起点。', minimum: 0 },
      },
      output: {
        schema: { type: 'object', properties: {} },
        render: (_a, v) => v.collections.length === 0 ? textOut('没有匹配的专题。')
          : textOut(`共 ${v.total} 个专题：\n` + v.collections.map((c) => `- ${c.path}（${c.key}，${c.itemCount} 条）`).join('\n')),
      },
      execute: wrap(async (args) => read.listCollections({ settings, cacheDir, args })),
    }),

    defineTool({
      name: 'zotero_list_tags',
      host: 'independent',
      description: '列出 Zotero 个人库里的标签及使用次数，支持子串过滤。',
      parameters: {
        q: { type: 'string', description: '只列名称包含该子串的标签。' },
        limit: { type: 'integer', description: '默认 100，最多 500。', minimum: 1, maximum: 500 },
      },
      output: {
        schema: { type: 'object', properties: {} },
        render: (_a, v) => v.tags.length === 0 ? textOut('没有匹配的标签。')
          : textOut(`共 ${v.total} 个标签：\n` + v.tags.map((t) => `- ${t.name}（${t.count} 条${t.automatic ? '，含自动标签' : ''}）`).join('\n')),
      },
      execute: wrap(async (args) => read.listTags({ settings, cacheDir, args })),
    }),

    defineTool({
      name: 'zotero_saved_searches',
      host: 'independent',
      description: '管理 Zotero 的「保存的搜索」：list 列出条件（读本地库）；create / delete 通过 Zotero Web API 云端写入（需要带写权限的 ZOTERO_API_KEY）。它只保存搜索条件，不执行搜索；要取结果用 zotero_search_items。',
      parameters: {
        action: { type: 'string', enum: ['list', 'create', 'delete'], description: '默认 list。' },
        name: { type: 'string', description: 'create 时必填：保存的搜索名称。' },
        conditions: { type: 'array', description: 'create 时必填：条件数组，每项 { condition, operator, value }。', items: { type: 'object', properties: { condition: { type: 'string' }, operator: { type: 'string' }, value: { type: 'string' } } } },
        key: { type: 'string', description: 'delete 时必填：保存的搜索的 8 位 key。' },
      },
      output: {
        schema: { type: 'object', properties: {} },
        render: (_a, v) => v.savedSearches ? (v.savedSearches.length === 0 ? textOut('本地库里没有保存的搜索。') : textOut(v.savedSearches.map((s) => `- ${s.name}（${s.key}）：` + s.conditions.map((c) => `${c.condition} ${c.operator} ${c.value}`).join('; ')).join('\n'))) : textOut(JSON.stringify(v)),
      },
      execute: wrap(async (args) => {
        const action = String(args.action ?? 'list').toLowerCase()
        if (action === 'list') return read.savedSearches({ settings, cacheDir, args })
        const cloud = hooks.cloud
        if (!cloud?.request) throw new Error('保存的搜索创建 / 删除需要 Zotero 云端写入；当前运行实例未启用云端写入通道。')
        const identity = await cloud.identity()
        if (identity.canWrite !== true) throw new Error('当前 Zotero API key 只有读权限，保存的搜索需要允许写入的 key。')
        return read.savedSearches({ settings, cacheDir, args, cloud: { request: (req) => cloud.request({ ...req, apiKey: identity.apiKey, userID: identity.userID }) } })
      }),
    }),

    defineTool({
      name: 'zotero_schema',
      host: 'independent',
      description: '查询 Zotero 数据模型：不带 itemType 返回全部条目类型名；带 itemType 返回该类型允许的字段名与创建者类型。构造或校验新条目前用它确认字段名。',
      parameters: { itemType: { type: 'string', description: '如 journalArticle、book、preprint、report。' } },
      output: {
        schema: { type: 'object', properties: {} },
        render: (_a, v) => v.itemTypes ? textOut(`Zotero 条目类型（${v.itemTypes.length}）：${v.itemTypes.join(', ')}`)
          : textOut(`${v.itemType} 的字段：${v.fields.join(', ')}\n创建者类型：${v.creatorTypes.join(', ')}`),
      },
      execute: wrap(async (args) => read.schema({ settings, cacheDir, args })),
    }),

    defineTool({
      name: 'zotero_sync',
      host: 'independent',
      description: '只读查看 Zotero 本地库的版本信息：给定 since 时返回此后版本号变大的条目 / 专题 / 保存的搜索 key → version 映射。不修改任何数据；云端删除日志请用 Zotero Web API。',
      parameters: { since: { type: 'integer', description: '库版本号，默认 0（返回全部）。', minimum: 0 } },
      output: {
        schema: { type: 'object', properties: {} },
        render: (_a, v) => textOut(`本地库最新版本 ${v.latestVersion}；since=${v.since} 之后变化：条目 ${Object.keys(v.items).length}、专题 ${Object.keys(v.collections).length}、保存的搜索 ${Object.keys(v.savedSearches).length}。`),
      },
      execute: wrap(async (args) => read.sync({ settings, cacheDir, args })),
    }),
  ]
}

export { read }
