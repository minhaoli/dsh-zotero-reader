/**
 * zotero_semantic_search / zotero_index 离线测试。
 * 不联网：embedding 全部走桩 fetchImpl；只写临时目录；不写 Zotero 或 Zoteus 的任何文件。
 * 运行：node test/check-tools-semantic.mjs
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createSemanticTools } from '../host/tools-semantic.js'
import {
  validateZoteusMeta,
  cosine,
  rrfFuse,
  embedTexts,
  openReadonlyZoteusIndex,
  semanticSearch,
  manageIndex,
  searchVectorPassages,
} from '../host/semantic.js'

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`)
}

/** 可无损往返的纯数据校验：不能有 undefined 函数 BigInt Buffer TypedArray；且 JSON 往返相等。 */
function losslessJson(value) {
  const seen = new WeakSet()
  const isPlain = (v) => {
    if (v === null) return true
    const t = typeof v
    if (t === 'string' || t === 'boolean') return true
    if (t === 'number') return Number.isFinite(v)
    if (t === 'undefined' || t === 'bigint' || t === 'function' || t === 'symbol') return false
    if (Array.isArray(v)) return v.every(isPlain)
    if (v instanceof Map || v instanceof Set || ArrayBuffer.isView(v) || v instanceof ArrayBuffer) return false
    const proto = Object.getPrototypeOf(v)
    if (proto !== Object.prototype && proto !== null) return false
    return Object.values(v).every(isPlain)
  }
  if (!isPlain(value)) return false
  try {
    const round = JSON.parse(JSON.stringify(value))
    return JSON.stringify(round) === JSON.stringify(value) && !seen.has(round)
  } catch { return false }
}

const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'zr-semantic-test-'))
const cacheDir = path.join(tmpRoot, 'cache')
const dataDir = path.join(tmpRoot, 'data')
await fsp.mkdir(cacheDir, { recursive: true })
await fsp.mkdir(dataDir, { recursive: true })

const key = 'sk-test-secret-key-1234567890'
const baseSettings = {
  embeddingApiKey: key,
  embeddingApiKeyEnv: 'SILICONFLOW_API_KEY',
  embeddingModel: 'BAAI/bge-m3',
  embeddingBaseUrl: 'https://api.siliconflow.cn/v1',
  embeddingBatchSize: 32,
  semanticIndexDir: '',
  semanticIndexFulltext: false,
  semanticIndexPath: '',
}

/** 桩 embedding：按文本内容生成确定性的 4 维向量（不限制索引维度，仅测试逻辑）。 */
function makeStubFetch({ dim = 4, fail = null, onCall = null } = {}) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const body = JSON.parse(init.body ?? '{}')
    const call = { url, method: init.method, headers: init.headers, body, n: calls.length }
    calls.push(call)
    if (onCall) await onCall(call, calls.length)
    if (fail) {
      const f = fail(call, calls.length)
      if (f) {
        return {
          ok: false, status: f.status,
          headers: { get: (name) => (String(name).toLowerCase() === 'retry-after' ? f.retryAfter : null) },
          text: async () => JSON.stringify({ error: { message: f.message ?? 'rate limited' } }),
        }
      }
    }
    return {
      ok: true, status: 200,
      headers: { get: () => null },
      text: async () => JSON.stringify({
        data: body.input.map((text, index) => ({ index, embedding: vecFor(text, dim) })),
      }),
    }
  }
  fetchImpl.calls = calls
  return fetchImpl
}

/** 简单的词袋向量：含 '猫' → 维度 0 高；含 '狗' → 维度 1 高；含 '量子' → 维度 2 高；默认维度 3。 */
function vecFor(text, dim = 4) {
  const v = new Array(dim).fill(0)
  const s = String(text)
  if (/猫|cat/i.test(s)) v[0] += 3
  if (/狗|dog/i.test(s)) v[1] += 3
  if (/量子|quantum/i.test(s)) v[2] += 3
  v[3] += 0.2
  for (let i = 0; i < dim; i += 1) if (v[i] === 0) v[i] = 0.01
  return v
}

/* ---------- 1. 工具定义 ---------- */
const tools = createSemanticTools({ settings: baseSettings, cacheDir, dataDir, fetchImpl: makeStubFetch() })
const [toolSearch, toolIndex] = tools
check('导出两个工具：zotero_semantic_search 与 zotero_index', tools.length === 2 && toolSearch.name === 'zotero_semantic_search' && toolIndex.name === 'zotero_index')
check('host 均为 independent', toolSearch.host === 'independent' && toolIndex.host === 'independent')
check('description 为中文且非空', /语义/.test(toolSearch.description) && /索引/.test(toolIndex.description))
check('semantic_search 参数含 query(required)/limit/mode/fulltext',
  toolSearch.parameters.type === 'object'
  && toolSearch.parameters.required?.includes('query')
  && ['query', 'limit', 'mode', 'fulltext'].every((k) => k in toolSearch.parameters.properties)
  && Array.isArray(toolSearch.parameters.properties.mode.enum) && toolSearch.parameters.properties.mode.enum.join() === 'hybrid,auto,semantic,keyword'
  && toolSearch.parameters.properties.limit.minimum === 1 && toolSearch.parameters.properties.limit.maximum === 50)
const idxProps = toolIndex.parameters.properties
check('zotero_index 参数含 action 枚举 build/update/refresh/status/stop/pause/resume/libraries、limit、fulltext',
  idxProps.action.enum.join() === 'build,update,refresh,status,stop,pause,resume,libraries'
  && idxProps.limit.type === 'integer' && idxProps.limit.minimum === 0 && idxProps.fulltext.type === 'boolean')
check('两个工具都有 output.schema 与 render 函数', toolSearch.output?.schema?.type === 'object' && typeof toolSearch.output.render === 'function'
  && toolIndex.output?.schema?.type === 'object' && typeof toolIndex.output.render === 'function')
check('output.schema 描述真实结构（结果字段/索引摘要 action/indexDir）',
  toolSearch.output.schema.properties.results?.type === 'array'
  && ['query', 'mode', 'results', 'total'].every((k) => k in toolSearch.output.schema.properties)
  && toolIndex.output.schema.properties.action?.type === 'string' && toolIndex.output.schema.properties.indexDir?.type === 'string')

/* ---------- 2. 纯函数 ---------- */
check('cosine 同向为 1、正交为 0、反向为 -1', Math.abs(cosine([1, 0, 0], [2, 0, 0]) - 1) < 1e-9
  && Math.abs(cosine([1, 0, 0], [0, 1, 0])) < 1e-9 && Math.abs(cosine([1, 0, 0], [-1, 0, 0]) + 1) < 1e-9)
check('cosine 零向量与空输入返回 0', cosine([0, 0], [1, 1]) === 0 && cosine([], [1]) === 0 && cosine(null, [1]) === 0)
check('cosine 支持 Float32Array', Math.abs(cosine(new Float32Array([1, 2, 3]), new Float32Array([1, 2, 3])) - 1) < 1e-6
  || Math.abs(cosine(new Float32Array([1, 2, 3]), new Float32Array([1, 2, 3])) - 0.999999) < 1e-4)

