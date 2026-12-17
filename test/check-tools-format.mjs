/**
 * 格式 / 导出 / 引用 / 证据表工具离线测试。
 * 运行：node test/check-tools-format.mjs
 */
import { createFormatTools, toBibTeX, toRIS, toCSV, itemToCsl, resolveStyle, listStyles, formatBibliography, renderCitation, renderEvidenceTable } from '../host/tools-format.js'

const results = []
const check = (name, ok, detail = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`) }

const csl = [
  { id: 'K1', type: 'article-journal', title: 'A Study: of Braces {x}', author: [{ family: 'Smith', given: 'John A.' }, { family: 'Doe', given: 'Jane' }], issued: { 'date-parts': [[2020]] }, 'container-title': 'Journal of Tests', volume: '12', issue: '3', page: '100-110', DOI: '10.1234/test' },
  { id: 'K2', type: 'book', title: 'Another Book', author: [{ family: 'Adams', given: 'Amy' }], issued: { 'date-parts': [[2019]] }, publisher: 'Pub' },
]

/* ---------- 工具定义 ---------- */
const tools = createFormatTools({ settings: { zoteroDataDir: '' }, cacheDir: 'C:/Users/30759/AppData/Local/Temp/zr-format-test-cache' })
check('导出 5 个格式工具', tools.length === 5 && tools.map((t) => t.name).join(',') === 'zotero_export,zotero_styles,zotero_format_bibliography,zotero_bibliography,zotero_evidence_table', tools.map((t) => t.name).join(','))
check('不导出 zotero_word_document', !tools.some((t) => t.name === 'zotero_word_document'))
check('所有工具 host=independent 且 output.render 存在', tools.every((t) => t.host === 'independent' && typeof t.output.render === 'function' && t.output.schema))
check('zotero_bibliography 的 required 含 itemKeys', JSON.stringify(tools.find((t) => t.name === 'zotero_bibliography').parameters.required) === '["itemKeys"]')
check('zotero_evidence_table 的 required 含 question, rows', JSON.stringify(tools.find((t) => t.name === 'zotero_evidence_table').parameters.required) === '["question","rows"]')

/* ---------- BibTeX / RIS / CSV ---------- */
const bib = toBibTeX(csl)
check('BibTeX 含 @article 与转义花括号', bib.includes('@article{K1,') && bib.includes('\\{x\\}'))
check('BibTeX 作者用 and 连接', bib.includes('author = {Smith, John A. and Doe, Jane}'))
check('BibTeX 含 journal/volume/number/pages/doi', ['journal = {Journal of Tests}', 'volume = {12}', 'number = {3}', 'pages = {100-110}', 'doi = {10.1234/test}'].every((s) => bib.includes(s)))
check('BibTeX 第二项是 @book', bib.includes('@book{K2,'))
check('biblatex 用 journaltitle', toBibTeX(csl, { biblatex: true }).includes('journaltitle = {Journal of Tests}'))
const ris = toRIS(csl)
check('RIS 含 TY  - JOUR / AU / TI / PY / ER', ris.includes('TY  - JOUR') && ris.includes('AU  - Smith, John A.') && ris.includes('TI  - A Study') && ris.includes('PY  - 2020') && ris.includes('ER  - '))
check('RIS 第二项 TY  - BOOK', ris.includes('TY  - BOOK'))
const csv = toCSV(csl)
check('CSV 表头正确且含引号转义的作者字段', csv.startsWith('key,itemType,title,authors,year,publication,doi,tags,collections') && csv.includes('"Smith, John A.; Doe, Jane"'))
check('CSV 的换行是 CRLF', csv.includes('\r\n'))
check('CSV 标题里没有逗号不需要引号', csv.includes('A Study: of Braces {x}'))

/* ---------- CSL 映射 ---------- */
const item = { key: 'ABCD1234', itemType: 'journalArticle', fields: { title: 'T', date: '2021-05', publicationTitle: 'J', DOI: '10.1/x', volume: '2' }, creators: [{ creatorType: 'author', name: 'Doe, John', firstName: 'John', lastName: 'Doe' }] }
const mapped = itemToCsl(item)
check('itemToCsl 映射类型、年份、作者、期刊', mapped.id === 'ABCD1234' && mapped.type === 'article-journal' && mapped.issued['date-parts'][0][0] === 2021 && mapped.author[0].family === 'Doe' && mapped['container-title'] === 'J')

/* ---------- 样式解析 ---------- */
check('resolveStyle(APA 7th) → apa', resolveStyle('APA 7th').styleId === 'apa' && resolveStyle('APA 7th').supported === true)
check('resolveStyle(gb-t-7714) 支持', resolveStyle('gb-t-7714').styleId === 'china-national-standard-gb-t-7714-2015-numeric' && resolveStyle('gb-t-7714').supported)
check('resolveStyle(unknown) supported=false', resolveStyle('nonexistent').supported === false)
check('listStyles 非空且含 apa', listStyles().length > 5 && listStyles().some((s) => s.alias === 'apa'))

/* ---------- 引用渲染 ---------- */
const apa = formatBibliography(csl, 'apa', 'en-US', 'text')
check('APA 按作者排序（Adams 在 Smith 前）', apa.entries[0].includes('Adams') && apa.entries[1].includes('Smith'))
check('APA 输出格式正确', apa.content.includes('Smith, J. A., & Doe, J. (2020). A Study: of Braces {x}. *Journal of Tests*, 12(3), 100-110. https://doi.org/10.1234/test'), apa.content)
const ieee = formatBibliography(csl, 'ieee')
check('IEEE 带 [1] 编号且不按作者重排', ieee.entries[0].startsWith('[1] J. A. Smith and J. Doe') && ieee.entries[1].startsWith('[2] A. Adams'))
const van = formatBibliography(csl, 'vancouver')
check('Vancouver 输出含年份卷期页', van.content.includes('2020;12(3):100-110'), van.content)
check('未知样式抛错', (() => { try { formatBibliography(csl, 'bogus'); return false } catch (e) { return /不支持的引用样式/.test(e.message) } })())
const html = formatBibliography(csl, 'apa', 'en-US', 'html')
check('HTML 模式使用 <i> 标记期刊', html.content.includes('<i>Journal of Tests</i>'))
const zh = formatBibliography(csl, 'apa', 'zh-CN', 'text')
check('locale zh-CN 不报错', typeof zh.content === 'string' && zh.count === 2)

/* ---------- 证据表 ---------- */
const rows = [
  { study: 'S', finding: 'F', coverage: 'passage', support: 'supported', page: 3, quotation: 'q' },
  { study: '=S2', finding: 'F2', coverage: 'abstract-only', support: 'supported', page: '', quotation: '' },
  { study: 'S3', finding: 'F3', coverage: 'passage', support: 'uncertain', page: '', quotation: '' },
]
const md = renderEvidenceTable('Q?', rows, 'markdown')
check('Markdown 表头与行数', md.content.split('\n').length === 2 + rows.length && md.content.includes('| Study | Finding | Quotation | Page | Coverage | Support | Note |'))
check('警告：支持结论但没有 passage', md.warnings.some((w) => /row 2.*support="supported"/.test(w)))
check('警告：coverage=passage 但无 quotation', md.warnings.some((w) => /row 3.*no quotation/.test(w)))
const mdPage = renderEvidenceTable('Q?', [{ study: 'S', finding: 'F', coverage: 'abstract-only', support: 'unverified', page: 7, quotation: '' }], 'markdown')
check('警告：page 有值但无 quotation', mdPage.warnings.some((w) => /row 1.*page given but no quotation/.test(w)), JSON.stringify(mdPage.warnings))
const csvEv = renderEvidenceTable('Q?', rows, 'csv')
check('CSV 对 = 开头的单元格加撇号并加引号', csvEv.content.includes(`"'=S2"`))
check('CSV 表头正确', csvEv.content.startsWith('Study,Finding,Quotation,Page,Coverage,Support,Note'))
check('空 rows 抛错', (() => { try { renderEvidenceTable('Q', []); return false } catch { return true } })())

/* ---------- render ---------- */
const exportTool = tools.find((t) => t.name === 'zotero_export')
const exported = await exportTool.execute({ format: 'ris', items: csl.map((c) => ({ ...c })) })
// items 走 loadCslItems：作为 CSL 原样返回
check('zotero_export 对 items 参数返回 RIS', exported.format === 'ris' && exported.count === 2 && exported.content.includes('TY  - JOUR'), JSON.stringify({ format: exported.format, count: exported.count }))
const bibTool = tools.find((t) => t.name === 'zotero_format_bibliography')
const bibOut = await bibTool.execute({ style: 'apa', items: csl })
check('zotero_format_bibliography 对 items 参数渲染', bibOut.count === 2 && bibOut.style === 'apa')
const evTool = tools.find((t) => t.name === 'zotero_evidence_table')
const evOut = await evTool.execute({ question: 'Q', rows: rows.slice(0, 1), format: 'markdown' })
check('zotero_evidence_table 正常执行', evOut.rows === 1 && evOut.format === 'markdown')
for (const t of tools) {
  try {
    const sample = t.name === 'zotero_export' ? exported : t.name === 'zotero_styles' ? { styles: listStyles() } : t.name === 'zotero_evidence_table' ? evOut : apa
    const out = t.output.render({}, sample)
    check(`${t.name} render 产出 text`, Array.isArray(out) && out[0].type === 'text' && out[0].text.length > 0)
  } catch (e) { check(`${t.name} render 不抛错`, false, e.message) }
}

/* ---------- 回归：APA 7 作者与标点 ---------- */
const mkAuthors = (n) => Array.from({ length: n }, (_, i) => ({ family: `Family${i + 1}`, given: 'Given' }))
const authorDoc = (n, extra = {}) => ({ id: `A${n}`, type: 'article-journal', title: 'Author Test', author: mkAuthors(n), issued: { 'date-parts': [[2020]] }, ...extra })
for (const n of [19, 20]) {
  const out = renderCitation(authorDoc(n), 'apa', 'en-US', 'text')
  check(`APA ${n} 位列全部作者且无省略号`, out.includes('Family1, G.') && out.includes(`Family${n}, G.`) && !out.includes('…') && !out.includes('et al.'), out.slice(-80))
}
{
  const en = renderCitation(authorDoc(21), 'apa', 'en-US', 'text')
  const zh21 = renderCitation(authorDoc(21), 'apa', 'zh-CN', 'text')
  const prefix19 = Array.from({ length: 19 }, (_, i) => `Family${i + 1}, G.`).join(', ') + ', … Family21, G.'
  check('APA 21 位英文前19 … 最后，不附 et al.', en.startsWith(prefix19 + ' (2020). Author Test.') && !en.includes('Family20') && !en.includes('et al.'), en.slice(0, 60))
  check('APA 21 位中文前19 … 最后并加“等”', zh21.startsWith(prefix19 + ', 等 (2020).') && !zh21.includes('Family20') && !zh21.includes('et al.'), zh21.slice(-90))
  const zh20 = renderCitation(authorDoc(20), 'apa', 'zh-CN', 'text')
  check('APA 中文 <=20 位保留 & 且不出现 et al.', zh20.includes('Family19, G., & Family20, G. (2020).') && !zh20.includes('et al.'))
  const en20 = renderCitation(authorDoc(20), 'apa', 'en-US', 'text')
  check('APA 英文 20 位保留 & 且不出现省略号', en20.includes('Family19, G., & Family20, G. (2020).') && !en20.includes('…'))
  const one = renderCitation(authorDoc(1), 'apa', 'en-US', 'text')
  check('APA 单作者无多余逗号/&', one === 'Family1, G. (2020). Author Test.')
}
{
  const onlyTitle = { id: 'T1', type: 'article-journal', title: 'Title Only', author: [{ family: 'Solo', given: 'Sam' }], issued: { 'date-parts': [[2022]] } }
  const apaT = formatBibliography([onlyTitle], 'apa').content
  check('APA 无期刊仅有标题时无孤立标点和空格', apaT === 'Solo, S. (2022). Title Only.', JSON.stringify(apaT))
  const apaD = formatBibliography([{ ...onlyTitle, DOI: '10.1/o' }], 'apa').content
  check('APA 无期刊有 DOI 时正常句点分隔', apaD === 'Solo, S. (2022). Title Only. https://doi.org/10.1/o', JSON.stringify(apaD))
  const apaU = formatBibliography([{ ...onlyTitle, URL: 'https://u.test/x' }], 'apa').content
  check('APA 无期刊有 URL 时正常句点分隔', apaU === 'Solo, S. (2022). Title Only. https://u.test/x', JSON.stringify(apaU))
  const apaBook = formatBibliography([csl[1]], 'apa').content
  check('APA 纯书无孤立标点', apaBook === 'Adams, A. (2019). Another Book.', JSON.stringify(apaBook))
  const apaBookDoi = formatBibliography([{ ...csl[1], DOI: '10.1/b' }], 'apa').content
  check('APA 纯书带 DOI 句点自然', apaBookDoi === 'Adams, A. (2019). Another Book. https://doi.org/10.1/b', JSON.stringify(apaBookDoi))
  const apaEnd = formatBibliography([{ ...onlyTitle, title: 'Is it real?' }], 'apa').content
  check('APA 标题已有问号不重复句点', apaEnd === 'Solo, S. (2022). Is it real?', JSON.stringify(apaEnd))
  const chiBook = formatBibliography([csl[1]], 'chicago').content
  check('Chicago 纯书作者/标题/年份标点自然', chiBook === 'Adams, A. 2019. "Another Book."', JSON.stringify(chiBook))
  const chiBookDoi = formatBibliography([{ ...csl[1], DOI: '10.1/b' }], 'chicago').content
  check('Chicago 纯书带 DOI 句点自然', chiBookDoi === 'Adams, A. 2019. "Another Book." https://doi.org/10.1/b', JSON.stringify(chiBookDoi))
  const chiTitle = formatBibliography([onlyTitle], 'chicago').content
  check('Chicago 无期刊仅有标题无孤立标点', chiTitle === 'Solo, S. 2022. "Title Only."', JSON.stringify(chiTitle))
  const chiDot = formatBibliography([{ id: 'L', type: 'book', title: 'Lit', author: [{ literal: 'Smith, J.' }], issued: { 'date-parts': [[2020]] } }], 'chicago').content
  check('Chicago 作者已有句点不重复', chiDot === 'Smith, J. 2020. "Lit."', JSON.stringify(chiDot))
  const chiZh = formatBibliography([authorDoc(21)], 'chicago', 'zh-CN').content
  check('Chicago 复用 APA 中文作者省略规则', chiZh.includes(', 等. 2020.') && !chiZh.includes('et al.'), chiZh.slice(-70))
}

/* ---------- 回归：BibTeX 转义与 editor ---------- */
{
  const bibEd = toBibTeX([{ id: 'E1', type: 'book', title: 'Esc \\ and {braces}', author: [{ family: 'A', given: 'B' }], editor: [{ family: 'Ed', given: 'Ivy' }, { literal: 'Org {X}' }], DOI: '10.1/x_y\\z', URL: 'https://u.test/a_b\\c' }])
  check('BibTeX bibEscape 同时转义反斜杠与花括号', bibEd.includes('title = {Esc \\\\ and \\{braces\\}}'), bibEd)
  check('BibTeX DOI/URL 中的反斜杠也转义', bibEd.includes('doi = {10.1/x_y\\\\z}') && bibEd.includes('url = {https://u.test/a_b\\\\c}'), bibEd)
  check('BibTeX 输出独立 editor 字段', bibEd.includes('editor = {Ed, Ivy and {Org \\{X\\}}}') && bibEd.includes('author = {A, B}'), bibEd)
  const mappedEd = itemToCsl({ ...item, creators: [{ creatorType: 'author', firstName: 'Au', lastName: 'Thor' }, { creatorType: 'editor', firstName: 'Ed', lastName: 'Itor' }, { creatorType: 'translator', firstName: 'Tr', lastName: 'An' }] })
  check('itemToCsl 保留 editor 独立且不并入 author', mappedEd.author.length === 1 && mappedEd.author[0].family === 'Thor' && mappedEd.editor.length === 1 && mappedEd.editor[0].family === 'Itor' && !mappedEd.author.some((a) => a.family === 'Itor'), JSON.stringify(mappedEd))
  const mappedNoEd = itemToCsl({ ...item, creators: [{ creatorType: 'author', firstName: 'Au', lastName: 'Thor' }, { creatorType: 'translator', firstName: 'Tr', lastName: 'An' }] })
  check('itemToCsl 无 editor 时不输出空 editor 且不混入 author', mappedNoEd.author.length === 1 && !Object.hasOwn(mappedNoEd, 'editor'), JSON.stringify(mappedNoEd))
  check('RIS 输出 editor 为 A2', toRIS([{ ...csl[0], editor: [{ family: 'Ed', given: 'Ivy' }] }]).includes('A2  - Ed, Ivy'))
  const bibOnlyEd = toBibTeX([{ id: 'E2', type: 'book', title: 'Only Ed', editor: [{ family: 'Ed', given: 'Ivy' }] }])
  check('仅有 editor 的 BibTeX 不伪造 author', bibOnlyEd.includes('editor = {Ed, Ivy}') && !bibOnlyEd.includes('author ='), bibOnlyEd)
  const bibPlain = toBibTeX(csl)
  check('BibTeX 普通条目无多余插入 editor', !bibPlain.includes('editor ='))
}

/* ---------- 回归：证据表空白与引文支撑 ---------- */
{
  for (const bad of ['   ', '\t\r\n ', '\u00a0']) {
    const r = renderEvidenceTable('Q', [{ study: 'S', finding: 'F', coverage: 'passage', support: 'supported', page: bad, quotation: bad }], 'markdown')
    const line = r.content.split('\n')[2]
    check(`证据表空白(${JSON.stringify(bad)})按空值处理并触发警告`, line === '| S | F |  |  | passage | supported |  |' && r.warnings.some((w) => /row 1: coverage=passage but no quotation$/.test(w)) && r.warnings.some((w) => /row 1: page given but no quotation$/.test(w)) === false && r.warnings.some((w) => /coverage=passage but no page locator$/.test(w)), JSON.stringify({ line, warnings: r.warnings }))
  }
  for (const s of ['contradicted', 'uncertain', 'supported']) {
    const r = renderEvidenceTable('Q', [{ study: 'S', finding: 'F', coverage: 'passage', support: s, page: '3', quotation: ' \t ' }], 'markdown')
    check(`证据表 passage/${s} 空白引文只提示一次缺引文支撑`, r.warnings.filter((w) => /no quotation/.test(w)).length === 2 && r.warnings.filter((w) => new RegExp(`support="${s}" lacks a quotation`).test(w)).length === 1 && r.warnings.some((w) => w === `row 1: support="${s}" lacks a quotation to support it`) && r.warnings.length === 3, JSON.stringify(r.warnings))
  }
  const abst = renderEvidenceTable('Q', [{ study: 'S', finding: 'F', coverage: 'abstract-only', support: 'supported', page: '', quotation: '' }], 'markdown')
  check('证据表非 passage 不新增缺引文支撑警告', !abst.warnings.some((w) => /lacks a quotation/.test(w)) && abst.warnings.length === 1, JSON.stringify(abst.warnings))
  const quoted = renderEvidenceTable('Q', [{ study: 'S', finding: 'F', coverage: 'passage', support: 'supported', page: '3', quotation: 'real quote' }], 'markdown')
  check('证据表有引文有页码无警告', quoted.warnings.length === 0 && quoted.content.split('\n')[2] === '| S | F | real quote | 3 | passage | supported |  |')
  const commaPage = renderEvidenceTable('Q', [{ study: 'S', finding: 'F', coverage: 'passage', support: 'unverified', page: ' pp. 1-2 ', quotation: 'q' }], 'markdown')
  check('证据表页码首尾空白被清理', commaPage.content.includes('| q | pp. 1-2 | passage | unverified |'))
  const quoted2 = renderEvidenceTable('Q', [{ study: 'S', finding: 'F', coverage: 'passage', support: 'contradicted', page: '3', quotation: 'quoted text' }], 'markdown')
  check('证据表有引文时 passage/contradicted 无缺引文警告', quoted2.warnings.length === 0)
}

/* ---------- 回归：CSV 公式注入 ---------- */
{
  const lineOf = (val) => { const c = renderEvidenceTable('Q', [{ study: 'S', finding: val, coverage: 'passage', support: 'unverified', page: '1', quotation: 'q' }], 'csv').content; return c.slice(c.indexOf('\r\n') + 2) }
  for (const val of ['=1+2', '  =1+2', '\t=cmd', '\r=cmd', '\n=cmd', '\r\n=cmd', ' +1', '  @SUM(A1)', '-1+2', ' -cmd', '-@x', '\t-cmd', '=HYPERLINK("x")']) {
    const out = lineOf(val)
    check(`CSV 公式注入防护 ${JSON.stringify(val)}`, out.startsWith(`S,"'`) && out.endsWith('q,1,passage,unverified,'), out)
  }
  check('CSV 正常负数页码 -5 不加撇号', lineOf('-5') === 'S,-5,q,1,passage,unverified,' && lineOf(' -5') === 'S, -5,q,1,passage,unverified,' && lineOf(-5) === 'S,-5,q,1,passage,unverified,')
  check('CSV 含引号公式正确双写引号并加引号', lineOf('=HYPERLINK("x")') === `S,"'=HYPERLINK(""x"")",q,1,passage,unverified,`)
  check('CSV 含逗号公式整体引用不列拆分', lineOf('=a,b') === 'S,"\'=a,b",q,1,passage,unverified,')
}

