/**
 * 语义检索与向量索引工具：zotero_semantic_search / zotero_index。
 *
 * 只做工具外壳（schema / render / 错误包装），逻辑全部在 host/semantic.js。
 * 返回值必须是可无损 JSON 往返的纯数据，render 只读其中的纯字段。
 */
import { defineTool } from './define-tool.js'
import { semanticSearch, manageIndex } from './semantic.js'

const textOut = (text) => [{ type: 'text', text }]

function wrap(prefix, fn) {
  return async (args = {}, exec) => {
    try {
      return await fn(args, exec)
    } catch (e) {
      const err = new Error(`${prefix}：${e instanceof Error ? e.message : String(e)}`)
      err.cause = e
      throw err
    }
  }
}

function renderSemantic(v) {
  const lines = []
  lines.push(`语义检索「${v.query}」（模式 ${v.mode}，命中 ${v.total} 条）`)
  if (v.degraded) lines.push('（语义通道不可用，本次已降级为关键词检索）')
  if (v.note) lines.push(`提示：${v.note}`)
  if (!Array.isArray(v.results) || v.results.length === 0) {
    lines.push('（没有结果）')
    return textOut(lines.join('\n'))
  }
  lines.push('')
  v.results.forEach((r, i) => {
    const page = Number.isFinite(Number(r.page)) && Number(r.page) > 0 ? `，第 ${r.page} 页` : ''
    const via = r.source === 'both' ? '向量+关键词' : (r.source === 'keyword' ? '关键词' : '向量')
    const passage = r.passageSource ? `，段落来源：${r.passageSource === 'metadata' ? '元数据（metadata）' : r.passageSource === 'fulltext' ? 'PDF 正文（fulltext）' : r.passageSource === 'note' ? '笔记（note）' : r.passageSource === 'annotation' ? '批注（annotation）' : r.passageSource}${r.passages > 1 ? `，共 ${r.passages} 段` : ''}` : ''
    lines.push(`${i + 1}. 《${r.title || '(无标题)'}》 [${r.itemKey}] 来源：${via}${passage}${page}，分数 ${r.score}`)
    if (r.snippet) lines.push(`   ${r.snippet}`)
  })
  return textOut(lines.join('\n'))
}