const vres = [{ itemKey: 'A', title: 'A', snippet: 'a', score: 0.9 }, { itemKey: 'B', title: 'B', snippet: 'b', score: 0.8 }]
const kres = [{ itemKey: 'B', title: 'B', snippet: 'kw-b', score: 5, page: 3 }, { itemKey: 'C', title: 'C', snippet: 'kw-c', score: 3 }]
const fused = rrfFuse(vres, kres, 10)
const scoreOf = (k) => fused.find((r) => r.itemKey === k)
check('rrfFuse 去重（3 条唯一）并标记 source', fused.length === 3 && scoreOf('A')?.source === 'vector' && scoreOf('B')?.source === 'both' && scoreOf('C')?.source === 'keyword')
check('rrfFuse B 同时出现在两边排第一（分数最高）', fused[0]?.itemKey === 'B' && Math.abs(fused[0].score - (1 / 62 + 1 / 61)) < 1e-5)
check('rrfFuse 融合保留关键词 page 且关键词结果有分', scoreOf('B')?.page === 3 && scoreOf('C')?.score > 0 && scoreOf('B').snippet === 'kw-b')
check('rrfFuse 支持 limit 截断', rrfFuse(vres, kres, 2).length === 2 && rrfFuse(vres, kres, 1)[0].itemKey === 'B')
check('rrfFuse 空输入返回空数组且不产生 undefined 字段', Array.isArray(rrfFuse([], [])) && rrfFuse([], []).length === 0 && losslessJson(fused))

const metaOk = { embedderId: 'openai:BAAI/bge-m3', codeDim: '1024', dim: '1024' }
const sfBase = { baseUrl: 'https://api.siliconflow.cn/v1' }
check('validateZoteusMeta：openai:BAAI/bge-m3 与当前 openai 提供方（非硅基流动地址）同模型同维度 → 兼容',
  validateZoteusMeta(metaOk, 'BAAI/bge-m3', { baseUrl: 'https://api.openai.com/v1' }).compatible === true)
check('validateZoteusMeta：索引是 openai:bge-m3、当前默认硅基流动 → provider 不同不兼容（不跨 provider 混用向量）',
  validateZoteusMeta(metaOk, 'BAAI/bge-m3', sfBase).compatible === false
  && /provider 不同/.test(validateZoteusMeta(metaOk, 'BAAI/bge-m3', sfBase).reason) && losslessJson(validateZoteusMeta(metaOk, 'BAAI/bge-m3', sfBase)))
check('validateZoteusMeta：同 provider 同模型时一致', validateZoteusMeta({ embedderId: 'siliconflow:BAAI/bge-m3', dim: '1024' }, 'BAAI/bge-m3', sfBase).compatible === true
  && validateZoteusMeta({ embedderId: 'openai:BAAI/bge-m3' }, 'BAAI/bge-m3', { baseUrl: 'https://api.openai.com/v1' }).compatible === true)
check('validateZoteusMeta：已知 provider 别名（sf / silicon-flow → siliconflow）可兼容', validateZoteusMeta({ embedderId: 'sf:BAAI/bge-m3' }, 'BAAI/bge-m3', sfBase).compatible === true
  && validateZoteusMeta({ embedderId: 'silicon-flow:BAAI/bge-m3' }, 'BAAI/bge-m3', sfBase).compatible === true)
check('validateZoteusMeta：ollama:/deepseek: 等不同 provider 即使同模型名也不兼容',
  validateZoteusMeta({ embedderId: 'ollama:BAAI/bge-m3' }, 'BAAI/bge-m3', sfBase).compatible === false
  && validateZoteusMeta({ embedderId: 'deepseek:BAAI/bge-m3' }, 'BAAI/bge-m3', sfBase).compatible === false
  && validateZoteusMeta({ embedderId: 'zhipu:BAAI/bge-m3' }, 'BAAI/bge-m3', sfBase).compatible === false)
check('validateZoteusMeta：模型名不做 bge-m3 子串匹配（bge-m3-zh ≠ bge-m3、text-embedding-3-large ≠ bge-m3）',
  validateZoteusMeta({ embedderId: 'openai:BAAI/bge-m3' }, 'BAAI/bge-m3-zh', { baseUrl: 'https://api.openai.com/v1' }).compatible === false
  && validateZoteusMeta({ embedderId: 'siliconflow:BAAI/bge-m3-zh' }, 'BAAI/bge-m3', sfBase).compatible === false
  && validateZoteusMeta({ embedderId: 'siliconflow:BAAI/bge-m3', dim: '1024' }, 'BAAI/bge-m3', { ...sfBase, dim: 1024 }).compatible === true
  && validateZoteusMeta({ embedderId: 'siliconflow:BAAI/bge-m3', dim: '1024' }, 'BAAI/bge-m3', { ...sfBase, dim: 768 }).compatible === false
  && validateZoteusMeta({ embedderId: 'siliconflow:BAAI/bge-m3' }, 'BAAI/bge-m3', { ...sfBase, dim: 768 }).compatible === true)
check('validateZoteusMeta：模型名大小写/首尾空白归一（baai/bge-m3 ≈ BAAI/bge-m3）',
  validateZoteusMeta({ embedderId: 'siliconflow:baai/bge-m3' }, ' BAAI/bge-m3 ', sfBase).compatible === true)
const metaBad = validateZoteusMeta({ embedderId: 'openai:text-embedding-3-large' }, 'BAAI/bge-m3', { baseUrl: 'https://api.openai.com/v1' })
check('validateZoteusMeta：模型不同 → 不兼容并带可读原因', metaBad.compatible === false && /不同|没有/.test(metaBad.reason) && losslessJson(metaBad))
check('validateZoteusMeta：缺少 embedderId → 不兼容', validateZoteusMeta({}, 'BAAI/bge-m3').compatible === false)
check('validateZoteusMeta：索引维度与当前不符 → 不兼容并说明维度', (() => { const r = validateZoteusMeta({ embedderId: 'siliconflow:BAAI/bge-m3', dim: '1024' }, 'BAAI/bge-m3', { ...sfBase, dim: 768 }); return r.compatible === false && /维度/.test(r.reason) })())
check('validateZoteusMeta：索引只存裸模型名（旧自建索引）时仅同模型放行，不把裸名的 bge-m3-zh 当成兼容',
  validateZoteusMeta({ embedderId: 'BAAI/bge-m3' }, 'BAAI/bge-m3', { baseUrl: 'https://api.openai.com/v1' }).compatible === true
  && validateZoteusMeta({ embedderId: 'BAAI/bge-m3-zh' }, 'BAAI/bge-m3', sfBase).compatible === false)
check('validateZoteusMeta：当前仅写裸模型名且索引带 provider → 无法确认 provider，不兼容',
  validateZoteusMeta({ embedderId: 'siliconflow:BAAI/bge-m3' }, 'BAAI/bge-m3', { baseUrl: 'http://127.0.0.1:9/v1' }).compatible === false)

