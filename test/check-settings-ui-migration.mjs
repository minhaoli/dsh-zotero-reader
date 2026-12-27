#!/usr/bin/env node
/**
 * 设置页迁移回归（只读源码 + 离线渲染，不联网、不重启真实 DSH）：
 *   A. i18n：zh / en 键集一致，移除 embedding「预留/未使用」文案，补上语义检索与云端写入说明。
 *   B. 渲染 PluginConfigPage（经 ConfigPanelPage → PluginConfigPage，真实 hooks 最小运行时）：
 *      /config 缺字段时草稿兜底默认值；语义字段可编辑；数字/布尔控件类型正确且提交类型正确；
 *      留空 / 非法批大小给出可读提示并回退默认 32（数字）；保存 payload 保留旧字段与 features；
 *      不显示密钥值（只显示 present）；危险开关默认关闭、可开启并按布尔提交。
 *
 * 用法：node test/check-settings-ui-migration.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.join(here, '..')
const clientSrc = fs.readFileSync(path.join(root, 'client.js'), 'utf8')

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok: !!ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`)
}

/* ============================ A. 静态 / i18n ============================ */

check('client.js 无「预留/未使用」embedding 文案', !/预留[^'\n]*未使用|Reserved · not used yet|reserved, not used in this version/.test(clientSrc))
check('中文文案说明 embedding key 用于语义检索并可到硅基流动获取',
  /cfgEmbeddingKeyEnv: '[^']*语义检索/.test(clientSrc) && /siliconflow\.cn/.test(clientSrc))
check('embedding 帮助说明默认 BAAI/bge-m3 是免费模型（中英）',
  /cfgEmbeddingKeyHelp: '[^']*BAAI\/bge-m3[^']*免费模型/.test(clientSrc) && /cfgEmbeddingKeyHelp: '[^']*BAAI\/bge-m3[^']*free/.test(clientSrc))
check('存在「语义检索与索引」i18n 标题（中英）',
  /cfgSemantic: '语义检索与索引'/.test(clientSrc) && /cfgSemantic: 'Semantic search and index'/.test(clientSrc))
check('索引位置可改且提示重建', /cfgSemanticIndexDirHint: '[^']*绝对路径[^']*重建/.test(clientSrc))
check('全文开关说明索引更大', /cfgSemanticIndexFulltextHint: '[^']*索引[^']*更大/.test(clientSrc))
check('设置页不再包含 Zoteus 只读复用入口或说明', !/cfgSemanticIndexPath|只读复用已有 Zoteus|Read-only reuse of an existing Zoteus/.test(clientSrc))
check('说明可在对话中调用 zotero_index', /cfgSemanticManageHelp: '[^']*zotero_index[^']*status[^']*build/.test(clientSrc))
check('云端说明精简但保留官方服务、个人库、不上传附件及写权限提示',
  /cfgCloudHint: '[^']*官方云端[^']*个人库[^']*不上传附件/.test(clientSrc)
  && /cfgCloudKeyHelp: '[^']*Allow write access（写权限）/.test(clientSrc))