/* ---------- 回归：resolveStyle 原型键 ---------- */
{
  for (const key of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf', '__defineGetter__']) {
    const r = resolveStyle(key)
    check(`resolveStyle 原型键 ${key} 可预测不支持`, r.supported === false && typeof r.styleId === 'string' && typeof r.name === 'string', JSON.stringify(r))
  }
  check('resolveStyle 正常别名仍可解析', resolveStyle('APA 7th').styleId === 'apa' && resolveStyle('chicago').styleId === 'chicago-author-date')
}

/* ---------- 回归：HTML/RTF 安全转义 ---------- */
{
  const xss = { id: 'H1', type: 'article-journal', title: '<i>evil</i> & "quoted"', author: [{ literal: '<script>alert(1)</script> & Co' }], issued: { 'date-parts': [[2021]] }, 'container-title': 'J <b>A&B</b>', volume: '1', issue: '2', page: '3-4', DOI: '10.1/a&b=<x>' }
  const h = formatBibliography([xss], 'apa', 'en-US', 'html').entries[0]
  check('HTML 字面 <i> 标签与 & 被转义', h.includes('&lt;i&gt;evil&lt;/i&gt; &amp; "quoted"') && !h.includes('<i>evil') && h.includes('&lt;script&gt;alert(1)&lt;/script&gt; &amp; Co') && h.includes('<i>J &lt;b&gt;A&amp;B&lt;/b&gt;</i>') && h.includes('10.1/a&amp;b=&lt;x&gt;'), h)
  check('HTML 自有期刊斜体正确且容器内标签转义', h.includes('&lt;script&gt;alert(1)&lt;/script&gt; &amp; Co (2021). &lt;i&gt;evil&lt;/i&gt; &amp; "quoted". <i>J &lt;b&gt;A&amp;B&lt;/b&gt;</i>, 1(2), 3-4. https://doi.org/10.1/a&amp;b=&lt;x&gt;'), h)
  for (const st of ['chicago-author-date', 'ieee', 'modern-language-association', 'nature', 'science', 'cell', 'harvard-cite-them-right', 'china-national-standard-gb-t-7714-2015-numeric', 'vancouver']) {
    const e = formatBibliography([xss], st, 'en-US', 'html').entries[0]
    check(`HTML ${st} 字面标签全部转义且仅自有斜体为标签`, !e.includes('<i>evil') && !e.includes('<script>') && !e.includes('<b>') && e.includes('&lt;i&gt;evil&lt;/i&gt; &amp; "quoted"') && e.includes('J &lt;b&gt;A&amp;B&lt;/b&gt;') && (st !== 'vancouver' && st !== 'harvard-cite-them-right' ? e.includes('<i>J &lt;b&gt;A&amp;B&lt;/b&gt;</i>') : !e.includes('<i>')), e)
  }
  const htmlOut = formatBibliography([xss], 'apa', 'en-US', 'html')
  check('HTML 输出不含内部占位符', !htmlOut.content.includes('\u0000') && !/OPEN|CLOSE/.test(htmlOut.content))
  const rtf = formatBibliography([xss], 'apa', 'en-US', 'rtf').entries[0]
  check('RTF 转义花括号/反斜杠且自有斜体正确', rtf.includes('{\\i J <b>A&B</b>}'), rtf)
  const rtfBrace = formatBibliography([{ ...xss, title: 'A {B} \\ C', "container-title": 'J {X} \\ Y' }], 'apa', 'en-US', 'rtf').entries[0]
  check('RTF 容器花括号与反斜杠被转义', rtfBrace.includes('{\\i J \\{X\\} \\\\ Y}') && rtfBrace.includes('A \\{B\\} \\\\ C'), rtfBrace)
  const textEvil = formatBibliography([xss], 'apa', 'en-US', 'text').entries[0]
  check('纯文本模式保留字面标题（非 HTML 逃逸）', textEvil.includes('<i>evil</i> & "quoted". *J <b>A&B</b>*'), textEvil)
}