function renderIndex(v) {
  const lines = []
  if (v.action === 'libraries') {
    lines.push(`语义索引库（${v.libraries?.length ?? 0} 个）：`)
    for (const lib of v.libraries ?? []) {
      const flags = [lib.readonly ? '只读' : '可读写']
      if (lib.exists === false) flags.push('尚未建立')
      if (lib.compatible === false) flags.push('模型不匹配')
      if (lib.error) flags.push(lib.error)
      lines.push(`- ${lib.id}：${lib.path}（${flags.join('，')}）`)
      lines.push(`  passages ${lib.passages}，items ${lib.items}，embedder ${lib.embedderId || '—'}，dim ${lib.dim || '—'}，fulltext ${lib.fulltext ? '是' : '否'}`)
    }
    if (v.note) lines.push(`提示：${v.note}`)
    return textOut(lines.join('\n'))
  }
  const head = `语义索引 ${v.action}：${v.indexDir}`
  lines.push(head)
  if (v.action === 'status') {
    lines.push(v.exists ? `已建立：passages ${v.passages}，items ${v.items}，embedder ${v.embedderId || '—'}，dim ${v.dim || '—'}，fulltext ${v.fulltext ? '是' : '否'}，paused ${v.paused ? '是' : '否'}` : '索引尚未建立。')
    if (v.lastBuiltAt) lines.push(`最近构建：${v.lastBuiltAt}`)
    if (v.stale) lines.push(`需要重建：${v.staleReason || '模型不匹配'}`)
    if (v.running) lines.push('有更新正在运行（包括正在等待手动索引操作结束的定时更新）。')
    if (v.autoUpdate) {
      const a = v.autoUpdate
      const state = { idle: '等待下次检查', checking: '正在检查/更新', stopping: '正在停止', paused: '已暂停', stopped: '已停止（需手动恢复）', uninitialized: '尚未构建（需手动 build）', incompatible: '模型不匹配或索引损坏（需手动重建）', unavailable: '后台更新不可用', error: '错误', deferred: '等待其他索引任务', disabled: '未开启' }
      const once = a.once === true || a.interval === 'inf'
      const cadence = once ? '仅在启动后检查一次，不再定时' : `每 ${a.interval || '1h'} 检查一次`
      lines.push(`定时更新：${state[a.state] ?? a.state}，${cadence}，仅更新已建成的自建索引。`)
      if (a.nextRunAt) lines.push(`下次检查：${new Date(a.nextRunAt).toISOString()}`)
      if (a.lastSuccessAt) lines.push(`最近自动更新：${a.lastSuccessAt}`)
      if (a.error) lines.push(`自动更新提示：${a.error}`)
    }
  } else if (v.action === 'pause' || v.action === 'resume' || v.action === 'stop') {
    if (v.paused !== undefined) lines.push(`paused ${v.paused ? '是' : '否'}`)
    if (v.stopped !== undefined) lines.push(`stopped ${v.stopped ? '是' : '否'}`)
    if (v.running !== undefined) lines.push(`running ${v.running ? '是' : '否'}`)
  } else {
    lines.push(`处理条目 ${v.processedItems ?? 0}，嵌入段落 ${v.embeddedPassages ?? 0}，跳过 ${v.skippedItems ?? 0}，清理已删条目 ${v.removedItems ?? 0}`)
    if (v.passages !== undefined) lines.push(`当前索引：passages ${v.passages}，items ${v.items}，embedder ${v.embedderId || '—'}，dim ${v.dim || '—'}，fulltext ${v.fulltext ? '是' : '否'}`)
    if (v.stopped) lines.push('已停止（可再次 build/update 继续）')
    if (v.paused) lines.push('已暂停（resume 后再次 build/update 继续）')
    if (v.lastBuiltAt) lines.push(`最近构建：${v.lastBuiltAt}`)
  }
  if (v.note) lines.push(`提示：${v.note}`)
  return textOut(lines.join('\n'))
}

/**
 * @param {object} deps
 * @param {object} deps.settings 已归一化的设置（含解析后的 embeddingApiKey）
 * @param {string} deps.cacheDir 插件缓存目录
 * @param {string} [deps.dataDir] 本机数据目录（默认 ~/.dsh-zotero-reader）
 * @param {Function} [deps.fetchImpl] 可注入的 fetch（测试用桩）
 * @returns {[object, object]}
 */