check('永久清除说明写清作用对象、触发条件与当前仍拒绝执行',
  /cfgToolsAllowPermanentDeleteHint: '[^']*Zotero 条目[^']*zotero_delete_items[^']*confirm[^']*true[^']*仍会拒绝执行[^']*回收站/.test(clientSrc))
check('永久清除开关与说明统一写「允许插件」而不是「允许助手」',
  clientSrc.includes("cfgToolsAllowPermanentDelete: '允许插件永久清除 Zotero 条目（危险，默认关闭）'") && /cfgToolsAllowPermanentDeleteHint: '[^']*允许插件使用 zotero_delete_items[^']*只有插件真正调用/.test(clientSrc)
  && clientSrc.includes("cfgToolsAllowPermanentDelete: 'Allow the plugin to permanently delete Zotero items") && !clientSrc.includes('允许助手') && !clientSrc.includes('the assistant to permanently') && !clientSrc.includes('assistant actually calls'))
check('cloud 区域有写权限勾选提示', /cfgCloudKeyHelp: '[^']*Allow write access[^']*写权限/.test(clientSrc))

/* ============================ B. 离线渲染 ============================ */

const styleEls = []
globalThis.window = {
  __ModuleLoader__: { load(mod) { globalThis.__captured = mod } },
  addEventListener() {}, removeEventListener() {}, dispatchEvent() {},
  location: { href: 'http://127.0.0.1:3080/', origin: 'http://127.0.0.1:3080', protocol: 'http:' },
  innerWidth: 1200, devicePixelRatio: 1,
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  getSelection: () => ({ toString: () => '', anchorNode: null, rangeCount: 0 }),
}
globalThis.document = {
  baseURI: 'http://127.0.0.1:3080/',
  addEventListener() {}, removeEventListener() {},
  getElementById: () => null,
  querySelector: () => null,
  querySelectorAll: () => [],
  createElement() {
    const el = { style: {}, dataset: {}, classList: { add() {}, remove() {} }, setAttribute() {}, appendChild() {}, textContent: '' }
    styleEls.push(el)
    return el
  },
  head: { appendChild() {} },
  body: { appendChild() {} },
}
globalThis.setTimeout = setTimeout
globalThis.clearTimeout = clearTimeout
globalThis.queueMicrotask = queueMicrotask

/* ---------------------- 最小 React hooks 运行时 ---------------------- */
const hookInstances = new WeakMap()   // component fn -> hooks
let currentHooks = null
let currentIndex = 0
let rootVNode = null
let rendered = null
let renderScheduled = false
let rendering = false

function getHooks(type) {
  let h = hookInstances.get(type)
  if (!h) { h = []; hookInstances.set(type, h) }
  return h
}
function scheduleRender() {
  if (renderScheduled || rendering) return
  renderScheduled = true
  queueMicrotask(() => {
    renderScheduled = false
    if (rendering) return
    doRender()
  })
}
function doRender() {
  if (!rootVNode) return
  rendering = true
  try { rendered = renderNode(rootVNode) } finally { rendering = false }
}
function runEffects(type, hooks, effectHooks) {
  for (const h of effectHooks) {
    if (h.ran) continue
    h.ran = true
    try {
      const cleanup = h.fn()
      if (typeof cleanup === 'function') h.cleanup = cleanup
    } catch (e) {
      throw new Error(`effect threw in ${type.name}: ${e?.message ?? e}`)
    }
  }
}
function renderComponent(type, props) {
  const prevHooks = currentHooks
  const prevIndex = currentIndex
  const hooks = getHooks(type)
  currentHooks = hooks
  currentIndex = 0
  const effectHooks = []
  try {
    const out = type(props)
    // 首次渲染后执行该组件登记的 effect（空依赖页面里都是只跑一次）
    const endIndex = currentIndex
    for (let i = 0; i < endIndex; i++) {
      const h = hooks[i]
      if (h && h.kind === 'effect' && !h.ran) effectHooks.push(h)
    }
    runEffects(type, hooks, effectHooks)
    return out
  } finally {
    currentHooks = prevHooks
    currentIndex = prevIndex
  }
}
function renderNode(node) {
  if (node === null || node === undefined || node === false || node === true) return null
  if (Array.isArray(node)) return node.map(renderNode)
  if (typeof node === 'string' || typeof node === 'number') return node
  if (!node.__el) return node
  if (typeof node.type === 'function') return renderNode(renderComponent(node.type, node.props))
  return { ...node, props: { ...node.props, children: renderNode(node.props.children) } }
}

const ReactStub = {
  createElement: (type, props, ...children) => ({ __el: true, type, props: { ...(props ?? {}), children } }),
  Fragment: Symbol('Fragment'),
  useState(init) {
    const i = currentIndex++
    const hook = currentHooks[i] ?? (currentHooks[i] = { kind: 'state', value: typeof init === 'function' ? init() : init })
    const setter = (next) => {
      const value = typeof next === 'function' ? next(hook.value) : next
      if (Object.is(value, hook.value)) return
      hook.value = value
      scheduleRender()
    }
    return [hook.value, setter]
  },
  useCallback(fn) { currentIndex++; return fn },
  useMemo(fn) { currentIndex++; return fn() },
  useEffect(fn, deps) {
    const i = currentIndex++
    const prev = currentHooks[i]
    const h = prev ?? (currentHooks[i] = { kind: 'effect', ran: false })
    h.fn = fn
    h.deps = deps
  },
  useLayoutEffect(fn) { currentIndex++; return undefined },
  useRef(init) {
    const i = currentIndex++
    if (!currentHooks[i]) currentHooks[i] = { kind: 'ref', current: init }
    return currentHooks[i]
  },
  useContext: () => ({}),
  createContext: (v) => ({ Provider: 'P', Consumer: 'C', _v: v }),
  memo: (c) => c,
  forwardRef: (c) => c,
  Component: class { constructor(p) { this.props = p ?? {}; this.state = {} } setState(s) { this.state = { ...this.state, ...s } } },
}
const ReactDOMStub = { createPortal: (n) => n, flushSync: (fn) => fn() }

await import(pathToFileURL(path.join(root, 'client.js')).href)
const mod = globalThis.__captured
if (!mod) { console.error('FAIL: client.js 未注册模块'); process.exit(1) }
const plugin = mod.factory((name) => {
  if (name === 'react') return ReactStub
  if (name === 'react-dom') return ReactDOMStub
  throw new Error('unexpected require: ' + name)
})

let panelPage = null
let capturedLocale = null
const layoutCalls = []
const fakeLayout = { selectPanel: (id) => layoutCalls.push(id) }
const fakeCtx = {
  effect: (fn) => { try { const d = fn(); return typeof d === 'function' ? d : () => {} } catch { return () => {} } },
  inject: (_deps, cb) => cb({ get: (name) => (name === 'layout' ? fakeLayout : undefined) }),
  slots: {
    inject: (name, cb) => cb(),
    register(spec, component) {
      if (spec.name === 'main' && spec.key === 'zotero-reader') panelPage = component
      return () => {}
    },
  },
  locale: {
    register: (_ns, dict) => { capturedLocale = dict; return () => {} },
    bind: () => (k) => k,
  },
  get: (name) => (name === 'layout' ? fakeLayout : undefined),
}
plugin.apply(fakeCtx)

check('抓到 main 槽配置整页', typeof panelPage === 'function')
check('捕获到 zh/en 字典', typeof capturedLocale?.zh === 'object' && typeof capturedLocale?.en === 'object')
if (capturedLocale?.zh && capturedLocale?.en) {
  const zhKeys = Object.keys(capturedLocale.zh).sort()
  const enKeys = Object.keys(capturedLocale.en).sort()
  const onlyZh = zhKeys.filter((k) => !(k in capturedLocale.en))
  const onlyEn = enKeys.filter((k) => !(k in capturedLocale.zh))
  check('zh 与 en 的 i18n 键完全成对', onlyZh.length === 0 && onlyEn.length === 0, `onlyZh=${onlyZh.join(',')} onlyEn=${onlyEn.join(',')}`)
  check('两类 i18n 均不含 embedding 预留文案', !Object.entries(capturedLocale.zh).some(([k, v]) => /预留|未使用/.test(v)) && !Object.entries(capturedLocale.en).some(([k, v]) => /reserved|not used/i.test(v)))
}

/* ---------------------- 假后端：/config /health /models ---------------------- */
const SECRET_EMBED = 'sk-embed-secret-DO-NOT-LEAK-123'
let serverConfig = {
  zoteroDataDir: 'D:/Zotero',
  dataDir: '',
  mineruMode: 'none',
  mineruLocalUrl: 'http://127.0.0.1:8000',
  mineruTokenEnv: 'MINERU_API_TOKEN',
  mineruAutoOnScanned: true,
  cloudApiKeyEnv: 'ZOTERO_API_KEY',
  cloudUserID: '',
  toolsAllowPermanentDelete: false,
  embeddingApiKeyEnv: 'SILICONFLOW_API_KEY',
  embeddingApiKeyPresent: true,
  embeddingModel: 'BAAI/bge-m3',
  embeddingBaseUrl: 'https://api.siliconflow.cn/v1',
  embeddingBatchSize: 32,
  semanticIndexDir: '',
  semanticIndexFulltext: false,
  semanticIndexPath: '',
  semanticAutoUpdate: false,
  features: { translate: { provider: 'p1', model: 'm1', reasoningEffort: '' }, explain: { provider: '', model: '', reasoningEffort: '' }, ask: { provider: '', model: '', reasoningEffort: '' } },
  resolvedDataDir: 'C:/Users/test/.dsh-zotero-reader',
  // 旧字段 / 密钥明文绝不能出现在页面；只回 present
  embeddingApiKey: SECRET_EMBED,
}
let postedBodies = []
let postedResponses = []
let mockLocalKey = { authorized: false, matches: null }
let mockSemanticIndex = { indexDir: 'C:/Users/test/.dsh-zotero-reader/semantic-index', ownExists: false, ownFormat: false, indexedPassages: 0, passages: 0, items: 0, embedderId: '', dim: 0, fulltext: false, lastBuiltAt: '', compatible: null, reuse: null }
let mockLegacyMigration = null
let mockIndexJob = { running: false, action: '', startedAt: 0, finishedAt: 0, error: '', result: null }
let postedIndexActions = []
let mockEnvFile = { path: 'C:/Users/test/.dsh/.env', exists: true, readable: true, keys: {} }
const mockEnvKeys = {
  mineru: 'MINERU_API_TOKEN',
  cloud: 'ZOTERO_API_KEY',
  embedding: 'SILICONFLOW_API_KEY',
}
const envMetaOf = (config) => {
  const keys = {}
  for (const [slot, field] of Object.entries({ mineru: 'mineruTokenEnv', cloud: 'cloudApiKeyEnv', embedding: 'embeddingApiKeyEnv' })) {
    const name = String(config[field] ?? mockEnvKeys[slot]).trim()
    const inFile = Boolean(mockEnvFile.keys?.[slot]?.inFile)
    const loaded = Boolean(config[`${slot === 'mineru' ? 'mineruToken' : slot === 'cloud' ? 'cloudApiKey' : 'embeddingApiKey'}Present`])
    keys[slot] = { name, inFile, loaded, shadowed: Boolean(mockEnvFile.keys?.[slot]?.shadowed) }
  }
  return { ...mockEnvFile, keys }
}
const catalogProviders = [
  { id: 'p1', name: 'Provider One' },
  { id: 'opencode-go', name: 'OpenCode Go' },
  { id: 'second', name: 'Second Provider' },
]
const catalogModels = {
  p1: [{ id: 'm1', name: 'Model One' }, { id: 'm2', name: 'Model Two', reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }], defaultEffort: 'medium' } }],
  'opencode-go': [
    { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' },
    { id: 'deepseek-chat', name: 'DeepSeek Chat' },
    { id: 'gpt-companion', name: 'GPT Companion' },
  ],
  second: [{ id: 'second-model-1', name: 'Second Model One' }, { id: 'second-model-2', name: 'Second Model Two', reasoning: { efforts: [{ id: 'off', name: 'Off' }, { id: 'xhigh', name: 'Extra high' }], defaultEffort: 'off' } }],
}
globalThis.fetch = async (url, init = {}) => {
  const method = String(init.method ?? 'GET').toUpperCase()
  const u = String(url)
  const reply = (data) => ({ ok: true, status: 200, text: async () => JSON.stringify(data) })
  if (u.endsWith('/config') && method === 'GET') {
    return reply({ config: structuredClone(serverConfig), envFile: envMetaOf(serverConfig), semanticIndex: structuredClone(mockSemanticIndex), legacyMigration: structuredClone(mockLegacyMigration), indexJob: structuredClone(mockIndexJob), localKey: structuredClone(mockLocalKey), managedBy: 'cordis-patch' })
  }
  if (u.endsWith('/index') && method === 'POST') {
    const body = JSON.parse(init.body)
    postedIndexActions.push(body.action)
    mockIndexJob = { running: true, action: body.action, startedAt: 1, finishedAt: 0, error: '', result: null }
    return reply({ ok: true, action: body.action, indexJob: structuredClone(mockIndexJob) })
  }
  if (u.endsWith('/config') && method === 'POST') {
    const body = JSON.parse(init.body)
    postedBodies.push(body)
    const next = { ...structuredClone(serverConfig), ...body, embeddingApiKeyPresent: Boolean(serverConfig.embeddingApiKeyPresent) }
    if (typeof next.embeddingBatchSize !== 'number') next.embeddingBatchSize = 32
    for (const w of body.envKeyWrites ?? []) {
      const slot = Object.entries({ mineru: next.mineruTokenEnv, cloud: next.cloudApiKeyEnv, embedding: next.embeddingApiKeyEnv }).find(([, n]) => n === w.name)?.[0]
      if (slot && mockEnvFile.keys[slot]?.inFile && !w.overwrite) {
        return { ok: false, status: 409, text: async () => JSON.stringify({ error: '变量已存在，未覆盖', code: 'ENV_EXISTS' }) }
      }
      if (slot) {
        mockEnvFile.keys[slot] = { name: w.name, inFile: true, loaded: false, shadowed: false }
        next[`${slot === 'mineru' ? 'mineruToken' : slot === 'cloud' ? 'cloudApiKey' : 'embeddingApiKey'}Present`] = false
      }
    }
    delete next.envKeyWrites
    postedResponses.push(next)
    return reply({ ok: true, config: next, envFile: envMetaOf(next), semanticIndex: structuredClone(mockSemanticIndex), ...(body.envKeyWrites?.length ? { env: { saved: body.envKeyWrites.map((w) => w.name), changed: body.envKeyWrites.map((w) => w.name), unchanged: [], restartRequired: true } } : {}), note: '已写入 profile 配置，宿主正在重载插件' })
  }
  if (u.endsWith('/health')) return reply({ ok: true, items: 2, withPdf: 1 })
  if (u.endsWith('/models')) return reply({ providers: structuredClone(catalogProviders), models: structuredClone(catalogModels) })
  throw new Error('unexpected fetch: ' + method + ' ' + u)
}