/* ---------- 回归：同类标点问题自审 ---------- */
{
  const weird = { id: 'W', type: 'article-journal', title: 'What?!', issued: { 'date-parts': [[2020]] } }
  for (const st of ['apa', 'ieee', 'vancouver', 'modern-language-association', 'chicago-author-date', 'nature', 'science', 'cell', 'harvard-cite-them-right', 'china-national-standard-gb-t-7714-2015-numeric']) {
    const out = formatBibliography([weird, { id: 'W2', type: 'book', title: 'T', author: [{ literal: 'NoDot' }] }, { id: 'W3', type: 'book', title: 'Dot.', author: [{ family: 'Dot', given: 'A.' }], issued: { 'date-parts': [[2020]] } }], st).content
    check(`样式 ${st} 无孤立/重复标点或多余空格`, !/\.\s*\./.test(out) && !/,\s*[,.]/.test(out) && !/[ \t]{2,}/.test(out) && !/\(\s*\)/.test(out) && !/\*\*/.test(out), out.replace(/\n/g, ' || '))
  }
  const partial = renderCitation({ title: 'Only Issue', author: [{ literal: 'Author' }], issued: { 'date-parts': [[2020]] }, 'container-title': 'J', issue: '4' }, 'apa', 'en-US', 'text')
  check('APA 期刊仅有期号时标点自然', partial === 'Author (2020). Only Issue. *J*(4).', partial)
  const chiNoTitleOut = formatBibliography([{ author: [{ literal: 'Author' }], issued: { 'date-parts': [[2020]] }, 'container-title': 'Journal' }], 'chicago').content
  check('Chicago 无标题无孤立引号', chiNoTitleOut === 'Author. 2020. *Journal*.', JSON.stringify(chiNoTitleOut))
  const ieeeOut = formatBibliography([{ ...csl[0], title: 'Trailing.' }], 'ieee').entries[0]
  check('IEEE 标题已有句点不输出逗号句点混合', ieeeOut.includes('"Trailing," *Journal of Tests*'), ieeeOut)
  const bib2 = toBibTeX([{ id: 'X', type: 'article-journal', title: 'A \\ B {C}', editor: [{ literal: 'Ed \\ {Org}' }] }])
  check('BibTeX literal editor 独立转义', bib2.includes('editor = {{Ed \\\\ \\{Org\\}}}'), bib2)
  const chiNoTitle = formatBibliography([{ author: [{ literal: 'Author' }], issued: { 'date-parts': [[2020]] }, 'container-title': 'Journal' }], 'chicago').content
  check('Chicago 无标题无孤立引号', chiNoTitle === 'Author. 2020. *Journal*.', JSON.stringify(chiNoTitle))
  const noTitleDot = formatBibliography([{ author: [{ literal: 'Author.' }], issued: { 'date-parts': [[2020]] }, 'container-title': 'Journal' }], 'chicago').content
  check('Chicago 作者已有句点时与年份不重复标点', noTitleDot === 'Author. 2020. *Journal*.', JSON.stringify(noTitleDot))
  const chiHtml = formatBibliography([csl[0]], 'chicago', 'en-US', 'html').entries[0]
  check('Chicago HTML 自有期刊使用斜体', chiHtml.includes('<i>Journal of Tests</i> 12 (3): 100-110.'), chiHtml)
  const noYear = { id: 'NY', type: 'book', title: 'No Year', author: [{ literal: 'Author' }], issued: { 'date-parts': [['']] } }
  for (const st of ['ieee', 'vancouver', 'mla', 'chicago', 'nature', 'science', 'cell', 'harvard', 'gb-t-7714']) {
    const out = renderCitation(noYear, st, 'en-US', 'text')
    check(`样式 ${st} 年份 n.d. 不产生重复句点`, !/\.\s*\./.test(out) && !/\.\.(?!\.)/.test(out) && out.includes('n.d.'), out)
  }
}

const failed = results.filter((r) => !r.ok).length
console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}（共 ${results.length} 项）`)
process.exitCode = failed === 0 ? 0 : 1
