/**
 * 离线测试：host/tools-external.js 的 zotero_scholar 与 zotero_import。
 * 全部网络请求走桩 fetch，不访问真实学术服务，也不读写 Zotero 数据。
 * 运行：node test/check-tools-external.mjs
 */
import assert from 'node:assert/strict'
import { createExternalTools } from '../host/tools-external.js'

const MAILTO = '12339010@zju.edu.cn'
const tests = []
const test = (name, fn) => tests.push({ name, fn })

/* ------------------------------------------------------------ 桩 fetch */

function jsonResponse(body, status = 200) {
  const payload = typeof body === 'string' ? body : JSON.stringify(body)
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    async json() { return JSON.parse(payload) },
    async text() { return payload },
  }
}

function textResponse(body, status = 200) {
  const payload = String(body)
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    async text() { return payload },
    async json() { return JSON.parse(payload) },
  }
}

/**
 * 路由桩：routes 为 [{ when: (url) => boolean, reply: (url, options, call) => response }]。
 * 未匹配的 URL 直接抛错，确保没有意料之外的联网请求。
 */
function makeFetch(routes) {
  const calls = []
  const fetchImpl = async (url, options = {}) => {
    const call = { url: String(url), options, headers: options.headers ?? {}, method: options.method }
    calls.push(call)
    for (const route of routes) {
      if (route.when(call.url)) return route.reply(call.url, options, call)
    }
    throw new Error(`桩 fetch 未配置该 URL：${call.url}`)
  }
  return { fetchImpl, calls }
}

function assertPlain(value, path = '$') {
  if (value === null) return
  const t = typeof value
  if (t === 'string' || t === 'boolean') return
  if (t === 'number') { assert.ok(Number.isFinite(value), `${path} 必须是有限数字`); return }
  assert.ok(t === 'object', `${path} 含非纯数据值：${t}`)
  assert.ok(!(value instanceof Error), `${path} 不应是 Error`)
  if (Array.isArray(value)) {
    value.forEach((v, i) => {
      assert.notEqual(v, undefined, `${path}[${i}] 不应是 undefined`)
      assertPlain(v, `${path}[${i}]`)
    })
    return
  }
  assert.equal(Object.getPrototypeOf(value), Object.prototype, `${path} 应为普通对象`)
  for (const [k, v] of Object.entries(value)) {
    assert.notEqual(v, undefined, `${path}.${k} 不应是 undefined`)
    assert.equal(typeof v, typeof v === 'function' ? 'function' : typeof v)
    assert.notEqual(typeof v, 'function', `${path}.${k} 不应是函数`)
    assertPlain(v, `${path}.${k}`)
  }
}

function assertRoundTrip(result) {
  assertPlain(result)
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result, '输出必须可无损 JSON 往返')
}

/* ------------------------------------------------------------ 测试数据 */

const DOI = '10.7717/peerj.4375'

const OA_WORK = {
  id: 'https://openalex.org/W2741809807',
  doi: 'https://doi.org/10.7717/peerj.4375',
  display_name: 'The state of OA: a large-scale analysis of the prevalence and impact of Open Access articles',
  publication_year: 2018,
  cited_by_count: 1234,
  type: 'article',
  is_retracted: false,
  authorships: [
    { author: { display_name: 'Heather Piwowar' } },
    { author: { display_name: 'Jason Priem' } },
  ],
  primary_location: { source: { display_name: 'PeerJ' } },
  open_access: { is_oa: true, oa_url: 'https://peerj.com/articles/4375.pdf' },
  referenced_works: ['https://openalex.org/W1', 'https://openalex.org/W2', 'https://openalex.org/W3'],
  related_works: ['https://openalex.org/W9', 'https://openalex.org/W10'],
  abstract_inverted_index: { Open: [0], access: [1], matters: [2] },
  biblio: { volume: '6', issue: '1', first_page: 'e4375', last_page: 'e4375' },
}

const CR_MESSAGE = {
  DOI: DOI,
  type: 'journal-article',
  title: ['The state of OA: a large-scale analysis of the prevalence and impact of Open Access articles'],
  author: [
    { given: 'Heather', family: 'Piwowar' },
    { given: 'Jason', family: 'Priem' },
  ],
  issued: { 'date-parts': [[2018, 7, 5]] },
  'container-title': ['PeerJ'],
  volume: '6',
  issue: '1',
  page: 'e4375',
  publisher: 'PeerJ',
  URL: 'https://doi.org/10.7717/peerj.4375',
  abstract: '<jats:p>Open <jats:italic>access</jats:italic> &amp; science.</jats:p>',
  'is-referenced-by-count': 1234,
}

const OA_LOOKUP_URL = `https://api.openalex.org/works/https://doi.org/${DOI}?mailto=${MAILTO}`
const CR_LOOKUP_URL = `https://api.crossref.org/works/${DOI}`
const isOA = (url) => url === OA_LOOKUP_URL
const isCR = (url) => url === CR_LOOKUP_URL

function toolsWith(routes) {
  const { fetchImpl, calls } = makeFetch(routes)
  const tools = createExternalTools({ settings: {}, cacheDir: 'test-cache-unused', fetchImpl })
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]))
  return { tools, byName, calls }
}

/* ------------------------------------------------------------ 定义与 schema */