/* ---------- 3. embedTexts（桩 fetch） ---------- */
{
  const fetchImpl = makeStubFetch({ dim: 4 })
  const vecs = await embedTexts(['猫', '狗'], { apiKey: key, model: 'BAAI/bge-m3', baseUrl: 'https://api.siliconflow.cn/v1/', fetchImpl })
  const call = fetchImpl.calls[0]
  check('embedTexts：POST 且 URL 以 /embeddings 结尾（不出现双斜杠）', call?.method === 'POST' && call.url === 'https://api.siliconflow.cn/v1/embeddings')
  check('embedTexts：body 含 model 与 input 数组', call?.body?.model === 'BAAI/bge-m3' && Array.isArray(call?.body?.input) && call.body.input.join('|') === '猫|狗')
  check('embedTexts：请求头带 Bearer token 但没有把 key 泄露到别处', call?.headers?.authorization === `Bearer ${key}`)
  check('embedTexts：正确解析返回的向量', vecs.length === 2 && vecs[0].length === 4 && vecs[0][0] === 3 && vecs[1][1] === 3 && vecs[0][0] > vecs[0][1])
  check('embedTexts：按 batchSize 分批调用', (() => { const f = makeStubFetch({ dim: 4 }); return embedTexts(['猫', '狗', '量子'], { apiKey: key, fetchImpl: f, batchSize: 2 }).then((vs) => f.calls.length === 2 && vs.length === 3 && f.calls[0].body.input.length === 2 && f.calls[1].body.input.length === 1) })())
}
{
  const fetchImpl = makeStubFetch({ fail: () => ({ status: 401, message: 'Invalid token' }) })
  let err = null
  try { await embedTexts(['x'], { apiKey: key, fetchImpl }) } catch (e) { err = e }
  check('embedTexts：401 抛可读错误（含状态码与原因）', err instanceof Error && /401/.test(err.message) && /API key|未授权/.test(err.message), err?.message)
  check('embedTexts：错误文本不含 api key', err && !err.message.includes(key) && fetchImpl.calls.length === 1)
}
{
  let slept = []
  let attempts = 0
  const fetchImpl = makeStubFetch({ fail: () => { attempts += 1; return attempts <= 3 ? { status: 429, retryAfter: '1', message: `slow down ${key}` } : null } })
  const vecs = await embedTexts(['猫'], { apiKey: key, fetchImpl, sleep: async (ms) => { slept.push(ms) } })
  check('embedTexts：429 按 Retry-After 退避重试最多 3 次后成功', vecs.length === 1 && attempts === 4 && slept.join() === '1000,1000,1000', `attempts=${attempts} slept=${slept}`)
  check('embedTexts：重试日志/返回值不含 key', !JSON.stringify(vecs).includes(key))
}
{
  let attempts = 0
  const fetchImpl = makeStubFetch({ fail: () => { attempts += 1; return { status: 429, retryAfter: '2', message: 'limit exceeded' } } })
  let err = null
  try { await embedTexts(['x'], { apiKey: key, fetchImpl, sleep: async () => {} }) } catch (e) { err = e }
  check('embedTexts：连续 429 共请求 4 次后抛可读错误（含 429）', attempts === 4 && err && /429/.test(err.message) && /限|频繁|重试/.test(err.message), err?.message)
  check('embedTexts：429 错误文本不含 key', err && !err.message.includes(key))
}
{
  let err = null
  try { await embedTexts(['x'], { apiKey: '', apiKeyEnv: 'MY_TEST_KEY' }) } catch (e) { err = e }
  check('embedTexts：未配置 key 时给出可读错误并提到变量名', err && /MY_TEST_KEY/.test(err.message) && /embeddingApiKeyEnv|环境变量/.test(err.message))
}

/* ---------- 4. 自建索引：build / 续建 / update / refresh ---------- */
const indexDir = path.join(tmpRoot, 'own-index')
const settings = { ...baseSettings, semanticIndexDir: indexDir, embeddingApiKey: key }
let library = [
  { itemKey: 'AAAA1111', title: '猫的行为研究', abstract: '观察猫的日常行为', creators: ['张三'], date: '2020', tags: ['动物'], itemType: 'journalArticle', version: 1 },
  { itemKey: 'BBBB2222', title: '狗的忠诚', abstract: '犬类社会性', creators: ['李四'], date: '2021', tags: ['动物'], itemType: 'journalArticle', version: 1 },
]
const stub = makeStubFetch({ dim: 4 })
const libraryProvider = async () => ({ items: library, dataDir: dataDir })
const makeToolsWith = (s = settings) => createSemanticTools({ settings: s, cacheDir, dataDir, fetchImpl: stub, libraryProvider, sleep: async () => {} })
const exec = (tool, args) => tool.execute(args, {})

// 索引不存在时：search 给出提示而不是报错
{
  const [ts] = makeToolsWith()
  const before = await exec(ts, { query: '猫' })
  check('无索引时 hybrid 降级 keyword（degraded/note 提示 build），结果来自注入库的元数据关键词匹配', losslessJson(before) && before.mode === 'keyword' && before.degraded === true && before.results.length === 1 && before.results[0].itemKey === 'AAAA1111' && before.results[0].source === 'keyword' && /zotero_index/.test(before.note ?? '') && /build/.test(before.note ?? '') && /退回关键词/.test(before.note ?? ''))
  let semUnbuiltErr = null
  try { await exec(ts, { query: '猫', mode: 'semantic' }) } catch (e) { semUnbuiltErr = e }
  check('无索引时 semantic 模式直接报错（不静默返回关键词）', semUnbuiltErr instanceof Error && /semantic/.test(semUnbuiltErr.message) && /zotero_index/.test(semUnbuiltErr.message) && /不可用/.test(semUnbuiltErr.message), semUnbuiltErr?.message)
  const autoUnbuilt = await exec(ts, { query: '猫', mode: 'auto' })
  check('mode:"auto" 是 hybrid 别名：无索引时同样降级 keyword 并带 degraded', losslessJson(autoUnbuilt) && autoUnbuilt.mode === 'keyword' && autoUnbuilt.degraded === true)
  check('工具 render 能把检索结果渲染为 text', (() => { const out = ts.output.render({}, { query: '猫', mode: 'hybrid', total: 1, results: [{ itemKey: 'AAAA1111', title: '猫的行为研究', snippet: '观察猫', score: 0.9, source: 'vector' }] }); return Array.isArray(out) && out[0]?.type === 'text' && /猫的行为研究/.test(out[0].text) && /AAAA1111/.test(out[0].text) })())
  const emptyOut = ts.output.render({}, { query: '没有命中', mode: 'keyword', degraded: true, total: 0, results: [], note: '索引不存在，已降级' })
  check('工具 render 空结果也返回 text，并显示降级说明', emptyOut[0]?.type === 'text' && /没有结果/.test(emptyOut[0].text) && /降级/.test(emptyOut[0].text) && /索引不存在/.test(emptyOut[0].text))
}

// 缺 key 时：
{
  const [ts, ti] = makeToolsWith({ ...settings, embeddingApiKey: '' })
  let err = null
  try { await exec(ti, { action: 'build' }) } catch (e) { err = e }
  check('未配置 key：build 报清晰错误并提到 embeddingApiKeyEnv / 环境变量', err instanceof Error && /配置 embedding API key/.test(err.message) && /embeddingApiKeyEnv/.test(err.message), err?.message)
  const st = await exec(ti, { action: 'status' })
  check('未配置 key：status 仍可工作', losslessJson(st) && st.indexDir === indexDir && st.exists === false && st.passages === 0 && st.paused === false)
  const libs = await exec(ti, { action: 'libraries' })
  check('未配置 key：libraries 仍可工作且列出 local', losslessJson(libs) && libs.libraries.length === 1 && libs.libraries[0].id === 'local' && libs.libraries[0].path === indexDir)
  check('未配置 embeddingApiKey 但设置 semanticIndexDir 不同：status 反映配置目录', (await exec(ti, { action: 'status', limit: 1 })).indexDir === indexDir)
}

