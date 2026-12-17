/**
 * zotero_annotate 工具离线测试。
 * 不联网、不写 Zotero：只测工具外壳、参数校验、文本定位纯函数与 render。
 * 运行：node test/check-tools-annotate.mjs
 */
import { createAnnotateTools, locateTextRects, textItemsFromContent, normalizeAnnotationSpec, normalizeAnnotKind } from '../host/tools-annotate.js'

const results = []
const check = (name, ok, detail = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`) }

const tools = createAnnotateTools({ settings: { zoteroDataDir: '', cloudApiKey: '' }, cacheDir: 'C:/Users/30759/AppData/Local/Temp/zr-annot-test-cache' })
const tool = tools[0]

/* ---------- 工具定义 ---------- */
check('导出一个工具 zotero_annotate', tools.length === 1 && tool.name === 'zotero_annotate')
check('host 为 independent', tool.host === 'independent')
check('parameters 是 object schema', tool.parameters?.type === 'object' && Boolean(tool.parameters.properties))
check('有 action / annotations / annotationKeys / parentItemKey 参数',
  ['action', 'annotations', 'annotationKeys', 'parentItemKey', 'itemKey', 'attachmentKey'].every((k) => k in tool.parameters.properties))
check('output.schema 存在', Boolean(tool.output?.schema))
check('有 render 函数', typeof tool.output?.render === 'function')
check('description 说明本地优先与云端回退', /本地/.test(tool.description) && /云端/.test(tool.description) && /不占/.test(tool.description))

/* ---------- 文本定位纯函数 ---------- */
const items = [
  { str: 'Hello world', x: 10, y: 50, w: 100, h: 10 },
  { str: 'second line', x: 10, y: 70, w: 110, h: 10 },
]
const loc1 = locateTextRects(items, 100, 'world', 1)
check('能定位到第二个词并给出 PDF 坐标', loc1 && loc1.rects.length === 1 && loc1.pageHeightPt === 100,
  JSON.stringify(loc1?.rects))
check('rect 的 x 落在词的首尾比例上', loc1 && Math.abs(loc1.rects[0][0] - (10 + 100 * (6 / 11))) < 0.01 && Math.abs(loc1.rects[0][2] - 110) < 0.01,
  JSON.stringify(loc1?.rects))
check('rect 的 y 换算为左下原点（基线 50 → bottom=50, top=60）', loc1 && loc1.rects[0][1] === 50 && loc1.rects[0][3] === 60)
const loc2 = locateTextRects(items, 100, 'second line', 1)
check('能定位整行文字（baseline 70 → bottom 30）', loc2 && loc2.rects[0][1] === 30 && loc2.rects[0][3] === 40, JSON.stringify(loc2?.rects))
check('找不到时返回 null', locateTextRects(items, 100, 'zzz', 1) === null)
check('大小写不敏感', locateTextRects(items, 100, 'HELLO', 1)?.rects?.length === 1)
check('忽略空白差异（"Helloworld" 也能命中）', locateTextRects(items, 100, 'Helloworld', 1)?.rects?.length === 1)
check('空查询返回 null', locateTextRects(items, 100, '  ', 1) === null)
check('occurrence=2 在只出现一次时返回 null', locateTextRects(items, 100, 'world', 2) === null)
const items2 = [...items, { str: 'world again', x: 10, y: 90, w: 90, h: 10 }]
check('occurrence=2 能取到第二次出现', locateTextRects(items2, 100, 'world', 2)?.rects?.[0]?.[1] === 10, JSON.stringify(locateTextRects(items2, 100, 'world', 2)?.rects))

/* ---------- textItemsFromContent ---------- */
const content = { items: [{ str: 'ab', transform: [10, 0, 0, 10, 20, 30], width: 12, height: 10 }, { str: '   ', transform: [1, 0, 0, 1, 0, 0], width: 3, height: 10 }, { str: 'cd', transform: [10, 0, 0, 10, 35, 30], width: 12, height: 10 }] }
const viewport = { transform: [1, 0, 0, 1, 0, 0] }
const util = { transform: (a, b) => [b[0], b[1], b[2], b[3], a[4] + b[4], a[5] + b[5]] }
const flat = textItemsFromContent(content, viewport, util)
check('空白项被过滤，只留两项', flat.length === 2 && flat[0].str === 'ab' && flat[1].x === 35, JSON.stringify(flat))

/* ---------- 类型归一与参数校验 ---------- */
check('normalizeAnnotKind: freetext/sticky → note', normalizeAnnotKind('freetext') === 'note' && normalizeAnnotKind('sticky') === 'note')
check('normalizeAnnotKind: 未知类型明确返回 unknown 而非猜 highlight', normalizeAnnotKind('whatever') === 'unknown' && normalizeAnnotationSpec({ type: 'underlin', text: 'abc' }).ok === false)
check('合法 highlight 规格通过', normalizeAnnotationSpec({ type: 'highlight', text: 'abc', page: 3, color: '#ff0000' }).ok === true)
check('page 3 → pageIndex 2', normalizeAnnotationSpec({ type: 'highlight', text: 'abc', page: 3 }).value.pageIndex === 2)
check('pageIndex 原样保留', normalizeAnnotationSpec({ type: 'underline', text: 'abc', pageIndex: 4 }).value.pageIndex === 4)
check('缺 text 的 highlight 被拒', normalizeAnnotationSpec({ type: 'highlight', page: 1 }).ok === false)
check('颜色格式不对被拒', normalizeAnnotationSpec({ type: 'highlight', text: 'a', color: 'red' }).ok === false)
check('image 类型被拒并说明原因', normalizeAnnotationSpec({ type: 'image' }).ok === false && /image/.test(normalizeAnnotationSpec({ type: 'image' }).error))
check('rects 非数组被拒', normalizeAnnotationSpec({ type: 'highlight', text: 'a', rects: 'bad' }).ok === false)
check('note 只给 x/y 可通过', normalizeAnnotationSpec({ type: 'note', x: 10, y: 20, page: 1 }).ok === true)
check('note 什么都没有被拒', normalizeAnnotationSpec({ type: 'note' }).ok === false)
check('page=0 被拒', normalizeAnnotationSpec({ type: 'highlight', text: 'a', page: 0 }).ok === false)

/* ---------- 执行与错误处理（不实际写入） ---------- */
let err = null
try { await tool.execute({ action: 'add', annotations: [{ type: 'highlight', text: 'x' }] }) } catch (e) { err = e }
check('add 缺 parentItemKey 抛可读错误', err && /parentItemKey/.test(err.message), err?.message)

err = null
try { await tool.execute({ action: 'add', parentItemKey: 'ABCD1234', annotations: [] }) } catch (e) { err = e }
check('add 空 annotations 抛可读错误', err && /annotations/.test(err.message), err?.message)

err = null
try { await tool.execute({ action: 'delete', annotationKeys: [] }) } catch (e) { err = e }
check('delete 空 annotationKeys 抛可读错误', err && /annotationKeys/.test(err.message), err?.message)

err = null
try { await tool.execute({ action: 'nope' }) } catch (e) { err = e }
check('未知 action 抛可读错误', err && /未知 action/.test(err.message), err?.message)

/* ---------- render ---------- */
const addRendered = tool.output.render({}, { action: 'add', added: [{ key: 'AAAA1111', via: 'local', page: 2, text: 'hello' }, { error: '失败原因' }], failed: 1, note: '失败的批注未写入 Zotero。' })
check('render(add) 产出 text 块并含成功/失败行', Array.isArray(addRendered) && addRendered[0].type === 'text' && /成功 1 条/.test(addRendered[0].text) && /失败 1 条/.test(addRendered[0].text) && /AAAA1111/.test(addRendered[0].text))
const delRendered = tool.output.render({}, { action: 'delete', deleted: [{ key: 'BBBB2222', via: 'cloud' }], failed: 0, failedDetail: [] })
check('render(delete) 产出 text 块', Array.isArray(delRendered) && delRendered[0].type === 'text' && /删除批注/.test(delRendered[0].text) && /BBBB2222/.test(delRendered[0].text))

const failed = results.filter((r) => !r.ok).length
console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}（共 ${results.length} 项）`)
process.exitCode = failed === 0 ? 0 : 1