test('createExternalTools 返回两个工具定义：名称、host、中文描述、schema、output', () => {
  const { tools, byName, calls } = toolsWith([])
  assert.ok(Array.isArray(tools))
  assert.deepEqual(tools.map((t) => t.name), ['zotero_scholar', 'zotero_import'])
  for (const t of tools) {
    assert.equal(t.host, 'independent')
    assert.equal(typeof t.description, 'string')
    assert.match(t.description, /[\u4e00-\u9fff]/, `${t.name} 描述应为中文`)
    assert.equal(typeof t.execute, 'function')
    assert.equal(t.parameters.type, 'object')
    assert.equal(typeof t.parameters.properties, 'object')
    assert.deepEqual(t.output.schema, { type: 'object', properties: {} })
    assert.equal(typeof t.output.render, 'function')
  }
  const scholar = byName.zotero_scholar.parameters
  assert.deepEqual(scholar.required, ['doi'])
  assert.equal(scholar.properties.doi.type, 'string')
  assert.equal(scholar.properties.action.type, 'string')
  assert.deepEqual(scholar.properties.action.enum, ['lookup', 'references', 'citations', 'related', 'notices'])
  assert.equal(scholar.properties.action.default, 'lookup')
  assert.equal(scholar.properties.limit.type, 'integer')
  assert.equal(scholar.properties.limit.default, 20)
  assert.equal(scholar.properties.limit.minimum, 1)
  assert.equal(scholar.properties.limit.maximum, 100)

  const importer = byName.zotero_import.parameters
  assert.equal(importer.properties.action.type, 'string')
  assert.deepEqual(importer.properties.action.enum, ['by_identifier', 'by_file'])
  assert.equal(importer.properties.action.default, 'by_identifier')
  assert.equal(importer.properties.identifier.type, 'string')
  assert.equal(importer.properties.text.type, 'string')
  assert.deepEqual(importer.properties.format.enum, ['auto', 'bibtex', 'ris', 'csljson'])
  assert.equal(importer.properties.format.default, 'auto')
  assert.equal(importer.properties.save_to_library.type, 'boolean')
  assert.equal(importer.properties.save_to_library.default, false)
  assert.equal(importer.properties.find_oa.type, 'boolean')
  assert.equal(importer.properties.attach_url.type, 'string')
  assert.equal(calls.length, 0, '创建工具不应发网络请求')
  assert.equal(byName.zotero_import.output.render({}, { ok: true, source: 'bibtex', items: [] })[0].type, 'text')
})

test('render 返回 [{type:text,text}] 且覆盖各动作', () => {
  const { byName } = toolsWith([])
  const s = byName.zotero_scholar.output.render
  const i = byName.zotero_import.output.render
  const cases = [
    s({}, { action: 'lookup', source: 'openalex', work: { title: 'T', authors: ['A'], journal: 'J', publicationYear: 2020, citedByCount: 3, type: 'article', doi: DOI, openAccess: { isOa: true, oaUrl: 'https://x' } } }),
    s({}, { action: 'lookup', source: 'crossref', work: { title: 'T', authors: [], journal: null, publicationYear: null, citedByCount: null, type: null, doi: null, openAccess: null } }),
    s({}, { action: 'references', source: 'openalex', total: 1, works: [{ openalexId: 'W1', title: 'Ref', year: 2001, doi: DOI }] }),
    s({}, { action: 'citations', source: 'openalex', total: 1, works: [{ openalexId: 'W2', title: 'Cit', year: 2002, citedByCount: 7 }] }),
    s({}, { action: 'related', source: 'openalex', total: 0, works: [], note: '无' }),
    s({}, { action: 'notices', notices: [{ source: 'openalex', type: 'retracted' }, { source: 'crossref', type: 'correction', doi: DOI, date: '2020-01-01', note: 'n' }], note: 'x' }),
    s({}, { action: 'notices', notices: [], note: '没有通知' }),
    i({}, { ok: true, source: 'crossref', item: { itemType: 'journalArticle', title: 'Paper', creators: [{ creatorType: 'author', firstName: 'A', lastName: 'B' }, { creatorType: 'author', name: 'Group' }], date: '2020-01-02', publicationTitle: 'J', volume: '1', issue: '2', pages: '3-4', DOI, url: 'https://doi.org/x', abstractNote: 'Abstract' } }),
    i({}, { ok: true, source: 'bibtex', items: [{ itemType: 'book', title: 'Book' }, { itemType: 'preprint', title: 'Pre', repository: 'arXiv' }] }),
  ]
  for (const out of cases) {
    assert.ok(Array.isArray(out))
    assert.equal(out.length, 1)
    assert.equal(out[0].type, 'text')
    assert.equal(typeof out[0].text, 'string')
    assert.ok(out[0].text.length > 0)
  }
  assert.match(cases[0][0].text, /T/)
  assert.match(cases[0][0].text, /OpenAlex/)
  assert.match(cases[1][0].text, /Crossref/)
  assert.match(cases[2][0].text, /Ref/)
  assert.match(cases[3][0].text, /被引 7/)
  assert.match(cases[5][0].text, /retracted/)
  assert.match(cases[6][0].text, /未发现/)
  assert.match(cases[7][0].text, /Paper/)
  assert.match(cases[8][0].text, /1\. Book/)
  assert.match(cases[8][0].text, /2\. Pre/)
})

/* ------------------------------------------------------------ zotero_scholar */