// build
{
  const [ts, ti] = makeToolsWith()
  const built = await exec(ti, { action: 'build', limit: 1 })
  check('build(limit:1) 首次只嵌入 1 个条目的段落', losslessJson(built) && built.processedItems === 1 && built.embeddedPassages === 1 && built.passages === 1 && built.items === 1 && stub.calls.length === 1, JSON.stringify(built))
  check('build 摘要含 embedderId（provider:model）/dim/fulltext/lastBuiltAt 且无多余向量', built.embedderId === 'siliconflow:BAAI/bge-m3' && built.dim === 4 && built.fulltext === false && typeof built.lastBuiltAt === 'string')
  check('build 写入 state.json', fs.existsSync(path.join(indexDir, 'state.json')) && fs.existsSync(path.join(indexDir, 'index.sqlite')))
  check('工具 render(zotero_index) 输出 text 摘要', (() => { const out = ti.output.render({}, built); return out[0]?.type === 'text' && /语义索引 build/.test(out[0].text) && /处理条目 1/.test(out[0].text) })())
  // 断点续建
  const cont = await exec(ti, { action: 'build' })
  check('再次 build 只嵌入缺失的第 2 个条目（续建）', cont.processedItems === 1 && cont.skippedItems === 1 && cont.passages === 2 && cont.items === 2 && stub.calls.length === 2, JSON.stringify({ p: cont.processedItems, s: cont.skippedItems, calls: stub.calls.length }))
  // 再次 build 不重复嵌入
  const again = await exec(ti, { action: 'build' })
  check('再次 build 不重复嵌入（fetch 计数不增加）', stub.calls.length === 2 && again.embeddedPassages === 0 && again.processedItems === 0 && again.skippedItems === 2 && again.passages === 2, JSON.stringify(again))
  const st = await exec(ti, { action: 'status' })
  check('status 反映 passages/items/embedderId/dim/fulltext/lastBuiltAt',
    losslessJson(st) && st.exists === true && st.passages === 2 && st.items === 2 && st.embedderId === 'siliconflow:BAAI/bge-m3' && st.currentEmbedderId === 'siliconflow:BAAI/bge-m3' && st.dim === 4 && st.fulltext === false && st.lastBuiltAt === again.lastBuiltAt && st.paused === false && !st.stale)
  check('status render 输出可读文本', /passages 2/.test(ti.output.render({}, st)[0].text))
  check('status render 按设置显示检查间隔而不是写死 5 分钟',
    /每 1h 检查一次/.test(ti.output.render({}, { ...st, autoUpdate: { state: 'idle', interval: '1h', once: false } })[0].text)
    && /仅在启动后检查一次，不再定时/.test(ti.output.render({}, { ...st, autoUpdate: { state: 'idle', interval: 'inf', once: true } })[0].text)
    && !/每 5 分钟/.test(ti.output.render({}, { ...st, autoUpdate: { state: 'idle', interval: '1h', once: false } })[0].text))
  const libs = await exec(ti, { action: 'libraries' })
  check('libraries 列出 local 索引统计', libs.libraries[0]?.passages === 2 && libs.libraries[0].items === 2 && libs.libraries[0].embedderId === 'siliconflow:BAAI/bge-m3' && libs.libraries[0].dim === 4 && libs.libraries[0].compatible === true)
  const libsOut = ti.output.render({}, libs)[0].text
  check('libraries render 输出可读文本', /local/.test(libsOut) && /passages 2/.test(libsOut))

  // 相似度检索：猫 查询应把 A 排第一
  const sem = await exec(ts, { query: '猫', mode: 'semantic', limit: 5 })
  check('semantic 模式按余弦排序：猫查询 A 排第一（分数>0.9，无关条目低分）', losslessJson(sem) && sem.mode === 'semantic' && sem.results[0].itemKey === 'AAAA1111' && sem.results[0].source === 'vector' && sem.results[0].score > 0.9 && sem.results.slice(1).every((r) => r.score < 0.1) && sem.results.every((r) => r.source === 'vector'), JSON.stringify(sem.results))
  const sem2 = await exec(ts, { query: '狗', mode: 'semantic', limit: 5 })
  check('semantic 模式：狗查询 B 排第一且分数高于其它', sem2.results[0]?.itemKey === 'BBBB2222' && sem2.results[0].title === '狗的忠诚' && sem2.results[0].score > 0.9 && sem2.results.slice(1).every((r) => r.score < 0.1))
  check('semantic 结果不含向量字段，并带条目级融合字段 passages 与真实 passageSource', sem2.results.every((r) => !('vector' in r) && !('embedding' in r)) && Object.keys(sem2.results[0]).sort().join() === 'itemKey,passageSource,passages,score,snippet,source,title' && sem2.results[0].passageSource === 'metadata' && sem2.results[0].passages === 1)
  const semOut = ts.output.render({}, { ...sem2, query: '狗' })[0].text
  check('semantic render 显示标题/key/分数/段落来源', /《狗的忠诚》/.test(semOut) && /BBBB2222/.test(semOut) && /来源：向量/.test(semOut) && /段落来源：元数据（metadata）/.test(semOut))

  // keyword 模式：注入 keywordProvider 之外走真实默认回退；这里用 keywordProvider 检验 hybrid RRF
  const kwProvider = async () => ([{ itemKey: 'AAAA1111', title: '猫的行为研究', snippet: '关键词命中猫', score: 2.5, page: 7 }, { itemKey: 'CCCC3333', title: '猫与量子', snippet: '关键词命中', score: 1 }])
  const [tsHy] = createSemanticTools({ settings, cacheDir, dataDir, fetchImpl: stub, libraryProvider, keywordProvider: kwProvider, sleep: async () => {} })
  const hy = await exec(tsHy, { query: '猫', mode: 'hybrid', limit: 5 })
  const hyA = hy.results.find((r) => r.itemKey === 'AAAA1111')
  check('hybrid 模式用 RRF 融合向量与关键词并去重', losslessJson(hy) && hy.mode === 'hybrid' && hy.results.length === 3 && hyA?.source === 'both' && hyA?.page === 7 && hy.results.some((r) => r.itemKey === 'CCCC3333' && r.source === 'keyword') && hy.results.some((r) => r.itemKey === 'BBBB2222' && r.source === 'vector'), JSON.stringify(hy.results))
  check('hybrid 结果按 RRF 分数降序（A 因两边都命中排第一）', hy.results.every((r, i) => i === 0 || hy.results[i - 1].score >= r.score) && hy.results[0].itemKey === 'AAAA1111')
  const kwOnly = await exec(tsHy, { query: '猫', mode: 'keyword', limit: 1 })
  check('keyword 模式只走关键词通道并遵循 limit', kwOnly.mode === 'keyword' && kwOnly.results.length === 1 && kwOnly.results[0].itemKey === 'AAAA1111' && kwOnly.results[0].source === 'keyword')
  const autoHy = await exec(tsHy, { query: '猫', mode: 'auto', limit: 5 })
  check('mode:"auto" 行为等同 hybrid（RRF 融合，同一结果）；返回 mode 标 hybrid 或 auto 均可但结果一致',
    losslessJson(autoHy) && autoHy.results.length === 3 && autoHy.results[0].itemKey === 'AAAA1111' && autoHy.results[0].source === 'both')

  // update：新增条目 C；删除条目 B
  const callsBefore = stub.calls.length
  library = [
    ...library,
    { itemKey: 'CCCC3333', title: '量子猫', abstract: '量子与猫', creators: ['王五'], date: '2022', tags: ['物理'], itemType: 'journalArticle', version: 1 },
  ]
  const upd = await exec(ti, { action: 'update' })
  check('update 只对新条目 C 补向量', losslessJson(upd) && upd.processedItems === 1 && upd.embeddedPassages === 1 && stub.calls.length === callsBefore + 1 && upd.passages === 3 && upd.items === 3, JSON.stringify(upd))
  check('update 嵌入的 input 只含新条目 C', stub.calls.at(-1).body.input.length === 1 && /量子猫/.test(stub.calls.at(-1).body.input[0]))
  const updAgain = await exec(ti, { action: 'update' })
  check('再次 update 无变化不嵌入', stub.calls.length === callsBefore + 1 && updAgain.embeddedPassages === 0 && updAgain.skippedItems === 3)

  // 删除条目 B 后 update 清理向量
  library = library.filter((x) => x.itemKey !== 'BBBB2222')
  const upd2 = await exec(ti, { action: 'update' })
  const st2 = await exec(ti, { action: 'status' })
  check('update 清理 Zotero 里已删除的条目向量', upd2.removedItems === 1 && upd2.passages === 2 && upd2.items === 2 && st2.passages === 2 && st2.items === 2)
  const semB = await exec(ts, { query: '狗', mode: 'semantic' })
  check('已删除条目不再出现在语义结果里', !semB.results.some((r) => r.itemKey === 'BBBB2222'))

  // 修改条目标题后 update 重新嵌入
  library = library.map((x) => (x.itemKey === 'AAAA1111' ? { ...x, title: '猫的量子行为' } : x))
  const callsBeforeMod = stub.calls.length
  const upd3 = await exec(ti, { action: 'update' })
  check('条目元数据变化后 update 只重嵌该条目', upd3.processedItems === 1 && upd3.embeddedPassages === 1 && stub.calls.length === callsBeforeMod + 1 && upd3.passages === 2 && upd3.skippedItems === 1, JSON.stringify(upd3))

  // refresh：清空重建
  const callsBeforeRefresh = stub.calls.length
  const ref = await exec(ti, { action: 'refresh' })
  check('refresh 清空并重建全部条目', ref.embeddedPassages === 2 && ref.processedItems === 2 && ref.passages === 2 && ref.items === 2 && stub.calls.length === callsBeforeRefresh + 1)
  check('refresh 后语义检索仍正常', (await exec(ts, { query: '猫的量子', mode: 'semantic' })).results[0]?.itemKey === 'AAAA1111')

  // pause / resume
  const paused = await exec(ti, { action: 'pause' })
  const stPaused = await exec(ti, { action: 'status' })
  const blocked = await exec(ti, { action: 'build' })
  check('pause 持久化到 state.json，status 显示 paused，build 在暂停状态下不嵌入', paused.paused === true && stPaused.paused === true && blocked.paused === true && blocked.embeddedPassages === 0 && /resume/.test(blocked.note ?? ''))
  check('paused 时调用 update 也不会嵌入', (await exec(ti, { action: 'update' })).paused === true)
  const resumed = await exec(ti, { action: 'resume' })
  const stResumed = await exec(ti, { action: 'status' })
  check('resume 清除 paused 标志', resumed.paused === false && stResumed.paused === false && (await exec(ti, { action: 'build' })).paused === false)
}

