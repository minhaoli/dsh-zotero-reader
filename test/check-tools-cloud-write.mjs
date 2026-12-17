/**
 * 云端元数据写入工具离线测试（不联网、不写真实数据）。
 * 用桩 fetch 走通：只读 key 拒绝、dry_run 不发写请求、trash/delete 语义、词表审计纯函数。
 * 运行：node test/check-tools-cloud-write.mjs
 */
import { createCloudWriteTools, validateNewItems, auditTags } from '../host/tools-cloud-write.js'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const results = []
const check = (name, ok, detail = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`) }

const makeFetch = ({ write = true } = {}) => {
  const calls = []
  const impl = async (url, init = {}) => {
    const u = String(url); const method = init.method ?? 'GET'; const headers = init.headers ?? {}
    calls.push({ url: u, method, headers, body: init.body ? JSON.parse(init.body) : undefined })
    if (u.includes('/keys/current')) {
      return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify({ userID: 12345, username: 'u', key: 'abc', access: { user: { library: true, write, files: false } } }) }
    }
    if (u.includes('/items/ITEM0001') && method === 'GET') {
      return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify({ key: 'ITEM0001', version: 7, data: { itemType: 'journalArticle', title: 'Old Title', date: '2020', tags: [{ tag: 'a' }], collections: ['COL1'] } }) }
    }
    if (u.endsWith('/items') && method === 'POST') {
      return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify({ successful: { '0': { key: 'NEW00001', version: 1 } }, failed: {} }) }
    }
    if (u.includes('/items/ITEM0001') && method === 'PATCH') return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify({ successful: { '0': { key: 'ITEM0001', version: 8 } } }) }
    if (u.includes('/collections') && method === 'POST') return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify({ successful: { '0': { key: 'COLNEW01', version: 1 } }, failed: {} }) }
    if (u.includes('/collections/COL1') && method === 'GET') return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify({ key: 'COL1', version: 3 }) }
    return { ok: true, status: 200, headers: new Map(), text: async () => '{}' }
  }
  return { impl, calls }
}

const settingsNoKey = { zoteroDataDir: '', cloudApiKey: '', cloudUserID: '' }
const noKeyTools = createCloudWriteTools({ settings: settingsNoKey, cacheDir: 'C:/Users/30759/AppData/Local/Temp/zr-cw-test-cache' })
check('导出 9 个云端元数据工具', noKeyTools.length === 9, noKeyTools.map((t) => t.name).join(','))
const names = noKeyTools.map((t) => t.name)
check('工具名齐全', ['zotero_create_items', 'zotero_update_item', 'zotero_trash_items', 'zotero_delete_items', 'zotero_merge_items', 'zotero_manage_collections', 'zotero_manage_tags', 'zotero_tag_audit', 'zotero_attachment'].every((n) => names.includes(n)))
check('没有上传附件类工具（attachment upload / attach_file）', !names.includes('zotero_attach_file'))
check('所有工具都有 output.schema 与 render', noKeyTools.every((t) => t.output?.schema && typeof t.output.render === 'function'))
check('所有工具 host 为 independent', noKeyTools.every((t) => t.host === 'independent'))
check('create_items 的 required 含 items', JSON.stringify(noKeyTools.find((t) => t.name === 'zotero_create_items').parameters.required) === '["items"]')
check('update_item 的 required 含 itemKey, patch', JSON.stringify(noKeyTools.find((t) => t.name === 'zotero_update_item').parameters.required) === '["itemKey","patch"]')
check('delete_items 的 required 含 itemKeys, confirm', JSON.stringify(noKeyTools.find((t) => t.name === 'zotero_delete_items').parameters.required) === '["itemKeys","confirm"]')

/* ---------- 无 key 时给出可读错误 ---------- */
let err = null
try { await noKeyTools.find((t) => t.name === 'zotero_create_items').execute({ items: [{ itemType: 'journalArticle', title: 'x' }] }) } catch (e) { err = e }
check('无 key 时 create_items 抛可读错误', err && /未配置 Zotero 云端 API key/.test(err.message), err?.message)

/* ---------- 只读 key 时拒绝写 ---------- */
const { impl: roFetch } = makeFetch({ write: false })
const roTools = createCloudWriteTools({ settings: { ...settingsNoKey, cloudApiKey: 'k-readonly' }, cacheDir: 'C:/Users/30759/AppData/Local/Temp/zr-cw-test-cache', fetchImpl: roFetch })
err = null
try { await roTools.find((t) => t.name === 'zotero_update_item').execute({ itemKey: 'ITEM0001', patch: { title: 'x' } }) } catch (e) { err = e }
check('只读 key 时 update_item 被拒并提示写权限', err && /写权限|Allow write access/.test(err.message), err?.message)

/* ---------- 参数校验（纯函数） ---------- */
const typeFields = new Map([['journalArticle', new Set(['title', 'date', 'publicationTitle', 'DOI'])]])
const v1 = validateNewItems([{ itemType: 'journalArticle', title: 'ok', bogus: 1 }], typeFields)
check('validateNewItems 拒绝非法字段', v1[0].ok === false && /bogus/.test(v1[0].error), v1[0].error)
const v2 = validateNewItems([{ itemType: 'unknownType', title: 'x' }], typeFields)
check('validateNewItems 拒绝未知 itemType', v2[0].ok === false && /未知 itemType/.test(v2[0].error))
const v3 = validateNewItems([{ itemType: 'journalArticle', title: 'ok', tags: [{ tag: 'x' }], creators: [] }], typeFields)
check('validateNewItems 允许 creators/tags 等非字段键', v3[0].ok === true, v3[0].error)
const v4 = validateNewItems([], typeFields)
check('validateNewItems 空数组被拒', v4[0].ok === false)

/* ---------- dry_run 不发写请求 ---------- */
const { impl: rwFetch, calls } = makeFetch({ write: true })
const tools = createCloudWriteTools({ settings: { ...settingsNoKey, cloudApiKey: 'k' }, cacheDir: 'C:/Users/30759/AppData/Local/Temp/zr-cw-test-cache', fetchImpl: rwFetch })
const dry = await tools.find((t) => t.name === 'zotero_update_item').execute({ itemKey: 'ITEM0001', patch: { title: 'New Title' }, dry_run: true })
check('update_item dry_run 返回前后对比', dry.dryRun === true && dry.before.title === 'Old Title' && dry.after.title === 'New Title' && JSON.stringify(dry.changed) === '["title"]')
check('dry_run 没有发出 PATCH', calls.every((c) => c.method !== 'PATCH'))
const upd = await tools.find((t) => t.name === 'zotero_update_item').execute({ itemKey: 'ITEM0001', patch: { title: 'New Title' } })
check('update_item 发出 PATCH 且带 If-Unmodified-Since-Version', upd.ok === true && calls.some((c) => c.method === 'PATCH' && c.headers['If-Unmodified-Since-Version'] === '7'))
check('update_item 路径含 userID 与 itemKey', calls.some((c) => c.method === 'PATCH' && /\/users\/12345\/items\/ITEM0001$/.test(c.url)))

/* ---------- trash 语义 ---------- */
const trashCallsBefore = calls.length
const tr = await tools.find((t) => t.name === 'zotero_trash_items').execute({ itemKeys: ['ITEM0001'], action: 'trash' })
check('trash_items 发出 PATCH deleted:1', tr.ok === true && calls.slice(trashCallsBefore).some((c) => c.method === 'PATCH' && c.body?.deleted === 1))

/* ---------- 永久删除默认禁用 ---------- */
err = null
try { await tools.find((t) => t.name === 'zotero_delete_items').execute({ itemKeys: ['ITEM0001'], confirm: true }) } catch (e) { err = e }
check('delete_items 默认禁用（即使 confirm:true）', err && /默认禁用|toolsAllowPermanentDelete/.test(err.message), err?.message)

/* ---------- create_items 正常路径 ---------- */
const cr = await tools.find((t) => t.name === 'zotero_create_items').execute({ items: [{ itemType: 'journalArticle', title: 'T', date: '2021' }] })
check('create_items 返回成功 key', cr.ok === true && cr.successful[0].key === 'NEW00001', JSON.stringify(cr.successful))
check('create_items 请求带 Zotero-Write-Token', calls.some((c) => c.method === 'POST' && c.url.endsWith('/items') && typeof c.headers['Zotero-Write-Token'] === 'string'))

/* ---------- collections ---------- */
const colCreate = await tools.find((t) => t.name === 'zotero_manage_collections').execute({ action: 'create', name: 'New Col' })
check('manage_collections create 返回新 key', colCreate.ok === true && colCreate.key === 'COLNEW01')
const colRename = await tools.find((t) => t.name === 'zotero_manage_collections').execute({ action: 'rename', collectionKey: 'COL1', name: 'Renamed' })
check('manage_collections rename 带版本头 PATCH', colRename.ok === true && calls.some((c) => c.method === 'PATCH' && /\/collections\/COL1$/.test(c.url) && c.headers['If-Unmodified-Since-Version'] === '3' && c.body?.name === 'Renamed'))

/* ---------- auditTags 纯函数 ---------- */
const vocab = { tags: [{ name: 'A', tier: 'type' }, { name: 'B', tier: 'topic' }, { name: 'C', tier: 'topic' }], tiers: [{ name: 'type', required: true }, { name: 'topic', required: false }] }
const data = { tags: [{ name: 'A', count: 2, automatic: false }, { name: 'X', count: 1, automatic: false }, { name: 'Auto', count: 1, automatic: true }], items: [{ itemKey: 'K1', title: 'one', tags: ['A', 'B'], collections: ['COL1'] }, { itemKey: 'K2', title: 'two', tags: ['X'], collections: [] }] }
const audit = auditTags(vocab, data, { limit: 10 })
check('auditTags 报告不在词表的标签（不含自动标签）', audit.offTaxonomy.length === 1 && audit.offTaxonomy[0].tag === 'X', JSON.stringify(audit.offTaxonomy))
check('auditTags 报告缺必需层标签的条目', audit.missingByTier.length === 1 && audit.missingByTier[0].tier === 'type' && audit.missingByTier[0].count === 1 && audit.missingByTier[0].items[0].key === 'K2')
const audit2 = auditTags(vocab, data, { includeAuto: true })
check('includeAuto 时自动标签也算 off-taxonomy', audit2.offTaxonomy.some((t) => t.tag === 'Auto'))
const audit3 = auditTags(vocab, data, { scope: { collection_keys: ['COL1'] } })
check('scope 给出专题覆盖', audit3.collectionCoverage[0].total === 1 && audit3.collectionCoverage[0].covered === 1)

/* ---------- 不支持上传 / 下载 ---------- */
err = null
try { await tools.find((t) => t.name === 'zotero_attachment').execute({ action: 'upload', itemKey: 'ITEM0001' }) } catch (e) { err = e }
check('attachment upload 被明确拒绝', err && /不支持附件上传/.test(err.message), err?.message)

/* ---------- render ---------- */
for (const t of tools) {
  try {
    const sample = t.name === 'zotero_update_item' ? { dryRun: true, itemKey: 'K', changed: ['title'], before: { title: 'a' }, after: { title: 'b' } }
      : t.name === 'zotero_create_items' ? { successful: [{ index: 0, key: 'NEW00001' }], failed: [] }
        : t.name === 'zotero_trash_items' ? { action: 'trash', results: [{ key: 'K', ok: true }] }
          : t.name === 'zotero_delete_items' ? { deleted: ['K'], failed: [] }
            : t.name === 'zotero_merge_items' ? { dryRun: true, masterKey: 'M', duplicates: ['D'], fieldsToFill: ['title'], tags: [], collections: [] }
              : t.name === 'zotero_tag_audit' ? audit
                : t.name === 'zotero_attachment' ? { attachments: [{ key: 'A', contentType: 'application/pdf', linkMode: 'imported_file', path: 'storage:x.pdf' }] }
                  : { action: 'list', message: 'ok' }
    const out = t.output.render({}, sample)
    check(`${t.name} render 产出 text`, Array.isArray(out) && out[0].type === 'text' && out[0].text.length > 0)
  } catch (e) { check(`${t.name} render 不抛错`, false, e.message) }
}


/* ================= 扩展回归：review 修复项（离线桩，不联网、不写真实数据） ================= */

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-cw-test-'))
const stubSettings = { zoteroDataDir: path.join(tmpRoot, 'no-such-zotero'), cloudApiKey: 'k-test', cloudUserID: '' }
const T = (tools, name) => tools.find((t) => t.name === name)
const expectThrow = async (fn, pattern) => {
  try { await fn(); return { ok: false, message: '(没有抛错)' } }
  catch (e) { return { ok: pattern.test(String(e?.message ?? '')), message: String(e?.message ?? e) } }
}
const makeStub = (handler) => {
  const calls = []
  const impl = async (url, init = {}) => {
    const u = String(url)
    const method = init.method ?? 'GET'
    const headers = init.headers ?? {}
    const body = init.body ? JSON.parse(init.body) : undefined
    const call = { url: u, method, headers, body }
    calls.push(call)
    if (u.includes('/keys/current')) {
      return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify({ userID: 12345, username: 'u', key: 'abc', access: { user: { library: true, write: true, files: false } } }) }
    }
    const r = handler ? handler(call) : undefined
    if (r && r.throw) throw r.throw
    if (r && r.status !== undefined) {
      const text = typeof r.body === 'string' ? r.body : r.body === undefined ? '' : JSON.stringify(r.body)
      return { ok: r.status >= 200 && r.status < 300, status: r.status, headers: new Map(Object.entries(r.headers ?? {})), text: async () => text }
    }
    return { ok: true, status: 200, headers: new Map(), text: async () => '{}' }
  }
  return { impl, calls }
}
const mk = (handler, settings = stubSettings) => {
  const stub = makeStub(handler)
  const tools = createCloudWriteTools({ settings, cacheDir: path.join(tmpRoot, 'cache-' + Math.random().toString(36).slice(2)), fetchImpl: stub.impl })
  return { stub, tools }
}
const okResponse = (body) => ({ status: 200, headers: new Map(), text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) })

/* ---------- 6/5 create_items：数组形状、预检、认证错误、204 ---------- */
{
  const { tools } = mk((c) => (c.url.endsWith('/items') && c.method === 'POST' ? { status: 200, body: [{ key: 'ARR00001', version: 2 }, { key: 'ARR00002', version: 3 }] } : undefined))
  const r = await T(tools, 'zotero_create_items').execute({ items: [{ itemType: 'journalArticle', title: 'A' }, { itemType: 'journalArticle', title: 'B' }] })
  check('create_items 兼容顶层数组成功响应（不误报失败）', r.ok === true && r.successful.length === 2 && r.failed.length === 0 && r.successful[0].key === 'ARR00001' && r.successful[1].version === 3, JSON.stringify(r))
  check('create_items 数组响应每个成功项都带 index/key', r.successful.every((s) => typeof s.key === 'string' && typeof s.index === 'number'))

  const { tools: t2 } = mk((c) => (c.url.endsWith('/items') ? { status: 400, body: { error: 'bad items' } } : undefined))
  const e = await expectThrow(() => T(t2, 'zotero_create_items').execute({ items: [{ itemType: 'journalArticle', title: 'A' }] }), /400|请求参数/)
  check('create_items 整体 400 抛可读错误而非吞成 per-item failed', /新建 Zotero 条目失败/.test(e.message), e.message)

  const { tools: t3 } = mk((c) => (c.url.endsWith('/items') ? { status: 204, body: '' } : undefined))
  const r204 = await T(t3, 'zotero_create_items').execute({ items: [{ itemType: 'journalArticle', title: 'A' }] })
  check('create_items 204/空响应不假成功', r204.ok === false && r204.successful.length === 0 && r204.failed.length === 1 && /没有确认写入/.test(r204.failed[0].error), JSON.stringify(r204))

  const { stub: roStub, tools: t4 } = mk((c) => (c.url.endsWith('/items') ? { status: 200, body: [] } : undefined), { ...stubSettings, cloudApiKey: 'k-readonly' })
  const roImpl = async (url, init) => {
    if (String(url).includes('/keys/current')) return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify({ userID: 1, access: { user: { library: true, write: false } } }) }
    return roStub.impl(url, init)
  }
  const roTools = createCloudWriteTools({ settings: { ...stubSettings, cloudApiKey: 'k-readonly' }, cacheDir: path.join(tmpRoot, 'cache-ro'), fetchImpl: roImpl })
  const ro = await expectThrow(() => T(roTools, 'zotero_create_items').execute({ items: [{ itemType: 'journalArticle', title: 'A' }] }), /写权限|Allow write access/)
  check('create_items 只读 key 抛写权限提示', ro.ok, ro.message)

  const badKeyImpl = async (url) => (String(url).includes('/keys/current') ? { ok: true, status: 403, headers: new Map(), text: async () => 'Invalid key' } : { ok: true, status: 200, headers: new Map(), text: async () => '{}' })
  const badKeyTools = createCloudWriteTools({ settings: stubSettings, cacheDir: path.join(tmpRoot, 'cache-bad'), fetchImpl: badKeyImpl })
  const bad = await expectThrow(() => T(badKeyTools, 'zotero_create_items').execute({ items: [{ itemType: 'journalArticle', title: 'A' }] }), /无效|Invalid key/)
  check('create_items 无效 key 403 抛可读错误', bad.ok, bad.message)

  const networkImpl = async (url) => {
    if (String(url).includes('/keys/current')) return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify({ userID: 1, access: { user: { library: true, write: true } } }) }
    throw Object.assign(new Error('fetch failed'), { cause: { code: 'ENOTFOUND' } })
  }
  const netTools = createCloudWriteTools({ settings: stubSettings, cacheDir: path.join(tmpRoot, 'cache-net'), fetchImpl: networkImpl })
  const net = await expectThrow(() => T(netTools, 'zotero_create_items').execute({ items: [{ itemType: 'journalArticle', title: 'A' }] }), /连不上 api\.zotero\.org|ENOTFOUND/)
  check('create_items 网络错误抛可读分类错误而非 per-item failed', net.ok, net.message)
}
{
  const fields = new Map([['journalArticle', new Set(['title', 'date', 'DOI'])]])
  for (const k of ['key', 'version', 'dateAdded', 'dateModified', 'deleted', 'itemID', 'uri', 'links', 'meta', 'synced', 'parentItem']) {
    const v = validateNewItems([{ itemType: 'journalArticle', title: 'x', [k]: 'v' }], fields)
    check(`validateNewItems 拒绝只读/危险键 ${k}`, v[0].ok === false && v[0].error.includes(k), v[0].error)
  }
  const delMsg = validateNewItems([{ itemType: 'journalArticle', title: 'x', deleted: 1 }], fields)[0].error
  check('validateNewItems deleted 提示改用 trash 工具', /zotero_trash_items/.test(delMsg), delMsg)
  const vTag = validateNewItems([{ itemType: 'journalArticle', title: 'x', tags: [{ foo: 1 }] }], fields)
  check('validateNewItems 校验 tags 形状', vTag[0].ok === false && /tag/.test(vTag[0].error), vTag[0].error)
  const vTag2 = validateNewItems([{ itemType: 'journalArticle', title: 'x', tags: [{ tag: 'a', type: 2 }] }], fields)
  check('validateNewItems 校验 tags.type 仅 0/1', vTag2[0].ok === false && /type/.test(vTag2[0].error), vTag2[0].error)
  const vCre = validateNewItems([{ itemType: 'journalArticle', title: 'x', creators: [{ lastName: 3, creatorType: 'author' }] }], fields)
  check('validateNewItems 校验 creators 形状', vCre[0].ok === false && /creators/.test(vCre[0].error), vCre[0].error)
  const vCre2 = validateNewItems([{ itemType: 'journalArticle', title: 'x', creators: ['oops'] }], fields)
  check('validateNewItems 拒绝非对象 creators', vCre2[0].ok === false, vCre2[0].error)
  const vGood = validateNewItems([{ itemType: 'journalArticle', title: 'x', tags: [{ tag: 'a', type: 1 }, 'b'], creators: [{ creatorType: 'author', lastName: 'Li', firstName: 'M' }], collections: ['COL1'], relations: { 'dc:replaces': ['uri:1'] } }], fields)
  check('validateNewItems 接受合法 creators/tags/collections/relations', vGood[0].ok === true, vGood[0].error)
}
{
  const { stub, tools } = mk()
  const r = await T(tools, 'zotero_create_items').execute({ items: [{ itemType: 'journalArticle', title: 'A' }, { itemType: 'journalArticle', title: 'B', deleted: 1 }] })
  check('create_items 任一项非法则整批不写', r.ok === false && r.successful.length === 0 && r.failed.length === 1 && stub.calls.length === 0, JSON.stringify(stub.calls.map((c) => c.method)))
}

/* ---------- 5 update_item：204/成功形状/只读键/version 0 ---------- */
{
  const getItem = { key: 'ITEM0001', version: 7, data: { itemType: 'journalArticle', title: 'Old', tags: [{ tag: 'keep', type: 1 }], collections: ['COL1'] } }
  const mkUpdate = (patchResp) => mk((c) => {
    if (c.method === 'GET' && c.url.endsWith('/items/ITEM0001')) return { status: 200, body: getItem }
    if (c.method === 'PATCH' && c.url.endsWith('/items/ITEM0001')) return patchResp
    return undefined
  })
  const a = mkUpdate({ status: 204, body: '' })
  const ra = await T(a.tools, 'zotero_update_item').execute({ itemKey: 'ITEM0001', patch: { title: 'New' } })
  check('update_item 204 响应视为成功且版本 unknown/需重读', ra.ok === true && ra.version === 'unknown' && ra.versionKnown === false && ra.reloadNeeded === true, JSON.stringify(ra))

  const b = mkUpdate({ status: 200, body: { successful: { '0': { key: 'ITEM0001', version: 8 } } } })
  const rb = await T(b.tools, 'zotero_update_item').execute({ itemKey: 'ITEM0001', patch: { title: 'New' } })
  check('update_item 优先取响应 version', rb.ok === true && rb.version === 8 && rb.versionKnown === true && rb.reloadNeeded === false, JSON.stringify(rb))
  check('update_item 不传 version 用读取到的版本', b.stub.calls.find((c) => c.method === 'PATCH')?.headers['If-Unmodified-Since-Version'] === '7')

  const c = mkUpdate({ status: 200, body: { successful: [{ index: 0, key: 'ITEM0001', version: 9 }] } })
  const rc = await T(c.tools, 'zotero_update_item').execute({ itemKey: 'ITEM0001', patch: { title: 'New' } })
  check('update_item 兼容 successful 数组形状', rc.ok === true && rc.version === 9, JSON.stringify(rc))

  const d = mkUpdate({ status: 200, body: { successful: { '0': { key: 'ITEM0001', version: 8 } }, failed: { '0': { message: 'rejected' } } } })
  const rd = await expectThrow(() => T(d.tools, 'zotero_update_item').execute({ itemKey: 'ITEM0001', patch: { title: 'New' } }), /云端拒绝更新|rejected/)
  check('update_item 响应 failed 时抛错不假成功', rd.ok, rd.message)

  const e = mkUpdate({ status: 200, body: { successful: { '0': { key: 'ITEM0001', version: 8 } } } })
  const re = await expectThrow(() => T(e.tools, 'zotero_update_item').execute({ itemKey: 'ITEM0001', patch: { deleted: 1 } }), /不能修改只读\/保留键 deleted.*zotero_trash_items|zotero_trash_items/)
  check('update_item 拒绝 patch.deleted 且不发 PATCH', e.stub.calls.every((c) => c.method !== 'PATCH'), /deleted/.test(re.message) ? 'ok' : re.message)

  const f = mkUpdate({ status: 200, body: { successful: { '0': { key: 'ITEM0001', version: 8 } } } })
  const rf = await expectThrow(() => T(f.tools, 'zotero_update_item').execute({ itemKey: 'ITEM0001', patch: { key: 'HACK', version: 2 } }), /只读\/保留键/)
  check('update_item 拒绝 patch 中的只读键且不发 PATCH', f.stub.calls.every((c) => c.method !== 'PATCH'), rf.message)

  const g = mkUpdate({ status: 200, body: { successful: { '0': { key: 'ITEM0001', version: 8 } } } })
  const rg = await T(g.tools, 'zotero_update_item').execute({ itemKey: 'ITEM0001', patch: { title: 'New' }, version: 0 })
  const patchCall = g.stub.calls.find((c) => c.method === 'PATCH')
  check('update_item 允许显式 version 0 并带入版本头', rg.ok === true && patchCall?.headers['If-Unmodified-Since-Version'] === '0', JSON.stringify(patchCall?.headers))

  const dryG = mkUpdate({ status: 200, body: {} })
  const rDry = await T(dryG.tools, 'zotero_update_item').execute({ itemKey: 'ITEM0001', patch: { title: 'New' }, dry_run: true, version: 0 })
  check('update_item dry_run 允许 version 0 且不发 PATCH', rDry.dryRun === true && rDry.version === 0 && dryG.stub.calls.every((c) => c.method !== 'PATCH'))

  const h = mkUpdate({ status: 412, body: '' })
  const rh = await expectThrow(() => T(h.tools, 'zotero_update_item').execute({ itemKey: 'ITEM0001', patch: { title: 'New' } }), /版本冲突|412/)
  check('update_item 412 抛可读版本冲突', rh.ok, rh.message)

  const badPatch = await expectThrow(() => T(a.tools, 'zotero_update_item').execute({ itemKey: 'ITEM0001', patch: { bogusField: 1 } }), /不是 journalArticle 的合法字段/)
  check('update_item 校验字段属于条目类型', badPatch.ok, badPatch.message)
  const noItem = mkUpdate({ status: 404, body: '' })
  const r404 = await expectThrow(() => T(noItem.tools, 'zotero_update_item').execute({ itemKey: 'MISSING1', patch: { title: 'x' } }), /404|找不到/)
  check('update_item 云端 404 抛可读错误', r404.ok, r404.message)
}

/* ---------- 8 trash schema / delete ---------- */
{
  const { tools } = mk()
  const trash = T(tools, 'zotero_trash_items')
  check('trash_items schema 与 execute 归一为数组', trash.parameters.properties.itemKeys.type === 'array' && trash.parameters.required.includes('itemKeys') && !/也接受单个字符串/.test(trash.parameters.properties.itemKeys.description))
  const s = mk((c) => {
    if (c.method === 'GET' && c.url.endsWith('/items/ITEM0001')) return { status: 200, body: { key: 'ITEM0001', version: 7, data: { itemType: 'journalArticle' } } }
    if (c.method === 'PATCH' && c.url.endsWith('/items/ITEM0001')) return { status: 204, body: '' }
    return undefined
  })
  const r = await T(s.tools, 'zotero_trash_items').execute({ itemKeys: ['ITEM0001'], action: 'trash' })
  check('trash_items 数组输入成功', r.ok === true && r.results[0].key === 'ITEM0001' && s.stub.calls.some((c) => c.method === 'PATCH' && c.body?.deleted === 1))
  const r2 = await T(s.tools, 'zotero_trash_items').execute({ itemKeys: 'ITEM0001', action: 'trash' })
  check('trash_items execute 兼容可选单字符串', r2.ok === true && r2.results[0].key === 'ITEM0001')
  const badKeys = await expectThrow(() => T(s.tools, 'zotero_trash_items').execute({ itemKeys: 123 }), /itemKeys 必须是字符串数组/)
  check('trash_items 非法 itemKeys 类型中文报错', badKeys.ok, badKeys.message)
  const badAction = await expectThrow(() => T(s.tools, 'zotero_trash_items').execute({ itemKeys: ['ITEM0001'], action: ['trash'] }), /action 必须是字符串/)
  check('trash_items 非法 action 中文报错', badAction.ok, badAction.message)

  const e1 = await expectThrow(() => T(tools, 'zotero_delete_items').execute({ itemKeys: ['ITEM0001'], confirm: true }), /toolsAllowPermanentDelete/)
  check('delete_items 默认禁用（即使 confirm:true）', e1.ok, e1.message)
  const enabled = mk(undefined, { ...stubSettings, toolsAllowPermanentDelete: true })
  const e2 = await expectThrow(() => T(enabled.tools, 'zotero_delete_items').execute({ itemKeys: ['ITEM0001'] }), /必须显式传 confirm:true/)
  check('delete_items 需 confirm:true', e2.ok, e2.message)
  const e3 = await expectThrow(() => T(enabled.tools, 'zotero_delete_items').execute({ itemKeys: ['ITEM0001'], confirm: true }), /保守拒绝.*无法确认|zotero_trash_items/)
  check('delete_items 开启后仍保守拒绝且不发 DELETE', e3.ok && enabled.stub.calls.every((c) => c.method !== 'DELETE' && !c.url.includes('/items/')), e3.message)
}

/* ---------- 1/2 merge ---------- */
{
  const master = { key: 'MASTER01', version: 5, data: { itemType: 'journalArticle', title: 'Master', date: '2020', tags: [{ tag: 'shared', type: 1 }, { tag: 'm-only', type: 0 }], collections: ['COL1'], relations: { 'dc:replaces': ['uri:m'] } } }
  const dup = { key: 'DUP00001', version: 4, data: { itemType: 'journalArticle', title: 'Dup', date: '2021', publicationTitle: 'Journal', tags: [{ tag: 'shared', type: 0 }, { tag: 'd-only', type: 1 }], collections: ['COL2'], relations: { 'dc:replaces': ['uri:d'] } } }
  const handler = (c) => {
    if (c.method === 'GET' && c.url.endsWith('/items/MASTER01')) return { status: 200, body: master }
    if (c.method === 'GET' && c.url.endsWith('/items/DUP00001')) return { status: 200, body: dup }
    if (c.method === 'GET' && c.url.includes('/items/DUP00001/children')) return { status: 200, body: [] }
    if (c.method === 'PATCH' && c.url.endsWith('/items/MASTER01')) return { status: 200, body: { successful: { '0': { key: 'MASTER01', version: 6 } } } }
    if (c.method === 'PATCH' && c.url.endsWith('/items/DUP00001')) return { status: 200, body: { successful: { '0': { key: 'DUP00001', version: 5 } } } }
    return undefined
  }
  const { stub, tools } = mk(handler)
  const preview = await T(tools, 'zotero_merge_items').execute({ masterKey: 'MASTER01', duplicateKeys: ['DUP00001'] })
  check('merge 默认 dry_run 不发写请求且列出步骤/children', preview.dryRun === true && preview.canExecute === true && Array.isArray(preview.children) && preview.children.length === 0 && preview.steps.some((s) => s.step === 'update_master') && preview.steps.some((s) => s.step === 'trash_duplicates') && stub.calls.every((c) => c.method === 'GET'), JSON.stringify(preview.steps))
  check('merge 预览标签列出并保留 type', preview.tagEntries.find((t) => t.tag === 'shared')?.type === 0 && preview.tagEntries.find((t) => t.tag === 'd-only')?.type === 1 && preview.tagEntries.find((t) => t.tag === 'm-only')?.type === 0, JSON.stringify(preview.tagEntries))
  check('merge 预览字段只补缺失（主条目 title/date 保留）', preview.fieldsToFill.includes('publicationTitle') && !preview.fieldsToFill.includes('title') && !preview.fieldsToFill.includes('date'), JSON.stringify(preview.fieldsToFill))
  check('merge 预览声明非原子', preview.atomic === false)
  const dryRender = T(tools, 'zotero_merge_items').output.render({}, preview)[0].text
  check('merge 预览 render 含步骤与子项计数', /步骤/.test(dryRender) && /子项 0 个/.test(dryRender), dryRender.slice(0, 120))

  const r = await T(tools, 'zotero_merge_items').execute({ masterKey: 'MASTER01', duplicateKeys: ['DUP00001'], dry_run: false })
  const masterPatch = stub.calls.find((c) => c.method === 'PATCH' && c.url.endsWith('/items/MASTER01'))?.body
  const dupPatch = stub.calls.find((c) => c.method === 'PATCH' && c.url.endsWith('/items/DUP00001'))?.body
  check('merge 执行成功并如实返回非原子', r.ok === true && r.dryRun === false && r.trashed[0] === 'DUP00001' && r.atomic === false && /非原子/.test(r.note), JSON.stringify({ ok: r.ok, trashed: r.trashed, note: r.note }))
  check('merge 主 PATCH 不含只读键', masterPatch && !('key' in masterPatch) && !('version' in masterPatch) && !('dateAdded' in masterPatch) && !('dateModified' in masterPatch) && !('itemType' in masterPatch) && masterPatch.title === undefined && masterPatch.publicationTitle === 'Journal', JSON.stringify(masterPatch))
  check('merge 主 PATCH 保留自动标签 type 并合并专题/关系', JSON.stringify(masterPatch.tags.find((t) => t.tag === 'd-only')) === '{"tag":"d-only","type":1}' && JSON.stringify(masterPatch.tags.find((t) => t.tag === 'm-only')) === '{"tag":"m-only","type":0}' && masterPatch.collections.length === 2 && masterPatch.collections.includes('COL2') && masterPatch.relations['dc:replaces'].length === 2, JSON.stringify({ tags: masterPatch.tags, cols: masterPatch.collections }))
  check('merge 重复条目只 PATCH deleted:1', JSON.stringify(dupPatch) === '{"deleted":1}', JSON.stringify(dupPatch))
  check('merge 主 PATCH 带版本头', stub.calls.find((c) => c.method === 'PATCH' && c.url.endsWith('/items/MASTER01'))?.headers['If-Unmodified-Since-Version'] === '5')
}
{
  const master = { key: 'MASTER01', version: 5, data: { itemType: 'journalArticle', title: 'Master', tags: [], collections: [] } }
  const dup = { key: 'DUP00001', version: 4, data: { itemType: 'journalArticle', title: 'Dup', tags: [], collections: [] } }
  const { stub, tools } = mk((c) => {
    if (c.method === 'GET' && c.url.endsWith('/items/MASTER01')) return { status: 200, body: master }
    if (c.method === 'GET' && c.url.endsWith('/items/DUP00001')) return { status: 200, body: dup }
    if (c.method === 'GET' && c.url.includes('/items/DUP00001/children')) return { status: 200, body: [{ key: 'NOTE0001', version: 1, data: { itemType: 'note', note: '<p>a child note</p>' } }, { key: 'ATTACH01', version: 1, data: { itemType: 'attachment', title: 'Paper PDF' } }] }
    return undefined
  })
  const p = await T(tools, 'zotero_merge_items').execute({ masterKey: 'MASTER01', duplicateKeys: ['DUP00001'] })
  check('merge 预览如实列出 children 且不可执行', p.dryRun === true && p.children.length === 2 && p.children[0].itemType === 'note' && p.children[1].itemType === 'attachment' && p.canExecute === false && /子项|改挂/.test(p.blockedReason) && p.steps.some((s) => s.step === 'reparent_children' && s.supported === false), JSON.stringify({ children: p.children, canExecute: p.canExecute }))
  const prevText = T(tools, 'zotero_merge_items').output.render({}, p)[0].text
  check('merge 预览 render 列出子项与不可执行原因', /NOTE0001@DUP00001/.test(prevText) && /ATTACH01@DUP00001/.test(prevText) && /当前不可执行/.test(prevText), prevText.slice(0, 200))
  const e = await expectThrow(() => T(tools, 'zotero_merge_items').execute({ masterKey: 'MASTER01', duplicateKeys: ['DUP00001'], dry_run: false }), /子项|改挂|拒绝/)
  check('merge 有 children 时执行前拒绝且不发任何 PATCH', e.ok && stub.calls.every((c) => c.method === 'GET'), e.message)
}
{
  const master = { key: 'MASTER01', version: 5, data: { itemType: 'journalArticle', title: 'Master', tags: [], collections: [] } }
  const dup = { key: 'DUP00001', version: 4, data: { itemType: 'journalArticle', title: 'Dup', tags: [], collections: [] } }
  const { stub, tools } = mk((c) => {
    if (c.method === 'GET' && c.url.endsWith('/items/MASTER01')) return { status: 200, body: master }
    if (c.method === 'GET' && c.url.endsWith('/items/DUP00001')) return { status: 200, body: dup }
    if (c.method === 'GET' && c.url.includes('/items/DUP00001/children')) return { status: 200, body: [] }
    if (c.method === 'PATCH' && c.url.endsWith('/items/MASTER01')) return { status: 412, body: '' }
    return undefined
  })
  const e = await expectThrow(() => T(tools, 'zotero_merge_items').execute({ masterKey: 'MASTER01', duplicateKeys: ['DUP00001'], dry_run: false }), /更新主条目 MASTER01 失败.*未将任何重复条目移入回收站/)
  check('merge 主 PATCH 失败后不 trash duplicates', e.ok && !stub.calls.some((c) => c.method === 'PATCH' && c.url.endsWith('/items/DUP00001')), e.message)
}
{
  const master = { key: 'MASTER01', version: 5, data: { itemType: 'journalArticle', title: 'Master', tags: [], collections: [] } }
  const dupA = { key: 'DUP00001', version: 4, data: { itemType: 'journalArticle', title: 'A', tags: [], collections: [] } }
  const dupB = { key: 'DUP00002', version: 4, data: { itemType: 'journalArticle', title: 'B', tags: [], collections: [] } }
  const { tools } = mk((c) => {
    if (c.method === 'GET' && c.url.endsWith('/items/MASTER01')) return { status: 200, body: master }
    if (c.method === 'GET' && c.url.endsWith('/items/DUP00001')) return { status: 200, body: dupA }
    if (c.method === 'GET' && c.url.endsWith('/items/DUP00002')) return { status: 200, body: dupB }
    if (c.method === 'GET' && c.url.includes('/children')) return { status: 200, body: [] }
    if (c.method === 'PATCH' && c.url.endsWith('/items/MASTER01')) return { status: 204, body: '' }
    if (c.method === 'PATCH' && c.url.endsWith('/items/DUP00001')) return { status: 204, body: '' }
    if (c.method === 'PATCH' && c.url.endsWith('/items/DUP00002')) return { status: 412, body: '' }
    return undefined
  })
  const r = await T(tools, 'zotero_merge_items').execute({ masterKey: 'MASTER01', duplicateKeys: ['DUP00001', 'DUP00002'], dry_run: false })
  check('merge 部分失败如实报告 partial/failed/trashed', r.ok === false && r.partial === true && r.masterUpdated === true && r.trashed.length === 1 && r.trashed[0] === 'DUP00001' && r.failed.length === 1 && r.failed[0].key === 'DUP00002' && /部分失败/.test(r.note) && r.masterVersion === 'unknown' && r.masterReloadNeeded === true, JSON.stringify({ ok: r.ok, partial: r.partial, trashed: r.trashed, failed: r.failed, mv: r.masterVersion }))
}
{
  const e = await expectThrow(() => T(mk().tools, 'zotero_merge_items').execute({ masterKey: 'MASTER01', duplicateKeys: ['MASTER01'] }), /不能包含 masterKey 自身/)
  check('merge 拒绝 duplicateKeys 含 masterKey', e.ok, e.message)
  const e2 = await expectThrow(() => T(mk().tools, 'zotero_merge_items').execute({ masterKey: 'MASTER01', duplicateKeys: 'DUP00001' }), /duplicateKeys 必须是字符串数组/)
  check('merge duplicateKeys 非数组中文报错', e2.ok, e2.message)
}

/* ---------- 2 manage_tags：保留自动标志，只增删目标 ---------- */
{
  const item = { key: 'ITEM0001', version: 7, data: { itemType: 'journalArticle', tags: [{ tag: 'autoA', type: 1 }, { tag: 'manualB', type: 0 }, { tag: 'untouched', type: 1 }] } }
  const { stub, tools } = mk((c) => {
    if (c.method === 'GET' && c.url.endsWith('/items/ITEM0001')) return { status: 200, body: item }
    if (c.method === 'PATCH' && c.url.endsWith('/items/ITEM0001')) return { status: 204, body: '' }
    return undefined
  })
  const add = await T(tools, 'zotero_manage_tags').execute({ action: 'add', itemKeys: ['ITEM0001'], tags: ['manualB', 'newC'] })
  const patchAdd = stub.calls.find((c) => c.method === 'PATCH')?.body
  check('manage_tags add 保留 type:1/0 并为新标签设手动', add.ok === true && JSON.stringify(patchAdd.tags) === JSON.stringify([{ tag: 'autoA', type: 1 }, { tag: 'manualB', type: 0 }, { tag: 'untouched', type: 1 }, { tag: 'newC', type: 0 }]), JSON.stringify(patchAdd))
  stub.calls.length = 0
  const rem = await T(tools, 'zotero_manage_tags').execute({ action: 'remove', itemKeys: ['ITEM0001'], tags: ['autoA'] })
  const patchRem = stub.calls.find((c) => c.method === 'PATCH')?.body
  check('manage_tags remove 只删目标并保留其他 type', rem.ok === true && JSON.stringify(patchRem.tags) === JSON.stringify([{ tag: 'manualB', type: 0 }, { tag: 'untouched', type: 1 }]), JSON.stringify(patchRem))
  stub.calls.length = 0
  const noop = await T(tools, 'zotero_manage_tags').execute({ action: 'remove', itemKeys: ['ITEM0001'], tags: ['not-there'] })
  check('manage_tags 无变化时不发 PATCH', noop.ok === true && noop.results[0].changed === false && stub.calls.every((c) => c.method !== 'PATCH'))
  const bad = await expectThrow(() => T(mk().tools, 'zotero_manage_tags').execute({ action: 'add', itemKeys: ['ITEM0001'], tags: [123] }), /tags 的每一项必须是字符串/)
  check('manage_tags tags 非字符串报中文错误', bad.ok, bad.message)
  const badA = await expectThrow(() => T(mk().tools, 'zotero_manage_tags').execute({ action: 'nope', itemKeys: ['ITEM0001'], tags: ['a'] }), /未知 action/)
  check('manage_tags 未知 action 拒绝', badA.ok, badA.message)
}

/* ---------- 3 manage_collections ---------- */
{
  const { stub, tools } = mk((c) => {
    if (c.method === 'GET' && c.url.endsWith('/collections/COL1')) return { status: 200, body: { key: 'COL1', version: 3, name: 'C' } }
    if (c.method === 'PATCH' && c.url.endsWith('/collections/COL1')) return { status: 204, body: '' }
    if (c.method === 'DELETE' && c.url.endsWith('/collections/COL1')) return { status: 204, body: '' }
    if (c.method === 'POST' && c.url.endsWith('/collections')) return { status: 200, body: [{ key: 'COLNEW02', version: 1 }] }
    if (c.method === 'GET' && c.url.endsWith('/items/ITEM0001')) return { status: 200, body: { key: 'ITEM0001', version: 7, data: { itemType: 'journalArticle', collections: ['COL1'] } } }
    if (c.method === 'PATCH' && c.url.endsWith('/items/ITEM0001')) return { status: 204, body: '' }
    return undefined
  })
  const unknown = await expectThrow(() => T(tools, 'zotero_manage_collections').execute({ action: 'bogus', collectionKey: 'COL1', name: 'x' }), /未知 action/)
  check('manage_collections 未知 action 白名单拒绝且不发请求', unknown.ok && stub.calls.length === 0, unknown.message)
  const top = await T(tools, 'zotero_manage_collections').execute({ action: 'reparent', collectionKey: 'COL1', parentCollection: '' })
  const topPatch = stub.calls.find((c) => c.method === 'PATCH' && c.url.endsWith('/collections/COL1'))?.body
  check('manage_collections reparent 顶层发送 parentCollection:false', top.ok === true && JSON.stringify(topPatch) === '{"parentCollection":false}' && top.versionKnown === false && top.reloadNeeded === true, JSON.stringify({ topPatch, top }))
  const renameRes = await expectThrow(() => T(tools, 'zotero_manage_collections').execute({ action: 'rename', collectionKey: 'COL1', name: '' }), /rename 需要 name/)
  check('manage_collections rename 缺 name 拒绝', renameRes.ok, renameRes.message)
  const repSelf = await expectThrow(() => T(tools, 'zotero_manage_collections').execute({ action: 'reparent', collectionKey: 'COL1', parentCollection: 'COL1' }), /不能把专题移到自己下面/)
  check('manage_collections reparent 到自身拒绝', repSelf.ok, repSelf.message)
  stub.calls.length = 0
  const createArr = await T(tools, 'zotero_manage_collections').execute({ action: 'create', name: 'N2' })
  const createBodies = stub.calls.filter((c) => c.method === 'POST' && c.url.endsWith('/collections')).map((c) => c.body)
  check('manage_collections create 兼容数组响应并取 key/version', createArr.ok === true && createArr.key === 'COLNEW02' && createArr.version === 1 && createArr.versionKnown === true, JSON.stringify(createArr))
  check('manage_collections create body 是数组 [ {name} ]', Array.isArray(createBodies[0]) && createBodies[0][0]?.name === 'N2', JSON.stringify(createBodies))
  stub.calls.length = 0
  const add = await T(tools, 'zotero_manage_collections').execute({ action: 'add_items', collectionKey: 'COL2', itemKeys: ['ITEM0001'] })
  const itemPatch = stub.calls.find((c) => c.method === 'PATCH' && c.url.endsWith('/items/ITEM0001'))
  check('manage_collections add_items 走条目 PATCH collections 数组', add.ok === true && add.count === 1 && itemPatch && JSON.stringify(itemPatch.body) === '{"collections":["COL1","COL2"]}' && itemPatch.headers['If-Unmodified-Since-Version'] === '7', JSON.stringify(itemPatch))
  check('manage_collections add_items 不向 /collections/<key>/items 发写请求', stub.calls.every((c) => !/\/collections\/[^/]+\/items/.test(c.url)))
  stub.calls.length = 0
  const rem = await T(tools, 'zotero_manage_collections').execute({ action: 'remove_items', collectionKey: 'COL1', itemKeys: ['ITEM0001'] })
  const itemPatch2 = stub.calls.find((c) => c.method === 'PATCH' && c.url.endsWith('/items/ITEM0001'))
  check('manage_collections remove_items 从 collections 数组移除', rem.ok === true && JSON.stringify(itemPatch2?.body) === '{"collections":[]}', JSON.stringify(itemPatch2?.body))
  stub.calls.length = 0
  const rmNoop = await T(tools, 'zotero_manage_collections').execute({ action: 'remove_items', collectionKey: 'NOT-IN', itemKeys: ['ITEM0001'] })
  check('manage_collections remove_items 未归属时不发 PATCH', rmNoop.ok === true && rmNoop.results[0].changed === false && stub.calls.every((c) => c.method !== 'PATCH'))
}

/* ---------- 7 auditTags 条目级类型口径 + 入参校验 ---------- */
{
  const vocab2 = { tags: [{ name: 'Manual', tier: 'type' }, { name: 'Auto', tier: 'type' }, { name: 'TopicX', tier: 'topic' }, { name: 'TopicY', tier: 'topic' }], tiers: [{ name: 'type', required: true }, { name: 'topic', required: true }] }
  const d2 = {
    tags: [{ name: 'X', count: 2, manualCount: 1, automaticCount: 1 }, { name: 'Auto', count: 2, manualCount: 1, automaticCount: 1 }, { name: 'Manual', count: 1, automaticCount: 0, manualCount: 1 }],
    items: [
      { itemKey: 'K1', title: 'one', tags: [{ name: 'X', type: 0 }, { name: 'Auto', type: 0 }], collections: ['C1'] },
      { itemKey: 'K2', title: 'two', tags: [{ name: 'X', type: 1 }, { name: 'Auto', type: 1 }], collections: ['C1'] },
    ],
  }
  const a1 = auditTags(vocab2, d2)
  const x1 = a1.offTaxonomy.find((t) => t.tag === 'X')
  check('auditTags 混合标签只计手动条目，不被自动关联抹掉', x1 && x1.count === 1, JSON.stringify(a1.offTaxonomy))
  check('auditTags 默认口径 summary 标明 manual', a1.summary.auditBasis === 'manual' && a1.summary.offTaxonomyCount === 1)
  check('auditTags missingByTier 按条目级类型：K1 的 Auto 是手动满足 type 层，K2 只有自动标签故缺 type；topic 两条都缺', a1.missingByTier.find((m) => m.tier === 'type')?.count === 1 && a1.missingByTier.find((m) => m.tier === 'type')?.items[0].key === 'K2' && a1.missingByTier.find((m) => m.tier === 'topic')?.count === 2, JSON.stringify(a1.missingByTier))
  const aScope = auditTags(vocab2, d2, { scope: { collection_keys: ['C1'] } })
  check('auditTags collectionCoverage 与手动口径一致（手动 Auto 满足 type，topic 仍缺）', aScope.collectionCoverage[0].total === 2 && aScope.collectionCoverage[0].covered === 0, JSON.stringify(aScope.collectionCoverage))
  const aScopeAuto = auditTags(vocab2, d2, { includeAuto: true, scope: { collection_keys: ['C1'] } })
  const onlyTypeTier = { tags: vocab2.tags, tiers: [{ name: 'type', required: true }] }
  const covManual = auditTags(onlyTypeTier, d2, { scope: { collection_keys: ['C1'] } }).collectionCoverage[0]
  const covAuto = auditTags(onlyTypeTier, d2, { includeAuto: true, scope: { collection_keys: ['C1'] } }).collectionCoverage[0]
  check('auditTags collectionCoverage 手动口径不计 K2 的自动 Auto', covManual.total === 2 && covManual.covered === 1 && covManual.missing === 1, JSON.stringify(covManual))
  check('auditTags includeAuto 时 collectionCoverage 计入自动标签', covAuto.total === 2 && covAuto.covered === 2 && covAuto.missing === 0, JSON.stringify(covAuto))
  const a2 = auditTags(vocab2, d2, { includeAuto: true })
  check('auditTags includeAuto 计入自动关联：X count=2', a2.offTaxonomy.find((t) => t.tag === 'X')?.count === 2 && a2.summary.auditBasis === 'manual+automatic', JSON.stringify(a2.offTaxonomy))
  const a3 = auditTags({ tags: [{ name: 'A', tier: 'type' }], tiers: [{ name: 'type', required: true }] }, { tags: [{ name: 'AutoOnly', count: 3, automatic: true }, { name: 'Mixed', count: 2, automatic: false }], items: [{ itemKey: 'K', title: 't', tags: ['A'], collections: [] }] })
  check('auditTags 摘要 automatic:true 整条视为自动并排除', !a3.offTaxonomy.some((t) => t.tag === 'AutoOnly') && a3.offTaxonomy.some((t) => t.tag === 'Mixed' && t.count === 2), JSON.stringify(a3.offTaxonomy))
  // 仅条目级数据（无汇总）也能推导，且混合标签手动计数正确
  const dOnly = { items: [{ itemKey: 'K1', title: 'a', tags: [{ name: 'Mix', type: 0 }, { name: 'OnlyAuto', type: 1 }], collections: [] }, { itemKey: 'K2', title: 'b', tags: [{ name: 'Mix', type: 1 }], collections: [] }] }
  const a4 = auditTags({ tags: [] }, dOnly)
  check('auditTags 仅条目级数据时混合标签手动计数正确', a4.offTaxonomy.find((t) => t.tag === 'Mix')?.count === 1 && !a4.offTaxonomy.some((t) => t.tag === 'OnlyAuto'), JSON.stringify(a4.offTaxonomy))
  const a5 = auditTags({ tags: [] }, dOnly, { includeAuto: true })
  check('auditTags 仅条目级数据 includeAuto 全量计数', a5.offTaxonomy.find((t) => t.tag === 'Mix')?.count === 2 && a5.offTaxonomy.find((t) => t.tag === 'OnlyAuto')?.count === 1, JSON.stringify(a5.offTaxonomy))

  const badCases = [
    [{ tags: 'x' }, { tags: [] }, {}],
    [{ tags: [{ name: 1 }] }, {}, {}],
    [{ tags: [] }, {}, { scope: 'x' }],
    [{ tags: [] }, {}, { scope: { collection_keys: 'C1' } }],
    [{ tags: [] }, {}, { scope: { collection_keys: [1] } }],
    [{ tags: [] }, {}, { scope: { collection_keys: [''] } }],
    [{ tags: [] }, {}, { includeAuto: 'yes' }],
    [{ tags: [] }, {}, { limit: 0 }],
    [{ tags: [] }, {}, { limit: 1.5 }],
    [{ tags: [] }, { tags: 'x' }, {}],
    [{ tags: [] }, { items: 'x' }, {}],
    [{ tags: [], tiers: [{ name: 'a', required: 'yes' }] }, {}, {}],
  ]
  const badMsgs = []
  let allBad = true
  for (const [v, d, o] of badCases) { try { auditTags(v, d, o); allBad = false } catch (e) { badMsgs.push(e.message) } }
  check('auditTags 非法入参（scope/collection_keys/includeAuto/limit/词表）全部抛错', allBad && badMsgs.length === badCases.length)
  let scopeMsg = ''
  try { auditTags({ tags: [] }, { items: [] }, { scope: { collection_keys: 'C1' } }) } catch (e) { scopeMsg = e.message }
  check('auditTags scope.collection_keys 非数组错误含字段名', /scope\.collection_keys 必须是字符串数组/.test(scopeMsg), scopeMsg)
  let scopeItemMsg = ''
  try { auditTags({ tags: [] }, { items: [] }, { scope: { collection_keys: ['C1', 7] } }) } catch (e) { scopeItemMsg = e.message }
  check('auditTags scope.collection_keys 非字符串项错误含下标', /scope\.collection_keys\[1\] 必须是非空字符串/.test(scopeItemMsg), scopeItemMsg)
}
{
  const { tools } = mk()
  const ev = await expectThrow(() => T(tools, 'zotero_tag_audit').execute({ vocabulary: { tags: [{ name: 'A' }] }, include_auto: 'true' }), /include_auto 必须是布尔值/)
  check('tag_audit execute 校验 include_auto 类型', ev.ok, ev.message)
  const ev2 = await expectThrow(() => T(tools, 'zotero_tag_audit').execute({ vocabulary: { tags: [{ name: 'A' }] }, scope: { collection_keys: 'C' } }), /scope\.collection_keys 必须是字符串数组/)
  check('tag_audit execute 校验 scope.collection_keys 类型', ev2.ok, ev2.message)
  const ev3 = await expectThrow(() => T(tools, 'zotero_tag_audit').execute({ vocabulary: { tags: [{ name: 'A' }] }, limit: -1 }), /limit 必须是/)
  check('tag_audit execute 校验 limit', ev3.ok, ev3.message)
  const ev4 = await expectThrow(() => T(tools, 'zotero_tag_audit').execute({}), /需要 vocabulary/)
  check('tag_audit 缺 vocabulary 报中文错误', ev4.ok, ev4.message)
}

/* ---------- 4 attachment linkMode 映射 + SQLite 标签审计（临时合成库，不触碰真实 Zotero） ---------- */
{
  let sqliteOk = true
  let DatabaseSync
  try { ({ DatabaseSync } = await import('node:sqlite')) } catch { sqliteOk = false }
  if (!sqliteOk) {
    console.log('SKIP  attachment linkMode（当前 Node 不支持 node:sqlite）')
  } else {
    const dataDir = path.join(tmpRoot, 'fake-zotero')
    fs.mkdirSync(path.join(dataDir, 'storage'), { recursive: true })
    const dbPath = path.join(dataDir, 'zotero.sqlite')
    const db = new DatabaseSync(dbPath)
    db.exec(`
      CREATE TABLE itemTypesCombined (itemTypeID INTEGER PRIMARY KEY, typeName TEXT);
      CREATE TABLE items (itemID INTEGER PRIMARY KEY, itemTypeID INTEGER, key TEXT, dateAdded TEXT, dateModified TEXT);
      CREATE TABLE itemAttachments (itemID INTEGER PRIMARY KEY, parentItemID INTEGER, linkMode INTEGER, contentType TEXT, path TEXT);
      CREATE TABLE fieldsCombined (fieldID INTEGER PRIMARY KEY, fieldName TEXT);
      CREATE TABLE itemData (itemID INTEGER, fieldID INTEGER, valueID INTEGER);
      CREATE TABLE itemDataValues (valueID INTEGER PRIMARY KEY, value TEXT);
      CREATE TABLE collections (collectionID INTEGER PRIMARY KEY, key TEXT, collectionName TEXT, parentCollectionID INTEGER);
      CREATE TABLE collectionItems (collectionID INTEGER, itemID INTEGER);
      CREATE TABLE deletedItems (itemID INTEGER);
      CREATE TABLE tags (tagID INTEGER PRIMARY KEY, name TEXT);
      CREATE TABLE itemTags (itemID INTEGER, tagID INTEGER, type INTEGER);
    `)
    db.exec(`INSERT INTO itemTypesCombined VALUES (1,'journalArticle'),(2,'attachment'),(3,'note'),(4,'annotation');`)
    db.exec(`INSERT INTO fieldsCombined VALUES (1,'title');`)
    db.exec(`INSERT INTO items VALUES (1,1,'PAPER001','2024-01-01 00:00:00','2024-01-01 00:00:00');`)
    db.exec(`INSERT INTO itemAttachments VALUES (10,1,0,'application/pdf','storage:a.pdf'),(11,1,1,'text/html','storage:b.html'),(12,1,2,'application/pdf','attachments:c.pdf'),(13,1,3,'text/html','attachments:d.html'),(14,1,4,'text/html','storage:e.html'),(15,1,'2','text/html','storage:f.html'),(16,1,NULL,'application/octet-stream','storage:g.bin'),(17,1,'2','text/html','storage:h.html'),(18,1,'','text/html','storage:i.html');`)
    db.exec(`INSERT INTO items VALUES (10,2,'ATT00001','2024-01-02','2024-01-02'),(11,2,'ATT00002','2024-01-03','2024-01-03'),(12,2,'ATT00003','2024-01-04','2024-01-04'),(13,2,'ATT00004','2024-01-05','2024-01-05'),(14,2,'ATT00005','2024-01-06','2024-01-06'),(15,2,'ATT00006','2024-01-07','2024-01-07'),(16,2,'ATT00007','2024-01-08','2024-01-08'),(17,2,'ATT00008','2024-01-09','2024-01-09'),(18,2,'ATT00009','2024-01-10','2024-01-10');`)
    db.exec(`INSERT INTO tags VALUES (1,'MixedTag'),(2,'AutoOnly'); INSERT INTO itemTags VALUES (1,1,0),(1,2,1),(11,1,1);`)
    db.exec(`INSERT INTO items VALUES (20,1,'PAPER002','2024-02-01','2024-02-01'); INSERT INTO items VALUES (21,1,'PAPER003','2024-02-02','2024-02-02');`)
    db.exec(`INSERT INTO itemTags VALUES (20,1,1),(21,2,1);`)
    db.close()

    const localSettings = { zoteroDataDir: dataDir, cloudApiKey: '', cloudUserID: '' }
    const makeLocal = (tag) => createCloudWriteTools({ settings: localSettings, cacheDir: path.join(tmpRoot, 'fc-' + tag) })
    const tl = makeLocal('att')
    const r = await T(tl, 'zotero_attachment').execute({ action: 'info', itemKey: 'PAPER001' })
    const tag = Object.fromEntries(r.attachments.map((a) => [a.key, a.linkMode]))
    check('attachment linkMode 0→imported_file', tag.ATT00001 === 'imported_file', JSON.stringify(tag))
    check('attachment linkMode 1→imported_url', tag.ATT00002 === 'imported_url', JSON.stringify(tag))
    check('attachment linkMode 2→linked_file', tag.ATT00003 === 'linked_file', JSON.stringify(tag))
    check('attachment linkMode 3→linked_url', tag.ATT00004 === 'linked_url', JSON.stringify(tag))
    check('attachment linkMode 已知值不误标、未知值/空值标 unknown', tag.ATT00005 === 'unknown(4)' && tag.ATT00006 === 'linked_file' && tag.ATT00007 === 'unknown()' && tag.ATT00008 === 'linked_file' && tag.ATT00009 === 'unknown()', JSON.stringify(tag))
    const infoRender = T(tl, 'zotero_attachment').output.render({}, r)
    check('attachment render 输出 linkMode 名称', /imported_url/.test(infoRender[0].text) && /linked_url/.test(infoRender[0].text))
    const listRes = await T(tl, 'zotero_attachment').execute({ action: 'list', limit: 2 })
    check('attachment list 按 limit 返回并带正确映射', listRes.attachments.length === 2 && listRes.attachments.every((a) => typeof a.linkMode === 'string' && a.linkMode.length > 0))

    const ta = makeLocal('audit')
    const aud = await T(ta, 'zotero_tag_audit').execute({ vocabulary: { tags: [{ name: 'Other', tier: 'x' }], tiers: [{ name: 'x', required: true }] }, limit: 5 })
    const mixed = aud.offTaxonomy.find((t) => t.tag === 'MixedTag')
    check('tag_audit SQL 按条目级 it.type 区分：MixedTag 手动计数只含手动条目', mixed && mixed.count === 1 && !aud.offTaxonomy.some((t) => t.tag === 'AutoOnly'), JSON.stringify(aud.offTaxonomy))
    check('tag_audit SQL 排除附件子项并按手动口径', aud.summary.itemsAudited === 3 && aud.summary.auditBasis === 'manual', JSON.stringify(aud.summary))
    const audAll = await T(ta, 'zotero_tag_audit').execute({ vocabulary: { tags: [{ name: 'Other', tier: 'x' }], tiers: [{ name: 'x', required: true }] }, include_auto: true, limit: 5 })
    check('tag_audit include_auto 时自动关联也计数（MixedTag=2, AutoOnly=2）', audAll.offTaxonomy.find((t) => t.tag === 'MixedTag')?.count === 2 && audAll.offTaxonomy.find((t) => t.tag === 'AutoOnly')?.count === 2, JSON.stringify(audAll.offTaxonomy))
    const audRender = T(ta, 'zotero_tag_audit').output.render({}, aud)
    check('tag_audit render 标明口径', /仅手动/.test(audRender[0].text) && /MixedTag\(1\)/.test(audRender[0].text), audRender[0].text.slice(0, 120))
    const badScope = await expectThrow(() => T(ta, 'zotero_tag_audit').execute({ vocabulary: { tags: [{ name: 'Other' }] }, scope: { collection_keys: 'MixedTag' } }), /scope\.collection_keys 必须是字符串数组/)
    check('tag_audit execute 在打开本地库前校验 scope', badScope.ok, badScope.message)
  }
}

/* ---------- 渲染健壮性 + 返回值为纯 JSON ---------- */
{
  const { tools } = mk()
  for (const t of tools) {
    let ok = true
    try { const out = t.output.render({}, {}); ok = Array.isArray(out) && out[0]?.type === 'text' && typeof out[0].text === 'string' } catch { ok = false }
    check(`${t.name} render 对空结果不抛错`, ok)
  }
  const mergeBlockedSample = { dryRun: true, masterKey: 'M', duplicates: ['D'], fieldsToFill: [], tags: [], tagEntries: [], collections: [], relations: {}, children: [{ key: 'N', parentKey: 'D', itemType: 'note', title: 't' }], steps: [{ step: 'update_master', method: 'PATCH', itemKey: 'M' }, { step: 'reparent_children', method: null, supported: false }, { step: 'trash_duplicates', method: 'PATCH', itemKeys: ['D'] }], canExecute: false, blockedReason: '有子项', atomic: false }
  const mergeText = T(tools, 'zotero_merge_items').output.render({}, mergeBlockedSample)[0].text
  check('merge render 覆盖 blocked/children/步骤', /当前不可执行：有子项/.test(mergeText) && /步骤/.test(mergeText) && /reparent_children/.test(mergeText) && /N@D/.test(mergeText), mergeText.slice(0, 200))
  const updText = T(tools, 'zotero_update_item').output.render({}, { itemKey: 'K', version: 'unknown', versionKnown: false, reloadNeeded: true, updated: ['title'] })[0].text
  check('update render 版本未知时提示重读', /unknown/.test(updText) && /重读确认/.test(updText), updText)
  const created = await T(tools, 'zotero_create_items').execute({ items: [{ itemType: 'journalArticle', title: 'A', tags: [{ tag: 't', type: 1 }] }] })
  check('工具返回值可 JSON 序列化（无 undefined/函数）', JSON.stringify(created).length > 0 && JSON.stringify(created) !== undefined)
  const prevJson = JSON.stringify(await T(mk().tools, 'zotero_create_items').execute({ items: [{ itemType: 'journalArticle', title: 'A' }] }))
  check('无响应默认桩返回 failed 可 JSON 序列化', prevJson.includes('failed') && !prevJson.includes('undefined'))
}
fs.rmSync(tmpRoot, { recursive: true, force: true })

const failed = results.filter((r) => !r.ok).length
console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}（共 ${results.length} 项）`)
process.exitCode = failed === 0 ? 0 : 1