const tick = () => new Promise((r) => setTimeout(r, 0))
async function settle() {
  // 保存链路包含多次 await（fetch → text → JSON → setState → 重渲染），只等 8 个微任务不够。
  for (let i = 0; i < 30; i++) await tick()
}

function mount(pageProps) {
  rootVNode = ReactStub.createElement(panelPage, { t: (k) => k, ...pageProps })
  doRender()
}
function findAll(node, pred, out = []) {
  if (node === null || node === undefined) return out
  if (Array.isArray(node)) { for (const n of node) findAll(n, pred, out); return out }
  if (typeof node === 'string' || typeof node === 'number') { if (pred(node)) out.push(node); return out }
  if (typeof node !== 'object' || !node.__el) return out
  if (pred(node)) out.push(node)
  if (node.props?.children !== undefined) findAll(node.props.children, pred, out)
  return out
}
function textOf(node) {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'object' && node.props?.children !== undefined) return textOf(node.props.children)
  return ''
}
const allText = () => textOf(rendered)
const inputByValue = (value) => findAll(rendered, (n) => n.type === 'input' && n.props.value === value)
const byId = (id) => findAll(rendered, (n) => n.props?.id === id)
const checkboxByLabel = (labelKey) => {
  const labels = findAll(rendered, (n) => n.type === 'label')
  for (const label of labels) {
    const has = findAll(label, (n) => typeof n === 'string' && n.includes(labelKey)).length > 0
    if (!has) continue
    const box = findAll(label, (n) => n.type === 'input' && n.props.type === 'checkbox')
    if (box.length) return box[0]
  }
  return null
}
const detailsBySummary = (titleKey) => {
  const details = findAll(rendered, (n) => n.type === 'details')
  return details.find((d) => textOf(d).includes(titleKey)) ?? null
}
const buttonByKey = (key) => findAll(rendered, (n) => n.type === 'button' && textOf(n) === key)[0] ?? null
const hasClass = (n, cls) => String(n?.props?.className ?? '').split(/\s+/).includes(cls)
const tips = () => findAll(rendered, (n) => hasClass(n, 'zr-cfg-tip'))
const fire = (node, handler, value) => {
  if (!node) throw new Error('missing node for ' + handler)
  node.props[handler](value)
}
/* ---------------------- 场景 1：/config 缺语义字段时的兜底渲染 ---------------------- */
serverConfig = {
  zoteroDataDir: 'D:/Zotero',
  mineruMode: 'none',
  mineruAutoOnScanned: true,
  cloudApiKeyEnv: 'ZOTERO_API_KEY',
  cloudUserID: '123456',
  embeddingApiKeyEnv: 'SILICONFLOW_API_KEY',
  embeddingApiKeyPresent: true,
  features: { translate: { provider: 'p1', model: 'm1', reasoningEffort: '' } },
  resolvedDataDir: 'C:/Users/test/.dsh-zotero-reader',
}
mount({})
await settle()
const dbg = process.env.ZR_DEBUG ? { text: allText(), labels: findAll(rendered, (n) => n.type === 'label').length, boxes: findAll(rendered, (n) => n.type === 'input' && n.props.type === 'checkbox').length, inputs: findAll(rendered, (n) => n.type === 'input').map((n) => `${n.props.id ?? n.props.type ?? 'text'}=${JSON.stringify(n.props.value ?? n.props.checked)}`) } : null
if (dbg) { console.log('DEBUG', JSON.stringify(dbg)) }
check('缺失字段也能渲染，不抛异常', rendered !== null && allText().length > 0)
const panelRoot0 = findAll(rendered, (n) => n.props?.className === 'zr-panel-page')[0]
check('设置页默认跟随宿主主题，亮色下为 light + host 色板（不套插件暗色兜底）',
  Boolean(panelRoot0) && panelRoot0.props['data-theme'] === 'light' && panelRoot0.props['data-palette'] === 'host')
check('主题色别名读取宿主真实令牌 --dsw-alias-*（背景/前景/边框/悬停）',
  clientSrc.includes('--dsh-bg-primary:var(--dsw-alias-bg-base') && clientSrc.includes('--dsh-text-primary:var(--dsw-alias-label-primary')
  && clientSrc.includes('--dsh-border:var(--dsw-alias-border-l3') && clientSrc.includes('--dsh-bg-hover:var(--dsw-alias-interactive-bg-hover')
  && clientSrc.includes('body:not([data-ds-dark-theme]) .zr-panel-page[data-palette="host"]'))
check('工具栏与设置页始终使用 host 色板，PDF 暖/暗仅由阅读主题过滤画布',
  clientSrc.includes("'data-palette': 'host'") && !clientSrc.includes("'data-palette': theme.palette")
  && clientSrc.includes('.zr-root[data-theme="warm"] .pdfViewer .page .canvasWrapper') && !clientSrc.includes('.zr-root[data-palette="warm"] .zr-bar'))
check('实心保存与激活工具按钮悬停保留强调底和前景，不被通用悬停白化',
  clientSrc.includes('.zr-btn[data-on="1"]:hover:not(:disabled){background:var(--dsh-accent') && clientSrc.includes('.zr-cfg-primary:hover:not(:disabled){background:var(--dsh-accent')
  && clientSrc.indexOf('.zr-cfg-primary:hover:not(:disabled)') > clientSrc.indexOf('.zr-cfg-primary{'))
check('错误提示统一走主题危险色，亮色有深红高对比',
  clientSrc.includes('.zr-err{padding:10px 12px;color:var(--dsh-danger') && clientSrc.includes('--dsh-danger:#b42318'))
check('插件主题包含跟随宿主项且默认不再固定暗色',
  clientSrc.includes("const THEME_PREFS = ['host', 'light', 'dark', 'warm', 'system']") && clientSrc.includes("const DEFAULT_THEME_PREF = 'host'")
  && clientSrc.includes('new MutationObserver') && clientSrc.includes("attributeFilter: ['data-ds-dark-theme'"))
check('语义检索区默认可折叠存在（<details>，摘要含「语义检索与索引」）',
  detailsBySummary('cfgSemantic') !== null && findAll(detailsBySummary('cfgSemantic'), (n) => n.type === 'summary').length === 1)
check('语义区显示自建索引尚未建立及原因，不把只读复用的旧索引当作已建成',
  (() => { const box = findAll(rendered, (n) => hasClass(n, 'zr-cfg-index-status') && n.props['data-state'] === 'missing')[0]; return Boolean(box) && textOf(box).includes('cfgSemanticIndexStateMissing') && textOf(box).includes('cfgSemanticIndexOwnMissingHint') && clientSrc.includes('zotero_index（action 为 build）') })())
check('缺失 embeddingModel 草稿回退 BAAI/bge-m3（placeholder 为默认）',
  inputByValue('BAAI/bge-m3').length === 1, `inputs=${inputByValue('BAAI/bge-m3').length}`)
check('缺失 embeddingBaseUrl 草稿回退 https://api.siliconflow.cn/v1',
  inputByValue('https://api.siliconflow.cn/v1').length === 1)
const batchInput0 = byId('zr-cfg-embedding-batch')[0]
check('embeddingBatchSize 缺失回退默认 32 且控件为 number',
  Boolean(batchInput0) && batchInput0.props.type === 'number' && batchInput0.props.value === 32 && batchInput0.props.min === 1 && batchInput0.props.max === 256,
  JSON.stringify({ value: batchInput0?.props.value, type: batchInput0?.props.type }))
const fulltextBox0 = checkboxByLabel('cfgSemanticIndexFulltext')
const permBox0 = checkboxByLabel('cfgToolsAllowPermanentDelete')
const disclosureBox0 = checkboxByLabel('cfgToolDisclosure')
check('semanticIndexFulltext 默认 false，为 checkbox', Boolean(fulltextBox0) && fulltextBox0.props.type === 'checkbox' && fulltextBox0.props.checked === false)
const autoBox0 = checkboxByLabel('cfgSemanticAutoUpdate')
check('semanticAutoUpdate 默认关闭，勾选会按布尔提交', Boolean(autoBox0) && autoBox0.props.checked === false && autoBox0.props.type === 'checkbox')
const intervalInput0 = findAll(rendered, (n) => n.type === 'input' && n.props.placeholder === 'cfgSemanticAutoUpdateIntervalPlaceholder')[0]
check('semanticAutoUpdateInterval 默认 1h 且设置页有输入框', Boolean(intervalInput0) && intervalInput0.props.value === '1h', JSON.stringify(intervalInput0?.props?.value))
check('按需披露默认关闭（eager），为 checkbox', Boolean(disclosureBox0) && disclosureBox0.props.type === 'checkbox' && disclosureBox0.props.checked === false)
check('toolsAllowPermanentDelete 默认 false，为 checkbox（在 Zotero 工具权限区，不再有高级选项分栏）',
  Boolean(permBox0) && permBox0.props.type === 'checkbox' && permBox0.props.checked === false
  && detailsBySummary('cfgAdvanced') === null && !allText().includes('cfgAdvanced')
  && Boolean(findAll(rendered, (n) => n.type === 'section' && findAll(n, (x) => x === permBox0).length === 1)[0]))