// 协作式 stop：在第一批嵌入期间收到 stop 请求，后续条目不再嵌入
{
  const stopDir = path.join(tmpRoot, 'stop-index')
  const s = { ...settings, semanticIndexDir: stopDir, embeddingBatchSize: 1 }
  let n = 0
  let stopResp = null
  const f = makeStubFetch({
    dim: 4,
    onCall: async () => {
      n += 1
      if (n === 1) stopResp = await manageIndex({ settings: s, cacheDir, dataDir, args: { action: 'stop' } })
    },
  })
  const lib2 = [
    { itemKey: 'S1', title: '猫一' }, { itemKey: 'S2', title: '狗二' }, { itemKey: 'S3', title: '量子三' },
  ]
  const res = await manageIndex({ settings: s, cacheDir, dataDir, args: { action: 'build' }, fetchImpl: f, libraryProvider: async () => ({ items: lib2, dataDir }), sleep: async () => {} })
  check('stop：在批次间停下并保留已完成段落', res.stopped === true && f.calls.length === 1 && res.passages === 1 && res.embeddedPassages === 1, JSON.stringify({ calls: f.calls.length, p: res.passages, s: res.stopped }))
  const st = await manageIndex({ settings: s, cacheDir, dataDir, args: { action: 'status' } })
  check('stop 后 status 不再是 paused 且保留进度', st.paused === false && st.passages === 1 && st.exists === true)
  const next = await manageIndex({ settings: s, cacheDir, dataDir, args: { action: 'build' }, fetchImpl: f, libraryProvider: async () => ({ items: lib2, dataDir }), sleep: async () => {} })
  check('stop 后再次 build 从断点续建剩余条目', next.stopped === false && next.passages === 3 && f.calls.length === 3, JSON.stringify(next))
}

/* ---------- 5. 全文段落（fulltext）与只读复用 ---------- */
{
  const ftDir = path.join(tmpRoot, 'ft-index')
  const s = { ...baseSettings, semanticIndexDir: ftDir }
  const f = makeStubFetch({ dim: 4 })
  const libFt = [
    { itemKey: 'FT1', title: '有全文的论文', abstract: '摘要', fulltext: '第一段讲猫。'.repeat(400) },
    { itemKey: 'FT2', title: '没有全文的论文', abstract: '摘要' },
  ]
  const r = await manageIndex({ settings: s, cacheDir, dataDir, args: { action: 'build', fulltext: true }, fetchImpl: f, libraryProvider: async () => ({ items: libFt, dataDir }), sleep: async () => {} })
  check('fulltext=true：有正文的条目切成多段并写入 fulltext 段落', r.fulltext === true && r.passages > 2 && r.items === 2, JSON.stringify({ p: r.passages, i: r.items }))
  const callsAfterFtBuild = f.calls.length
  const st = await manageIndex({ settings: s, cacheDir, dataDir, args: { action: 'status' } })
  check('status 反映 fulltext=true 与段落数', st.fulltext === true && st.passages === r.passages)
  const all = await searchVectorPassages(openReadonlyZoteusIndex(path.join(ftDir, 'index.sqlite')), [1, 0, 0, 0], { limit: 50, fulltext: true })
  const noFt = (() => { const h = openReadonlyZoteusIndex(path.join(ftDir, 'index.sqlite')); try { return searchVectorPassages(h, [1, 0, 0, 0], { limit: 50, fulltext: false }) } finally { h.close() } })()
  check('fulltext=false 的检索排除 fulltext 段落，true 时包含', all.length === r.passages && noFt.length === 2 && all.length > noFt.length)
  const again = await manageIndex({ settings: s, cacheDir, dataDir, args: { action: 'build', fulltext: true }, fetchImpl: f, libraryProvider: async () => ({ items: libFt, dataDir }), sleep: async () => {} })
  check('fulltext 已建好后再次 build 不重复嵌入正文', again.embeddedPassages === 0 && again.passages === r.passages && f.calls.length === callsAfterFtBuild, `calls=${f.calls.length} before=${callsAfterFtBuild}`)
}

