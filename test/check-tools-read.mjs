/** 读取层与全文工具离线回归：自建临时 Zotero schema 与缓存文件，不读取或修改真实库。 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import * as read from '../host/zotero-read.js'
import { createReadTools } from '../host/tools-zotero.js'
import { createFulltextTools } from '../host/tools-fulltext.js'
import { askTool } from '../host/tools.js'
import { readFtCache } from '../host/fulltext.js'

const results = []
const check = (name, ok, detail = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`) }
const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'zr-read-test-'))
const dataDir = path.join(root, 'zotero'); const cacheDir = path.join(root, 'cache'); await fsp.mkdir(dataDir, { recursive: true })
const db = new DatabaseSync(path.join(dataDir, 'zotero.sqlite'))
db.exec(`
CREATE TABLE version (schema TEXT, version INT);
CREATE TABLE itemTypesCombined (itemTypeID INTEGER PRIMARY KEY, typeName TEXT);
CREATE TABLE fieldsCombined (fieldID INTEGER PRIMARY KEY, fieldName TEXT);
CREATE TABLE itemData (itemID INT, fieldID INT, valueID INT);
CREATE TABLE itemDataValues (valueID INTEGER PRIMARY KEY, value TEXT);
CREATE TABLE items (itemID INTEGER PRIMARY KEY, itemTypeID INT, dateAdded TEXT, dateModified TEXT, clientDateModified TEXT, libraryID INT, key TEXT, version INT, synced INT);
CREATE TABLE deletedItems (itemID INT PRIMARY KEY, dateDeleted TEXT);
CREATE TABLE itemAttachments (itemID INT PRIMARY KEY, parentItemID INT, linkMode INT, contentType TEXT, charsetID INT, path TEXT, syncState INT, storageModTime INT, storageHash TEXT);
CREATE TABLE itemNotes (itemID INT PRIMARY KEY, parentItemID INT, note TEXT, title TEXT);
CREATE TABLE creators (creatorID INTEGER PRIMARY KEY, firstName TEXT, lastName TEXT, fieldMode INT);
CREATE TABLE creatorTypes (creatorTypeID INTEGER PRIMARY KEY, creatorType TEXT);
CREATE TABLE itemCreators (itemID INT, creatorID INT, creatorTypeID INT, orderIndex INT);
CREATE TABLE tags (tagID INTEGER PRIMARY KEY, name TEXT);
CREATE TABLE itemTags (itemID INT, tagID INT, type INT);
CREATE TABLE collections (collectionID INTEGER PRIMARY KEY, collectionName TEXT, parentCollectionID INT, clientDateModified TEXT, libraryID INT, key TEXT, version INT, synced INT);
CREATE TABLE collectionItems (collectionID INT, itemID INT, orderIndex INT);
CREATE TABLE itemRelations (itemID INT, predicateID INT, object TEXT);
CREATE TABLE relationPredicates (predicateID INTEGER PRIMARY KEY, predicate TEXT);
CREATE TABLE settings (setting TEXT, key TEXT, value TEXT);
CREATE TABLE savedSearches (savedSearchID INTEGER PRIMARY KEY, savedSearchName TEXT, libraryID INT, key TEXT, version INT, synced INT);
CREATE TABLE savedSearchConditions (savedSearchID INT, searchConditionID INT, condition TEXT, operator TEXT, value TEXT, PRIMARY KEY (savedSearchID, searchConditionID));
CREATE TABLE itemTypeFieldsCombined (itemTypeID INT, fieldID INT, orderIndex INT);
CREATE TABLE itemTypeCreatorTypes (itemTypeID INT, creatorTypeID INT, primaryField INT);
CREATE TABLE fulltextItems (itemID INTEGER PRIMARY KEY, indexedPages INT, totalPages INT, indexedChars INT, totalChars INT, version INT, synced INT);
CREATE TABLE fulltextItemWords (wordID INT, itemID INT);
INSERT INTO version VALUES ('system', 42), ('userdata', 8);
INSERT INTO itemTypesCombined VALUES (1,'journalArticle'),(2,'attachment'),(3,'note'),(4,'book');
INSERT INTO fieldsCombined VALUES (1,'title'),(2,'abstractNote'),(3,'publicationTitle'),(4,'DOI'),(5,'date');
INSERT INTO itemDataValues VALUES (1,'Alpha Cognition'),(2,'Abstract alpha'),(3,'Journal Alpha'),(4,'10.1/alpha'),(5,'2024'),(6,'Beta Book'),(7,'Book House'),(8,'2020');
INSERT INTO items VALUES
 (1,1,'2024-01-01','2024-01-05','2024-01-05',1,'AAAA0001',10,0),
 (2,4,'2020-01-01','2020-02-01','2020-02-01',1,'BBBB0002',5,0),
 (3,2,'2024-01-02','2024-01-02','2024-01-02',1,'ATTACH01',11,0),
 (4,3,'2024-01-03','2024-01-03','2024-01-03',1,'NOTE0001',12,0),
 (5,1,'2023-01-01','2023-01-01','2023-01-01',1,'TRASH001',3,0);
INSERT INTO deletedItems VALUES (5,'2024-01-10');
INSERT INTO itemData VALUES (1,1,1),(1,2,2),(1,3,3),(1,4,4),(1,5,5),(2,1,6),(2,3,7),(2,5,8),(5,1,1);
INSERT INTO itemAttachments VALUES (3,1,0,'application/pdf',NULL,'storage:alpha.pdf',0,NULL,NULL);
INSERT INTO itemNotes VALUES (4,1,'<p>Child note text</p>','Child note text');
INSERT INTO creators VALUES (1,'Ada','Lovelace',0),(2,'','Cognition Group',1);
INSERT INTO creatorTypes VALUES (1,'author'),(2,'editor');
INSERT INTO itemCreators VALUES (1,1,1,0),(1,2,1,1),(2,1,2,0);
INSERT INTO tags VALUES (1,'alpha'),(2,'beta'),(3,'trash-only');
INSERT INTO itemTags VALUES (1,1,0),(1,2,1),(2,1,0),(5,3,0);
INSERT INTO collections VALUES (1,'Parent',NULL,'2024-01-01',1,'COL00001',1,0),(2,'Child',1,'2024-01-02',1,'COL00002',2,0),(3,'Empty',NULL,'2024-01-02',1,'COL00003',3,0);
INSERT INTO collectionItems VALUES (1,1,0),(2,2,0);
INSERT INTO relationPredicates VALUES (1,'dc:replaces');
INSERT INTO itemRelations VALUES (1,1,'http://zotero.org/users/local/abc/items/ZZZZ9999');
INSERT INTO settings VALUES ('account','userID','777'),('account','username','karma'),('account','emails','["k@example.org"]');
INSERT INTO savedSearches VALUES (1,'My Alpha','1','SRCH0001',9,0);
INSERT INTO savedSearchConditions VALUES (1,1,'title','contains','alpha'),(1,2,'publicationTitle','is','Journal Alpha');
INSERT INTO itemTypeFieldsCombined VALUES (1,1,0),(1,2,1),(1,3,2),(1,4,3),(1,5,4),(4,1,0),(4,3,1);
INSERT INTO itemTypeCreatorTypes VALUES (1,1,1),(1,2,0),(4,1,1);
INSERT INTO fulltextItems VALUES (3,2,2,14,14,13,0);
`)
db.close()
const storage = path.join(dataDir, 'storage', 'ATTACH01'); await fsp.mkdir(storage, { recursive: true })
await fsp.writeFile(path.join(storage, 'alpha.pdf'), '%PDF-1.4\n')
await fsp.writeFile(path.join(storage, '.zotero-ft-cache'), 'First page alpha\n\fSecond page beta')
const base = { settings: { zoteroDataDir: dataDir }, cacheDir }
const search = (args) => read.searchItems({ ...base, args })

let out = await search({})
check('默认只列顶层文献（不含附件、笔记、回收站）', out.total === 2 && out.items.map(x => x.key).join(',') === 'AAAA0001,BBBB0002', JSON.stringify(out.items.map(x => x.key)))
check('默认按 dateModified 降序', out.items[0].key === 'AAAA0001' && out.items[0].authors[0] === 'Ada Lovelace' && out.items[0].authors[1] === 'Cognition Group')
check('摘要与年份字段', out.items[0].year === '2024' && out.items[0].publication === 'Journal Alpha' && out.items[0].tags.includes('beta'))
check('默认过滤已删除标签计数', (await read.listTags(base)).tags.every(t => t.name !== 'trash-only'))
out = await search({ q: 'alpha', limit: 1 }); check('关键词搜索分页 total 是过滤后的总数', out.total === 2 && out.items.length === 1 && out.start === 0 && out.limit === 1, JSON.stringify({ total: out.total, len: out.items.length }))
out = await search({ q: 'alpha journal', qmode: 'everything' }); check('everything 搜索覆盖期刊等元数据', out.total === 1 && out.items[0].key === 'AAAA0001')
out = await search({ q: 'beta', qmode: 'titleCreatorYear' }); check('titleCreatorYear 只命中标题/作者/年份', out.total === 1 && out.items[0].key === 'BBBB0002')
out = await search({ q: 'abstract alpha', qmode: 'titleCreatorYear' }); check('titleCreatorYear 排除摘要', out.total === 0)
out = await search({ tag: 'alpha && -beta' }); check('标签 AND 与排除', out.total === 1 && out.items[0].key === 'BBBB0002', JSON.stringify(out.items.map(x => x.key)))
out = await search({ collectionKey: 'COL00001' }); check('按专题 key 递归包含子专题', out.total === 2 && out.items.some(x => x.key === 'BBBB0002'))
out = await search({ collectionKey: 'Parent' }); check('按专题名称过滤', out.total === 2)
out = await search({ collectionKey: 'missing' }); check('未知专题空结果带 note', out.total === 0 && Boolean(out.note))
out = await search({ since: 5 }); check('since 只返回 version 更大条目', out.total === 1 && out.items[0].key === 'AAAA0001')
out = await search({ itemType: 'attachment' }); check('显式 itemType 不默认 top，可列附件', out.total === 1 && out.items[0].key === 'ATTACH01')
out = await search({ includeTrashed: true, top: false, limit: 100 }); check('includeTrashed 与 top:false 可见子项/回收站', out.items.some(x => x.key === 'TRASH001') && out.items.some(x => x.key === 'NOTE0001') && out.total === 5, `total=${out.total}`)
out = await search({ itemType: 'journalArticle||book', sort: 'title', direction: 'asc', start: 1, limit: 1 }); check('多 itemType、标题升序与偏移', out.total === 2 && out.items.length === 1 && out.items[0].key === 'BBBB0002')
out = await search({ top: false, itemType: 'attachment' }); check('显式 top:false 可列附件', out.total === 1)
out = await search({ top: false }); check('显式 top:false 可列顶层+附件+笔记但不含回收站', out.total === 4, `total=${out.total}`)
out = await search({ sort: 'year', direction: 'asc' }); check('按年份升序', out.items[0].key === 'BBBB0002')

out = await read.getItem({ ...base, args: { itemKey: 'aaaa0001' } }); check('get_item 小写 key 归一化，返回完整字段', out.key === 'AAAA0001' && out.fields.title === 'Alpha Cognition' && out.version === 10 && out.inTrash === false)
check('get_item creators 含机构与角色', out.creators.length === 2 && out.creators[1].name === 'Cognition Group' && !('firstName' in out.creators[1]) && out.creators[0].creatorType === 'author')
check('get_item tags 手动与自动标记', out.tags.find(t => t.tag === 'alpha')?.type === 'manual' && out.tags.find(t => t.tag === 'beta')?.type === 'automatic')
check('get_item 专题和关系', out.collections[0].key === 'COL00001' && out.collections[0].name === 'Parent' && out.relations[0].predicate === 'dc:replaces')
check('get_item 子项附件 linkMode 与笔记', out.attachments[0].linkMode === 'imported_file' && out.attachments[0].key === 'ATTACH01' && out.notes[0].key === 'NOTE0001' && out.notes[0].note === 'Child note text')
out = await read.getItem({ ...base, args: { itemKey: 'ATTACH01' } }); check('附件 key 解析到父条目', out.key === 'AAAA0001')
out = await read.getItem({ ...base, args: { itemKey: 'AAAA0001', include_children: false } }); check('include_children:false 不带附件/笔记', !('attachments' in out) && !('notes' in out))
out = await read.getItem({ ...base, args: { itemKey: 'AAAA0001', include_children: true } }); check('include_children:true 带 children', out.children.length === 2)
let err = null; try { await read.getItem({ ...base, args: { itemKey: 'bad' } }) } catch (e) { err = e }
check('非法 itemKey 可读错误', err && /8 位 key/.test(err.message))
out = await read.listCollections({ ...base, args: {} }); check('list_collections 层级路径与条目数', out.total === 3 && out.collections.find(c => c.key === 'COL00002').path === 'Parent / Child' && out.collections.find(c => c.key === 'COL00001').itemCount === 1 && out.collections.find(c => c.key === 'COL00003').itemCount === 0)
out = await read.listCollections({ ...base, args: { q: 'child' } }); check('list_collections q 过滤路径', out.total === 1 && out.collections[0].key === 'COL00002')
out = await read.listCollections({ ...base, args: { limit: 1, start: 1 } }); check('list_collections 分页 total', out.total === 3 && out.collections.length === 1)
out = await read.listTags({ ...base, args: {} }); check('list_tags 使用次数、自动标记和过滤回收站标签', out.total === 2 && out.tags.find(t => t.name === 'alpha').count === 2 && out.tags.find(t => t.name === 'beta').automatic === true)
out = await read.listTags({ ...base, args: { q: 'be' } }); check('list_tags q 过滤', out.total === 1 && out.tags[0].name === 'beta')
out = await read.whoami(base); check('whoami 本地身份/计数/schema', out.userID === '777' && out.username === 'karma' && out.email === 'k@example.org' && out.itemsTotal === 5 && out.itemsInTrash === 1 && out.schemaVersion === 42)
out = await read.schema({ ...base, args: {} }); check('schema 全类型', out.itemTypes.includes('journalArticle') && out.itemTypes.length === 4)
out = await read.schema({ ...base, args: { itemType: 'journalArticle' } }); check('schema 指定类型字段与 creatorTypes', out.fields.includes('DOI') && out.creatorTypes[0] === 'author')
err = null; try { await read.schema({ ...base, args: { itemType: 'nope' } }) } catch (e) { err = e }; check('schema 未知类型报错', err && /未知/.test(err.message))
out = await read.sync({ ...base, args: { since: 0 } }); check('sync since=0 返回本地版本映射', out.items.AAAA0001 === 10 && out.collections.COL00001 === 1 && out.savedSearches.SRCH0001 === 9 && out.latestVersion === 12 && out.deletionLog?.note)
out = await read.sync({ ...base, args: { since: 10 } }); check('sync since 只返回新版本', Object.keys(out.items).sort().join(',') === 'ATTACH01,NOTE0001' && Object.keys(out.collections).length === 0)
out = await read.savedSearches({ ...base, args: { action: 'list' } }); check('saved_searches 本地条件', out.savedSearches.length === 1 && out.savedSearches[0].name === 'My Alpha' && out.savedSearches[0].conditions.length === 2)
err = null; try { await read.savedSearches({ ...base, args: { action: 'create', name: 'x', conditions: [{ condition: 'title', operator: 'contains', value: 'a' }] } }) } catch (e) { err = e }; check('saved_searches create 无云端通道明确拒绝', err && /云端/.test(err.message))
const cloudCalls = []; const cloud = { request: async (r) => { cloudCalls.push(r); if (r.method === 'POST') return { json: { successful: [{ key: 'NEWSEARC', version: 1 }] } }; return { status: 204, json: null } } }
out = await read.savedSearches({ ...base, args: { action: 'create', name: 'x', conditions: [{ condition: 'title', operator: 'contains', value: 'a' }] }, cloud }); check('saved_searches create 兼容数组响应', out.savedSearch?.key === 'NEWSEARC' && cloudCalls[0].body[0].savedSearchName === 'x')
out = await read.savedSearches({ ...base, args: { action: 'delete', key: 'newsearch' }, cloud }); check('saved_searches delete 规范化 key', out.ok && cloudCalls[1].path === '/searches/NEWSEARCH', JSON.stringify(cloudCalls[1]))
err = null; try { await read.savedSearches({ ...base, args: { action: 'delete', key: 'bad' }, cloud }) } catch (e) { err = e }; check('saved_searches delete 校验 key', err && /至少 8 位/.test(err.message))

check('readFtCache 读标准缓存文件', (await readFtCache(dataDir, 'ATTACH01'))?.includes('First page alpha'))
await fsp.rename(path.join(storage, '.zotero-ft-cache'), path.join(storage, '.zotero-ft-cache.suffix'))
check('readFtCache 标准缓存缺失时读带后缀缓存', (await readFtCache(dataDir, 'ATTACH01'))?.includes('Second page beta'))
await fsp.rename(path.join(storage, '.zotero-ft-cache.suffix'), path.join(storage, '.zotero-ft-cache'))
const readRecords = [
  { key: 'AAAA0001', readAt: 2000 },
  { key: 'AAAA0002', readAt: 1000 },
]
const readTools = createReadTools({
  ...base,
  hooks: {
    readItems: (sid) => (sid === 'session-test' ? readRecords : []),
    library: async () => ({
      items: [
        { itemKey: 'AAAA0001', title: 'Alpha One', creators: ['Alice'], year: '2020', publication: 'Journal A', collections: ['Read'], dateAdded: '' },
        { itemKey: 'AAAA0002', title: 'Beta Two', creators: ['Bob'], year: '2021', publication: 'Journal B', collections: [], dateAdded: '' },
        { itemKey: 'AAAA0003', title: 'Gamma Unread', creators: ['Carol'], year: '2022', publication: 'Journal C', collections: [], dateAdded: '' },
      ],
    }),
  },
})
check('导出 9 个本地只读工具（新增 zotero_search_read_items）', readTools.length === 9 && readTools.every(t => t.host === 'independent' && t.output.render) && readTools.some(t => t.name === 'zotero_search_read_items'))
out = await readTools.find(t => t.name === 'zotero_search_items').execute({ q: 'alpha', limit: 2 }, { agent: { id: 'session-test' } })
check('zotero_search_items 只搜库，不改写已读记录', out.items.some(i => i.key === 'AAAA0001') && readRecords.length === 2 && !readRecords.some(r => r.key === 'AAAA0003'))
const readSearch = readTools.find(t => t.name === 'zotero_search_read_items')
out = await readSearch.execute({ limit: 10 }, { agent: { id: 'session-test' } })
check('zotero_search_read_items 只返回本会话已读，按最近阅读优先并带 readAt',
  out.total === 2 && out.items.length === 2 && out.items[0].key === 'AAAA0001' && out.items[0].readAt === 2000 && out.items[1].key === 'AAAA0002' && !out.items.some(i => i.key === 'AAAA0003'),
  JSON.stringify(out))
const readSearchAll = await readSearch.execute({ limit: 10 }, { agent: { id: 'session-test' } })
check('已读检索的 render 输出真实条目与 zotero 链接，而不是普通 search 命中',
  /本次对话已读 2 篇/.test(readSearch.output.render({}, readSearchAll)[0].text) && /zotero:\/\/AAAA0001/.test(readSearch.output.render({}, readSearchAll)[0].text) && !/Gamma Unread/.test(readSearch.output.render({}, readSearchAll)[0].text))
out = await readSearch.execute({ q: 'beta' }, { agent: { id: 'session-test' } })
check('zotero_search_read_items 的 q 只在已读文章内过滤', out.total === 1 && out.items.length === 1 && out.items[0].key === 'AAAA0002', JSON.stringify(out))
out = await readSearch.execute({ q: 'gamma' }, { agent: { id: 'session-test' } })
check('不在已读列表的库内文章（即使库里有）不会命中', out.total === 0 && out.items.length === 0, JSON.stringify(out))
out = await readSearch.execute({}, { agent: { id: 'other-session' } })
check('zotero_search_read_items 按会话隔离', out.total === 0 && out.items.length === 0)
err = null; try { await readSearch.execute({}) } catch (e) { err = e }
check('zotero_search_read_items 缺当前会话时给出可读错误', err && /只能在会话内调用/.test(err.message))
check('zotero_search_read_items 空列表 render 提示如何产生已读记录',
  /还没有已读/.test(readSearch.output.render({}, { total: 0, items: [], q: '' })[0].text))
for (const t of readTools) {
  const args = t.name === 'zotero_get_item' ? { itemKey: 'AAAA0001' } : t.name === 'zotero_search_items' ? { limit: 1 } : t.name === 'zotero_search_read_items' ? { limit: 1 } : t.name === 'zotero_schema' ? { itemType: 'journalArticle' } : {}
  const v = await t.execute(args, { agent: { id: 'session-test' } }); const blocks = t.output.render(args, v)
  check(`${t.name} render 文本块`, Array.isArray(blocks) && blocks[0]?.type === 'text' && blocks[0].text.length > 0)
}
const readMarks = []
const tools = createFulltextTools({
  ...base,
  hooks: { onRead: (sid, key) => readMarks.push([sid, key]) },
  findItem: async (key) => ({ itemKey: key, attachmentKey: 'ATTACH01', pdfPath: path.join(storage, 'alpha.pdf'), title: 'Alpha Cognition' }),
  documentOf: async () => ({ pages: ['Page one text', 'Page two text'], chunks: [{ page: 1, text: 'Page one text' }, { page: 2, text: 'Page two text' }], outline: [{ page: 1, title: 'Intro', depth: 0 }], source: 'pdf-text', pageCount: 2 }),
})
const ft = tools.find(t => t.name === 'zotero_fulltext')
out = await ft.execute({ action: 'get', itemKey: 'ATTACH01' }, { agent: { id: 'session-test' } }); check('zotero_fulltext get 读取缓存正文和统计', out.chars === 34 && out.text.includes('Second page beta') && out.truncated === false, `chars=${out.chars}`)
check('zotero_fulltext get 实际读到正文时记录已读', readMarks.length === 1 && readMarks[0][0] === 'session-test' && /^[A-Z0-9]{8}$/.test(readMarks[0][1]), JSON.stringify(readMarks))
out = await ft.execute({ action: 'get', itemKey: 'AAAA0001' }); check('zotero_fulltext get 父条目 key 解析到 PDF 附件缓存', out.chars === 34 && out.text.includes('First page alpha'), `chars=${out.chars}`)
out = await ft.execute({ action: 'get', itemKey: 'ATTACH01', maxChars: 200 }); check('zotero_fulltext get maxChars 是下限钳制到 200', out.truncated === false && out.maxChars === 200)
out = await ft.execute({ action: 'since', since: 10 }); check('zotero_fulltext since 返回索引元数据与分页', out.attachments.length === 1 && out.attachments[0].attachmentKey === 'ATTACH01' && out.attachments[0].version === 11 && out.indexed === false && out.total === 1 && out.hasMore === false, JSON.stringify(out))
out = await ft.execute({ action: 'since', since: 0, limit: 1, offset: 0 }); check('zotero_fulltext since 分页 limit/offset', out.total === 1 && out.limit === 1 && out.offset === 0 && out.hasMore === false)
const gt = tools.find(t => t.name === 'zotero_get_fulltext')
out = await gt.execute({ itemKey: 'attach01', page_range: '1' }); check('zotero_get_fulltext 页码读取与 key 归一化', out.mode === 'pages' && out.pages.length === 1 && out.pages[0].page === 1)
out = await gt.execute({ itemKey: 'ATTACH01', page_range: '1' }, { agent: { id: 'session-test' } })
check('zotero_get_fulltext 成功读取后记录已读', readMarks.length === 2 && readMarks[1][0] === 'session-test' && readMarks[1][1] === 'ATTACH01', JSON.stringify(readMarks))
err = null; try { await gt.execute({ itemKey: 'ATTACH01', page_range: '2-99' }) } catch (e) { err = e }; check('zotero_get_fulltext 越界范围明确拒绝而非静默夹取', err && /超出范围/.test(err.message))
err = null; try { await gt.execute({ itemKey: 'ATTACH01', page_range: '3' }) } catch (e) { err = e }; check('zotero_get_fulltext 超范围报错', err && /超出范围/.test(err.message))
err = null; try { await gt.execute({ itemKey: 'ATTACH01', page_range: '0-1' }) } catch (e) { err = e }; check('zotero_get_fulltext page_range=0 拒绝而非静默夹取', err && /超出范围/.test(err.message))
out = await gt.execute({ itemKey: 'ATTACH01', outline: true }); check('zotero_get_fulltext outline', out.mode === 'outline' && out.outline[0].title === 'Intro')
out = await gt.execute({ itemKey: 'ATTACH01', query: 'two' }); check('zotero_get_fulltext query', out.mode === 'query' && out.matches.length > 0)
for (const t of tools.filter(t => t.name !== 'zotero_pdf_images')) { const v = await t.execute({ itemKey: 'ATTACH01' }); const blocks = t.output.render({}, v); check(`${t.name} render 文本块`, blocks[0]?.type === 'text' && blocks[0].text.length > 0) }
const imageTool = tools.find(t => t.name === 'zotero_pdf_images')
check('zotero_pdf_images render 整页和图片元数据', imageTool.output.render({}, { mode: 'pages', title: 'A', rendered: [{ page: 1, path: 'a.png', width: 10, height: 10 }] })[0].text.includes('a.png') && imageTool.output.render({}, { mode: 'figures', title: 'A', pagesProcessed: [1], figures: [{ page: 1, width: 100, height: 80, bytes: 10 }] })[0].text.includes('100×80'))
err = null; try { await imageTool.execute({ itemKey: 'ATTACH01' }) } catch (e) { err = e }; check('zotero_pdf_images 对无效 PDF 返回带前缀错误', err && /渲染 PDF 图片失败/.test(err.message))
check('zotero_get_fulltext description 不宣称本工具实现 OCR', !/ocr:true/.test(gt.description) && /不实现 OCR/.test(gt.description))
const askMarks = []
const ask = askTool({
  findItem: async (key) => ({ itemKey: key, title: 'Alpha Cognition', creators: ['Alice'], year: '2020', publication: 'Journal A' }),
  documentOf: async () => ({ pages: ['Page one text', 'Page two text'], chunks: [{ page: 1, text: 'Page one text' }, { page: 2, text: 'Page two text' }], outline: [], source: 'pdf-text', pageCount: 2 }),
  hooks: { onRead: (sid, key) => askMarks.push([sid, key]) },
})
const askOut = await ask.execute({ itemKey: 'AAAA0001', question: 'text' }, { agent: { session: { id: 'session-ask' } } })
check('zotero_ask_paper 成功读取后记录已读', askOut.passages.length > 0 && askMarks.length === 1 && askMarks[0][0] === 'session-ask' && askMarks[0][1] === 'AAAA0001', JSON.stringify(askMarks))
check('zotero_search_items description 指向已读专用工具', /zotero_search_read_items/.test(readTools.find(t => t.name === 'zotero_search_items').description) && /不会进入「本次已读」/.test(readTools.find(t => t.name === 'zotero_search_items').description))
await fsp.rm(root, { recursive: true, force: true })
const failed = results.filter(r => !r.ok).length
console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}（共 ${results.length} 项）`)
process.exitCode = failed === 0 ? 0 : 1