check('页面文本不含密钥明文', !allText().includes(SECRET_EMBED))
check('已读到环境变量时只显示 present 文案（含变量名、不显示密钥）',
  textOf(detailsBySummary('cfgSemantic')).includes('cfgEnvPresent') && inputByValue('SILICONFLOW_API_KEY').length === 1 && !allText().includes('sk-embed'))
check('semantic 区域包含左右排列的变量名输入与密码框，且不显示密钥',
  Boolean(detailsBySummary('cfgSemantic')) && inputByValue('SILICONFLOW_API_KEY').length === 1
  && findAll(detailsBySummary('cfgSemantic'), (n) => n.type === 'input' && n.props.type === 'password').length === 1)
check('批大小说明 / 提示键存在（说明 1–256 与默认 32）', /1–256/.test(clientSrc) && /cfgEmbeddingBatchHint/.test(textOf(detailsBySummary('cfgSemantic'))))
check('语义区不出现旧的「预留/未使用」徽标', !/预留|未使用|not used yet/.test(textOf(detailsBySummary('cfgSemantic'))))
const indexToggle0 = checkboxByLabel('cfgIndexDirOverrideLabel')
check('设置页不显示 Zoteus 只读索引路径，也不再保留旧高级选项里的索引开关',
  findAll(rendered, (n) => n.type === 'input' && n.props.placeholder === 'cfgSemanticIndexPathPlaceholder').length === 0
  && Boolean(indexToggle0) && indexToggle0.props.type === 'checkbox' && indexToggle0.props.checked === false
  && findAll(detailsBySummary('cfgAdvanced'), (n) => n === indexToggle0).length === 0
  && findAll(detailsBySummary('cfgSemantic'), (n) => n === indexToggle0).length === 1)
check('语义区按接口地址 → 模型与批量 → API key → 索引数据库组织',
  (() => {
    const sem = detailsBySummary('cfgSemantic')
    const nodes = findAll(sem, () => true)
    const at = (pred) => nodes.findIndex(pred)
    const urlAt = at((n) => n.type === 'input' && n.props.value === 'https://api.siliconflow.cn/v1')
    const modelAt = at((n) => n.type === 'input' && n.props.value === 'BAAI/bge-m3')
    const batchAt = at((n) => n.props?.id === 'zr-cfg-embedding-batch')
    const keyAt = at((n) => n.type === 'input' && n.props.value === 'SILICONFLOW_API_KEY')
    const dbAt = at((n) => typeof n === 'string' && n === 'cfgSemanticIndexGroup')
    if (!(urlAt >= 0 && urlAt < modelAt && modelAt < batchAt && batchAt < keyAt && keyAt < dbAt)) return false
    const grid = findAll(sem, (n) => hasClass(n, 'zr-cfg-grid3'))[0]
    const labels = grid ? findAll(grid, (n) => hasClass(n, 'zr-cfg-label')).map(textOf) : []
    return labels.length === 3 && labels[0].includes('cfgEmbeddingBaseUrl') && labels[1].includes('cfgEmbeddingModel') && labels[2].includes('cfgEmbeddingBatchSize')
      && Boolean(findAll(sem, (n) => hasClass(n, 'zr-cfg-cred'))[0])
  })())
check('插件数据目录独立成区（不再是高级选项），标签与问号说明保留',
  findAll(rendered, (n) => hasClass(n, 'zr-cfg-section') && findAll(n, (x) => x.type === 'input' && x.props.value === 'D:/Zotero' && x.props.placeholder === undefined).length >= 0).length > 0
  && Boolean(findAll(rendered, (n) => n.type === 'section' && findAll(n, (x) => hasClass(x, 'zr-cfg-title') && textOf(x) === 'cfgDataDir').length === 1)[0])
  && tips().some((n) => textOf(n).includes('cfgDataDirHint')))
check('旧的常驻大段说明已移除（分区描述与帮助段落不直接展开）',
  findAll(rendered, (n) => hasClass(n, 'zr-cfg-section-desc') || hasClass(n, 'zr-cfg-help')).length === 0)
check('问号提示带焦点与无障碍属性，气泡内承载说明文本',
  tips().length >= 10 && tips().every((n) => n.props.tabIndex === 0 && n.props.role === 'note' && typeof n.props['aria-label'] === 'string' && n.props['aria-label'].length > 0
    && findAll(n, (x) => hasClass(x, 'zr-cfg-tip-bubble') && x.props.role === 'tooltip' && textOf(x) === n.props['aria-label']).length === 1))