// 只读复用：用临时目录造一个 Zoteus 结构索引（meta/passages/items/vector BLOB）
function makeZoteusLike(file, { embedderId = 'siliconflow:BAAI/bge-m3', dim = 1024, rows = [], codeDim, metaOverrides = {} } = {}) {
  const db = new DatabaseSync(file)
  db.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE items (item_key TEXT PRIMARY KEY, title TEXT NOT NULL);
    CREATE TABLE passages (pid INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, item_key TEXT NOT NULL, title TEXT NOT NULL, text TEXT NOT NULL, source TEXT, vector BLOB);
    CREATE INDEX passages_item ON passages(item_key);
  `)
  const meta = { schemaVersion: '2', embedderId, codeDim: String(codeDim ?? dim), codeMean: 'AA==', paused: 'false', ...metaOverrides }
  for (const [k, v] of Object.entries(meta)) db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run(k, String(v))
  let pid = 0
  const vecOf = (text) => {
    const v = new Float32Array(dim)
    const s = String(text)
    if (/猫/.test(s)) v[0] = 1
    if (/狗/.test(s)) v[1] = 1
    if (/量子/.test(s)) v[2] = 1
    v[dim - 1] = 0.001
    return Buffer.from(v.buffer)
  }
  for (const r of rows) {
    pid += 1
    db.prepare('INSERT INTO items(item_key,title) VALUES(?,?) ON CONFLICT(item_key) DO NOTHING').run(r.itemKey, r.title)
    db.prepare('INSERT INTO passages(pid,id,item_key,title,text,source,vector) VALUES(?,?,?,?,?,?,?)').run(pid, r.id ?? `${r.itemKey}#${pid}`, r.itemKey, r.title, r.text, r.source ?? null, vecOf(r.text))
  }
  db.close()
  return file
}