test('scholar lookup：OpenAlex 正常路径、DOI 前缀归一化、字段解析、mailto 与纯数据输出', async () => {
  const { byName, calls } = toolsWith([{ when: isOA, reply: () => jsonResponse(OA_WORK) }])
  const res = await byName.zotero_scholar.execute({ doi: 'https://doi.org/10.7717/peerj.4375', action: 'lookup' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, OA_LOOKUP_URL)
  assert.equal(calls[0].method, 'GET')
  assert.match(calls[0].headers['User-Agent'], new RegExp(`mailto:${MAILTO.replace('.', '\\.')}`))
  assert.equal(res.action, 'lookup')
  assert.equal(res.source, 'openalex')
  assert.equal(res.work.title, OA_WORK.display_name)
  assert.equal(res.work.doi, DOI)
  assert.equal(res.work.publicationYear, 2018)
  assert.equal(res.work.citedByCount, 1234)
  assert.deepEqual(res.work.authors, ['Heather Piwowar', 'Jason Priem'])
  assert.equal(res.work.journal, 'PeerJ')
  assert.deepEqual(res.work.openAccess, { isOa: true, oaUrl: 'https://peerj.com/articles/4375.pdf' })
  assert.equal(res.work.type, 'article')
  assertRoundTrip(res)

  // 默认 action=lookup；带 doi: 前缀与 URL 编码的 DOI 也可归一化
  const second = await byName.zotero_scholar.execute({ doi: 'doi:10.7717/peerj.4375' })
  assert.equal(second.source, 'openalex')
  assert.equal(calls[1].url, OA_LOOKUP_URL)
})

test('scholar lookup：OpenAlex 5xx 重试一次后回退 Crossref', async () => {
  let oaHits = 0
  const { byName, calls } = toolsWith([
    { when: isOA, reply: () => { oaHits += 1; return jsonResponse({ error: 'temporarily unavailable' }, 503) } },
    { when: isCR, reply: () => jsonResponse({ status: 'ok', message: CR_MESSAGE }) },
  ])
  const res = await byName.zotero_scholar.execute({ doi: DOI })
  assert.equal(oaHits, 2, 'OpenAlex 5xx 最多重试一次')
  assert.equal(calls.filter((c) => c.url === CR_LOOKUP_URL).length, 1)
  assert.equal(res.action, 'lookup')
  assert.equal(res.source, 'crossref')
  assert.equal(res.work.title, CR_MESSAGE.title[0])
  assert.equal(res.work.doi, DOI)
  assert.equal(res.work.publicationYear, 2018)
  assert.deepEqual(res.work.authors, ['Heather Piwowar', 'Jason Priem'])
  assert.equal(res.work.journal, 'PeerJ')
  assert.equal(res.work.citedByCount, 1234)
  assert.equal(res.work.type, 'journal-article')
  assert.equal(res.work.openAccess, null)
  assertRoundTrip(res)
})

test('scholar lookup：OpenAlex 网络异常时重试一次并回退 Crossref', async () => {
  let oaHits = 0
  const { byName, calls } = toolsWith([
    { when: isOA, reply: () => { oaHits += 1; throw new TypeError('fetch failed') } },
    { when: isCR, reply: () => jsonResponse({ message: CR_MESSAGE }) },
  ])
  const res = await byName.zotero_scholar.execute({ doi: DOI })
  assert.equal(oaHits, 2)
  assert.equal(res.source, 'crossref')
  assert.equal(calls.length, 3)
  assert.equal(res.work.title, CR_MESSAGE.title[0])
})

test('scholar lookup：OpenAlex 404 回退 Crossref；两者都 404 时报带状态码与中文前缀的错误且不重试', async () => {
  const { byName, calls } = toolsWith([
    { when: isOA, reply: () => jsonResponse({ error: 'not found' }, 404) },
    { when: isCR, reply: () => jsonResponse({ status: 'ok', message: CR_MESSAGE }) },
  ])
  const fallback = await byName.zotero_scholar.execute({ doi: DOI })
  assert.equal(fallback.source, 'crossref')
  assert.equal(calls.length, 2)

  const missing = toolsWith([
    { when: isOA, reply: () => jsonResponse({ error: 'Work not found' }, 404) },
    { when: isCR, reply: () => jsonResponse({ status: 'error', message: 'Resource not found.' }, 404) },
  ])
  await assert.rejects(
    missing.byName.zotero_scholar.execute({ doi: DOI }),
    (err) => {
      assert.ok(err instanceof Error)
      assert.match(err.message, /^zotero_scholar /)
      assert.match(err.message, /404/)
      assert.match(err.message, /Resource not found/)
      assert.equal(err.status, 404)
      return true
    },
  )
  assert.equal(missing.calls.filter((c) => c.url === OA_LOOKUP_URL).length, 1, '404 不应重试')
  assert.equal(missing.calls.filter((c) => c.url === CR_LOOKUP_URL).length, 1, '404 不应重试')
})

test('scholar：参数校验（缺少/非法 DOI、非法 action、越界 limit）', async () => {
  const { byName, calls } = toolsWith([])
  await assert.rejects(byName.zotero_scholar.execute({}), (err) => /^zotero_scholar /.test(err.message) && /doi/.test(err.message))
  await assert.rejects(byName.zotero_scholar.execute({ doi: 'not-a-doi' }), (err) => /^zotero_scholar /.test(err.message) && /DOI/.test(err.message))
  await assert.rejects(byName.zotero_scholar.execute({ doi: DOI, action: 'unknown' }), (err) => /^zotero_scholar /.test(err.message) && /action/.test(err.message))
  await assert.rejects(byName.zotero_scholar.execute({ doi: DOI, limit: 0 }), (err) => /^zotero_scholar /.test(err.message) && /limit/.test(err.message))
  await assert.rejects(byName.zotero_scholar.execute({ doi: DOI, limit: 101 }), /limit/)
  await assert.rejects(byName.zotero_scholar.execute({ doi: DOI, limit: 2.5 }), /limit/)
  assert.equal(calls.length, 0, '参数校验失败不应发请求')
})

test('scholar references：请求 URL、limit 截断、顺序与字段解析', async () => {
  const batchUrl = `https://api.openalex.org/works?filter=openalex_id:W1|W2&per-page=2&mailto=${MAILTO}`
  const { byName, calls } = toolsWith([
    { when: isOA, reply: () => jsonResponse(OA_WORK) },
    {
      when: (url) => url === batchUrl,
      reply: () => jsonResponse({
        meta: { count: 2 },
        results: [
          { id: 'https://openalex.org/W2', display_name: 'Second Ref', publication_year: 2002, doi: 'https://doi.org/10.1000/two' },
          { id: 'https://openalex.org/W1', display_name: 'First Ref', publication_year: 2001 },
        ],
      }),
    },
  ])
  const res = await byName.zotero_scholar.execute({ doi: DOI, action: 'references', limit: 2 })
  assert.deepEqual(calls.map((c) => c.url), [OA_LOOKUP_URL, batchUrl])
  assert.equal(res.action, 'references')
  assert.equal(res.source, 'openalex')
  assert.equal(res.total, 3, 'total 是记录中的参考文献总数')
  assert.equal(res.works.length, 2)
  assert.deepEqual(res.works, [
    { openalexId: 'W1', title: 'First Ref', year: 2001 },
    { openalexId: 'W2', title: 'Second Ref', year: 2002, doi: '10.1000/two' },
  ])
  assert.equal('note' in res, false)
  assertRoundTrip(res)
})

test('scholar references：缺少 referenced_works 返回空列表与 note；批量失败退化为 ID 列表', async () => {
  const empty = toolsWith([{ when: isOA, reply: () => jsonResponse({ ...OA_WORK, referenced_works: [] }) }])
  const r1 = await empty.byName.zotero_scholar.execute({ doi: DOI, action: 'references' })
  assert.deepEqual(r1.works, [])
  assert.equal(r1.total, 0)
  assert.equal(typeof r1.note, 'string')
  assert.ok(r1.note.length > 0)
  assertRoundTrip(r1)

  const missing = toolsWith([{ when: isOA, reply: () => jsonResponse({ id: OA_WORK.id, display_name: 'x' }) }])
  const r2 = await missing.byName.zotero_scholar.execute({ doi: DOI, action: 'references' })
  assert.deepEqual(r2.works, [])
  assert.equal(typeof r2.note, 'string')

  const failedBatch = toolsWith([
    { when: isOA, reply: () => jsonResponse(OA_WORK) },
    { when: (url) => url.startsWith('https://api.openalex.org/works?filter=openalex_id:'), reply: () => jsonResponse({ error: 'boom' }, 500) },
  ])
  const r3 = await failedBatch.byName.zotero_scholar.execute({ doi: DOI, action: 'references', limit: 2 })
  assert.equal(r3.total, 3)
  assert.deepEqual(r3.works, [{ openalexId: 'W1', title: null, year: null }, { openalexId: 'W2', title: null, year: null }])
  assert.match(r3.note, /ID/)
  assertRoundTrip(r3)
})

test('scholar citations：请求 URL、被引排序结果与 citedByCount 解析', async () => {
  const listUrl = `https://api.openalex.org/works?filter=cites:W2741809807&sort=cited_by_count:desc&per-page=5&mailto=${MAILTO}`
  const { byName, calls } = toolsWith([
    { when: isOA, reply: () => jsonResponse(OA_WORK) },
    {
      when: (url) => url === listUrl,
      reply: () => jsonResponse({
        meta: { count: 42 },
        results: [
          { id: 'https://openalex.org/W101', display_name: 'Top Cited', publication_year: 2020, doi: 'https://doi.org/10.1000/c1', cited_by_count: 99 },
          { id: 'https://openalex.org/W102', display_name: 'Second Cited', publication_year: 2021, cited_by_count: 12 },
        ],
      }),
    },
  ])
  const res = await byName.zotero_scholar.execute({ doi: DOI, action: 'citations', limit: 5 })
  assert.deepEqual(calls.map((c) => c.url), [OA_LOOKUP_URL, listUrl])
  assert.equal(res.action, 'citations')
  assert.equal(res.source, 'openalex')
  assert.equal(res.total, 42)
  assert.deepEqual(res.works, [
    { openalexId: 'W101', title: 'Top Cited', year: 2020, doi: '10.1000/c1', citedByCount: 99 },
    { openalexId: 'W102', title: 'Second Cited', year: 2021, citedByCount: 12 },
  ])
  assertRoundTrip(res)
})

test('scholar related：读取 related_works 并批量解析标题年份；缺失时返回空列表与 note', async () => {
  const batchUrl = `https://api.openalex.org/works?filter=openalex_id:W9|W10&per-page=2&mailto=${MAILTO}`
  const { byName, calls } = toolsWith([
    { when: isOA, reply: () => jsonResponse(OA_WORK) },
    {
      when: (url) => url === batchUrl,
      reply: () => jsonResponse({
        results: [
          { id: 'https://openalex.org/W10', display_name: 'Related Ten', publication_year: 2010 },
          { id: 'https://openalex.org/W9', display_name: 'Related Nine', publication_year: 2009, doi: 'https://doi.org/10.1000/nine' },
        ],
      }),
    },
  ])
  const res = await byName.zotero_scholar.execute({ doi: DOI, action: 'related', limit: 2 })
  assert.deepEqual(calls.map((c) => c.url), [OA_LOOKUP_URL, batchUrl])
  assert.equal(res.action, 'related')
  assert.equal(res.source, 'openalex')
  assert.equal(res.total, 2)
  assert.deepEqual(res.works, [
    { openalexId: 'W9', title: 'Related Nine', year: 2009, doi: '10.1000/nine' },
    { openalexId: 'W10', title: 'Related Ten', year: 2010 },
  ])
  assertRoundTrip(res)

  const empty = toolsWith([{ when: isOA, reply: () => jsonResponse({ ...OA_WORK, related_works: [] }) }])
  const r2 = await empty.byName.zotero_scholar.execute({ doi: DOI, action: 'related' })
  assert.deepEqual(r2.works, [])
  assert.equal(r2.total, 0)
  assert.equal(typeof r2.note, 'string')
  assertRoundTrip(r2)
})

test('scholar notices：Crossref update-to/updated-by 与 OpenAlex is_retracted；无通知返回空数组与 note', async () => {
  const { byName, calls } = toolsWith([
    {
      when: isCR,
      reply: () => jsonResponse({
        message: {
          ...CR_MESSAGE,
          'updated-by': [
            { type: 'correction', DOI: '10.7717/peerj.4375.c1', updated: '2019-01-02T00:00:00Z', comment: 'Correction notice' },
            { type: 'erratum', DOI: '10.7717/peerj.4375.e1' },
          ],
          'update-to': [{ type: 'retraction', DOI: '10.7717/peerj.4375.r1', updated: '2020-02-03', reason: 'ethical concerns' }],
        },
      }),
    },
    { when: isOA, reply: () => jsonResponse({ ...OA_WORK, is_retracted: true }) },
  ])
  const res = await byName.zotero_scholar.execute({ doi: DOI, action: 'notices' })
  assert.ok(calls.some((c) => c.url === CR_LOOKUP_URL))
  assert.ok(calls.some((c) => c.url === OA_LOOKUP_URL))
  assert.equal(res.action, 'notices')
  assert.equal(res.notices.length, 2)
  assert.equal(res.isNoticeFor.length, 1)
  assert.equal(res.notices.filter((n) => n.source === 'crossref').length, 2)
  assert.ok(res.notices.some((n) => n.type === 'correction' && n.doi === '10.7717/peerj.4375.c1' && n.date === '2019-01-02T00:00:00Z' && /Correction notice/.test(n.note)))
  assert.ok(res.isNoticeFor.some((n) => n.type === 'retraction' && n.doi === '10.7717/peerj.4375.r1' && /ethical concerns/.test(n.note)))
  assert.equal(res.openalex.isRetracted, true)
  assert.equal(res.openalex.workType, OA_WORK.type)
  assert.ok(res.sources.every((x) => x.reached === true))
  assertRoundTrip(res)

  const clean = toolsWith([
    { when: isCR, reply: () => jsonResponse({ message: CR_MESSAGE }) },
    { when: isOA, reply: () => jsonResponse(OA_WORK) },
  ])
  const r2 = await clean.byName.zotero_scholar.execute({ doi: DOI, action: 'notices' })
  assert.deepEqual(r2.notices, [])
  assert.equal(typeof r2.note, 'string')
  assert.ok(r2.note.length > 0)
  assertRoundTrip(r2)
})

test('scholar notices：撤稿声明（本文是通知）与被通知论文分开；单一来源失败仍报告来源状态', async () => {
  const retractDOI = '10.1000/retraction-notice'
  const { byName, calls } = toolsWith([
    { when: (u) => String(u).startsWith('https://api.crossref.org/works/') && String(u).includes('retraction-notice'), reply: () => jsonResponse({ message: { ...CR_MESSAGE, DOI: retractDOI, 'update-to': [{ type: 'retraction', DOI: '10.1000/original-paper', updated: '2024-01-01' }], 'updated-by': [] } }) },
    { when: (u) => String(u).startsWith('https://api.openalex.org/works/') && String(u).includes('retraction-notice'), reply: () => jsonResponse({ ...OA_WORK, id: 'https://openalex.org/W99', is_retracted: true, type: 'retraction' }) },
  ])
  const res = await byName.zotero_scholar.execute({ doi: retractDOI, action: 'notices' })
  assert.equal(res.notices.length, 0)
  assert.equal(res.isNoticeFor.length, 1)
  assert.equal(res.isNoticeFor[0].type, 'retraction')
  assert.equal(res.isNoticeFor[0].doi, '10.1000/original-paper')
  assert.equal(res.openalex.isRetracted, true)
  assert.equal(res.openalex.workType, 'retraction')
  assert.ok(/本身是更新/.test(res.note))
  const rendered = byName.zotero_scholar.output.render({}, res)[0].text
  assert.ok(/本文本身是更新通知/.test(rendered) && !/本文收到的更新\/撤稿通知（1 条）/.test(rendered))
  assertRoundTrip(res)
  const partial = toolsWith([{ when: isCR, reply: () => jsonResponse({ message: { ...CR_MESSAGE, 'updated-by': [{ type: 'correction', DOI: '10.1000/correction' }] } }) }, { when: isOA, reply: () => jsonResponse({ error: 'temporarily unavailable' }, 503) }])
  const r2 = await partial.byName.zotero_scholar.execute({ doi: DOI, action: 'notices' })
  assert.equal(r2.notices.length, 1)
  assert.equal(r2.sources.find((x) => x.name === 'openalex').reached, false)
  assert.equal(r2.sources.find((x) => x.name === 'crossref').reached, true)
  assert.ok(/结果可能不完整/.test(r2.note))
  assertRoundTrip(r2)
})

test('scholar DOI 编码：保留合法斜杠、编码特殊字符，且不二次编码 %2F', async () => {
  const seen = []
  const fetchImpl = async (url) => { seen.push(String(url)); return jsonResponse({ id: 'W1', title: 'T', authorships: [] }) }
  const byName = Object.fromEntries(createExternalTools({ fetchImpl }).map((t) => [t.name, t]))
  await byName.zotero_scholar.execute({ doi: '10.1234/a%2Fb' })
  assert.ok(seen[0].includes('10.1234/a%2Fb'))
  assert.ok(!seen[0].includes('%252F'))
  assert.ok(seen[0].includes('/works/https://doi.org/10.1234/a%2Fb?'))
  const seen2 = []
  const t2 = Object.fromEntries(createExternalTools({ fetchImpl: async (u) => { seen2.push(String(u)); return jsonResponse({ id: 'W1', title: 'T', authorships: [] }) } }).map((x) => [x.name, x]))
  await t2.zotero_scholar.execute({ doi: '10.1234/a?b#c' })
  assert.ok(seen2[0].includes('10.1234/a%3Fb%23c'))
})

/* ------------------------------------------------------------ zotero_import：DOI / arXiv */

test('import by_identifier DOI：Crossref 桩解析为 journalArticle，字段与作者映射正确', async () => {
  const { byName, calls } = toolsWith([{ when: isCR, reply: () => jsonResponse({ status: 'ok', message: CR_MESSAGE }) }])
  const res = await byName.zotero_import.execute({ action: 'by_identifier', identifier: 'https://doi.org/10.7717/peerj.4375' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, CR_LOOKUP_URL)
  assert.equal(calls[0].method, 'GET')
  assert.match(calls[0].headers['User-Agent'], /12339010@zju\.edu\.cn/)
  assert.equal(res.ok, true)
  assert.equal(res.source, 'crossref')
  const item = res.item
  assert.equal(item.itemType, 'journalArticle')
  assert.equal(item.title, CR_MESSAGE.title[0])
  assert.deepEqual(item.creators, [
    { creatorType: 'author', firstName: 'Heather', lastName: 'Piwowar' },
    { creatorType: 'author', firstName: 'Jason', lastName: 'Priem' },
  ])
  assert.equal(item.date, '2018-07-05')
  assert.equal(item.publicationTitle, 'PeerJ')
  assert.equal(item.volume, '6')
  assert.equal(item.issue, '1')
  assert.equal(item.pages, 'e4375')
  assert.equal(item.DOI, DOI)
  assert.equal(item.url, 'https://doi.org/10.7717/peerj.4375')
  assert.equal(item.abstractNote, 'Open access & science.')
  assertRoundTrip(res)
})

test('import DOI：Crossref 404 时回退 OpenAlex 并转为同类 item', async () => {
  const { byName, calls } = toolsWith([
    { when: isCR, reply: () => jsonResponse({ status: 'error', message: 'Resource not found.' }, 404) },
    { when: isOA, reply: () => jsonResponse(OA_WORK) },
  ])
  const res = await byName.zotero_import.execute({ identifier: 'doi:10.7717/peerj.4375' })
  assert.deepEqual(calls.map((c) => c.url), [CR_LOOKUP_URL, OA_LOOKUP_URL])
  assert.equal(res.ok, true)
  assert.equal(res.source, 'openalex')
  const item = res.item
  assert.equal(item.itemType, 'journalArticle')
  assert.equal(item.title, OA_WORK.display_name)
  assert.equal(item.DOI, DOI)
  assert.equal(item.date, '2018')
  assert.equal(item.publicationTitle, 'PeerJ')
  assert.equal(item.volume, '6')
  assert.equal(item.issue, '1')
  assert.equal(item.pages, 'e4375')
  assert.equal(item.abstractNote, 'Open access matters')
  assert.deepEqual(item.creators, [
    { creatorType: 'author', firstName: 'Heather', lastName: 'Piwowar' },
    { creatorType: 'author', firstName: 'Jason', lastName: 'Priem' },
  ])
  assertRoundTrip(res)

  const book = toolsWith([
    { when: isCR, reply: () => jsonResponse({ message: { ...CR_MESSAGE, type: 'book-chapter', 'container-title': ['A Book'], page: '10-20' } }) },
  ])
  const r2 = await book.byName.zotero_import.execute({ identifier: DOI })
  assert.equal(r2.item.itemType, 'bookSection')
  assert.equal(r2.item.bookTitle, 'A Book')
  assert.equal(r2.item.pages, '10-20')
  assert.equal('publicationTitle' in r2.item, false)
})

test('import arXiv：Atom XML 解析（标题/摘要/作者/日期/链接）与 arXiv: 前缀', async () => {
  const arxivUrl = 'https://export.arxiv.org/api/query?id_list=2401.12345'
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>ArXiv Query</title>
  <entry>
    <id>http://arxiv.org/abs/2401.12345v2</id>
    <updated>2024-02-01T10:00:00Z</updated>
    <published>2024-01-23T18:30:00Z</published>
    <title>Nested {Braces} and
      &amp; Entities: A Study</title>
    <summary>We study &lt;XML&gt; parsing &amp; more.</summary>
    <author><name>Ada Lovelace</name></author>
    <author><name>Alan M. Turing</name></author>
  </entry>
</feed>`
  const { byName, calls } = toolsWith([{ when: (url) => url === arxivUrl, reply: () => textResponse(xml) }])
  const res = await byName.zotero_import.execute({ action: 'by_identifier', identifier: 'arXiv:2401.12345' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, arxivUrl)
  assert.equal(res.ok, true)
  assert.equal(res.source, 'arxiv')
  const item = res.item
  assert.equal(item.itemType, 'preprint')
  assert.equal(item.title, 'Nested {Braces} and & Entities: A Study')
  assert.equal(item.abstractNote, 'We study <XML> parsing & more.')
  assert.equal(item.date, '2024-01-23')
  assert.equal(item.publicationTitle, 'arXiv')
  assert.equal(item.repository, 'arXiv')
  assert.equal(item.url, 'http://arxiv.org/abs/2401.12345v2')
  assert.deepEqual(item.creators, [
    { creatorType: 'author', firstName: 'Ada', lastName: 'Lovelace' },
    { creatorType: 'author', firstName: 'Alan M.', lastName: 'Turing' },
  ])
  assertRoundTrip(res)

  const errXml = '<feed><entry><id>http://arxiv.org/api/errors#incorrect_id</id><title>Error</title><summary>incorrect id</summary></entry></feed>'
  const bad = toolsWith([{ when: (url) => url.startsWith('https://export.arxiv.org/api/query'), reply: () => textResponse(errXml) }])
  await assert.rejects(bad.byName.zotero_import.execute({ identifier: '2401.99999' }), (err) => /^zotero_import /.test(err.message) && /arXiv/.test(err.message))
})

/* ------------------------------------------------------------ zotero_import：by_file */

test('import BibTeX：多作者 and 拆分、嵌套花括号、引号字段与 LaTeX 重音', async () => {
  const bib = `% 注释
@string{jpr = "Journal of {Nested} Things"}
@article{doe2023,
  title = {A {Nested {Deep}} Title with \\textit{Italics}},
  author = {Doe, John and {World Health Organization} and Ada Lovelace},
  journal = "Journal of {Nested} Things",
  year = {2023},
  volume = {12},
  number = {3},
  pages = {45--67},
  doi = {10.1000/Nested.DOI},
  abstract = {An abstract with {braces} and a comma, kept intact.}
}
@book{knuth1984,
  title = {The {\\TeX}book},
  author = {Knuth, Donald E.},
  publisher = {Addison-Wesley},
  year = 1984
}
@article{accent2020,
  title = "Caf\\'e and na\\"{\\i}ve",
  author = {M\\"uller, J\\"org and Jos\\'e Garc\\'ia},
  journal = {J. Test},
  year = {2020}
}`
  const { byName, calls } = toolsWith([])
  const res = await byName.zotero_import.execute({ action: 'by_file', text: bib })
  assert.equal(calls.length, 0, 'by_file 不应联网')
  assert.equal(res.ok, true)
  assert.equal(res.source, 'bibtex')
  assert.equal(res.items.length, 3)

  const first = res.items[0]
  assert.equal(first.itemType, 'journalArticle')
  assert.equal(first.title, 'A Nested Deep Title with Italics')
  assert.deepEqual(first.creators, [
    { creatorType: 'author', firstName: 'John', lastName: 'Doe' },
    { creatorType: 'author', name: 'World Health Organization' },
    { creatorType: 'author', firstName: 'Ada', lastName: 'Lovelace' },
  ])
  assert.equal(first.publicationTitle, 'Journal of Nested Things')
  assert.equal(first.date, '2023')
  assert.equal(first.volume, '12')
  assert.equal(first.issue, '3')
  assert.equal(first.pages, '45--67')
  assert.equal(first.DOI, '10.1000/Nested.DOI')
  assert.equal(first.abstractNote, 'An abstract with braces and a comma, kept intact.')
  assert.equal('number' in first, false)
  assert.equal('journal' in first, false)

  const second = res.items[1]
  assert.equal(second.itemType, 'book')
  assert.equal(second.title, 'The TeXbook')
  assert.equal(second.publisher, 'Addison-Wesley')
  assert.equal(second.date, '1984')
  assert.deepEqual(second.creators, [{ creatorType: 'author', firstName: 'Donald E.', lastName: 'Knuth' }])
  assertRoundTrip(res)

  const accent = res.items[2]
  assert.equal(accent.title, 'Café and naïve')
  assert.deepEqual(accent.creators, [
    { creatorType: 'author', firstName: 'Jörg', lastName: 'Müller' },
    { creatorType: 'author', firstName: 'José', lastName: 'García' },
  ])

  // 显式 format=bibtex 且字段用引号并嵌套花括号
  const quoted = `@inproceedings{k1,
    title = "Quoted {Nested {Brace}} Title, with comma",
    author = "First Last and Other, Author",
    booktitle = {Proceedings of {Something}},
    year = "2021",
    pages = "1--9"
  }`
  const r2 = await byName.zotero_import.execute({ action: 'by_file', text: quoted, format: 'bibtex' })
  assert.equal(r2.source, 'bibtex')
  assert.equal(r2.items[0].itemType, 'conferencePaper')
  assert.equal(r2.items[0].title, 'Quoted Nested Brace Title, with comma')
  assert.equal(r2.items[0].proceedingsTitle, 'Proceedings of Something')
  assert.deepEqual(r2.items[0].creators, [
    { creatorType: 'author', firstName: 'First', lastName: 'Last' },
    { creatorType: 'author', firstName: 'Author', lastName: 'Other' },
  ])
})

test('import RIS：TY/AU/TI/JO/PY/DO/ER 解析与作者、页码、日期归一化', async () => {
  const ris = `TY  - JOUR
AU  - Doe, John
AU  - Ada Lovelace
TI  - A RIS title with
      a continuation line
JO  - Journal of Testing
PY  - 2022/03/14/
VL  - 9
IS  - 2
SP  - 101
EP  - 120
DO  - 10.1000/ris.1
UR  - https://example.org/paper
SN  - 1234-5678
AB  - An abstract.
ER  - 

TY  - BOOK
AU  - Knuth, Donald E.
TI  - A Book Title
PY  - 1984
PB  - Addison-Wesley
SN  - 978-0-201-13448-3
ER  - `
  const { byName, calls } = toolsWith([])
  const res = await byName.zotero_import.execute({ action: 'by_file', text: ris })
  assert.equal(calls.length, 0)
  assert.equal(res.ok, true)
  assert.equal(res.source, 'ris')
  assert.equal(res.items.length, 2)
  const a = res.items[0]
  assert.equal(a.itemType, 'journalArticle')
  assert.equal(a.title, 'A RIS title with a continuation line')
  assert.deepEqual(a.creators, [
    { creatorType: 'author', firstName: 'John', lastName: 'Doe' },
    { creatorType: 'author', firstName: 'Ada', lastName: 'Lovelace' },
  ])
  assert.equal(a.date, '2022-03-14')
  assert.equal(a.publicationTitle, 'Journal of Testing')
  assert.equal(a.volume, '9')
  assert.equal(a.issue, '2')
  assert.equal(a.pages, '101-120')
  assert.equal(a.DOI, '10.1000/ris.1')
  assert.equal(a.url, 'https://example.org/paper')
  assert.equal(a.ISSN, '1234-5678')
  assert.equal(a.abstractNote, 'An abstract.')
  assert.equal(res.items[1].itemType, 'book')
  assert.equal(res.items[1].publisher, 'Addison-Wesley')
  assert.equal(res.items[1].ISBN, '978-0-201-13448-3')
  assert.equal(res.items[1].date, '1984')
  assertRoundTrip(res)
})

test('import CSL-JSON：数组与 {items:[...]} 两种形态，author/issued/container-title 转换', async () => {
  const entry = {
    id: 'item-1',
    type: 'article-journal',
    title: 'A CSL Paper',
    author: [
      { family: 'Doe', given: 'John' },
      { family: 'Lovelace', given: 'Ada' },
    ],
    issued: { 'date-parts': [[2021, 5, 3]] },
    'container-title': 'Journal of CSL',
    volume: '14',
    issue: '2',
    page: '33-44',
    DOI: '10.1000/csl.1',
    URL: 'https://example.org/csl',
    abstract: '<p>CSL &amp; abstract</p>',
  }
  const { byName, calls } = toolsWith([])
  const arr = await byName.zotero_import.execute({ action: 'by_file', text: JSON.stringify([entry]), format: 'auto' })
  assert.equal(calls.length, 0)
  assert.equal(arr.ok, true)
  assert.equal(arr.source, 'csljson')
  assert.equal(arr.items.length, 1)
  const item = arr.items[0]
  assert.equal(item.itemType, 'journalArticle')
  assert.equal(item.title, 'A CSL Paper')
  assert.deepEqual(item.creators, [
    { creatorType: 'author', firstName: 'John', lastName: 'Doe' },
    { creatorType: 'author', firstName: 'Ada', lastName: 'Lovelace' },
  ])
  assert.equal(item.date, '2021-05-03')
  assert.equal(item.publicationTitle, 'Journal of CSL')
  assert.equal(item.volume, '14')
  assert.equal(item.issue, '2')
  assert.equal(item.pages, '33-44')
  assert.equal(item.DOI, '10.1000/csl.1')
  assert.equal(item.url, 'https://example.org/csl')
  assert.equal(item.abstractNote, 'CSL & abstract')
  assertRoundTrip(arr)

  const wrapped = await byName.zotero_import.execute({
    action: 'by_file',
    format: 'csljson',
    text: JSON.stringify({ items: [{ ...entry, type: 'chapter', issued: { 'date-parts': [[2019]] }, 'container-title': 'Edited Volume' }] }),
  })
  assert.equal(wrapped.source, 'csljson')
  assert.equal(wrapped.items[0].itemType, 'bookSection')
  assert.equal(wrapped.items[0].date, '2019')
  assert.equal(wrapped.items[0].bookTitle, 'Edited Volume')
})

/* ------------------------------------------------------------ zotero_import：拒绝路径 */

test('import 拒绝：save_to_library=true、attach_url、find_oa 均报错且不联网', async () => {
  const { byName, calls } = toolsWith([])
  await assert.rejects(
    byName.zotero_import.execute({ action: 'by_file', text: '@book{k, title={T}}', save_to_library: true }),
    (err) => err instanceof Error
      && err.message.includes('本工具只解析元数据，不写入 Zotero 库（保存需要云端写权限，当前版本不提供）'),
  )
  await assert.rejects(
    byName.zotero_import.execute({ identifier: DOI, save_to_library: true }),
    /^zotero_import |只解析元数据/,
  )
  await assert.rejects(
    byName.zotero_import.execute({ identifier: DOI, attach_url: 'https://example.org/paper.pdf' }),
    (err) => /^zotero_import /.test(err.message) && /云存储/.test(err.message) && /attach_url/.test(err.message),
  )
  await assert.rejects(
    byName.zotero_import.execute({ identifier: DOI, find_oa: true }),
    (err) => /^zotero_import /.test(err.message) && /云存储/.test(err.message) && /find_oa/.test(err.message),
  )
  assert.equal(calls.length, 0, '被拒绝的请求不应访问网络')
  // save_to_library=false 明确允许
  const ok = await byName.zotero_import.execute({ action: 'by_file', text: '@book{k, title={T}}', save_to_library: false, find_oa: false })
  assert.equal(ok.ok, true)
})

test('import 拒绝：by_url、by_pdf、未知 action、ISBN、PMID 返回清晰错误', async () => {
  const { byName, calls } = toolsWith([])
  await assert.rejects(byName.zotero_import.execute({ action: 'by_url', url: 'https://example.org' }), (err) => /^zotero_import /.test(err.message) && /by_url/.test(err.message) && /不支持/.test(err.message))
  await assert.rejects(byName.zotero_import.execute({ action: 'by_pdf', path: 'x.pdf' }), (err) => /^zotero_import /.test(err.message) && /by_pdf/.test(err.message) && /不支持/.test(err.message))
  await assert.rejects(byName.zotero_import.execute({ action: 'by_magic' }), (err) => /^zotero_import /.test(err.message) && /action/.test(err.message))
  await assert.rejects(byName.zotero_import.execute({ identifier: 'PMID: 12345678' }), (err) => /^zotero_import /.test(err.message) && /PMID/.test(err.message))
  await assert.rejects(byName.zotero_import.execute({ identifier: 'ISBN: 978-0-201-13448-3' }), (err) => /^zotero_import /.test(err.message) && /ISBN/.test(err.message))
  await assert.rejects(byName.zotero_import.execute({ identifier: '978-0-201-13448-3' }), (err) => /^zotero_import /.test(err.message) && /ISBN/.test(err.message))
  await assert.rejects(byName.zotero_import.execute({ identifier: 'hello world' }), (err) => /^zotero_import /.test(err.message) && /无法识别/.test(err.message))
  await assert.rejects(byName.zotero_import.execute({ action: 'by_identifier' }), (err) => /^zotero_import /.test(err.message) && /identifier/.test(err.message))
  await assert.rejects(byName.zotero_import.execute({ action: 'by_file' }), (err) => /^zotero_import /.test(err.message) && /text/.test(err.message))
  await assert.rejects(byName.zotero_import.execute({ action: 'by_file', text: 'not a known format' }), (err) => /^zotero_import /.test(err.message) && /格式/.test(err.message))
  await assert.rejects(byName.zotero_import.execute({ action: 'by_file', text: '{bad json', format: 'csljson' }), (err) => /^zotero_import /.test(err.message) && /CSL-JSON/.test(err.message))
  await assert.rejects(byName.zotero_import.execute({ action: 'by_file', text: '{}', format: 'csljson' }), (err) => /^zotero_import /.test(err.message) && /CSL-JSON/.test(err.message))
  await assert.rejects(byName.zotero_import.execute({ action: 'by_file', text: 'plain text', format: 'bibtex' }), (err) => /^zotero_import /.test(err.message) && /BibTeX/.test(err.message))
  await assert.rejects(byName.zotero_import.execute({ action: 'by_file', text: 'plain text', format: 'ris' }), (err) => /^zotero_import /.test(err.message) && /RIS/.test(err.message))
  await assert.rejects(byName.zotero_import.execute({ action: 'by_file', text: '@book{k, title={T}}', format: 'xml' }), (err) => /^zotero_import /.test(err.message) && /format/.test(err.message))
  assert.equal(calls.length, 0, '所有拒绝路径不应访问网络')
})

test('import：Crossref 与 arXiv 网络错误包含状态码/原因并带中文前缀', async () => {
  const bad = toolsWith([
    { when: isCR, reply: () => jsonResponse({ status: 'error', message: 'Resource not found.' }, 404) },
    { when: isOA, reply: () => jsonResponse({ error: 'not found' }, 404) },
  ])
  await assert.rejects(
    bad.byName.zotero_import.execute({ identifier: DOI }),
    (err) => /^zotero_import /.test(err.message) && /404/.test(err.message) && /Resource not found/.test(err.message) && err.status === 404,
  )

  const down = toolsWith([{ when: isCR, reply: () => jsonResponse({ message: 'service unavailable' }, 503) }])
  await assert.rejects(
    down.byName.zotero_import.execute({ identifier: DOI }),
    (err) => /^zotero_import /.test(err.message) && /503/.test(err.message) && /service unavailable/.test(err.message),
  )
  assert.equal(down.calls.length, 2, 'Crossref 5xx 只重试一次')

  const offline = toolsWith([{ when: (url) => url.startsWith('https://export.arxiv.org/'), reply: () => { throw new Error('socket hang up') } }])
  await assert.rejects(
    offline.byName.zotero_import.execute({ identifier: '2401.12345' }),
    (err) => /^zotero_import /.test(err.message) && /网络|socket hang up/.test(err.message) && /export\.arxiv\.org/.test(err.message),
  )
  assert.equal(offline.calls.length, 2)
})

test('默认 fetchImpl 可省略：deps 为空对象时仍返回工具定义', () => {
  const tools = createExternalTools()
  assert.equal(tools.length, 2)
  assert.equal(createExternalTools({}).length, 2)
  assert.equal(createExternalTools({ settings: {}, cacheDir: 'x' }).length, 2)
})

/* ------------------------------------------------------------ 运行 */

let passed = 0
let failed = 0
for (const { name, fn } of tests) {
  try {
    await fn()
    passed += 1
    console.log(`ok ${passed + failed} - ${name}`)
  } catch (err) {
    failed += 1
    console.error(`FAIL - ${name}`)
    console.error(err?.stack ?? String(err))
  }
}
console.log(`\n${passed}/${tests.length} 通过，${failed} 失败（离线桩 fetch，无真实网络请求）`)
process.exitCode = failed > 0 ? 1 : 0