check('问号气泡使用视口 fixed 定位并监听悬停与键盘聚焦',
  /\.zr-cfg-tip-bubble\{display:none;position:fixed;left:8px;top:8px;z-index:80;/.test(clientSrc)
  && tips().every((n) => typeof n.props.onMouseEnter === 'function' && typeof n.props.onFocus === 'function'))
{
  const tipNode = tips().find((n) => textOf(n).includes('cfgToolDisclosureHint'))
  const previousWidth = window.innerWidth
  const previousHeight = window.innerHeight
  window.innerWidth = 800
  window.innerHeight = 700
  const bubble = { style: { display: '', visibility: '' }, getBoundingClientRect: () => ({ left: 0, top: 0, right: 320, bottom: 100, width: 320, height: 100 }) }
  const hostAt = (left, top) => ({
    querySelector: (selector) => (selector === '.zr-cfg-tip-bubble' ? bubble : null),
    getBoundingClientRect: () => ({ left, top, right: left + 15, bottom: top + 15, width: 15, height: 15 }),
  })
  tipNode?.props.onMouseEnter?.({ currentTarget: hostAt(500, 620) })
  check('底部问号气泡空间不足时翻到上方并横向夹在视口内',
    Boolean(tipNode) && bubble.style.top === '514px' && bubble.style.left === '472px'
    && bubble.style.display === '' && bubble.style.visibility === '',
    JSON.stringify(bubble.style))
  tipNode?.props.onFocus?.({ currentTarget: hostAt(50, 100) })
  check('顶部问号气泡默认显示在下方并与触发点左对齐',
    bubble.style.top === '121px' && bubble.style.left === '50px',
    JSON.stringify(bubble.style))
  window.innerWidth = previousWidth
  if (previousHeight === undefined) delete window.innerHeight
  else window.innerHeight = previousHeight
}
for (const key of ['cfgEmbeddingModelHint', 'cfgEmbeddingBaseUrlHint', 'cfgEmbeddingBatchHint', 'cfgIndexDirOverrideHint', 'cfgDataDirHint', 'cfgSemanticIndexFulltextHint', 'cfgSemanticAutoUpdateHint', 'cfgSemanticAutoUpdateIntervalHint', 'cfgModelsHint', 'cfgEffortHint']) {
  check(`说明 ${key} 收起在问号提示中`, tips().some((n) => textOf(n).includes(key)))
}
check('设置页左上角有返回会话按钮（带左箭头、提示与可访问文本）', (() => {
  const button = findAll(rendered, (n) => n.type === 'button' && hasClass(n, 'zr-panel-back'))[0]
  return Boolean(button) && textOf(button).includes('returnToSession') && textOf(button).includes('‹') && button.props.title === 'returnToSessionTitle' && typeof button.props.onClick === 'function'
    && String(button.props.className).includes('zr-panel-back')
})())
{
  const button = findAll(rendered, (n) => n.type === 'button' && hasClass(n, 'zr-panel-back'))[0]
  layoutCalls.length = 0
  fire(button, 'onClick', {})
  check('点击返回会话调用 layout.selectPanel(null)，不切换当前会话', layoutCalls.length === 1 && layoutCalls[0] === null)
}

/* ---------------------- 场景 2：编辑各字段并保存 ---------------------- */
postedBodies = []
const modelInput = inputByValue('BAAI/bge-m3')[0]
fire(modelInput, 'onChange', { target: { value: 'custom/model-v2' } })
const urlInput = inputByValue('https://api.siliconflow.cn/v1')[0]
fire(urlInput, 'onChange', { target: { value: '  https://embed.example.com/v1  ' } })
fire(byId('zr-cfg-embedding-batch')[0], 'onChange', { target: { value: '64' } })
await settle()
fire(checkboxByLabel('cfgIndexDirOverrideLabel'), 'onChange', { target: { checked: true } })
await settle()
const dirInput = findAll(rendered, (n) => n.type === 'input' && n.props.placeholder === 'cfgSemanticIndexDirPlaceholder')[0]
check('开启单独索引位置后才显示目录输入框', Boolean(dirInput))
fire(dirInput, 'onChange', { target: { value: ' D:/zotero-index  ' } })
await settle()
fire(checkboxByLabel('cfgSemanticIndexFulltext'), 'onChange', { target: { checked: true } })
await settle()
fire(checkboxByLabel('cfgSemanticAutoUpdate'), 'onChange', { target: { checked: true } })
await settle()
const intervalInput1 = findAll(rendered, (n) => n.type === 'input' && n.props.placeholder === 'cfgSemanticAutoUpdateIntervalPlaceholder')[0]
fire(intervalInput1, 'onChange', { target: { value: ' 30m ' } })
await settle()
fire(checkboxByLabel('cfgToolsAllowPermanentDelete'), 'onChange', { target: { checked: true } })
await settle()
fire(checkboxByLabel('cfgToolDisclosure'), 'onChange', { target: { checked: true } })
await settle()
check('合法输入后 dirty 提示出现', allText().includes('configDirty'))
const saveBtn1 = buttonByKey('saveConfig')
fire(saveBtn1, 'onClick', { preventDefault() {} })
await settle()
const body1 = postedBodies[0]
check('保存发出 POST /config 一次', postedBodies.length === 1)
if (body1) {
  check('payload：embeddingModel 已 trim 保存', body1.embeddingModel === 'custom/model-v2', String(body1.embeddingModel))
  check('payload：embeddingBaseUrl 已 trim 保存', body1.embeddingBaseUrl === 'https://embed.example.com/v1', String(body1.embeddingBaseUrl))
  check('payload：embeddingBatchSize 为数字 64（非字符串）', body1.embeddingBatchSize === 64 && typeof body1.embeddingBatchSize === 'number', `${typeof body1.embeddingBatchSize} ${JSON.stringify(body1.embeddingBatchSize)}`)
  check('payload：semanticIndexDir 已 trim 保存绝对路径', body1.semanticIndexDir === 'D:/zotero-index', String(body1.semanticIndexDir))
  check('payload：semanticIndexFulltext 为布尔 true', body1.semanticIndexFulltext === true)
  check('payload：semanticAutoUpdate 为布尔 true', body1.semanticAutoUpdate === true)
  check('payload：semanticAutoUpdateInterval 已 trim 提交', body1.semanticAutoUpdateInterval === '30m', String(body1.semanticAutoUpdateInterval))
  check('payload：toolsAllowPermanentDelete 为布尔 true', body1.toolsAllowPermanentDelete === true)
  check('payload：toolDisclosure 开启后为 on-demand 字符串', body1.toolDisclosure === 'on-demand', String(body1.toolDisclosure))
  check('payload 保留旧字段（既有字段不丢失，缺省项由表单默认补齐）', body1.zoteroDataDir === 'D:/Zotero' && body1.dataDir === '' && body1.mineruMode === 'none'
    && body1.mineruLocalUrl === '' && body1.mineruTokenEnv === ''
    && body1.mineruAutoOnScanned === true && body1.cloudApiKeyEnv === 'ZOTERO_API_KEY' && body1.cloudUserID === '123456'
    && body1.embeddingApiKeyEnv === 'SILICONFLOW_API_KEY', JSON.stringify(body1))
  check('payload 保留 features 覆盖', JSON.stringify(body1.features) === JSON.stringify(serverConfig.features), JSON.stringify(body1.features))
  check('payload 不含密钥明文字段', !JSON.stringify(body1).includes(SECRET_EMBED) && !('embeddingApiKey' in body1))
  check('保存后显示 configSaved 提示且不再 dirty', allText().includes('configSaved') && !allText().includes('configDirty'))
} else {
  check('保存请求体存在', false)
}
check('保存后渲染未泄露密钥', !allText().includes(SECRET_EMBED))

/* ---------------------- 场景 3：批大小留空 / 非法 / 边界 ---------------------- */
async function tryBatch(rawValue, expectPayload, expectDefaultHint) {
  postedBodies = []
  const input = byId('zr-cfg-embedding-batch')[0]
  if (!input) { check(`batch=${JSON.stringify(rawValue)} 输入存在`, false); return }
  fire(input, 'onChange', { target: { value: rawValue } })
  await settle()
  const after = byId('zr-cfg-embedding-batch')[0]
  if (['', ' ', 'abc', '0', '257', '1.5', '-3', '1e2'].includes(rawValue)) {
    const hasHint = expectDefaultHint === 'empty' ? allText().includes('cfgEmbeddingBatchEmpty') : (expectDefaultHint === 'invalid' ? allText().includes('cfgEmbeddingBatchInvalid') : (!allText().includes('cfgEmbeddingBatchInvalid') && !allText().includes('cfgEmbeddingBatchEmpty') && allText().includes('cfgEmbeddingBatchHint')))
    check(`batch=${JSON.stringify(rawValue)} 有可读提示（${expectDefaultHint === 'empty' ? '留空用默认' : (expectDefaultHint === 'invalid' ? '1–256 整数' : '正常说明')}）`, hasHint, `empty=${allText().includes('cfgEmbeddingBatchEmpty')} invalid=${allText().includes('cfgEmbeddingBatchInvalid')} hint=${allText().includes('cfgEmbeddingBatchHint')}`)
    if (expectDefaultHint === 'invalid') check(`batch=${JSON.stringify(rawValue)} 标记 aria-invalid`, after?.props['aria-invalid'] === 'true')
    if (expectDefaultHint === 'empty') check(`batch=${JSON.stringify(rawValue)} 空值给出可读警告`, after?.props['aria-invalid'] === 'true' || allText().includes('cfgEmbeddingBatchEmpty'))
  } else {
    check(`batch=${JSON.stringify(rawValue)} 合法输入无警告`, !allText().includes('cfgEmbeddingBatchInvalid') && !allText().includes('cfgEmbeddingBatchEmpty') && after?.props['aria-invalid'] !== 'true')
  }
  const saveBtn = buttonByKey('saveConfig')
  if (!saveBtn) { check(`batch=${JSON.stringify(rawValue)} 有保存按钮`, false); return }
  try { fire(saveBtn, 'onClick', { preventDefault() {} }) } catch (e) { check(`batch=${JSON.stringify(rawValue)} 点击保存不抛异常`, false, e.message); return }
  await settle()
  const body = postedBodies[0]
  check(`batch=${JSON.stringify(rawValue)} 保存 payload=${expectPayload} 且为数字`, Boolean(body) && body.embeddingBatchSize === expectPayload && typeof body.embeddingBatchSize === 'number', `got=${JSON.stringify(body?.embeddingBatchSize)} (${typeof body?.embeddingBatchSize})`)
}
await tryBatch('', 32, 'empty')
await tryBatch('abc', 32, 'invalid')
await tryBatch('0', 32, 'invalid')
await tryBatch('257', 32, 'invalid')
await tryBatch('1.5', 32, 'invalid')
await tryBatch('-3', 32, 'invalid')
await tryBatch('1', 1, 'valid')
await tryBatch('256', 256, 'valid')
await tryBatch('  48  ', 48, 'valid')
await tryBatch('1e2', 32, 'invalid')
await tryBatch(' ', 32, 'empty')

/* ---------------------- 场景 4：布尔关闭 / key 变更提示 ---------------------- */
postedBodies = []
// 当前 draft 有 key present=true、fulltext=true、perm=true；把两个开关关掉，并改 env 名
const envInput = inputByValue('SILICONFLOW_API_KEY')[0]
fire(envInput, 'onChange', { target: { value: 'MY_EMBED_KEY' } })
await settle()
check('改嵌入 key 变量名后提示保存后生效（不误报已读到）', allText().includes('cfgEnvUnsaved'))
fire(checkboxByLabel('cfgSemanticIndexFulltext'), 'onChange', { target: { checked: false } })
await settle()
fire(checkboxByLabel('cfgSemanticAutoUpdate'), 'onChange', { target: { checked: false } })
await settle()
const intervalInput2 = findAll(rendered, (n) => n.type === 'input' && n.props.placeholder === 'cfgSemanticAutoUpdateIntervalPlaceholder')[0]
fire(intervalInput2, 'onChange', { target: { value: ' inf ' } })
await settle()
fire(checkboxByLabel('cfgToolsAllowPermanentDelete'), 'onChange', { target: { checked: false } })
await settle()
fire(checkboxByLabel('cfgToolDisclosure'), 'onChange', { target: { checked: false } })
await settle()
fire(buttonByKey('saveConfig'), 'onClick', { preventDefault() {} })
await settle()
const body2 = postedBodies[0]
check('关闭开关后提交布尔 false', Boolean(body2) && body2.semanticIndexFulltext === false && body2.toolsAllowPermanentDelete === false)
check('自动更新关闭后提交布尔 false', Boolean(body2) && body2.semanticAutoUpdate === false)
check('自定义检查间隔 inf 随保存提交', Boolean(body2) && body2.semanticAutoUpdateInterval === 'inf', String(body2?.semanticAutoUpdateInterval))
check('按需披露关闭后提交 eager 字符串', Boolean(body2) && body2.toolDisclosure === 'eager', String(body2?.toolDisclosure))
check('改过的 embedding 环境变量名 trim 后提交', Boolean(body2) && body2.embeddingApiKeyEnv === 'MY_EMBED_KEY')

/* ---------------------- 场景 5：模型选择器始终列出完整目录 ---------------------- */
const comboInputs = (placeholder) => findAll(rendered, (n) => n.type === 'input' && n.props.role === 'combobox' && n.props.placeholder === placeholder)
const listedOptions = () => findAll(rendered, (n) => n.type === 'button' && n.props.role === 'option')
const optionWithId = (id) => listedOptions().find((button) => findAll(button, (n) => hasClass(n, 'zr-cfg-combo-id') && textOf(n) === id).length > 0)
check('模型选择不再使用会按输入值筛选的原生 datalist', !clientSrc.includes('<datalist') && !clientSrc.includes('list: zr-cfg-')
  && !findAll(rendered, (n) => n.type === 'datalist').length)
{
  const providerInput0 = comboInputs('cfgProviderPlaceholder')[0]
  check('已保存的指定模型回显在模型中', Boolean(providerInput0) && providerInput0.props.value === 'p1' && comboInputs('cfgModelPlaceholder')[0]?.props.value === 'm1')
  fire(providerInput0, 'onClick', {})
  await settle()
  const options = listedOptions()
  check('展开服务商选框显示全部已配置服务商，不按当前值 p1 筛选', options.length === catalogProviders.length
    && catalogProviders.every((p) => options.some((b) => textOf(b).includes(p.id))) && providerInput0.props['aria-expanded'] !== undefined)
  fire(optionWithId('opencode-go'), 'onClick', {})
  await settle()
  check('选择新服务商后回填服务商，旧服务商的模型被清空', comboInputs('cfgProviderPlaceholder')[0]?.props.value === 'opencode-go'
    && comboInputs('cfgModelPlaceholder')[0]?.props.value === '')
  const modelInput = comboInputs('cfgModelPlaceholder')[0]
  fire(modelInput, 'onChange', { target: { value: 'deepseek-v4.1-flash' } })
  await settle()
  const modelOptions = listedOptions()
  check('模型输入 deepseek-v4.1-flash 时仍列出该服务商全部模型，而不是只留完全匹配项', modelOptions.length === catalogModels['opencode-go'].length
    && catalogModels['opencode-go'].every((m) => modelOptions.some((b) => textOf(b).includes(m.id))), modelOptions.map(textOf).join(','))
  check('输入内容保留原样，不被下拉强制改写', comboInputs('cfgModelPlaceholder')[0]?.props.value === 'deepseek-v4.1-flash')
  fire(optionWithId('gpt-companion'), 'onClick', {})
  await settle()
  check('点击任意模型可回填，展开列表收起', comboInputs('cfgModelPlaceholder')[0]?.props.value === 'gpt-companion' && listedOptions().length === 0)
  check('未公布思考档位的模型给出明确说明，不把通用兜底冒充模型能力',
    Boolean(findAll(rendered, (n) => hasClass(n, 'zr-cfg-hint') && textOf(n) === 'cfgEffortFallback')[0]))
}
/* ---------------------- 场景 5b：按模型能力选择思考程度并保存 ---------------------- */
{
  const modelInput5 = comboInputs('cfgModelPlaceholder')[0]
  // 先选回 p1：当前是 opencode-go / gpt-companion，目录里没有 m2。
  fire(comboInputs('cfgProviderPlaceholder')[0], 'onClick', {})
  await settle()
  fire(optionWithId('p1'), 'onClick', {})
  await settle()
  fire(comboInputs('cfgModelPlaceholder')[0], 'onClick', {})
  await settle()
  fire(optionWithId('m2'), 'onClick', {})
  await settle()
  const sel = byId('zr-cfg-effort-translate')[0]
  check('选择公布了推理档位的模型后显示思考程度下拉',
    Boolean(sel) && sel.type === 'select' && sel.props.value === '' && sel.props['aria-label'] === 'cfgColumnEffort')
  const opts = sel ? findAll(sel, (n) => n.type === 'option') : []
  check('档位仅来自该模型的 reasoning.efforts，并带模型默认项',
    opts.map((o) => o.props.value).join(',') === ',low,medium,high' && textOf(opts[0]) === 'cfgEffortDefault',
    opts.map((o) => `${o.props.value}:${textOf(o)}`).join(','))
  check('未公布档位的另一模型不受影响，其下拉仅含通用兜底并标注',
    Boolean(byId('zr-cfg-effort-explain')[0]) === false)
  fire(byId('zr-cfg-effort-translate')[0], 'onChange', { target: { value: 'high' } })
  await settle()
  check('选择 high 后下拉值与摘要同步更新',
    byId('zr-cfg-effort-translate')[0].props.value === 'high'
    && textOf(detailsBySummary('cfgModels')).includes('cfgSummaryPickEffort'))
  // 改选另一服务商/模型：旧档位不在新模型公布列表中，应被清空。
  const providerInput5 = comboInputs('cfgProviderPlaceholder')[0]
  fire(providerInput5, 'onClick', {})
  await settle()
  fire(optionWithId('second'), 'onClick', {})
  await settle()
  check('切换服务商后旧模型与不支持的档位一并清空', comboInputs('cfgModelPlaceholder')[0].props.value === ''
    && byId('zr-cfg-effort-translate')[0] === undefined)
  // 切回并恢复 high；随后切到同服务商下不支持的模型 m1，档位清空。
  fire(comboInputs('cfgProviderPlaceholder')[0], 'onClick', {})
  await settle()
  fire(optionWithId('p1'), 'onClick', {})
  await settle()
  fire(comboInputs('cfgModelPlaceholder')[0], 'onClick', {})
  await settle()
  fire(optionWithId('m2'), 'onClick', {})
  await settle()
  fire(byId('zr-cfg-effort-translate')[0], 'onChange', { target: { value: 'medium' } })
  await settle()
  fire(comboInputs('cfgModelPlaceholder')[0], 'onClick', {})
  await settle()
  fire(optionWithId('m1'), 'onClick', {})
  await settle()
  check('切到同服务商未公布档位的模型时清掉旧档位并显示兜底说明',
    Boolean(byId('zr-cfg-effort-translate')[0]) && byId('zr-cfg-effort-translate')[0].props.value === ''
    && findAll(rendered, (n) => hasClass(n, 'zr-cfg-hint') && textOf(n) === 'cfgEffortFallback').length === 1)
  // 再切回 m2 并选择 high 保存。
  fire(comboInputs('cfgModelPlaceholder')[0], 'onClick', {})
  await settle()
  fire(optionWithId('m2'), 'onClick', {})
  await settle()
  fire(byId('zr-cfg-effort-translate')[0], 'onChange', { target: { value: 'high' } })
  await settle()
  postedBodies = []
  fire(buttonByKey('saveConfig'), 'onClick', { preventDefault() {} })
  await settle()
  check('保存载荷带所选思考档位 high 且不混入界面专用字段',
    postedBodies[0]?.features?.translate?.provider === 'p1' && postedBodies[0]?.features?.translate?.model === 'm2'
    && postedBodies[0]?.features?.translate?.reasoningEffort === 'high'
    && !Object.keys(postedBodies[0]?.features?.translate ?? {}).some((k) => !['provider', 'model', 'reasoningEffort'].includes(k)))
  // 跟随当前会话：清空 provider/model/effort。
  const followRadios = findAll(rendered, (n) => n.type === 'input' && n.props.name === 'zr-cfg-mode-translate')
  fire(followRadios[0], 'onChange', {})
  await settle()
  postedBodies = []
  fire(buttonByKey('saveConfig'), 'onClick', { preventDefault() {} })
  await settle()
  const t5 = postedBodies[0]?.features?.translate
  check('改回跟随当前会话时清空模型和思考档位覆盖', t5?.provider === '' && t5?.model === '' && t5?.reasoningEffort === '')
  fire(followRadios[1] || findAll(rendered, (n) => n.type === 'input' && n.props.name === 'zr-cfg-mode-translate')[1], 'onChange', {})
  await settle()
}
{
  const explainRadios = findAll(rendered, (n) => n.type === 'input' && n.props.name === 'zr-cfg-mode-explain')
  fire(explainRadios[1], 'onChange', {})
  await settle()
  const providerInputs = comboInputs('cfgProviderPlaceholder')
  check('解释功能选择「指定模型」后同样展示完整服务商目录', providerInputs.length === 2)
  fire(providerInputs[1], 'onClick', {})
  await settle()
  check('第二个功能的供应商下拉同样不被当前输入筛选', listedOptions().length === catalogProviders.length)
  fire(optionWithId('second'), 'onClick', {})
  await settle()
  const secondModels = comboInputs('cfgModelPlaceholder')
  check('第二个功能的模型下拉列出该供应商全部目录', secondModels.length === 2 && secondModels[1].props.value === '')
  fire(secondModels[1], 'onClick', {})
  await settle()
  const modelOptions = listedOptions()
  check('未输入模型时显示第二供应商全部模型', modelOptions.length === catalogModels.second.length
    && catalogModels.second.every((m) => modelOptions.some((b) => textOf(b).includes(m.id))))
  fire(optionWithId('second-model-2'), 'onClick', {})
  await settle()
  postedBodies = []
  fire(buttonByKey('saveConfig'), 'onClick', { preventDefault() {} })
  await settle()
  const selected = postedBodies[0]?.features
  // 前面的 5b 把 translate 留回「指定模型」模式（provider/model 为空）；这里验证它保持为空，不残留旧档位。
check('模型选择按服务商/模型写入保存载荷，未选档位时提交空串',
    selected?.translate?.provider === '' && selected?.translate?.model === ''
    && selected?.explain?.provider === 'second' && selected?.explain?.model === 'second-model-2'
    && selected?.translate?.reasoningEffort === '' && selected?.explain?.reasoningEffort === '', JSON.stringify(selected))
}

/* ---------------------- 场景 5c：API key 可视化录入（只进 .env 请求，不进配置草稿） ---------------------- */
{
  const password = findAll(rendered, (n) => n.type === 'input' && n.props.type === 'password')
  check('三个密钥区都定义了密码框，不预填值、不回显已保存密钥（MinerU 仅云端模式显示）',
    clientSrc.includes("slot: 'mineru'") && clientSrc.includes("slot: 'cloud'") && clientSrc.includes("slot: 'embedding'")
    && password.length === 2 && password.every((n) => n.props.value === '' && n.props.autoComplete === 'new-password')
    && findAll(rendered, (n) => n.type === 'input' && n.props.type === 'password' && String(n.props.value ?? '') !== '').length === 0)
  check('密码框与变量名左右成组（每个 .zr-cfg-cred 含两个字段）',
    findAll(rendered, (n) => hasClass(n, 'zr-cfg-cred')).every((group) => findAll(group, (n) => hasClass(n, 'zr-cfg-field')).length === 2))
  // 高级选项中的 permanent delete / disclosure 开关存在；mineru 默认 none，所以只在 cloud + embedding 两处录入。
  const secret1 = 'sk-ui-embed-secret-ONLY-TEMP'
  const secret2 = 'sk-ui-cloud-secret-ONLY-TEMP'
  const embPwd = findAll(detailsBySummary('cfgSemantic'), (n) => n.type === 'input' && n.props.type === 'password')[0]
  const cloudPwd = findAll(detailsBySummary('cfgCloud'), (n) => n.type === 'input' && n.props.type === 'password')[0]
  fire(embPwd, 'onChange', { target: { value: secret1 } })
  await settle()
  fire(cloudPwd, 'onChange', { target: { value: `  ${secret2}  ` } })
  await settle()
  check('输入密钥后提示有未保存改动，但页面文本不出现密钥', allText().includes('configDirty') && !allText().includes(secret1) && !allText().includes(secret2))
  check('表单提示包含密钥只写入 .env 与重启生效的说明', allText().includes('cfgKeyPlaceholder') || clientSrc.includes('保存时自动写入 ~/.dsh/.env'))
  postedBodies = []
  fire(buttonByKey('saveConfig'), 'onClick', { preventDefault() {} })
  await settle()
  const body5c = postedBodies[0] ?? {}
  check('保存请求单独携带 envKeyWrites，密钥值 trim 后只在这里出现（沿用场景 4 改过的变量名 MY_EMBED_KEY）',
    Array.isArray(body5c.envKeyWrites) && body5c.envKeyWrites.length === 2
    && body5c.envKeyWrites.find((w) => w.name === 'MY_EMBED_KEY')?.value === secret1
    && body5c.envKeyWrites.find((w) => w.name === 'ZOTERO_API_KEY')?.value === secret2
    && body5c.envKeyWrites.every((w) => w.overwrite === false), JSON.stringify(body5c.envKeyWrites?.map((w) => ({ name: w.name, overwrite: w.overwrite }))))
  check('配置字段中不含任何密钥明文或 envKeyWrites 嵌套副本',
    !Object.keys(body5c).filter((k) => k !== 'envKeyWrites').some((k) => JSON.stringify(body5c[k] ?? '').includes(secret1) || JSON.stringify(body5c[k] ?? '').includes(secret2)))
  check('保存成功后密码框被清空，页面和错误区域不残留密钥', findAll(rendered, (n) => n.type === 'input' && n.props.type === 'password').every((n) => n.props.value === '')
    && !allText().includes(secret1) && !allText().includes(secret2))
  check('保存后提示 configSavedEnv（已写入 .env，重启生效）', allText().includes('configSavedEnv'))
  check('保存后文件已存在提示来自后端元数据，不误报当前进程已加载', textOf(detailsBySummary('cfgSemantic')).includes('cfgEnvInFile')
    && !textOf(detailsBySummary('cfgSemantic')).includes('cfgEnvPresent'))
  // 同名已存在于 .env：显示替换确认框，未勾选不提交 overwrite。
  const embPwd2 = findAll(detailsBySummary('cfgSemantic'), (n) => n.type === 'input' && n.props.type === 'password')[0]
  const updatedValue = 'new-value-for-existing'
  fire(embPwd2, 'onChange', { target: { value: updatedValue } })
  await settle()
  const credConfirm = findAll(detailsBySummary('cfgSemantic'), (n) => hasClass(n, 'zr-cfg-cred-confirm'))[0]
  check('已存在的同名变量输入新值时出现「替换」勾选框，默认不勾选',
    Boolean(credConfirm) && findAll(credConfirm, (n) => n.type === 'input' && n.props.type === 'checkbox').length === 1
    && findAll(credConfirm, (n) => n.type === 'input')[0].props.checked === false)
  postedBodies = []
  fire(buttonByKey('saveConfig'), 'onClick', { preventDefault() {} })
  await settle()
  check('未确认替换时 overwrite=false 且不泄漏密钥', postedBodies[0]?.envKeyWrites?.length === 1 && postedBodies[0].envKeyWrites[0].overwrite === false
    && postedBodies[0].envKeyWrites[0].name === 'MY_EMBED_KEY')
  // 后端对已存在且未确认的变量按设计返回 409（真实行为由 check-env-store.mjs 覆盖）；
  // 这里在假后端里模拟该错误，验证界面显示错误且保留密钥草稿以便用户确认。
  // 假后端模拟真实服务端的 409：默认拒绝未确认的同名替换，不修改 serverConfig。
  const embPwd2Again = findAll(detailsBySummary('cfgSemantic'), (n) => n.type === 'input' && n.props.type === 'password')[0]
  check('模拟拒绝前密码草稿仍在', embPwd2Again?.props.value === updatedValue, String(embPwd2Again?.props.value))
  fire(buttonByKey('saveConfig'), 'onClick', { preventDefault() {} })
  await settle()
  check('后端拒绝未确认的替换时显示错误且保留密钥草稿（密码框未清空、值不进入文本）',
    allText().includes('变量已存在，未覆盖') && findAll(detailsBySummary('cfgSemantic'), (n) => n.type === 'input' && n.props.type === 'password')[0].props.value === updatedValue
    && !allText().includes(updatedValue))
  const embPwd3 = findAll(detailsBySummary('cfgSemantic'), (n) => n.type === 'input' && n.props.type === 'password')[0]
  const confirmBox2 = findAll(detailsBySummary('cfgSemantic'), (n) => hasClass(n, 'zr-cfg-cred-confirm'))[0]
  const confirmInput = findAll(confirmBox2, (n) => n.type === 'input')[0]
  fire(confirmInput, 'onChange', { target: { checked: true } })
  await settle()
  postedBodies = []
  fire(buttonByKey('saveConfig'), 'onClick', { preventDefault() {} })
  await settle()
  check('勾选确认后 overwrite=true，且仍不回显/提交到其它配置字段',
    postedBodies[0]?.envKeyWrites?.[0]?.overwrite === true && postedBodies[0].envKeyWrites[0].name === 'MY_EMBED_KEY'
    && !JSON.stringify({ ...postedBodies[0], envKeyWrites: undefined }).includes(updatedValue))
  // 后端拒绝（同名未确认）时显示错误且保留用户输入以便修正，不清空密码框。
  fire(buttonByKey('discardChanges'), 'onClick', {})
  await settle()
  check('放弃修改重新加载后清空密码草稿', findAll(rendered, (n) => n.type === 'input' && n.props.type === 'password').every((n) => n.props.value === ''))
}

/* ---------------------- 场景 6：已保存的写回授权不按 Server-ID 变化误报 ---------------------- */
mockLocalKey = { authorized: true, savedAt: '2026-12-09T12:05:11.572Z', serverId: 'OLD_SERVER', currentServerId: 'NEW_SERVER', matches: false }
fire(buttonByKey('discardChanges'), 'onClick', {})
await settle()
check('已保存授权即使 Zotero Server-ID 变化，检查卡仍显示「已授权，可以写回批注」',
  allText().includes('cfgCheckWriteOk') && !allText().includes('cfgCheckWriteOther'))
check('本地授权状态只显示已授权和日期，不显示实例不匹配/未确认警告',
  allText().includes('localKeyReady') && !allText().includes('localKeyMismatch') && !allText().includes('localKeyUnknown'))
check('授权继续使用已保存的 key，仅真正 401 失效才清理并重新授权',
  fs.readFileSync(path.join(root, 'host', 'annotations.js'), 'utf8').includes('if (typeof saved?.key === \'string\' && saved.key) return saved.key')
  && clientSrc.includes('localKeyReady: \'已授权（保存于 {{date}}）\''))

/* ---------------------- 场景 7：语义索引状态按真实自建/只读情况显示 ---------------------- */
{
  const missingHint = findAll(rendered, (n) => hasClass(n, 'zr-cfg-index-status') && n.props['data-state'] === 'missing')[0]
  check('仅配置了只读复用的旧索引时：仍明确显示自建索引未建立', Boolean(missingHint) && textOf(missingHint).includes('cfgSemanticIndexOwnMissingHint'))
  mockSemanticIndex = { ...mockSemanticIndex, ownExists: true, ownFormat: false, passages: 4572, items: 545, embedderId: 'openai:BAAI/bge-m3', dim: 1024, reuse: { path: 'D:/Zotero/sematic-database/zoteus-search-index.sqlite', exists: true, readable: true, items: 545, passages: 4572, embedderId: 'openai:BAAI/bge-m3', dim: 1024, compatible: true } }
  fire(buttonByKey('discardChanges'), 'onClick', {})
  await settle()
  check('同目录只有旧 Zoteus 库（无自建格式）→ 仍报自建未建成，并单独列出只读复用状态',
    Boolean(findAll(rendered, (n) => hasClass(n, 'zr-cfg-index-status') && n.props['data-state'] === 'missing')[0])
    && Boolean(findAll(rendered, (n) => hasClass(n, 'zr-cfg-index-status') && n.props['data-state'] === 'reuse')[0])
    && allText().includes('cfgSemanticIndexReuseOk') && allText().includes('cfgSemanticIndexReuseHint'))
  mockSemanticIndex = { ...mockSemanticIndex, ownExists: true, ownFormat: true, indexedPassages: 4572, compatible: true, lastBuiltAt: '2026-12-17T10:00:00Z', reuse: null }
  fire(buttonByKey('discardChanges'), 'onClick', {})
  await settle()
  check('自建索引建成后显示已建成、条目/段落计数和路径', (() => {
    const box = findAll(rendered, (n) => hasClass(n, 'zr-cfg-index-status') && n.props['data-state'] === 'built')[0]
    return Boolean(box) && textOf(box).includes('cfgSemanticIndexStateBuilt') && textOf(box).includes('cfgSemanticIndexWhere')
  })())
  mockSemanticIndex = { ...mockSemanticIndex, compatible: false, embedderId: 'openai:other-model' }
  fire(buttonByKey('discardChanges'), 'onClick', {})
  await settle()
  check('自建索引嵌入器不匹配时显示需要重建并给出原因', Boolean(findAll(rendered, (n) => hasClass(n, 'zr-cfg-index-status') && n.props['data-state'] === 'incompatible')[0])
    && allText().includes('cfgSemanticIndexIncompatibleHint'))
  mockSemanticIndex = { ...mockSemanticIndex, indexedPassages: 0, passages: 0, items: 0, compatible: true }
  fire(buttonByKey('discardChanges'), 'onClick', {})
  await settle()
  check('自建索引尚无向量时显示空索引状态', Boolean(findAll(rendered, (n) => hasClass(n, 'zr-cfg-index-status') && n.props['data-state'] === 'empty')[0])
    && allText().includes('cfgSemanticIndexEmptyHint'))
  mockSemanticIndex = { ...mockSemanticIndex, corrupt: true }
  fire(buttonByKey('discardChanges'), 'onClick', {})
  await settle()
  check('自建索引文件损坏时显示需要重建', Boolean(findAll(rendered, (n) => hasClass(n, 'zr-cfg-index-status') && n.props['data-state'] === 'corrupt')[0])
    && allText().includes('cfgSemanticIndexCorruptHint'))
}
/* ---------------------- 场景 8：设置页手动确认首次构建 / 迁移旧索引 ---------------------- */
{
  mockLegacyMigration = { available: true, path: 'D:/Zotero/sematic-database/zoteus-search-index.sqlite', items: 545, passages: 4572, fulltextPassages: 3079, embedderId: 'openai:BAAI/bge-m3', dim: 1024 }
  mockIndexJob = { running: false, action: '', startedAt: 0, finishedAt: 0, error: '', result: null }
  fire(buttonByKey('discardChanges'), 'onClick', {})
  await settle()
  check('旧索引可迁移时显示条目/段落数、迁移按钮与说明，不自动执行',
    allText().includes('cfgSemanticMigrateSummary') && allText().includes('cfgSemanticMigrateButton')
    && allText().includes('cfgSemanticMigrateNote') && postedIndexActions.length === 0)
  postedIndexActions = []
  fire(buttonByKey('cfgSemanticMigrateButton'), 'onClick', {})
  await settle()
  check('点击迁移只展开确认，不立即发请求', allText().includes('cfgSemanticMigrateConfirm') && postedIndexActions.length === 0)
  fire(buttonByKey('cfgSemanticConfirmStart'), 'onClick', {})
  await settle()
  check('确认迁移后向 host 发出 migrate-legacy，并显示进行中状态', postedIndexActions.join() === 'migrate-legacy'
    && allText().includes('cfgSemanticJobMigrating')
    && buttonByKey('cfgSemanticUpdateButton') === null)
  const migrateButtonWhileRunning = buttonByKey('cfgSemanticMigrateButton')
  check('任务进行中迁移按钮禁用', Boolean(migrateButtonWhileRunning?.props?.disabled))
  mockIndexJob = { running: false, action: 'migrate-legacy', startedAt: 1, finishedAt: 2, error: '', result: { importedItems: 468, importedPassages: 2487, remainingItems: 128 } }
  mockSemanticIndex = { ...mockSemanticIndex, corrupt: false, indexDir: 'D:/Zotero/sematic-database', ownExists: true, ownFormat: true, indexedPassages: 2487, passages: 2487, items: 468, embedderId: 'siliconflow:BAAI/bge-m3', dim: 1024, compatible: true, lastBuiltAt: '2026-12-17T13:00:00Z', reuse: null }
  mockLegacyMigration = null
  fire(buttonByKey('discardChanges'), 'onClick', {})
  await settle()
  check('迁移完成且还有未导入条目时显示部分完成提示与已建成状态', allText().includes('cfgSemanticMigratePartial') && allText().includes('cfgSemanticIndexStateBuilt'))
  postedIndexActions = []
  fire(buttonByKey('cfgSemanticUpdateButton'), 'onClick', {})
  await settle()
  check('已建成索引的增量更新也需确认，避免误触消耗额度', postedIndexActions.length === 0 && allText().includes('cfgSemanticUpdateNote') && Boolean(buttonByKey('cfgSemanticConfirmStart')))
  fire(buttonByKey('cfgSemanticConfirmStart'), 'onClick', {})
  await settle()
  check('确认后才发起增量更新并显示进行中状态', postedIndexActions.join() === 'update' && allText().includes('cfgSemanticJobRunning'))
  mockIndexJob = { running: false, action: 'build', startedAt: 1, finishedAt: 2, error: '测试中的额度错误', result: null }
  mockSemanticIndex = { ...mockSemanticIndex, ownExists: false, ownFormat: false, indexedPassages: 0, passages: 0, items: 0, compatible: null }
  fire(buttonByKey('discardChanges'), 'onClick', {})
  await settle()
  check('首次构建前需要确认，取消不会提交；后台错误可见且可重新确认',
    allText().includes('cfgSemanticJobFailed') && clientSrc.includes('cfgSemanticJobFailed: \'索引任务失败：{{error}}\'')
    && Boolean(buttonByKey('cfgSemanticBuildButton')))
  postedIndexActions = []
  fire(buttonByKey('cfgSemanticBuildButton'), 'onClick', {})
  await settle()
  check('点击构建只显示确认，不立即发请求', allText().includes('cfgSemanticBuildConfirm') && allText().includes('cfgSemanticBuildNote') && postedIndexActions.length === 0)
  fire(buttonByKey('cfgSemanticCancel'), 'onClick', {})
  await settle()
  check('取消后不提交并保留首次构建按钮', postedIndexActions.length === 0 && Boolean(buttonByKey('cfgSemanticBuildButton')) && !allText().includes('cfgSemanticBuildConfirm'))
  fire(buttonByKey('cfgSemanticBuildButton'), 'onClick', {})
  await settle()
  fire(buttonByKey('cfgSemanticConfirmStart'), 'onClick', {})
  await settle()
  check('确认后才向 host 发起 build', postedIndexActions.join() === 'build' && allText().includes('cfgSemanticJobRunning'))
}
const failed = results.filter((r) => !r.ok).length
console.log(`\n${failed === 0 ? '全部通过' : failed + ' 项失败'}（共 ${results.length} 项）`)
process.exitCode = failed === 0 ? 0 : 1