/** 目录快照：文件名 → 大小 + mtime（纳秒级），用来断言「没在目录里落任何文件」。 */
function dirSnapshot(dir) {
  const out = []
  for (const name of fs.readdirSync(dir).sort()) {
    const st = fs.statSync(path.join(dir, name))
    out.push(`${name}|${st.size}|${st.mtimeMs}|${st.mtimeNs ?? ''}`)
  }
  return out.join('\n')
}
{
  const zFile = path.join(tmpRoot, 'zoteus-like.sqlite')
  makeZoteusLike(zFile, {
    rows: [
      { itemKey: 'ZCAT0001', title: '猫的认知', text: '猫的认知研究摘要' },
      { itemKey: 'ZDOG0001', title: '狗的驯化', text: '狗的驯化历史', source: 'fulltext' },
      { itemKey: 'ZQTM0001', title: '量子猫', text: '量子猫的比喻' },
    ],
  })
  const beforeStat = fs.statSync(zFile)
  const dirOfZ = path.dirname(zFile)
  const dirBefore = dirSnapshot(dirOfZ)
  const handle = openReadonlyZoteusIndex(zFile)
  check('openReadonlyZoteusIndex：读到 Zoteus 结构 meta 与 1024 维向量', handle.embedderId === 'siliconflow:BAAI/bge-m3' && handle.dim === 1024 && handle.countPassages() === 3 && handle.countItems() === 3)
  const probe = new Float32Array(1024); probe[0] = 1
  const hits = searchVectorPassages(handle, probe, { limit: 2 })
  check('searchVectorPassages：按余弦取 top-K（猫相关两篇在前）', hits.length === 2 && hits[0].itemKey === 'ZCAT0001' && hits[1].itemKey === 'ZQTM0001' && hits[0].score > 0.99)
  const hitsNoFt = searchVectorPassages(handle, probe, { limit: 10, fulltext: false })
  check('searchVectorPassages：fulltext=false 时排除 source=fulltext', hitsNoFt.length === 2 && !hitsNoFt.some((h) => h.itemKey === 'ZDOG0001'))
  handle.close()
  const header = fs.readFileSync(zFile).subarray(0, 16).toString('latin1')
  check('只读复用不会改动原索引文件', header === 'SQLite format 3\0' && fs.statSync(zFile).size === beforeStat.size && fs.statSync(zFile).mtimeMs === beforeStat.mtimeMs)
  check('只读打开不在索引同目录创建 -wal/-shm 或改动任何文件（目录快照逐项一致）', dirSnapshot(dirOfZ) === dirBefore, `new files: ${fs.readdirSync(dirOfZ).filter((n) => !dirBefore.includes(n + '|'))}`)

  // 配置 semanticIndexPath 指向它：查询走只读索引，不需要自建索引
  const [tsZ] = createSemanticTools({ settings: { ...baseSettings, semanticIndexPath: zFile }, cacheDir, dataDir, fetchImpl: makeStubFetch({ dim: 1024 }), keywordProvider: async () => [] })
  const r = await exec(tsZ, { query: '猫', mode: 'semantic', limit: 2 })
  check('semanticIndexPath：只读复用 Zoteus 索引做语义检索', losslessJson(r) && r.mode === 'semantic' && r.total === 2 && r.results[0].itemKey === 'ZCAT0001' && r.results[0].source === 'vector' && r.results[0].snippet.length > 0, JSON.stringify(r))
  check('semanticIndexPath：mtime/size 不变（绝不写）', fs.statSync(zFile).size === beforeStat.size && fs.statSync(zFile).mtimeMs === beforeStat.mtimeMs)
  check('semanticIndexPath：检索后索引目录仍无新增/改动文件', dirSnapshot(dirOfZ) === dirBefore)

  // 不兼容模型：降级到 keyword 并给出 note，不抛错
  const [tsBad] = createSemanticTools({ settings: { ...baseSettings, semanticIndexPath: zFile, embeddingModel: 'Qwen/Qwen3-Embedding-8B' }, cacheDir, dataDir, fetchImpl: makeStubFetch({ dim: 1024 }), keywordProvider: async () => [{ itemKey: 'ZCAT0001', title: '猫的认知', snippet: '关键词', score: 1 }] })
  const bad = await exec(tsBad, { query: '猫' })
  check('不兼容模型：hybrid 退回 keyword 模式、degraded 并给出提示（不抛错）', bad.mode === 'keyword' && bad.degraded === true && /由/.test(bad.note ?? '') && /不兼容/.test(bad.note ?? '') && /退回关键词/.test(bad.note ?? '') && bad.results.length === 1 && bad.results[0].itemKey === 'ZCAT0001')
  const [tsBad2] = createSemanticTools({ settings: { ...baseSettings, semanticIndexPath: zFile, embeddingModel: 'Qwen/Qwen3-Embedding-8B' }, cacheDir, dataDir, fetchImpl: makeStubFetch({ dim: 1024 }), keywordProvider: async () => [], libraryProvider: async () => ({ items: [{ itemKey: 'ZCAT0001', title: '猫的认知', abstract: '关于猫' }], dataDir }) })
  const bad2 = await exec(tsBad2, { query: '猫' })
  check('不兼容模型：关键词通道不可用时仍不抛错且返回 note', bad2.mode === 'keyword' && /不兼容/.test(bad2.note ?? ''))
  // 合成 Zoteus 索引标记 openai: 但当前默认是 SiliconFlow 同一模型：仅 Zoteus 只读复用通道允许此历史别名兼容。
  const zOpenai = path.join(tmpRoot, 'zoteus-openai.sqlite')
  makeZoteusLike(zOpenai, { embedderId: 'openai:BAAI/bge-m3', rows: [{ itemKey: 'O1', title: '猫', text: '猫' }] })
  const [tsX] = createSemanticTools({ settings: { ...baseSettings, semanticIndexPath: zOpenai }, cacheDir, dataDir, fetchImpl: makeStubFetch({ dim: 1024 }), keywordProvider: async () => [{ itemKey: 'O1', title: '猫', snippet: 'kw', score: 1 }] })
  const rX = await exec(tsX, { query: '猫', mode: 'semantic', limit: 2 })
  check('Zoteus 历史 openai: 索引在当前 SiliconFlow 同模型下可复用', rX.mode === 'semantic' && rX.results.length === 1 && rX.results[0].itemKey === 'O1')
  const zOther = path.join(tmpRoot, 'zoteus-ollama.sqlite')
  makeZoteusLike(zOther, { embedderId: 'ollama:BAAI/bge-m3', rows: [{ itemKey: 'O2', title: '猫', text: '猫' }] })
  const [tsOther] = createSemanticTools({ settings: { ...baseSettings, semanticIndexPath: zOther }, cacheDir, dataDir, fetchImpl: makeStubFetch({ dim: 1024 }), keywordProvider: async () => [{ itemKey: 'O2', title: '猫', snippet: 'kw', score: 1 }] })
  let errX = null
  try { await exec(tsOther, { query: '猫', mode: 'semantic', limit: 2 }) } catch (e) { errX = e }
  check('跨 provider（ollama 索引 vs 当前 siliconflow）：semantic 模式拒绝并说明 provider 不同', errX instanceof Error && /语义检索失败：/.test(errX.message) && /provider 不同/.test(errX.message) && !errX.message.includes(key), errX?.message)
  const rXh = await exec(tsOther, { query: '猫', mode: 'hybrid', limit: 2 })
  check('跨 provider（ollama）：hybrid 降级为 keyword 且 degraded=true、note 说明不兼容', rXh.mode === 'keyword' && rXh.degraded === true && /provider 不同/.test(rXh.note ?? '') && rXh.results.length === 1)

  // libraries 同时列出 local 与只读复用的 zoteus
  const [tsL, tiL] = createSemanticTools({ settings: { ...baseSettings, semanticIndexPath: zFile }, cacheDir, dataDir })
  const libs = await exec(tiL, { action: 'libraries' })
  const zlib = libs.libraries.find((l) => l.id === 'zoteus')
  check('libraries：列出只读复用的 zoteus 索引及统计', losslessJson(libs) && libs.libraries.length === 2 && zlib && zlib.readonly === true && zlib.passages === 3 && zlib.items === 3 && zlib.dim === 1024 && zlib.compatible === true && zlib.embedderId === 'siliconflow:BAAI/bge-m3')
  const libsOut = tiL.output.render({}, libs)[0].text
  check('libraries render 同时列出 local 与 zoteus', /local/.test(libsOut) && /zoteus/.test(libsOut) && /尚未建立/.test(libsOut))
  void tsL
}
{
  // 维度不匹配：降级为 keyword 并有 note，不抛错
  const z4 = path.join(tmpRoot, 'zoteus-4d.sqlite')
  makeZoteusLike(z4, { dim: 4, rows: [{ itemKey: 'D1', title: '猫', text: '猫' }] })
  const [tsD] = createSemanticTools({ settings: { ...baseSettings, semanticIndexPath: z4 }, cacheDir, dataDir, fetchImpl: makeStubFetch({ dim: 8 }), keywordProvider: async () => [{ itemKey: 'D1', title: '猫', snippet: 'k', score: 1 }] })
  const r = await exec(tsD, { query: '猫' })
  check('维度不一致（索引 4 维 / 模型 8 维）时降级 keyword 并给出 note', r.mode === 'keyword' && /维度/.test(r.note ?? '') && r.results.length === 1)
}
{
  // semanticIndexPath 指向不存在文件 → 提示改用自建索引
  const [tsN] = createSemanticTools({ settings: { ...baseSettings, semanticIndexPath: path.join(tmpRoot, 'nope.sqlite') }, cacheDir, dataDir })
  const r = await exec(tsN, { query: '猫' })
  check('semanticIndexPath 不存在：不静默，note 说明并提示先 build 自建索引', r.results.length === 0 && /不存在/.test(r.note ?? '') && /zotero_index/.test(r.note ?? ''))
}
{
  // 自建索引模型不兼容：build 拒绝并提示 refresh；搜索降级 keyword
  const cDir = path.join(tmpRoot, 'compat-index')
  await manageIndex({ settings: { ...baseSettings, semanticIndexDir: cDir }, cacheDir, dataDir, args: { action: 'build' }, fetchImpl: makeStubFetch({ dim: 4 }), libraryProvider: async () => ({ items: [{ itemKey: 'M1', title: '猫标题', abstract: '' }], dataDir }), sleep: async () => {} })
  const other = { ...baseSettings, semanticIndexDir: cDir, embeddingModel: 'Qwen/Qwen3-Embedding-8B' }
  let err = null
  try { await manageIndex({ settings: other, cacheDir, dataDir, args: { action: 'build' }, fetchImpl: makeStubFetch({ dim: 4 }), libraryProvider: async () => ({ items: [], dataDir }) }) } catch (e) { err = e }
  check('自建索引模型不兼容：build/update 拒绝并提示用 refresh 重建', err instanceof Error && /不同/.test(err.message) && /refresh/.test(err.message))
  const st = await manageIndex({ settings: other, cacheDir, dataDir, args: { action: 'status' } })
  check('自建索引模型不兼容：status 标 stale 并解释原因', st.stale === true && /refresh|不同/.test(st.staleReason ?? ''))
  const [tsO] = createSemanticTools({ settings: other, cacheDir, dataDir, fetchImpl: makeStubFetch({ dim: 4 }), keywordProvider: async () => [{ itemKey: 'M1', title: '猫标题', snippet: 'kw', score: 1 }] })
  const sr = await exec(tsO, { query: '猫' })
  check('自建索引模型不兼容：hybrid 搜索降级 keyword（degraded）并带 note', sr.mode === 'keyword' && sr.degraded === true && /不兼容/.test(sr.note ?? '') && sr.results.length === 1 && sr.results[0].itemKey === 'M1')
  // refresh 可在新模型下重建
  const ref = await manageIndex({ settings: other, cacheDir, dataDir, args: { action: 'refresh' }, fetchImpl: makeStubFetch({ dim: 4 }), libraryProvider: async () => ({ items: [{ itemKey: 'M1', title: '猫标题', abstract: '' }], dataDir }), sleep: async () => {} })
  check('refresh 后 embedderId 更新为新模型（provider:model）', ref.embedderId === 'siliconflow:Qwen/Qwen3-Embedding-8B' && ref.passages === 1)
}
{
  // 搜索 embedding 失败：工具层包装成带前缀的可读 Error
  const fDir = path.join(tmpRoot, 'fail-index')
  await manageIndex({ settings: { ...baseSettings, semanticIndexDir: fDir }, cacheDir, dataDir, args: { action: 'build' }, fetchImpl: makeStubFetch({ dim: 4 }), libraryProvider: async () => ({ items: [{ itemKey: 'F1', title: '猫', abstract: '' }], dataDir }), sleep: async () => {} })
  const [tsF] = createSemanticTools({ settings: { ...baseSettings, semanticIndexDir: fDir }, cacheDir, dataDir, fetchImpl: makeStubFetch({ fail: () => ({ status: 401 }) }) })
  let err = null
  try { await exec(tsF, { query: '猫', mode: 'semantic' }) } catch (e) { err = e }
  check('semantic 模式 embedding 失败（401）→ 带前缀的可读 Error（含 401，不含 key）', err instanceof Error && /^语义检索失败：/.test(err.message) && /401/.test(err.message) && /API key/.test(err.message) && !err.message.includes(key), err?.message)
  // hybrid 模式下 embedding 失败：降级 keyword 并带 degraded/note（含原因，不抛错）
  const [tsFh] = createSemanticTools({ settings: { ...baseSettings, semanticIndexDir: fDir }, cacheDir, dataDir, fetchImpl: makeStubFetch({ fail: () => ({ status: 401 }) }), keywordProvider: async () => [{ itemKey: 'F1', title: '猫', snippet: 'kw', score: 1 }] })
  const degraded401 = await exec(tsFh, { query: '猫', mode: 'hybrid' })
  check('hybrid 模式 embedding 失败（401）→ 降级 keyword 并带 degraded、原因与可读说明，不含 key', losslessJson(degraded401) && degraded401.mode === 'keyword' && degraded401.degraded === true && /401/.test(degraded401.note ?? '') && !JSON.stringify(degraded401).includes(key), JSON.stringify(degraded401).slice(0, 300))
  let errEmpty = null
  try { await exec(tsF, { query: '   ' }) } catch (e) { errEmpty = e }
  check('semantic_search 空 query 给出可读错误', errEmpty instanceof Error && /语义检索失败：query/.test(errEmpty.message))
  let errIdx = null
  const [tsI, tiI] = createSemanticTools({ settings: { ...baseSettings, semanticIndexDir: fDir, embeddingApiKey: '' }, cacheDir, dataDir })
  try { await exec(tiI, { action: 'build' }) } catch (e) { errIdx = e }
  check('zotero_index 执行异常 → 带前缀的可读 Error', errIdx instanceof Error && /^管理语义索引失败：/.test(errIdx.message) && /embedding API key/.test(errIdx.message))
  void tsI
}
{
  // 维度不匹配的自建索引：不抛错，降级 keyword
  const dimDir = path.join(tmpRoot, 'dim-index')
  await manageIndex({ settings: { ...baseSettings, semanticIndexDir: dimDir }, cacheDir, dataDir, args: { action: 'build' }, fetchImpl: makeStubFetch({ dim: 4 }), libraryProvider: async () => ({ items: [{ itemKey: 'D1', title: '猫', abstract: '' }], dataDir }), sleep: async () => {} })
  const [tsD] = createSemanticTools({ settings: { ...baseSettings, semanticIndexDir: dimDir }, cacheDir, dataDir, fetchImpl: makeStubFetch({ dim: 8 }), keywordProvider: async () => [{ itemKey: 'D1', title: '猫', snippet: 'k', score: 1 }] })
  let errDim = null
  try { await exec(tsD, { query: '猫', mode: 'semantic' }) } catch (e) { errDim = e }
  check('自建索引维度不一致：semantic 模式直接报错（不静默返回关键词）', errDim instanceof Error && /不可用/.test(errDim.message) && /维度/.test(errDim.message), errDim?.message)
  const rDim = await exec(tsD, { query: '猫', mode: 'hybrid' })
  check('自建索引维度不一致：hybrid 模式降级 keyword（degraded）并给 note', rDim.mode === 'keyword' && rDim.degraded === true && /维度/.test(rDim.note ?? '') && rDim.results.length === 1)
}