export function createSemanticTools({ settings = {}, cacheDir = '', dataDir, fetchImpl, libraryProvider, keywordProvider, sleep, timeoutMs, autoStatus } = {}) {
  const toolSemanticSearch = defineTool({
    name: 'zotero_semantic_search',
    host: 'independent',
    description:
      '按语义检索 Zotero 个人库里的文献与（可选）PDF 正文：把查询用 embedding 模型转向量，在本地语义索引里按余弦相似度取最相关的条目。'
      + 'mode=hybrid（默认，同 auto）同时跑向量与关键词并按 RRF 融合；semantic 只用向量（索引未建、嵌入器/维度不匹配或 embedding 失败时直接报错，不静默退回关键词）；keyword 只用关键词（Zotero 全文索引或标题/摘要匹配）。'
      + 'hybrid/auto 在语义通道不可用时降级为关键词并在结果里标 degraded 与 note。还没有索引时先调用 zotero_index action:"build"。按条目去重，保留最佳段落与段落来源 passageSource（metadata/fulltext/note/annotation）。不会返回向量本身。'
      + '它搜索整个已建索引；如果用户限定「本次搜索 / 本次对话读过的文章」，请改用 zotero_search_read_items。',
    parameters: {
      query: { type: 'string', required: true, description: '要检索的内容（自然语言问题或关键词均可）。' },
      limit: { type: 'integer', description: '最多返回多少条结果，1–50，默认 10。', minimum: 1, maximum: 50, default: 10 },
      mode: {
        type: 'string',
        enum: ['hybrid', 'auto', 'semantic', 'keyword'],
        description: '检索模式：hybrid（默认，auto 为别名）=向量+关键词 RRF 融合，语义不可用时降级关键词；semantic=仅向量，不可用时直接报错；keyword=仅关键词。',
        default: 'hybrid',
      },
      fulltext: { type: 'boolean', description: '是否包含 PDF 正文段落；不传时按索引构建时的 semanticIndexFulltext 设置。' },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          mode: { type: 'string', enum: ['hybrid', 'auto', 'semantic', 'keyword'] },
          results: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                itemKey: { type: 'string' },
                title: { type: 'string' },
                snippet: { type: 'string' },
                score: { type: 'number' },
                source: { type: 'string', enum: ['vector', 'keyword', 'both'] },
                passageSource: { type: 'string' },
                passages: { type: 'integer' },
                page: { type: 'integer' },
              },
            },
          },
          total: { type: 'integer' },
          note: { type: 'string' },
          degraded: { type: 'boolean' },
        },
      },
      render: (_a, v) => renderSemantic(v),
    },
    execute: wrap('语义检索失败', async (args) => semanticSearch({
      settings, cacheDir, dataDir, args, fetchImpl, libraryProvider, keywordProvider, sleep, timeoutMs,
    })),
  })

  const toolIndex = defineTool({
    name: 'zotero_index',
    host: 'independent',
    description:
      '管理本地语义索引（默认位于 dataDir/semantic-index，也可用 semanticIndexDir 指定）：'
      + 'build 建立或续建（只嵌入缺失/变化的条目，可分批、可断点续建）、update 只处理新增/变化的条目并清理已删除条目、refresh 清空重建、'
      + 'status 查看状态、pause/resume/stop 控制构建、libraries 列出索引库（含只读复用的既有 Zoteus 索引）。'
      + '需要先在设置里配置 embedding API key（embeddingApiKeyEnv 指向的环境变量）。',
    parameters: {
      action: {
        type: 'string',
        enum: ['build', 'update', 'refresh', 'status', 'stop', 'pause', 'resume', 'libraries'],
        description: '要执行的管理动作，默认 status。',
        default: 'status',
      },
      limit: { type: 'integer', description: 'build/update 时本次最多处理多少条目；0 或省略表示全部。', minimum: 0 },
      fulltext: { type: 'boolean', description: '是否把 PDF 正文也切块纳入索引；不传时按设置 semanticIndexFulltext（默认否）。' },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['build', 'update', 'refresh', 'status', 'stop', 'pause', 'resume', 'libraries'] },
          indexDir: { type: 'string' },
          exists: { type: 'boolean' },
          passages: { type: 'integer' },
          items: { type: 'integer' },
          processedItems: { type: 'integer' },
          embeddedPassages: { type: 'integer' },
          skippedItems: { type: 'integer' },
          removedItems: { type: 'integer' },
          embedderId: { type: 'string' },
          dim: { type: 'integer' },
          fulltext: { type: 'boolean' },
          paused: { type: 'boolean' },
          stopped: { type: 'boolean' },
          stale: { type: 'boolean' },
          staleReason: { type: 'string' },
          lastBuiltAt: { type: 'string' },
          running: { type: 'boolean' },
          autoUpdate: { type: 'object' },
          note: { type: 'string' },
          libraries: { type: 'array', items: { type: 'object' } },
        },
      },
      render: (_a, v) => renderIndex(v),
    },
    execute: wrap('管理语义索引失败', async (args) => manageIndex({
      settings, cacheDir, dataDir, args, fetchImpl, libraryProvider, sleep, timeoutMs, autoStatus,
    })),
  })

  return [toolSemanticSearch, toolIndex]
}