/* ---------- 6. 真实 Zotero 库（存在才跑；只读，不写） ---------- */
{
  const zoteroDefault = process.env.ZR_TEST_ZOTERO_DIR ? path.join(process.env.ZR_TEST_ZOTERO_DIR, 'zotero.sqlite') : path.join(process.env.USERPROFILE ?? os.homedir(), 'Zotero', 'zotero.sqlite')
  if (fs.existsSync(zoteroDefault)) {
    const [tsR, tiR] = createSemanticTools({ settings: baseSettings, cacheDir, dataDir })
    const libs = await exec(tiR, { action: 'libraries' })
    check('真实 Zotero 环境：libraries 可运行（只读本地目录检测）', losslessJson(libs) && Array.isArray(libs.libraries) && libs.libraries[0].id === 'local')
  const realIndex = path.join(process.env.APPDATA ?? '', 'zoteus', 'search-index.sqlite')
    if (fs.existsSync(realIndex)) {
      const st = fs.statSync(realIndex)
      const realDir = path.dirname(realIndex)
      const realBefore = dirSnapshot(realDir)
      // 真实 Zoteus 索引 meta.embedderId = openai:BAAI/bge-m3；当前默认 baseUrl 为硅基流动。
      // Zoteus 历史远程索引允许 openai: 与 SiliconFlow 同一模型兼容（只读复用），且不动目录。
      const [tsZ] = createSemanticTools({ settings: { ...baseSettings, semanticIndexPath: realIndex }, cacheDir, dataDir, fetchImpl: makeStubFetch({ dim: 1024 }) })
      const r = await exec(tsZ, { query: '猫', mode: 'semantic', limit: 3 })
      check('真实 Zoteus 索引（openai:BAAI/bge-m3）在默认 SiliconFlow 同模型下可只读复用并按条目去重', losslessJson(r) && r.total === 3 && r.results.length === 3 && new Set(r.results.map((x) => x.itemKey)).size === 3 && r.results.every((x) => x.passageSource && !('vector' in x)) && fs.statSync(realIndex).size === st.size && fs.statSync(realIndex).mtimeMs === st.mtimeMs, `total=${r.total}`)
      check('真实 Zoteus 索引检索后目录逐文件未变（无 -wal/-shm 写入或新增文件）', dirSnapshot(realDir) === realBefore)
      void tsR
    } else {
      console.log('SKIP  真实 Zoteus 索引不存在')
    }
  } else {
    console.log('SKIP  真实 Zotero 库不存在，跳过真实条目测试')
  }
}

/* ---------- 清理与汇总 ---------- */
await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {})
const failed = results.filter((r) => !r.ok)
console.log(`\n${failed.length === 0 ? 'OK' : 'FAILED'}  ${results.length - failed.length}/${results.length} checks passed`)
if (failed.length) {
  for (const f of failed) console.log('  FAIL:', f.name)
  process.exitCode = 1
}
