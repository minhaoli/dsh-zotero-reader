/**
 * dsh-zotero-reader —— Host 半边。
 *
 * 核心立场（呼应「不要插件自己注册论文伴读」这条要求）：
 *
 *   · 插件**不维护自己的文献列表**。Zotero 库是唯一事实来源，每次检索现读库。
 *     用户在 Zotero 里新加的文献，下一次提问就能搜到，不需要在插件里再导入一次。
 *
 *   · 「在会话中识别搜出来的文章」靠**工具返回值**：search_zotero_library 每条结果都带
 *     itemKey，模型把它写成 `zotero://<key>`，前端按这个约定渲染「打开阅读」入口。
 *     插件不拦截消息、不改会话流程、不自己注册会话。
 *
 *   · 「打开一篇来阅读」靠右侧栏 tab：这里的 HTTP 路由把 PDF 字节流按 key 送出去，
 *     阅读器自己用 pdf.js 渲染。PDF 全程不出本机。
 *
 * 权限边界：插件路由挂在宿主 webServer 上，**鉴权交给宿主**（注册时传 `auth`），
 * 不再自己调 `ctx.connection.requestRejection` —— 该方法在 DSH 0.3.0 已被删除。
 * 公开路径（pdf.js 产物、客户端诊断上报）在 authPolicyFor 里显式声明 anonymous。
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { loadLibrary, loadAnnotations, loadOneItem, isLocalDataUnavailable } from './host/zotero.js'
import { extractText, searchChunks, outlineOf } from './host/pdf.js'
import { translateSelection, pickSelection } from './host/translate.js'
import { parseWithMineru, sectionsFromMarkdown } from './host/mineru.js'
import { askTool } from './host/tools.js'
import {
  readAnnotations, createAnnotation, deleteAnnotation, updateAnnotation,
  probeLocalApi, HIGHLIGHT_COLORS, setApiKeyStore,
} from './host/annotations.js'
/**
 * 云端回退：本地 Zotero 通道不在时，批注改走 api.zotero.org。
 * 判定、身份缓存、错误分类都在 host/annotations-fallback.js，这里只做接线。
 */
import {
  localChannelAbsent, writeAnnotationViaCloud, readAnnotationsViaCloud,
  updateAnnotationViaCloud, deleteAnnotationViaCloud,
  cloudWriteCapability, cloudFailureResponse, errorText, resolveCloudIdentity,
} from './host/annotations-fallback.js'
import {
  probeCloudKey, listCloudItems, getCloudItem, getCloudFile,
  listCloudAnnotations, createCloudAnnotation, cloudRequest,
  toErrorPayload, ERROR_CODES, CloudApiError,
} from './host/zotero-cloud.js'
import { searchFulltext, enrichWithPages } from './host/fulltext.js'
import { createReadTools } from './host/tools-zotero.js'
import { createFulltextTools } from './host/tools-fulltext.js'
import { createAnnotateTools } from './host/tools-annotate.js'
import { createCloudWriteTools } from './host/tools-cloud-write.js'
import { createFormatTools } from './host/tools-format.js'
import { createSemanticTools } from './host/tools-semantic.js'
import { createAutoUpdater } from './host/semantic-auto.js'
import { normalizeAutoUpdateInterval, parseAutoUpdateInterval } from './host/semantic-interval.js'
import { inspectOwnIndexAsync, validateZoteusMeta, resolveIndexDir, openReadonlyZoteusIndex, manageIndex } from './host/semantic.js'
import { createIndexJob } from './host/semantic-jobs.js'
import { inspectLegacyMigration, importLegacyIndex } from './host/semantic-legacy.js'
import { createExternalTools } from './host/tools-external.js'
import { createOnDemandRuntime } from './host/tools-disclosure.js'
import { inspectEnvFile, normalizeEnvWrites, prepareEnvWrites, commitEnvWrite, resolveEnvFilePath, EnvStoreError } from './host/env-store.js'

export const name = 'dsh-zotero-reader'
export const inject = ['tools']

/**
 * 配置 schema 转出。
 *
 * 宿主读它来**校验** profile 里这一行的 `config`（不导出时 Config inspect 里 status 是 absent）。
 * 注意它本身不会生成表单：配置整页由浏览器半边注册到左侧栏「Zotero 伴读」菜单（`main` 槽 + `sidebar.panellist`），
 * 读写走 `/zotero-reader/config`，保存由这里的 configEditor 写回 profile patch。
 * 取不到 schemastery 时它是 undefined，宿主显示「无配置」，插件功能不受影响。
 */
export { Config } from './config.js'

const ROUTE_PREFIX = '/zotero-reader'

/**
 * 哪些路径**公开**（不需要宿主认证）。其余一律交给宿主鉴权。
 *
 * DSH 0.3.0 把鉴权搬到 webServer.register 的 `auth` 选项上（WebAuthenticationRule）。
 * prefix 路由的 `auth` 覆盖整段前缀，所以这里写成函数形式按 pathname 分流：
 *   · `/vendor/*`：pdf.js 构建产物，不含任何用户数据；客户端用 fetch 取它再造 blob
 *     去 import，以前放在鉴权之前是为了绕开「拿不到放行」导致的 Failed to fetch。
 *   · `/client-log`：客户端运行时诊断上报。它必须在认证之前可达，否则「认证本身坏了」
 *     的时候连证据都送不进来 —— 这条通道就是为排查那种情况而建的。只写本机诊断
 *     文件，不读写 Zotero 数据。
 * 注意匿名**不等于**无防护：宿主仍会先跑 Host/Origin/Sec-Fetch-Site 围栏。
 */
function isPublicPath(pathname) {
  const sub = pathname.startsWith(ROUTE_PREFIX) ? pathname.slice(ROUTE_PREFIX.length) : pathname
  return sub.startsWith('/vendor/') || sub === '/client-log'
}

/**
 * 注册给 webServer 的 auth 规则（WebAuthenticationRule 的函数形式）。
 * 宿主会传一个 WebAuthRequest（含 headers/method/url/transport/signal/socket）。
 * @param {{ url?: URL } | undefined} request
 * @returns {'anonymous' | 'required'}
 */
function authPolicyFor(request) {
  const pathname = request?.url?.pathname ?? '/'
  return isPublicPath(pathname) ? 'anonymous' : 'required'
}

/**
 * 找到 pdfjs-dist 的资源文件。
 *
 * 为什么不能只写两三个固定路径：依赖可能落在完全不同的位置，
 *   · link 安装：就装在自己 <包目录>/node_modules 下
 *   · pnpm hoisted：被提升到 <profile>/node_modules（插件目录本身就在它里面）
 *   · 其它包管理器：可能在更上面某一层
 * 硬编码 `..` 只上退一级，在 hoisted 情况下会落到 `node_modules/node_modules`（实测踩过）。
 *
 * 所以用 Node 自己的解析规则（createRequire + require.resolve）：它会从插件目录
 * 沿 node_modules 逐级向上找，是这里唯一可靠的锚点。再补两个明确候选兜底。
 *
 * 用 `fileURLToPath` 而不是手工处理 `URL.pathname`：Windows 下 pathname 是
 * `/D:/%E6%96%87...` 这种形态，手工 replace + decode 容易在中文字符或盘符边界出错。
 */
async function resolvePdfjsAsset(relPath) {
  const anchorDir = path.dirname(fileURLToPath(import.meta.url))

  // ① 交给 Node 的解析器：从插件目录逐级向上找 node_modules/pdfjs-dist
  try {
    const requireHere = createRequire(path.join(anchorDir, 'noop.cjs'))
    const pkgJson = requireHere.resolve('pdfjs-dist/package.json')
    const file = path.join(path.dirname(pkgJson), relPath)
    const st = await fsp.stat(file)
    if (st.isFile()) return file
  } catch { /* 解析不到就试下面的候选 */ }

  // ② 明确候选：自己下面、上一层、再上一层
  const candidates = [
    path.join(anchorDir, 'node_modules', 'pdfjs-dist', relPath),
    path.join(anchorDir, '..', 'node_modules', 'pdfjs-dist', relPath),
    path.join(anchorDir, '..', '..', 'node_modules', 'pdfjs-dist', relPath),
  ]
  for (const file of candidates) {
    try {
      const st = await fsp.stat(file)
      if (st.isFile()) return file
    } catch { /* 试下一个 */ }
  }
  return null
}

/** 库索引缓存时长：短到新加文献能立刻被搜到，长到不必每次提问都重读 sqlite。 */
const LIBRARY_TTL_MS = 15_000

/**
 * apply 里的异常会让宿主把 fiberPhase 记成 failed，而那条堆栈默认不进任何地方。
 * 宿主列表只告诉你「失败了」，所以这里自己把它写到磁盘：插件起不来时，
 * 用户（和排查的人）能直接读到原因，而不是对着 failed 猜。
 */
function recordFailure(stage, error) {
  try {
    const dir = process.env['DSH_ZOTERO_READER_DATA'] || path.join(os.homedir(), '.dsh-zotero-reader')
    fs.mkdirSync(dir, { recursive: true })
    const line = [
      `[${new Date().toISOString()}] stage=${stage}`,
      error instanceof Error ? (error.stack ?? error.message) : String(error),
      '',
    ].join('\n')
    fs.appendFileSync(path.join(dir, 'host-error.log'), line, 'utf8')
  } catch { /* 连日志都写不了就只能放弃 */ }
  console.error(`[dsh-zotero-reader] ${stage} failed:`, error)
}

export function apply(ctx, config = {}) {
  try {
    return applyInner(ctx, config)
  } catch (error) {
    recordFailure('apply', error)
    throw error
  }
}

function applyInner(ctx, config = {}) {
  const docs = new Map()          // itemKey → 文本层缓存
  /**
   * 会话 → 该会话已经阅读过的 itemKey（按首次记录顺序，去重）。
   *
   * 隔离要求：**不同会话互不可见**。key 是归一化后的 sessionId，
   * 所以 A 对话里读过的文章不会出现在 B 对话的「本次已读」里。
   * 只有真正打开阅读器或由助手读取全文/问答/看图才会记入；普通搜索命中不记入。
   * 旧的 searched.json 只代表搜索命中，不迁移进已读记录。
   */
  const readItems = new Map()
  /** 会话 → Map(itemKey → 最近阅读时间毫秒)。 */
  const readAt = new Map()
  const state = { libraryCache: null, libraryAt: 0 }

  // 数据目录：显式配置 > 环境变量 > ~/.dsh-zotero-reader。
  // **不能**用 ctx.baseDir —— Cordis 的 proxy 属性不写进 inject 就会抛
  // `cannot get property "baseDir" without inject`（安装时实测踩过）。
  const dataDir = normalizeConfig(config).dataDir
    || process.env['DSH_ZOTERO_READER_DATA']
    || path.join(os.homedir(), '.dsh-zotero-reader')
  const cacheDir = path.join(dataDir, 'cache')
  /** 已读记录落盘位置：按会话分桶，重启后仍能取回各自的清单。 */
  const readItemsFile = path.join(dataDir, 'read-items.json')
  /** 「本次已读」每篇的最近阅读时间：{ sessionId: { key: ms } }。 */
  const readAtFile = path.join(dataDir, 'read-at.json')

  /**
   * 宿主侧诊断出口。
   *
   * 搜索记录这条链路横跨「宿主写」「前端读」两侧，写入又是静默的 ——
   * 两边分开看都正常，必须把两侧用的 key 摆进同一个日志才好判断断在哪。
   */
  const reportHostDiag = makeHostDiag(() => dataDir)


  /**
   * 启动时读回已读记录。
   * 读失败（文件不存在 / 内容坏了）就当没有，不要因为一份缓存让插件起不来。
   */
  try {
    const saved = JSON.parse(fs.readFileSync(readItemsFile, 'utf8'))
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
      for (const [id, list] of Object.entries(saved)) {
        if (Array.isArray(list)) {
          readItems.set(normalizeSessionId(id), list.filter((k) => typeof k === 'string'))
        }
      }
    }
  } catch { /* 首次运行没有这个文件，属正常 */ }
  /** 读回阅读时间；文件不存在或内容坏了就当没有（旧条目会按「无时间」沉底）。 */
  try {
    const savedAt = JSON.parse(fs.readFileSync(readAtFile, 'utf8'))
    if (savedAt && typeof savedAt === 'object' && !Array.isArray(savedAt)) {
      for (const [id, map] of Object.entries(savedAt)) {
        if (map && typeof map === 'object' && !Array.isArray(map)) {
          const inner = new Map()
          for (const [key, at] of Object.entries(map)) {
            if (typeof at === 'number' && Number.isFinite(at)) inner.set(key, at)
          }
          if (inner.size > 0) readAt.set(normalizeSessionId(id), inner)
        }
      }
    }
  } catch { /* 首次运行没有这个文件，属正常 */ }

  /**
   * 配置来源：**以宿主 config 为准**。
   *
   * 配置入口已统一到 DSH 左侧栏「Zotero 伴读」菜单页（浏览器半边用 `main` 槽 + `sidebar.panellist` 注册整页，
 * 旧的 `plugins.bundle.config` 组合包详情页槽位已不再挂表单；
   * 页面读写 `/zotero-reader/config`，保存由这里调 `ctx.configEditor.edit()`
   * 写回 profile patch，宿主随即重载插件使其生效）。
   *
   * `settings.json` 只作为旧版本（阅读器浮层直接写 json）的**只读回退**：
   * 某个字段在 config 里仍是默认值、而旧文件里有非默认值时，才用旧值补上。
   * 一旦用户通过插件页保存过一次，`writeConfig` 会把旧文件改名，
   * 回退随之失效 —— 否则「用户明确把 MinerU 改回 none」会被旧值复活。
   */
  const settings = normalizeConfig(config)
  const settingsFile = path.join(dataDir, 'settings.json')
  let legacyApplied = []
  let legacyPlaintext = false
  try {
    const legacy = JSON.parse(fs.readFileSync(settingsFile, 'utf8'))
    if (legacy && typeof legacy === 'object' && !Array.isArray(legacy)) {
      legacyApplied = applyLegacySettings(settings, legacy)
      legacyPlaintext = [legacy.mineruCloudToken, legacy.cloudApiKey]
        .some((value) => typeof value === 'string' && value.trim())
    }
  } catch { /* 没有旧文件，或内容坏了：按 config 走 */ }
  if (legacyApplied.length > 0) {
    console.warn(
      `[dsh-zotero-reader] 检测到旧的 settings.json，已作为回退值使用（${legacyApplied.join(', ')}）。`
      + '请到 DSH 左侧栏「Zotero 伴读」菜单页重新设置；'
      + '在那里保存后该文件会自动改名，不再参与读取。'
      + `（${settingsFile}）`,
    )
  }
  if (legacyPlaintext || settings.legacyMineruToken || settings.legacyCloudApiKey) {
    console.warn(
      '[dsh-zotero-reader] 检测到旧版的明文 key（mineruCloudToken / cloudApiKey），运行时已忽略。'
      + '请把值放进 ~/.dsh/.env（如 MINERU_API_TOKEN=… / ZOTERO_API_KEY=…），'
      + '并在插件页把 mineruTokenEnv / cloudApiKeyEnv 指向变量名；随后删除配置里的明文字段。',
    )
  }
  /**
   * 把「插件页表单的 patch」并进当前生效设置，交给宿主 configEditor 写回。
   *
   * 为什么不用 `fs.writeFileSync`：配置的事实来源已是 profile 的 Cordis patch，
   * 插件自己再存一份 json 就是第二个入口。configEditor 会校验完整配置、
   * 串行化写入，并让宿主重载这一行。
   */
  async function writeConfig(patch) {
    const editor = ctx.get('configEditor')
    if (!editor || typeof editor.edit !== 'function') {
      throw new Error('当前 Host 没有提供 configEditor，无法写回插件配置')
    }
    const findTarget = () => {
      const ownId = ctx.fiber?.entry?.options?.id
      return editor.entries().find((row) => ownId && row.options.id === ownId)
        ?? editor.entries().find((row) => row.options.name === 'dsh-zotero-reader')
    }
    const target = findTarget()
    if (!target) {
      throw new Error('configEditor 里找不到本插件的可编辑条目（dsh-zotero-reader）')
    }
    const currentRaw = target.options.config && typeof target.options.config === 'object'
      ? structuredClone(target.options.config)
      : {}
    const nextConfig = { ...currentRaw, ...patch }
    if (nextConfig.translateEfforts !== undefined) {
      nextConfig.translateEfforts = normalizeEfforts(nextConfig.translateEfforts)
    }
    // 表单可能只提交某个功能的一项：按功能、按字段合并，别把其它配置抹成默认值。
    if (patch.features !== undefined) {
      nextConfig.features = normalizeFeatures(nextConfig.features)
      for (const [name, row] of Object.entries(patch.features)) {
        nextConfig.features[name] = { ...(nextConfig.features[name] ?? {}), ...row }
      }
    }
    /**
     * 写回前剥掉旧明文与运行时解析值。
     *
     * 配置里只允许出现变量名（`*Env`）；明文 key 一旦被写回 YAML，
     * 「改成环境变量」就白做了。旧版本留下的明文字段顺手清掉。
     */
    for (const key of ['mineruCloudToken', 'cloudApiKey', 'mineruToken', 'embeddingApiKey', 'legacyMineruToken', 'legacyCloudApiKey']) {
      delete nextConfig[key]
    }
    await editor.edit(target, () => ({ ...nextConfig }))
    // 配置已落到 profile patch，旧 json 不再需要：改名保留，避免下次启动被回退值复活。
    try {
      if (fs.existsSync(settingsFile)) fs.renameSync(settingsFile, `${settingsFile}.migrated-${Date.now()}`)
    } catch { /* 改名失败不影响配置已保存 */ }
    return normalizeConfig(nextConfig)
  }

  /**
   * 可视化录入 API key：只把值写进 ~/.dsh/.env；配置里仍只有变量名。
   * 先在内存中完整校验配置 patch 与 .env 计划，再依次写配置与 .env；
   * .env 写入失败时恢复写配置前的 profile 配置快照，避免半成功状态。
   */
  async function saveConfigWithEnvKeys(body) {
    const patch = buildConfigPatch(body)
    const writes = normalizeEnvWrites(body.envKeyWrites)
    const filePath = resolveEnvFilePath(process.env)
    const allowedNames = new Set([
      patch.mineruTokenEnv ?? settings.mineruTokenEnv,
      patch.cloudApiKeyEnv ?? settings.cloudApiKeyEnv,
      patch.embeddingApiKeyEnv ?? settings.embeddingApiKeyEnv,
    ].filter(Boolean))
    const plan = prepareEnvWrites(filePath, writes, { processEnv: process.env, allowedNames })
    // 记录写配置前的原始值，供 .env 写入失败时回滚。
    const editor = ctx.get('configEditor')
    const beforeRaw = (() => {
      try {
        const ownId = ctx.fiber?.entry?.options?.id
        const row = editor?.entries?.().find((r) => ownId && r.options.id === ownId)
          ?? editor?.entries?.().find((r) => r.options.name === 'dsh-zotero-reader')
        const original = row?.options?.config
        return original && typeof original === 'object' ? structuredClone(original) : null
      } catch { return null }
    })()
    // 先写配置（宿主会校验完整 schema，失败不会落盘），再写 .env；避免配置文件失败后还留下无法回滚的新密钥。
    const next = await writeConfig(patch)
    if (!plan || plan.changed.length === 0) return { next, envResult: null }
    let envResult
    try {
      const commitEnv = typeof config.__commitEnvWrite === 'function' ? config.__commitEnvWrite : commitEnvWrite
      envResult = commitEnv(plan)
    } catch (error) {
      // .env 写入失败时恢复刚才的 profile 配置（若恢复也失败，原错误仍向上报告）。
      try {
        if (beforeRaw !== null && typeof editor?.edit === 'function') {
          const ownId = ctx.fiber?.entry?.options?.id
          const row = editor.entries().find((r) => ownId && r.options.id === ownId)
            ?? editor.entries().find((r) => r.options.name === 'dsh-zotero-reader')
          if (row) await editor.edit(row, () => structuredClone(beforeRaw))
        }
      } catch { /* ignore rollback failure */ }
      throw error
    }
    // 配置与 .env 都成功：同步本进程的值，使保存后的状态接口与写入结果一致；界面提示重启确保全部功能读到新值。
    for (const name of plan.saved) {
      const write = writes.find((w) => w.name === name)
      if (write) process.env[name] = write.value
    }
    return { next, envResult }
  }

  /* ------------------------------------------------------------ 库与文档 */

  let inflightLibrary = null
  /**
   * 取库索引。TTL 缓存 + 并发去重：多个工具同时调用只跑一次快照。
   */
  async function library(force = false) {
    if (!force && state.libraryCache && Date.now() - state.libraryAt < LIBRARY_TTL_MS) {
      return state.libraryCache
    }
    if (inflightLibrary) return inflightLibrary
    inflightLibrary = (async () => {
      try {
        const result = await loadLibrary(settings, cacheDir)
        state.libraryCache = result
        state.libraryAt = Date.now()
        return result
      } finally {
        inflightLibrary = null
      }
    })()
    return inflightLibrary
  }

  async function findItem(itemKey) {
    const key = String(itemKey ?? '').trim()
    if (!key) throw new Error('缺少 itemKey')
    /**
     * **先走单条精确查询，别为了一个 pdfPath 建整库索引。**
     *
     * 这里原来是 `const lib = await library()`，即每次打开一篇 PDF 都要
     * 加载/重建 588 条文献的完整索引（实测 226ms，且库越大越慢），
     * 而调用方多数只用到 `pdfPath`。
     *
     * 单条查询走同一个 sqlite 快照，所以不会读到更旧的数据；
     * 查不到（例如条目没有 PDF）再回退到整库路径，保持原来的报错语义。
     */
    try {
      const one = await loadOneItem(settings, cacheDir, key)
      if (one) {
        // 工具与 /doc 还会用到标题、作者等字段，这里补齐但不必跑整库
        const lib = state.libraryCache && Date.now() - state.libraryAt < LIBRARY_TTL_MS
          ? state.libraryCache
          : null
        const full = lib?.items.find((x) => x.itemKey === one.itemKey)
        if (full) return full
        return { ...one, creators: [], collections: [], pdfMissing: false }
      }
    } catch { /* 单条查询失败就走下面的整库路径 */ }
    const lib = await library()
    const item = lib.items.find((x) => x.itemKey === key)
    if (!item) throw new Error(`Zotero 库里找不到条目 ${key}`)
    if (!item.pdfPath) throw new Error(`条目「${item.title}」没有可读的本地 PDF 附件`)
    return item
  }

  /**
   * 取文档文本。来源优先级：
   *   1) 显式要求 MinerU → MinerU
   *   2) 本地文本层（快，页码精确）
   *   3) 文本层为空/乱码，且配了 MinerU → 自动升级到 MinerU
   * MinerU 失败不能让阅读失败：退回文本层并把原因带出去。
   */
  async function documentOf(item, options = {}) {
    const cached = docs.get(item.itemKey)
    if (cached && !options.refresh && !options.forceMineru) return cached

    const fromText = async () => {
      const e = await extractText(item.pdfPath)
      return {
        pages: e.pages,
        chunks: e.chunks,
        // pageLines 带每行字号：大纲靠字号判标题层级，比词表/行长可靠得多
        outline: outlineOf(e.pages, e.pageLines, e.bookmarks),
        source: 'pdf-text',
        scanned: e.scanned,
        pageCount: e.pageCount,
        approxPages: false,
      }
    }

    const fromMineru = async () => {
      const parsed = await parseWithMineru(item.pdfPath, settings)
      const sections = sectionsFromMarkdown(parsed.markdown)
      return {
        pages: sections.map((s) => s.text),
        // MinerU 的 md 没有可靠分页：页码按章节位置估算，对外必须标 approxPages
        chunks: sections.map((s) => ({ page: s.approxPage, text: s.text })),
        outline: sections.map((s) => ({ page: s.approxPage, title: s.title })),
        source: parsed.source,
        approxPages: true,
        scanned: false,
        markdown: parsed.markdown,
        pageCount: sections.length,
      }
    }

    let doc
    if (options.forceMineru) {
      doc = await fromMineru()
    } else {
      doc = await fromText()
      const garbled = isGarbageText(doc.pages)
      if ((doc.scanned || garbled) && settings.mineruMode !== 'none' && settings.mineruAutoOnScanned) {
        try {
          const enhanced = await fromMineru()
          enhanced.fallbackReason = doc.scanned ? 'scanned' : 'garbled'
          doc = enhanced
        } catch (error) {
          doc.mineruError = error instanceof Error ? error.message : String(error)
        }
      }
    }

    docs.set(item.itemKey, doc)
    return doc
  }

  /* ---------------------------------------------------------------- 工具 */

  /**
   * 记下本次会话真正读过的文章，供「本次已读」tab 与 zotero_search_read_items 使用。
   * 来源：用户在阅读器打开 PDF（客户端 /read-items/mark），或助手实际调用全文/问答/看图工具。
   * 普通 zotero_search_items / zotero_semantic_search 的命中不会写入这里。
   *
   * 会话身份取自 `exec.agent.id`（形如 `session-<uuid>`）。
   * 用「读-改-写」整份文件而不是追加日志：条目量小，整份覆盖最不容易出现半行损坏。
   */
  function recordRead(sessionId, rawKeys, { at = Date.now(), keepExistingTime = false } = {}) {
    const id = normalizeSessionId(sessionId)
    const keys = [...new Set((Array.isArray(rawKeys) ? rawKeys : [rawKeys])
      .map((k) => String(k ?? '').trim().toUpperCase())
      .filter((k) => /^[A-Z0-9]{8}$/.test(k)))]
    reportHostDiag({ event: 'host:onRead', rawSessionId: String(sessionId ?? ''), key: id, hits: keys.length })
    if (!id || keys.length === 0) return []
    const list = readItems.get(id) ?? []
    const atMap = readAt.get(id) ?? new Map()
    let changed = false
    for (const key of keys) {
      if (!list.includes(key)) {
        list.push(key)
        atMap.set(key, at)
        changed = true
      } else if (!keepExistingTime) {
        atMap.set(key, at)
        changed = true
      } else if (!atMap.has(key)) {
        atMap.set(key, at)
        changed = true
      }
    }
    if (changed || !readItems.has(id)) {
      readItems.set(id, list)
      readAt.set(id, atMap)
      persistReadItems()
    }
    return keys
  }
  /** 给 zotero_search_read_items：只返回本会话的已读 key 与时间。 */
  function readHistoryFor(sessionId) {
    const id = normalizeSessionId(sessionId)
    const list = readItems.get(id) ?? []
    const atMap = readAt.get(id)
    return list.map((key) => ({ key, readAt: atMap?.get(key) ?? null }))
  }
  /** 本地只读工具（zotero_whoami / zotero_search_items / zotero_search_read_items / ...）。 */
  const readTools = createReadTools({
    settings, cacheDir,
    hooks: {
      readItems: readHistoryFor,
      library: () => library(),
      cloud: { request: cloudRequest, identity: () => resolveCloudIdentity(settings, config.__fetchImpl ? { fetchImpl: config.__fetchImpl } : {}) },
    },
  })

  /**
   * 把已读记录落盘。写失败不该影响阅读本身，所以只记一条警告，不往外抛。
   */
  function persistReadItems() {
    try {
      fs.mkdirSync(dataDir, { recursive: true })
      // Map → 普通对象再序列化；顺手把旧会话裁掉，避免文件无限长
      const obj = {}
      for (const [id, list] of readItems) obj[id] = list
      fs.writeFileSync(readItemsFile, JSON.stringify(obj, null, 2), 'utf8')
      const atObj = {}
      for (const [id, map] of readAt) {
        const inner = {}
        for (const [key, at] of map) inner[key] = at
        atObj[id] = inner
      }
      fs.writeFileSync(readAtFile, JSON.stringify(atObj, null, 2), 'utf8')
    } catch (error) {
      console.warn('[dsh-zotero-reader] 保存已读记录失败:', error?.message ?? error)
    }
  }
  /** 第 2 层：全文缓存 / get_fulltext / pdf_images。实际读到正文时记入本会话已读。 */
  const readHooks = { onRead: recordRead }
  const fulltextTools = createFulltextTools({ settings, cacheDir, findItem, documentOf, hooks: readHooks })
  /** 第 3 层（本地优先）：zotero_annotate，复用现有手动批注的本地写入与云端回退。 */
  const annotateTools = createAnnotateTools({ settings, cacheDir, fetchImpl: config.__fetchImpl })
  /** 第 3 层（云端元数据）：create/update/trash/delete/merge、专题与标签、标签审计、附件只读。 */
  const cloudWriteTools = createCloudWriteTools({ settings, cacheDir, fetchImpl: config.__fetchImpl })
  /** 导出 / 引用格式 / 证据表工具（本地只读）。 */
  const formatTools = createFormatTools({ settings, cacheDir })
  /** 语义检索 / 索引与外部学术服务（语义索引写入插件 dataDir，不写真实 Zotero 库）。 */
  let autoUpdater = null
  const indexJob = createIndexJob()
  const semanticTools = createSemanticTools({ settings, cacheDir, dataDir, fetchImpl: config.__fetchImpl, autoStatus: () => autoUpdater?.status() })
  const externalTools = createExternalTools({ settings, cacheDir, fetchImpl: config.__fetchImpl })
  const ask = askTool({ findItem, documentOf, hooks: readHooks })
  const allTools = [...readTools, ...fulltextTools, ...annotateTools, ...cloudWriteTools, ...formatTools, ...semanticTools, ...externalTools, ask]
  let disclosureRuntime = null
  if (settings.toolDisclosure === 'on-demand') {
    let rt
    try {
      rt = createOnDemandRuntime({
        tools: allTools,
        ctx,
        storePath: path.join(dataDir, 'tool-disclosure.json'),
        listAgents: () => ctx.get('agents')?.list?.() ?? [],
      })
      const dispose = rt.register()
      if (rt.loaded !== true) throw new Error('宿主未激活加载器')
      if (ctx.on && ctx.effect) ctx.effect(() => dispose)
      disclosureRuntime = rt
    } catch (error) {
      rt?.loader && ctx.tools.unregister?.(rt.loader)
      for (const def of allTools) ctx.tools.register(def)
      console.warn('[dsh-zotero-reader] 按需工具披露不可用，已退回全部直接注册：' + (error?.message ?? error))
    }
  } else for (const def of allTools) ctx.tools.register(def)
  if (settings.semanticAutoUpdate && ctx.effect) {
    // Scheduler belongs to the plugin, not to a conversation or the tool-disclosure runtime.
    try {
      ctx.effect(() => {
        const updater = createAutoUpdater({
          settings, cacheDir, dataDir, fetchImpl: config.__fetchImpl,
          log: (error) => console.warn('[dsh-zotero-reader] 自动更新语义索引失败：', error instanceof Error ? error.message : error),
        })
        autoUpdater = updater
        return updater.start()
      })
    } catch (error) {
      autoUpdater = null
      console.warn('[dsh-zotero-reader] 后台语义索引更新不可用：', error instanceof Error ? error.message : error)
    }
  }

  /* ---------------------------------------------------------------- 路由 */

  /**
   * Zotero 写入密钥的持久化位置。
   *
   * 放 dataDir 下，和 client-log 同级；宿主重启后能读回来复用，
   * 避免每次启动都重新弹一次授权框（用户明确反馈过这个问题）。
   */
  try {
    if (dataDir) setApiKeyStore(path.join(String(dataDir), 'zotero-api-key.json'))
  } catch { /* 没有数据目录就不持久化，只保留内存缓存 */ }

  const deps = {
    findItem, documentOf, library, docs, readItems, readAt, settings, dataDir, cacheDir, ctx,
    writeConfig,
    saveConfigWithEnvKeys,
    /**
     * 网络出口。
     *
     * 默认用全局 fetch；测试可以塞桩函数进来，于是「请求构造 / 错误分类 / 限流退避」
     * 这些逻辑都能在**不联网**的前提下验证 —— 否则测试红绿会取决于用户 VPN 状态。
     */
    fetchImpl: config.__fetchImpl,
    disclosureRuntime,
    autoUpdater,
    indexJob,
    /**
     * 把 searched 落盘的能力也交给 deps。
     *
     * handleRequest 是**模块顶层函数**，不在 applyInner 的闭包里 ——
     * 那里直接写 `persistSearched()` 会 ReferenceError（实测就是这么炸的），
     * 所以必须通过 deps 传进去。
     */
    recordRead,
    persistReadItems,
    /**
     * 诊断出口同理：它在 applyInner 闭包里，handleRequest 够不到。
     * 已经有一处路由在用 reportHostDiag（/searched 相关），一并交给 deps。
     */
    reportHostDiag,
    // 设置里换了 Zotero 路径后，旧缓存必须作废，否则还按老路径读
    invalidateLibrary() {
      state.libraryCache = null
      state.libraryAt = 0
      docs.clear()
    },
  }

  /**
   * 不再依赖 `connection`：鉴权已交给 webServer 的 auth 规则，
   * requestRejection 在 0.3.0 已删除，留着这个依赖只会多一个启动期等待项。
   */
  ctx.inject(['webServer', 'llm', 'agentDefaultModel', 'agents'], (rctx) => {
    try {
      rctx.effect(() => {
        const dispose = rctx.webServer.register({
          kind: 'prefix',
          path: ROUTE_PREFIX,
          /**
           * 0.3.0 起鉴权完全由宿主做（见 isPublicPath/authPolicyFor）。
           * 旧版这里靠 handler 自己调 requestRejection，该方法已被删除，
           * 而 `?.` 会静默返回 undefined 导致鉴权失效——不能留这个坑。
           */
          auth: authPolicyFor,
          handler: (req, res, _peer) => {
            handleRequest(rctx, req, res, deps).catch((error) => {
              if (!res.headersSent) {
                sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
              } else {
                try { res.end() } catch { /* 已断开 */ }
              }
            })
          },
        })
        return dispose
      })
    } catch (error) {
      // 路由挂不上不该让整个插件死掉：工具仍然可用，只是没有阅读器。
      recordFailure('routes', error)
    }
  })
}

/* ---------------------------------------------------------------- 配置 */

/**
 * 把会话 id 归一化成同一种写法。
 *
 * 两边来源不同：工具里拿到的是 `exec.agent.id`（形如 `session-<uuid>`），
 * 而右栏 tab 的注入 prop 是 `sessionId`（可能不带前缀）。
 * 不归一化就会「记在这个 key 下、去那个 key 里查」，清单永远是空的。
 */
function normalizeSessionId(value) {
  const raw = String(value ?? '').trim()
  if (!raw) return ''
  return raw.replace(/^session-/, '')
}

/**
 * 宿主侧诊断：直接写进与客户端同一个 `client-log.jsonl`。
 *
 * 为什么需要：搜索记录这条链路横跨「宿主写」和「前端读」两侧，
 * 而写入是静默的。两边各自看都正常，不把两侧的 key 摆在一起就没法判断
 * 断在哪一头。写同一个文件，读一次日志就能对照。
 *
 * 任何异常都吞掉 —— 诊断绝不能影响业务（搜索本身已经成功了）。
 */
function makeHostDiag(getDataDir) {
  return (payload) => {
    try {
      const dir = getDataDir()
      if (!dir) return
      fs.mkdirSync(dir, { recursive: true })
      fs.appendFileSync(
        path.join(dir, 'client-log.jsonl'),
        `${JSON.stringify({ at: new Date().toISOString(), via: 'HOST', ...payload })}\n`,
        'utf8',
      )
    } catch { /* 诊断失败不影响功能 */ }
  }
}

/** 环境变量名归一化：空串回落默认名，前后空格去掉。 */
function normalizeEnvName(value, fallback) {
  const name = typeof value === 'string' ? value.trim() : ''
  return name || fallback
}

/**
 * 从环境变量解析 secret。
 *
 * 安全约束：配置里只存**变量名**，值只能来自 DSH 启动时加载的 `.env` / 系统环境。
 * 这里刻意不回退到配置里的旧明文字段 —— 否则「改成环境变量」只是换了个摆放位置。
 */
function resolveSecret(envName) {
  const name = String(envName || '').trim()
  if (!name) return ''
  const value = process.env[name]
  return typeof value === 'string' ? value.trim() : ''
}

function normalizeConfig(config) {
  const mineruTokenEnv = normalizeEnvName(config.mineruTokenEnv, 'MINERU_API_TOKEN')
  const cloudApiKeyEnv = normalizeEnvName(config.cloudApiKeyEnv, 'ZOTERO_API_KEY')
  const embeddingApiKeyEnv = normalizeEnvName(config.embeddingApiKeyEnv, 'SILICONFLOW_API_KEY')
  return {
    zoteroDataDir: config.zoteroDataDir ?? '',
    dataDir: config.dataDir ?? '',
    mineruMode: ['none', 'local', 'cloud'].includes(config.mineruMode) ? config.mineruMode : 'none',
    mineruLocalUrl: config.mineruLocalUrl || 'http://127.0.0.1:8000',
    mineruTokenEnv,
    mineruAutoOnScanned: config.mineruAutoOnScanned !== false,
    /**
     * 云端 Web API（api.zotero.org）。
     *
     * 与 `zotero-api-key.json` 里的本地 key 完全无关：那是 Zotero 10+ 运行时
     * 通过 127.0.0.1:23119 发放的，云端不认（实测 403 Invalid key）。
     * 这里只存环境变量名，值从 .env 读取。
     */
    cloudApiKeyEnv,
    cloudUserID: typeof config.cloudUserID === 'string' ? config.cloudUserID.trim() : String(config.cloudUserID ?? '').trim(),
    toolsAllowPermanentDelete: config.toolsAllowPermanentDelete === true,
    toolDisclosure: config.toolDisclosure === 'on-demand' ? 'on-demand' : 'eager',
    embeddingApiKeyEnv,
    /** 语义检索：模型 / 地址 / 批大小 / 索引目录 / 是否索引正文 / 只读复用 Zoteus 索引的路径。 */
    embeddingModel: typeof config.embeddingModel === 'string' && config.embeddingModel.trim() ? config.embeddingModel.trim() : 'BAAI/bge-m3',
    embeddingBaseUrl: typeof config.embeddingBaseUrl === 'string' && config.embeddingBaseUrl.trim() ? config.embeddingBaseUrl.trim() : 'https://api.siliconflow.cn/v1',
    embeddingBatchSize: Number.isFinite(Number(config.embeddingBatchSize)) && Number(config.embeddingBatchSize) > 0 ? Math.trunc(Number(config.embeddingBatchSize)) : 32,
    semanticIndexDir: typeof config.semanticIndexDir === 'string' ? config.semanticIndexDir.trim() : '',
    semanticIndexFulltext: config.semanticIndexFulltext === true,
    semanticIndexPath: typeof config.semanticIndexPath === 'string' ? config.semanticIndexPath.trim() : '',
    semanticAutoUpdate: config.semanticAutoUpdate === true,
    semanticAutoUpdateInterval: normalizeAutoUpdateInterval(config.semanticAutoUpdateInterval),
    /**
     * 解析后的 secret：**仅供内部调用**（MinerU 请求、云端 API、embedding）。
     * 绝不写回配置、绝不出现在 HTTP 响应里；状态接口只回 Present/Length。
     */
    mineruToken: resolveSecret(mineruTokenEnv),
    cloudApiKey: resolveSecret(cloudApiKeyEnv),
    embeddingApiKey: resolveSecret(embeddingApiKeyEnv),
    /**
     * 旧版本的明文（仅用于启动告警，不参与运行、不写回）。
     * 用户应把值放进 .env，并用上面的 *Env 指向它。
     */
    legacyMineruToken: typeof config.mineruCloudToken === 'string' ? config.mineruCloudToken.trim() : '',
    legacyCloudApiKey: typeof config.cloudApiKey === 'string' ? config.cloudApiKey.trim() : '',
    /**
     * 各功能的模型覆盖：`{ translate|explain|ask: { provider, model, reasoningEffort } }`。
     * 空字符串表示跟随会话当前模型 —— 这是默认，也是用户最容易理解的行为。
     */
    features: normalizeFeatures(config.features),
    /**
     * 划词翻译的推理档位回退序列。原来是 host/translate.js 里的硬编码常量，
     * 现在放到设置里，用户可以在某些模型不支持某档位时自己调整。
     */
    translateEfforts: normalizeEfforts(config.translateEfforts),
  }
}

/** 功能键：新增功能时只改这里，前后端契约一起变。 */
export const FEATURE_KEYS = ['translate', 'explain', 'ask']
/** 默认推理档位回退序列（与 host/translate.js 原硬编码一致）。 */
export const DEFAULT_TRANSLATE_EFFORTS = ['off', 'low', null]

/** 归一化单功能的模型覆盖。全空表示跟随会话。 */
function normalizeFeature(value) {
  if (!value || typeof value !== 'object') return { provider: '', model: '', reasoningEffort: '' }
  return {
    provider: typeof value.provider === 'string' ? value.provider.trim() : '',
    model: typeof value.model === 'string' ? value.model.trim() : '',
    // 空字符串 = 跟随；否则是档位名（off/low/medium/high…）
    reasoningEffort: typeof value.reasoningEffort === 'string' ? value.reasoningEffort.trim() : '',
  }
}

function normalizeFeatures(value) {
  const out = {}
  const src = value && typeof value === 'object' ? value : {}
  for (const key of FEATURE_KEYS) out[key] = normalizeFeature(src[key])
  return out
}

/**
 * 归一化推理档位序列。
 *
 * `null` 是合法档位（表示「模型默认」），所以不能用 truthy 过滤 —— 那会把 null 丢掉，
 * 而 null 恰好是序列里的最后一档兜底。
 */
function normalizeEfforts(value) {
  if (!Array.isArray(value)) return [...DEFAULT_TRANSLATE_EFFORTS]
  const out = []
  for (const item of value) {
    if (item === null) { if (!out.includes(null)) out.push(null); continue }
    if (typeof item !== 'string') continue
    const effort = item.trim()
    if (!effort) continue
    if (!out.includes(effort)) out.push(effort)
  }
  return out.length > 0 ? out : [...DEFAULT_TRANSLATE_EFFORTS]
}

/**
 * 旧 `settings.json` 的只读回退。
 *
 * 规则只有一条：**config 里仍是默认值、而旧文件里有非默认值**时，才用旧值补上。
 * 这样「用户一次都没在插件页配过」的升级场景能平滑接住现有配置；
 * 而用户在插件页显式配成默认值（例如把 MinerU 关掉）时，旧文件在保存那一步
 * 已经被 `writeConfig` 改名，不会再把旧值复活。
 *
 * @param {object} settings 已归一化的运行期设置（会被就地修改）
 * @param {object} legacy 旧 settings.json 的原始内容
 * @returns {string[]} 实际用旧值补上的字段名
 */
function applyLegacySettings(settings, legacy) {
  const defaults = normalizeConfig({})
  const saved = normalizeConfig(legacy)
  const applied = []
  // 旧明文 secret 永不并入运行期设置：配置只认环境变量。
  const legacySecretKeys = new Set(['mineruCloudToken', 'cloudApiKey', 'legacyMineruToken', 'legacyCloudApiKey'])
  for (const key of Object.keys(saved)) {
    if (legacySecretKeys.has(key)) continue
    if (JSON.stringify(settings[key]) === JSON.stringify(defaults[key])
      && JSON.stringify(saved[key]) !== JSON.stringify(defaults[key])) {
      settings[key] = saved[key]
      applied.push(key)
    }
  }
  return applied
}

/**
 * 给插件页表单的公开视图。
 *
 * 铁律：secret **只回环境变量名 + 是否存在 + 长度**，既不回变量名的值，
 * 也不回任何明文。页面据此显示「已读到 XXX（长度 N）」或「未设置」。
 */
function publicSettingsView(settings, resolvedDataDir) {
  return {
    zoteroDataDir: settings.zoteroDataDir,
    dataDir: settings.dataDir,
    mineruMode: settings.mineruMode,
    mineruLocalUrl: settings.mineruLocalUrl,
    mineruAutoOnScanned: settings.mineruAutoOnScanned,
    mineruTokenEnv: settings.mineruTokenEnv,
    mineruTokenPresent: Boolean(settings.mineruToken),
    mineruTokenLength: settings.mineruToken.length,
    cloudApiKeyEnv: settings.cloudApiKeyEnv,
    cloudApiKeyPresent: Boolean(settings.cloudApiKey),
    cloudApiKeyLength: settings.cloudApiKey.length,
    cloudUserID: settings.cloudUserID,
    toolsAllowPermanentDelete: settings.toolsAllowPermanentDelete,
    toolDisclosure: settings.toolDisclosure,
    embeddingApiKeyEnv: settings.embeddingApiKeyEnv,
    embeddingApiKeyPresent: Boolean(settings.embeddingApiKey),
    embeddingApiKeyLength: settings.embeddingApiKey.length,
    embeddingModel: settings.embeddingModel,
    embeddingBaseUrl: settings.embeddingBaseUrl,
    embeddingBatchSize: settings.embeddingBatchSize,
    semanticIndexDir: settings.semanticIndexDir,
    semanticIndexFulltext: settings.semanticIndexFulltext,
    semanticIndexPath: settings.semanticIndexPath,
    semanticAutoUpdate: settings.semanticAutoUpdate,
    semanticAutoUpdateInterval: settings.semanticAutoUpdateInterval,
    features: settings.features,
    translateEfforts: settings.translateEfforts,
    resolvedDataDir,
  }
}

/** Status when the automatic updater could not start (disabled or unavailable). */
function autoUpdateFallbackStatus(settings) {
  const policy = parseAutoUpdateInterval(settings.semanticAutoUpdateInterval)
  return {
    enabled: settings.semanticAutoUpdate === true,
    state: settings.semanticAutoUpdate ? 'unavailable' : 'disabled',
    running: false,
    nextRunAt: 0,
    interval: policy.ok ? policy.value : '1h',
    intervalMs: policy.ok ? policy.intervalMs : 3_600_000,
    once: policy.ok && policy.once,
  }
}

/**
 * 本地 Zotero 授权 key 的状态（给插件页展示「已授权 / 未授权」）。
 *
 * 只回 `serverId` + `savedAt` + 是否与当前 Zotero 实例匹配，**绝不回 key 明文**。
 * 文件与路径由 host/annotations.js 的 `setApiKeyStore` 决定，这里只读同一个文件。
 *
 * @param {string} dataDir 插件数据目录
 * @returns {Promise<object>} 状态投影
 */
async function localKeyStatus(dataDir) {
  const file = path.join(String(dataDir ?? ''), 'zotero-api-key.json')
  let saved = null
  try {
    saved = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch { /* 没授权过 */ }
  let probe = null
  try {
    probe = await probeLocalApi()
  } catch { /* Zotero 没运行：匹配状态置 null */ }
  const currentServerId = probe?.serverId ?? null
  const savedServerId = typeof saved?.serverId === 'string' ? saved.serverId : null
  return {
    authorized: Boolean(saved?.key),
    serverId: savedServerId,
    savedAt: typeof saved?.savedAt === 'string' ? saved.savedAt : null,
    currentServerId,
    matches: savedServerId && currentServerId ? savedServerId === currentServerId : null,
  }
}

/**
 * 设置页的索引状态快照（只读）：区分「本插件的自建索引」与「配置了只读复用的旧 Zoteus 索引」。
 * 自建索引固定在 semanticIndexDir/index.sqlite；旧 Zoteus 索引即使放在同一目录、文件名不同，
 * 也不等于自建索引已建成。这里只读取文件头/计数，不构建、不修改任何文件。
 */
async function inspectSemanticIndex(settings, resolvedDataDir, ownInfo = null) {
  const indexDir = resolveIndexDir(settings, resolvedDataDir)
  const own = ownInfo ?? await inspectOwnIndexAsync(indexDir)
  const out = {
    indexDir,
    ownExists: Boolean(own.exists),
    ownFormat: Boolean(own.ownFormat),
    indexedPassages: Number(own.indexedPassages ?? 0),
    fulltextPassages: Number(own.fulltextPassages ?? 0),
    corrupt: Boolean(own.corrupt),
    passages: Number(own.passages ?? 0),
    items: Number(own.items ?? 0),
    embedderId: own.embedderId ?? '',
    dim: Number(own.dim ?? 0),
    fulltext: Boolean(own.fulltext),
    lastBuiltAt: own.lastBuiltAt ?? '',
    compatible: null,
    reuse: null,
  }
  if (out.ownExists && out.ownFormat && out.indexedPassages > 0) {
    out.compatible = validateZoteusMeta({ embedderId: out.embedderId, dim: out.dim || undefined }, settings.embeddingModel, { baseUrl: settings.embeddingBaseUrl }).compatible
  }
  const reusePath = String(settings.semanticIndexPath ?? '').trim()
  if (reusePath) {
    const reuse = { path: reusePath, exists: false, readable: false, items: 0, passages: 0, embedderId: '', dim: 0, compatible: null }
    let handle = null
    try {
      handle = openReadonlyZoteusIndex(reusePath)
      reuse.exists = true
      reuse.readable = true
      reuse.items = handle.countItems()
      reuse.passages = handle.countPassages()
      try { reuse.fulltextPassages = Number(handle.db.prepare("SELECT COUNT(*) AS c FROM passages WHERE source = 'fulltext'").get()?.c ?? 0) } catch { reuse.fulltextPassages = 0 }
      reuse.embedderId = handle.embedderId ?? ''
      reuse.dim = Number(handle.dim ?? 0)
      reuse.compatible = validateZoteusMeta(handle.meta, settings.embeddingModel, { baseUrl: settings.embeddingBaseUrl, zoteusLegacy: true }).compatible
    } catch {
      reuse.exists = fs.existsSync(reusePath)
    } finally {
      try { handle?.close?.() } catch { /* ignore */ }
    }
    out.reuse = reuse
  }
  return out
}

function buildConfigPatch(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error('请求体必须是对象')
  }
  const patch = {}
  for (const key of [
    'zoteroDataDir', 'dataDir', 'mineruLocalUrl', 'cloudUserID',
    'mineruTokenEnv', 'cloudApiKeyEnv', 'embeddingApiKeyEnv',
    'embeddingModel', 'embeddingBaseUrl', 'semanticIndexDir', 'semanticIndexPath',
  ]) {
    if (body[key] === undefined) continue
    if (typeof body[key] !== 'string') throw new Error(`${key} 必须是字符串`)
    patch[key] = body[key].trim()
  }
  if (body.embeddingBatchSize !== undefined) {
    const n = Number(body.embeddingBatchSize)
    if (!Number.isFinite(n) || n < 1 || n > 256) throw new Error('embeddingBatchSize 必须是 1–256 的数字')
    patch.embeddingBatchSize = Math.trunc(n)
  }
  if (body.semanticIndexFulltext !== undefined) {
    if (typeof body.semanticIndexFulltext !== 'boolean') throw new Error('semanticIndexFulltext 必须是布尔值')
    patch.semanticIndexFulltext = body.semanticIndexFulltext
  }
  if (body.semanticAutoUpdate !== undefined) {
    if (typeof body.semanticAutoUpdate !== 'boolean') throw new Error('semanticAutoUpdate 必须是布尔值')
    patch.semanticAutoUpdate = body.semanticAutoUpdate
  }
  if (body.semanticAutoUpdateInterval !== undefined) {
    if (typeof body.semanticAutoUpdateInterval !== 'string') throw new Error('semanticAutoUpdateInterval 必须是字符串')
    const parsed = parseAutoUpdateInterval(body.semanticAutoUpdateInterval)
    if (!parsed.ok) throw new Error(`semanticAutoUpdateInterval ${parsed.error}`)
    patch.semanticAutoUpdateInterval = parsed.value
  }
  if (body.toolsAllowPermanentDelete !== undefined) {
    if (typeof body.toolsAllowPermanentDelete !== 'boolean') throw new Error('toolsAllowPermanentDelete 必须是布尔值')
    patch.toolsAllowPermanentDelete = body.toolsAllowPermanentDelete
  }
  if (body.toolDisclosure !== undefined) {
    if (body.toolDisclosure !== 'eager' && body.toolDisclosure !== 'on-demand') throw new Error('toolDisclosure 只能是 eager 或 on-demand')
    patch.toolDisclosure = body.toolDisclosure
  }
  if (body.mineruMode !== undefined) {
    if (!['none', 'local', 'cloud'].includes(body.mineruMode)) {
      throw new Error('mineruMode 只能是 none / local / cloud')
    }
    patch.mineruMode = body.mineruMode
  }
  if (body.mineruAutoOnScanned !== undefined) {
    if (typeof body.mineruAutoOnScanned !== 'boolean') throw new Error('mineruAutoOnScanned 必须是布尔值')
    patch.mineruAutoOnScanned = body.mineruAutoOnScanned
  }
  for (const legacy of ['mineruCloudToken', 'cloudApiKey', 'embeddingApiKey']) {
    if (body[legacy] !== undefined) {
      throw new Error(`${legacy} 已改为环境变量：请提交 mineruTokenEnv / cloudApiKeyEnv / embeddingApiKeyEnv`)
    }
  }
  if (body.features !== undefined) {
    const src = body.features
    if (!src || typeof src !== 'object' || Array.isArray(src)) throw new Error('features 必须是对象')
    const features = {}
    for (const name of FEATURE_KEYS) {
      const one = src[name]
      if (one === undefined) continue
      if (!one || typeof one !== 'object' || Array.isArray(one)) throw new Error(`features.${name} 必须是对象`)
      const row = {}
      for (const field of ['provider', 'model', 'reasoningEffort']) {
        if (one[field] === undefined) continue
        if (typeof one[field] !== 'string') throw new Error(`features.${name}.${field} 必须是字符串`)
        row[field] = one[field].trim()
      }
      features[name] = row
    }
    patch.features = features
  }
  if (body.translateEfforts !== undefined) {
    if (!Array.isArray(body.translateEfforts)) {
      throw new Error('translateEfforts 必须是数组（元素为档位名，允许 null）')
    }
    patch.translateEfforts = body.translateEfforts
  }
  if (Object.keys(patch).length === 0) throw new Error('没有可保存的字段')
  return patch
}

function clampInt(value, min, max, fallback) {
  // 注意 `Number(null) === 0` 且 isFinite(0) 为真：不显式挡掉 null/''/undefined
  // 的话，缺省的查询参数会被读成 0，再 clamp 到 min —— 于是 limit 变成 1，
  // 列表只出一篇（实测踩过）。
  if (value === null || value === undefined || value === '') return fallback
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.round(n)))
}

/**
 * 云端条目摘要：只给列表需要的字段。
 *
 * 云端原始条目带 `data` 里几十个字段（含 abstractNote 全文、relations 等），
 * 一个 100 条的列表能到几 MB，而前端列表只用得上标题/作者/年份。
 * 同样遵守「不要留 undefined 值字段」这条约定（宿主无损 JSON 校验）。
 */
function summarizeCloudItem(row) {
  const data = row?.data ?? {}
  const creators = Array.isArray(data.creators) ? data.creators : []
  const out = {
    key: row?.key ?? '',
    version: row?.version ?? 0,
    itemType: data.itemType ?? '',
    title: data.title ?? '(无标题)',
    date: data.date ?? '',
    year: (String(data.date ?? '').match(/\d{4}/) ?? [''])[0],
    publication: data.publicationTitle ?? data.bookTitle ?? data.proceedingsTitle ?? '',
    doi: data.DOI ?? '',
    url: data.url ?? '',
    creators: creators
      .slice(0, 6)
      .map((c) => (c?.name ? String(c.name) : [c?.firstName, c?.lastName].filter(Boolean).join(' ')))
      .filter(Boolean),
    tags: (Array.isArray(data.tags) ? data.tags : []).map((t) => t?.tag ?? t).filter(Boolean).slice(0, 8),
  }
  return out
}

/**
 * 乱码判定：PDF 文本层常见的坏情况是私用区字符、替换符，以及「每个字之间塞空格」。
 * 命中比例高就认为文本层不可用，值得交给 MinerU 重解析。
 */
function isGarbageText(pages) {
  const sample = pages.slice(0, 12).join('')
  if (!sample) return true
  const bad = (sample.match(/[\uE000-\uF8FF\uFFFD]/g) ?? []).length
  const spaced = (sample.match(/\b\w\b\s/g) ?? []).length
  return bad / sample.length > 0.02 || spaced / sample.length > 0.25
}

/* ---------------------------------------------------------------- HTTP */

function sendJson(res, status, body) {
  const payload = Buffer.from(JSON.stringify(body), 'utf8')
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(payload.length),
    'Cache-Control': 'no-store',
  })
  res.end(payload)
}

async function readJsonBody(req, limit = 1 << 20) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('请求体过大')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw new Error('请求体不是合法 JSON') }
}

/**
 * 把 pdf.js 的构建产物送给浏览器。
 *
 * 为什么需要这条路：客户端插件跑在页面里，`require('pdfjs-dist')` 依赖宿主预装该包；
 * 而这块内容以前是 paper-reader 带来的，那个插件一删，宿主里就没有 pdfjs-dist 了
 * （实测报「找不到 pdfjs-dist（宿主未装载该包）」）。改成插件自带一份、由自己的路由
 * 发出去 —— 别人装什么、删什么都与本插件无关。
 *
 * 白名单而非通用静态目录：只放行 pdf.js 需要的几个文件，不把 node_modules 暴露出去。
 * 不需要认证：路径在 isPublicPath 里声明为 anonymous（见上方）。
 */
const VENDOR_FILES = {
  'pdf.mjs': ['build/pdf.min.mjs', 'application/javascript; charset=utf-8'],
  'pdf.worker.mjs': ['build/pdf.worker.min.mjs', 'application/javascript; charset=utf-8'],
  /**
   * 官方 viewer。
   *
   * 用它替代插件自己写的页循环：文本层排版、缩放、页间懒渲染都是官方实现，
   * 我们只保留外层面板与批注浮层。`pdf_viewer.mjs` 是自足单文件（无顶层 import），
   * 但它内部的版本校验要求与 pdf.mjs 同版本，所以两个文件必须来自同一个包。
   */
  'pdf_viewer.mjs': ['web/pdf_viewer.mjs', 'application/javascript; charset=utf-8'],
  'pdf_viewer.css': ['web/pdf_viewer.css', 'text/css; charset=utf-8'],
  'pdf-legacy.mjs': ['legacy/build/pdf.min.mjs', 'application/javascript; charset=utf-8'],
  /**
   * 图像解码用的 WASM。
   *
   * 为什么必须提供：pdf.js 6.5 把 CCITT G3/G4、JBIG2、JPEG2000 的解码器
   * 搬进了 WASM，运行时按 `wasmUrl + 文件名` 去 fetch。
   * 默认 `wasmUrl` 是 null，拼出来就是 "nulljbig2.wasm"，必然 404 ——
   * 于是那张图静默变成空白，控制台只有一条 warning。
   *
   * 实测症状：2001 年前后的扫描版论文里有 3 张 /CCITTFaxDecode 图，
   * 阅读器里该位置一片空白，而 Zotero 自己能显示（它带了 wasm）。
   *
   * CCITT 与 JBIG2 共用 jbig2.wasm（见 pdf.worker.mjs 的
   * JBig2CCITTFaxImage._filename），所以这一个文件就够本问题。
   * 另外补上 JS 兜底版：WASM 加载失败时 pdf.js 会退到它。
   */
  'jbig2.wasm': ['wasm/jbig2.wasm', 'application/wasm'],
  'jbig2_nowasm_fallback.js': ['wasm/jbig2_nowasm_fallback.js', 'application/javascript; charset=utf-8'],
  'openjpeg.wasm': ['wasm/openjpeg.wasm', 'application/wasm'],
  'openjpeg_nowasm_fallback.js': ['wasm/openjpeg_nowasm_fallback.js', 'application/javascript; charset=utf-8'],
  'qcms_bg.wasm': ['wasm/qcms_bg.wasm', 'application/wasm'],
}

async function serveVendorAsset(res, subPath) {
  const name = subPath.slice('/vendor/'.length)
  const entry = VENDOR_FILES[name]
  if (!entry) {
    sendJson(res, 404, { error: `未知静态资源 ${name}` })
    return
  }
  const file = await resolvePdfjsAsset(entry[0])
  if (!file) {
    sendJson(res, 503, { error: '插件目录里没有 pdfjs-dist，请在插件目录执行 npm i pdfjs-dist' })
    return
  }
  const data = await fsp.readFile(file)
  res.writeHead(200, {
    'Content-Type': entry[1],
    'Content-Length': String(data.length),
    'Cache-Control': 'public, max-age=86400',
  })
  res.end(data)
}

/**
 * 模型覆盖解析。
 *
 * 优先级：`features.<name>` > 跟随会话当前模型。
 * 旧版 `selectionProvider/selectionModel` 已移除：它与 features 的「划词翻译」重复，
 * 且旧配置里默认就是空串，删除不影响现有用户。
 *
 * 只有 provider 和 model 都填了才算覆盖；只填一半按「跟随会话」处理，
 * 避免拿一个只有 provider 的半截覆盖去请求。
 * `reasoningEffort` 为空表示用模型默认，不传这个键。
 */
function selectionOverride(settings, feature = '') {
  const overrides = settings.features ?? {}
  const target = feature ? overrides[feature] : null
  if (target?.provider && target?.model) {
    const out = { provider: target.provider, model: target.model }
    if (target.reasoningEffort) out.reasoningEffort = target.reasoningEffort
    return out
  }
  return undefined
}

/**
 * 路由回调里取 LLM 服务。
 * 这两个服务已在 ctx.inject 里点名，因此 rctx.llm / rctx.agentDefaultModel 是可直接读的；
 * 不要再写 rctx.get('llm') 之类的兜底 —— Cordis 的 ctx 是 proxy，未注入的属性
 * 连「读一下看看在不在」都会抛错。
 */
function llmFacade(rctx, sessionId) {
  /**
   * `agents` 用来取「本会话当前模型」，见 host/translate.js 的 pickSelection。
   *
   * 它已在 ctx.inject 里点名，所以 rctx.agents 可直接读。
   *
   * 曾经这里写成 `try { agents = rctx.agents } catch {}` 并**不**注入 agents ——
   * 那是错的：Cordis 的 ctx 是 proxy，未注入的属性会抛
   * `cannot get property "agents" without inject`，被 try 吞掉后变成 null，
   * 于是 explain 永远退回部署默认模型，且没有任何报错。日志里
   * `selection:attempt model=deepseek-v4.1-flash` 而用户会话选的是别的模型，
   * 就是这条被吞掉的结果。必须真正注入才能拿到会话模型。
   */
  return { llm: rctx.llm, agentDefaultModel: rctx.agentDefaultModel, agents: rctx.agents, sessionId }
}

/**
 * 当前可用的服务商/模型目录。
 *
 * 「可用」的判据与 DSH Web GUI 顶部模型选择器完全一致：
 * `@deepseek-ai/dsh-api-session-controller` 的 `buildModelCatalog()` 先取
 * `llm.listProviders()`（已注册的实时路由），再逐个 `llm.listModels(id)`，
 * 最后用 `.filter(group => group.models.length > 0)` 把空分组挡在选择器之外。
 *
 * 这一步不能省：`listProviders()` 只表示 adapter 注册了路由，不等于用户配过凭据。
 * 官方 adapter 就是无条件注册的 —— `dsh-llm-deepseek` 的 `registerDeepSeekProvider()`
 * 直接 `registerAdapter([provider], adapter)`，而它的 `listModels()` 走
 * `discoverModels()`；没配 `DEEPSEEK_API_KEY` 时返回空数组。
 * 于是「没配置」在服务层就表现为「该 provider 的 listModels 为空」。
 *
 * 所以这里对每个 provider 先取模型，取不到（抛错或空列表）就不输出：
 * 配置页的服务商下拉只列出真正已配置、能用的服务商，不给用户空选项。
 *
 * 每个模型再 resolveModelInfo 一次，把 reasoning（档位 + 默认档位）内联进目录，
 * 与 DSH 会话侧 `buildModelCatalog()` 的做法一致；前端因此只需要一次请求，
 * 也不会出现「档位和模型错配」的时序问题。provider 级失败收集到 `failures`。
 *
 * 只投影需要的字段：`LlmProviderInfo` / `LlmModelInfo` 本身不含 api key，
 * 这里仍显式挑字段，避免以后上游加字段时被原样带出去。
 * 任何一层失败（listProviders 抛错、服务不可用）都降级为空目录，
 * 前端据此退回手输入，不影响整页。
 */
async function modelCatalog(llm) {
  const providers = []
  const models = {}
  const failures = []
  let listed
  try {
    listed = typeof llm?.listProviders === 'function' ? llm.listProviders() : []
  } catch {
    return { providers: [], models: {}, failures: [] }
  }

  /**
   * 与 DSH 会话侧 `buildModelCatalog()` 同一条路径：
   * listModels 之后对每个模型 resolveModelInfo，把 reasoning 内联进目录。
   * provider 级失败不再吞成空数组，而是带 message 收进 failures。
   */
  const settled = await Promise.all((listed ?? [])
    .filter((item) => item && typeof item.id === 'string' && item.id)
    .map(async (item) => {
      try {
        const list = typeof llm?.listModels === 'function' ? await llm.listModels(item.id) : []
        const entries = await Promise.all((list ?? [])
          .filter((model) => model && typeof model.id === 'string' && model.id)
          .map(async (model) => {
            const entry = {
              id: model.id,
              name: typeof model.name === 'string' && model.name ? model.name : model.id,
            }
            if (typeof llm?.resolveModelInfo === 'function') {
              const info = await llm.resolveModelInfo(item.id, model.id)
              const reasoning = info?.reasoning
              if (reasoning && Array.isArray(reasoning.efforts) && reasoning.efforts.length > 0) {
                entry.reasoning = {
                  efforts: reasoning.efforts
                    .filter((effort) => effort && typeof effort.id === 'string' && effort.id)
                    .map((effort) => ({
                      id: effort.id,
                      name: typeof effort.name === 'string' && effort.name ? effort.name : effort.id,
                      ...(typeof effort.description === 'string' && effort.description ? { description: effort.description } : {}),
                    })),
                  ...(typeof reasoning.defaultEffort === 'string' && reasoning.defaultEffort ? { defaultEffort: reasoning.defaultEffort } : {}),
                }
                if (entry.reasoning.efforts.length === 0) delete entry.reasoning
              }
            }
            return entry
          }))
        return { kind: 'group', provider: { id: item.id, name: typeof item.name === 'string' && item.name ? item.name : item.id }, entries }
      } catch (error) {
        return { kind: 'failure', failure: { id: item.id, name: typeof item.name === 'string' && item.name ? item.name : item.id, message: String(error?.message ?? error) } }
      }
    }))

  for (const item of settled) {
    if (item.kind === 'failure') {
      failures.push(item.failure)
      continue
    }
    if (item.entries.length === 0) continue
    providers.push(item.provider)
    models[item.provider.id] = item.entries
  }
  return { providers, models, failures }
}

async function handleRequest(rctx, req, res, deps) {
  const parsed = new URL(req.url ?? '/', 'http://localhost')
  // prefix 路由下 req.url 通常带完整前缀；这里兼容「已被宿主剥掉」的情况，
  // 否则 `/vendor/pdf.mjs` 会被 slice 成 `"s"` 而匹配不到任何分支（实测踩过）。
  const rawPath = parsed.pathname
  const subPath = rawPath.startsWith(ROUTE_PREFIX)
    ? (rawPath.slice(ROUTE_PREFIX.length) || '/')
    : (rawPath || '/')

  /**
   * 静态资源。
   *
   * `/vendor/*` 是 pdf.js 的构建产物，本身不含任何用户数据。它在 isPublicPath 里声明为
   * anonymous，所以到达这里时宿主已经放行过；这里只负责把字节发出去。
   * （早先版本靠「先于 requestRejection 处理」实现公开，那个方法在 0.3.0 已不存在，
   * 现在由 register 的 auth 负责，这个分支不再兼管鉴权。）
   */
  if (subPath.startsWith('/vendor/')) {
    try {
      return await serveVendorAsset(res, subPath)
    } catch (error) {
      if (!res.headersSent) sendJson(res, 500, { error: `读取静态资源失败：${error.message}` })
      return undefined
    }
  }

  /**
   * 客户端运行时诊断上报。
   *
   * 为什么也必须公开：这一轮黑屏排查的根因之一就是「拿不到任何客户端证据」——
   * 浏览器控制台的报错用户不方便抄，而如果问题恰恰出在认证/路径解析上，
   * 放在认证之后就连日志都送不进来。所以它在 isPublicPath 里声明为 anonymous。
   * 这里只写诊断信息到本机文件，不读不写 Zotero 数据。
   * 写到 ~/.dsh-zotero-reader/client-log.jsonl，一行一条，方便直接读。
   */
  if (subPath === '/client-log') {
    const method = req.method ?? 'GET'
    try {
      /**
       * POST 是首选（body 可以长），但实测在这个页面里 POST 一条都没落盘过：
       * 页面基址是自定义 scheme，POST 可能连响应都拿不到就被丢掉了。
       * 所以额外接受 `GET ?d=<json>` —— GET 在这个环境里已确认是通的。
       * 「排查黑屏时拿不到任何客户端证据」这个障碍由它解掉。
       */
      const body = method === 'POST'
        ? await readJsonBody(req, 256 * 1024)
        : JSON.parse(parsed.searchParams.get('d') || '{}')
      /**
       * 必须用 `deps.dataDir`。
       *
       * 这里原来写的是裸 `dataDir` —— 它在 handleRequest 作用域里不存在（其它路由
       * 一律走 deps.*），于是每次上报都抛 ReferenceError，又被静默 catch 吞掉：
       * 接口回 200、文件一行没有。这就是「客户端日志永远收不到」的真正原因。
       */
      fs.mkdirSync(deps.dataDir, { recursive: true })
      fs.appendFileSync(
        path.join(deps.dataDir, 'client-log.jsonl'),
        `${JSON.stringify({ at: new Date().toISOString(), via: method, ...body })}\n`,
        'utf8',
      )
    } catch (error) {
      /**
       * 把失败原因回给调用方，而不是静默吞掉。
       *
       * 「日志一直没生成、接口却回 200」这种情况查了两轮才定位，代价太大：
       * 诊断通道自己的故障必须能被看见，否则它就不是诊断通道。
       */
      return sendJson(res, 200, {
        ok: false,
        error: String(error?.message ?? error),
        dataDir: String(deps.dataDir ?? ''),
      })
    }
    return sendJson(res, 200, { ok: true })
  }

  /**
   * 这里**不再**自己做鉴权。
   *
   * 旧版写法是 `rctx.connection?.requestRejection?.(req)`：0.2.x 里该方法存在，
   * 0.3.0 已从 dsh-client-connection 彻底删除。而可选链会让它返回 undefined，
   * 判断 `!== undefined` 永远不成立 —— 看起来在鉴权，实际上把所有请求都放行了。
   * 现在策略声明在 register 的 `auth` 上（isPublicPath/authPolicyFor），
   * 由宿主在进入 handler 前就拦下（deny→403，无 peer→503/401）。
   * 走到这里说明已获准或命中公开路径。
   */
  const url = new URL(req.url ?? '/', 'http://localhost')
  const sub = url.pathname.slice(ROUTE_PREFIX.length) || '/'
  const method = req.method ?? 'GET'

  try {
    if (sub === '/health') {
      const lib = await deps.library()
      sendJson(res, 200, {
        ok: true,
        dataDir: lib.dataDir,
        items: lib.items.length,
        withPdf: lib.items.filter((x) => x.pdfPath).length,
        mineruMode: deps.settings.mineruMode,
        toolDisclosure: deps.settings.toolDisclosure,
        ...(deps.disclosureRuntime ? { onDemandTools: deps.disclosureRuntime.status() } : {}),
      })
      return
    }

    /**
     * 设置读写。
     * 面板里改、存 json、立即生效 —— 不用去翻 YAML，也不用重载插件。
     * GET 返回可编辑字段（token 这类秘密不回显明文，只回是否已填）。
     *
     * 铁律：secret 只回环境变量名 / 是否存在 / 长度，值与明文都不出现。
     * 明文一旦进了响应，它就会同时出现在浏览器内存、devtools 网络面板、
     * 以及任何抓包/日志里 —— 用户填的是 zotero.org 账号级凭据，泄露面太大。
     */
    /**
     * 服务商/模型目录（只读）。供配置页把手输框升级成可筛选的下拉；
     * 拿不到就返回空目录，前端会退回手输入。
     */
    if (sub === '/models' && method === 'GET') {
      return sendJson(res, 200, await modelCatalog(rctx.llm))
    }

    /**
     * 单个模型的能力元数据：目前只暴露推理档位（id + 展示名 + 默认值），
     * 供配置页的档位下拉使用。失败时回空列表而不是让页面报错。
     */
    if (sub === '/model-info' && method === 'GET') {
      const provider = (url.searchParams.get('provider') ?? '').trim()
      const model = (url.searchParams.get('model') ?? '').trim()
      if (!provider || !model) {
        return sendJson(res, 400, { error: 'provider 和 model 都不能为空' })
      }
      try {
        const info = typeof rctx.llm?.resolveModelInfo === 'function'
          ? await rctx.llm.resolveModelInfo(provider, model)
          : null
        const efforts = (info?.reasoning?.efforts ?? [])
          .filter((effort) => effort && typeof effort.id === 'string' && effort.id)
          .map((effort) => ({
            id: effort.id,
            name: typeof effort.name === 'string' && effort.name ? effort.name : effort.id,
          }))
        return sendJson(res, 200, {
          efforts,
          defaultEffort: info?.reasoning?.defaultEffort ?? null,
        })
      } catch (error) {
        return sendJson(res, 200, {
          efforts: [],
          defaultEffort: null,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }

    if (sub === '/settings' && method === 'GET') {
      const s = deps.settings
      return sendJson(res, 200, {
        mineruMode: s.mineruMode,
        mineruLocalUrl: s.mineruLocalUrl,
        mineruAutoOnScanned: s.mineruAutoOnScanned,
        // secret 只回环境变量名 / 是否存在 / 长度；值与明文都不出现
        mineruTokenEnv: s.mineruTokenEnv,
        mineruTokenPresent: Boolean(s.mineruToken),
        mineruTokenLength: s.mineruToken.length,
        zoteroDataDir: s.zoteroDataDir,
        cloudApiKeyEnv: s.cloudApiKeyEnv,
        cloudApiKeyPresent: Boolean(s.cloudApiKey),
        cloudApiKeyLength: s.cloudApiKey.length,
        cloudUserID: s.cloudUserID,
        embeddingApiKeyEnv: s.embeddingApiKeyEnv,
        embeddingApiKeyPresent: Boolean(s.embeddingApiKey),
        embeddingApiKeyLength: s.embeddingApiKey.length,
        // 各功能的模型覆盖；空表示跟随会话
        features: s.features,
        translateEfforts: s.translateEfforts,
        // 只读展示，便于排查
        resolvedDataDir: deps.dataDir,
        // 配置入口已统一到 DSH 插件页；本接口只用于诊断，写入口已停用（POST → 501）
        configManaged: true,
        deprecated: '写入口已迁移到左侧栏「Zotero 伴读」菜单页（DSH 侧栏左侧，不是在组合包详情页）',
      })
    }

    /**
     * 插件页配置表单的数据面。
     *
     * 浏览器半边把它注册成 DSH 左侧栏独立整页「Zotero 伴读」（`main` 槽 + `sidebar.panellist`），
     * 组合包详情页（`plugins.bundle.config`）已不再挂表单，只留介绍文档；
     * 页面读写这两个路由；
     * 页面不再碰 settings.json。保存链路：
     *   POST /config → 校验 → `ctx.configEditor.edit()` → 改 profile patch → 宿主重载本插件。
     */
    if (sub === '/config' && method === 'GET') {
      const autoStatus = deps.autoUpdater?.status() ?? autoUpdateFallbackStatus(deps.settings)
      const indexDir = resolveIndexDir(deps.settings, deps.dataDir)
      const own = await inspectOwnIndexAsync(indexDir)
      const autoUpdate = { ...autoStatus, indexDir, ...(autoStatus.enabled ? { index: { exists: false, items: 0, passages: 0, paused: false, stale: false, lastBuiltAt: '' } } : {}) }
      if (autoStatus.enabled) {
        autoUpdate.index = { ...autoUpdate.index, paused: false }
        const index = own
        if (index.corrupt) autoUpdate.state = 'incompatible'
        else if (!index.exists || !index.ownFormat || index.indexedPassages === 0) autoUpdate.state = 'uninitialized'
        else if (!validateZoteusMeta(index, deps.settings.embeddingModel, { baseUrl: deps.settings.embeddingBaseUrl }).compatible) autoUpdate.state = 'incompatible'
        else if (index.passages === 0) autoUpdate.state = 'empty'
        else autoUpdate.index = { ...autoUpdate.index, exists: true, items: index.items, passages: index.passages, lastBuiltAt: index.lastBuiltAt }
      }
      const publicConfig = publicSettingsView(deps.settings, deps.dataDir)
      const semanticIndex = await inspectSemanticIndex(deps.settings, deps.dataDir, own)
      const ownSnapshot = { exists: semanticIndex.ownExists, ownFormat: semanticIndex.ownFormat, indexedPassages: semanticIndex.indexedPassages, corrupt: semanticIndex.corrupt }
      const indexJob = deps.indexJob.status()
      if (indexJob.running) indexJob.autoUpdate = autoUpdate.state
      const envFile = inspectEnvFile(resolveEnvFilePath(process.env), {
        mineru: publicConfig.mineruTokenEnv,
        cloud: publicConfig.cloudApiKeyEnv,
        embedding: publicConfig.embeddingApiKeyEnv,
      }, process.env)
      return sendJson(res, 200, {
        config: publicConfig,
        envFile,
        semanticIndex,
        legacyMigration: inspectLegacyMigration({ settings: deps.settings, dataDir: deps.dataDir, own: ownSnapshot }),
        autoUpdate,
        indexJob,
        localKey: await localKeyStatus(deps.dataDir),
        managedBy: 'cordis-patch',
      })
    }

    if (sub === '/config' && method === 'POST') {
      let body
      try {
        body = await readJsonBody(req)
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('请求体必须是对象')
        const hasEnvWrites = body.envKeyWrites !== undefined
        const result = hasEnvWrites ? await deps.saveConfigWithEnvKeys(body) : { next: await deps.writeConfig(buildConfigPatch(body)), envResult: null }
        const next = result.next
        const publicConfig = publicSettingsView(next, deps.dataDir)
        const semanticIndex = await inspectSemanticIndex(next, deps.dataDir)
        const ownSnapshot = { exists: semanticIndex.ownExists, ownFormat: semanticIndex.ownFormat, indexedPassages: semanticIndex.indexedPassages, corrupt: semanticIndex.corrupt }
        const envFile = inspectEnvFile(resolveEnvFilePath(process.env), {
          mineru: publicConfig.mineruTokenEnv,
          cloud: publicConfig.cloudApiKeyEnv,
          embedding: publicConfig.embeddingApiKeyEnv,
        }, process.env)
        return sendJson(res, 200, {
          ok: true,
          config: publicConfig,
          envFile,
          semanticIndex,
          legacyMigration: inspectLegacyMigration({ settings: next, dataDir: deps.dataDir, own: ownSnapshot }),
          ...(result.envResult ? { env: { saved: result.envResult.saved, changed: result.envResult.changed, unchanged: result.envResult.unchanged, restartRequired: result.envResult.saved.length > 0 } } : {}),
          note: '已写入 profile 配置；宿主重载插件后，新增设置才会生效。新写入的环境变量需重启 DSH 才会加载。',
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const status = error instanceof EnvStoreError
          ? ({ ENV_EXISTS: 409, ENV_SHADOWED: 409, ENV_MALFORMED: 422, ENV_IO: 500, ENV_INVALID_NAME: 400, ENV_RESERVED_NAME: 400, ENV_INVALID_VALUE: 400, ENV_INVALID_REQUEST: 400, ENV_DUPLICATE: 400, ENV_NOT_ALLOWED: 400 }[error.code] ?? 400)
          : (/没有提供 configEditor/.test(message) ? 501 : (/overridden/i.test(message) ? 409 : 400))
        return sendJson(res, status, { error: message, ...(error instanceof EnvStoreError ? { code: error.code, details: error.details } : {}) })
      }
    }

    if (sub === '/index' && method === 'GET') {
      const indexDir = resolveIndexDir(deps.settings, deps.dataDir)
      const own = await inspectOwnIndexAsync(indexDir)
      return sendJson(res, 200, {
        indexDir,
        own: { exists: own.exists, ownFormat: Boolean(own.ownFormat), corrupt: Boolean(own.corrupt), items: own.items, passages: own.passages, indexedPassages: own.indexedPassages, fulltextPassages: own.fulltextPassages, lastBuiltAt: own.lastBuiltAt || '' },
        legacyMigration: inspectLegacyMigration({ settings: deps.settings, dataDir: deps.dataDir, indexDir, own }),
        indexJob: deps.indexJob.status(),
        autoUpdate: deps.autoUpdater?.status() ?? autoUpdateFallbackStatus(deps.settings),
      })
    }
    if (sub === '/index' && method === 'POST') {
      const body = await readJsonBody(req)
      const action = body?.action
      if (action === 'build' || action === 'update') {
        if (!String(deps.settings.embeddingApiKey ?? '').trim()) {
          return sendJson(res, 400, { error: `还没有配置 embedding API key：请在设置里把环境变量 ${deps.settings.embeddingApiKeyEnv || 'SILICONFLOW_API_KEY'} 配上，保存并重启 DSH 后重试。` })
        }
        if (!deps.indexJob.start(action, () => manageIndex({ settings: deps.settings, cacheDir: deps.cacheDir, dataDir: deps.dataDir, args: { action }, fetchImpl: deps.fetchImpl }))) {
          return sendJson(res, 409, { error: '已有一个语义索引任务在运行，请稍候。' })
        }
        return sendJson(res, 202, { ok: true, action, indexJob: deps.indexJob.status() })
      }
      if (action === 'migrate-legacy') {
        if (!deps.indexJob.start(action, () => importLegacyIndex({ settings: deps.settings, cacheDir: deps.cacheDir, dataDir: deps.dataDir }))) {
          return sendJson(res, 409, { error: '已有一个语义索引任务在运行，请稍候。' })
        }
        return sendJson(res, 202, { ok: true, action, indexJob: deps.indexJob.status() })
      }
      return sendJson(res, 400, { error: '仅支持手动启动 build、update 或迁移旧索引。' })
    }

    /**
     * 旧写入口停用。
     *
     * `POST /settings` 原来是「面板里改、存 json、立即生效」；现在配置事实来源只有
     * profile patch 一处，再留一个写 json 的入口会让两份配置互相覆盖。
     * GET 仍保留，仅作诊断（秘密字段只回布尔）。
     */
    if (sub === '/settings' && method === 'POST') {
      return sendJson(res, 501, {
        error: '配置已迁移到 DSH 左侧栏「Zotero 伴读」菜单页（配置插件页）：请点左侧栏该菜单打开整页配置。'
          + '保存后宿主会重载插件使其生效；阅读器里的设置浮层已移除，组合包详情页只留介绍文档。',
        // 附带旧槽位 id 仅供老客户端识别 501 语义；该槽位已不再注册表单。
        migratedTo: 'plugins.bundle.config',
      })
    }

    /**
     * MinerU 连通性测试：用户点「测试」时用它确认到底通不通，
     * 而不是等真正解析时才失败。
     */
    if (sub === '/settings/test-mineru' && method === 'POST') {
      const mode = deps.settings.mineruMode
      if (mode === 'none') return sendJson(res, 200, { ok: false, error: 'MinerU 当前是关闭状态' })
      if (mode === 'local') {
        const base = deps.settings.mineruLocalUrl.replace(/\/+$/, '')
        const host = base.replace(/^https?:\/\//, '')
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), 6000)
        try {
          const r = await fetch(`${base}/`, { method: 'GET', signal: controller.signal })
          return sendJson(res, 200, { ok: true, status: r.status, target: base })
        } catch (error) {
          /**
           * `fetch failed` 对用户毫无信息量。这里按错误码给出可照做的说明 ——
           * 实测最常见的原因就是本机压根没跑 MinerU（端口没人监听）。
           */
          const code = error?.cause?.code ?? error?.code ?? ''
          const reason = code === 'ECONNREFUSED'
            ? `没有找到 MinerU 软件：${host} 上没有任何服务在运行（本机未安装或未启动）。可以启动它，或把模式改回「关闭」—— 不装也能正常读论文。`
            : code === 'ETIMEDOUT' || error?.name === 'AbortError'
              ? `${host} 连接超时。首次加载模型可能较慢；用不上就改回「关闭」。`
              : `调用 MinerU 失败（${host}）：${error?.message ?? error}${code ? `（${code}）` : ''}`
          return sendJson(res, 200, { ok: false, error: reason })
        } finally {
          clearTimeout(timer)
        }
      }
      // 云端：有 token 且能拿到接口响应即视为可通
      if (!deps.settings.mineruToken) return sendJson(res, 200, { ok: false, error: `云端模式需要先设置 ${deps.settings.mineruTokenEnv} 环境变量` })
      return sendJson(res, 200, { ok: true, note: 'token 已配置；实际可用性会在首次解析时验证' })
    }

    if (sub === '/library') {
      const lib = await deps.library(true)
      const q = (url.searchParams.get('q') ?? '').trim().toLowerCase()
      let items = lib.items.filter((x) => x.pdfPath)
      if (q) {
        const terms = q.split(/[^\p{L}\p{N}]+/u).filter(Boolean)
        items = items.filter((item) => {
          const hay = `${item.title} ${item.publication} ${item.creators.join(' ')} ${item.collections.join(' ')}`.toLowerCase()
          return terms.every((t) => hay.includes(t))
        })
      }

      /**
       * 专题分组。
       * 「所有文献库」要能按用户自己的 collection 归类——用户在 Zotero 里怎么组织，
       * 这里就怎么呈现，插件不另造一套分类。没有归入任何专题的单独兜底成「未分类」。
       */
      const groups = new Map()
      for (const item of items) {
        const names = item.collections.length > 0 ? item.collections : ['未分类']
        for (const name of names) {
          if (!groups.has(name)) groups.set(name, [])
          groups.get(name).push(item)
        }
      }
      const collections = [...groups.entries()]
        .map(([name, list]) => ({ name, count: list.length }))
        .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))

      const limit = clampInt(url.searchParams.get('limit'), 1, 2000, 400)
      sendJson(res, 200, {
        dataDir: lib.dataDir,
        total: lib.items.length,
        withPdf: lib.items.filter((x) => x.pdfPath).length,
        matched: items.length,
        collections,
        items: items.slice(0, limit).map((item) => ({
          key: item.itemKey,
          title: item.title,
          authors: item.creators.slice(0, 4),
          year: item.year,
          publication: item.publication,
          collections: item.collections,
          dateAdded: item.dateAdded ?? '',
        })),
      })
      return
    }

    /**
     * 本会话已经阅读过的文章（本次已读）。
     * 只有阅读器实际打开、或全文/问答/看图工具真正读取的条目才会记录，
     * 普通搜索命中不会进入这份清单。
     */
    if (sub === '/read-items') {
      const sessionId = normalizeSessionId(url.searchParams.get('sessionId'))
      const keys = deps.readItems.get(sessionId) ?? []
      if (keys.length === 0) return sendJson(res, 200, { items: [] })
      const lib = await deps.library()
      const byKey = new Map(lib.items.map((item) => [item.itemKey, item]))
      const atByKey = deps.readAt?.get(sessionId)
      const items = keys
        .map((key) => byKey.get(key))
        .filter(Boolean)
        .map((item) => ({
          key: item.itemKey,
          title: item.title,
          authors: item.creators.slice(0, 4),
          year: item.year,
          publication: item.publication,
          collections: item.collections,
          dateAdded: item.dateAdded ?? '',
          readAt: atByKey?.get(item.itemKey) ?? null,
        }))
      return sendJson(res, 200, { items })
    }

    /**
     * 记入本会话已读。/mark 用于刚打开一篇（刷新阅读时间）；
     * /sync 用于把旧版本里已经打开过的记录一次性补进宿主（不覆盖已有阅读时间）。
     * body: { sessionId, keys: [...] }。
     */
    if ((sub === '/read-items/mark' || sub === '/read-items/sync') && method === 'POST') {
      const body = await readJsonBody(req)
      const sessionId = normalizeSessionId(body.sessionId ?? url.searchParams.get('sessionId'))
      if (!sessionId) return sendJson(res, 400, { error: '缺少 sessionId' })
      const rawKeys = Array.isArray(body.keys) ? body.keys : (body.key ? [body.key] : [])
      const keys = rawKeys.map((k) => String(k ?? '').trim().toUpperCase()).filter((k) => /^[A-Z0-9]{8}$/.test(k))
      if (keys.length === 0) return sendJson(res, 400, { error: '缺少有效的 itemKey（8 位字母或数字）' })
      const accepted = deps.recordRead(sessionId, keys, { keepExistingTime: sub === '/read-items/sync' }) ?? []
      return sendJson(res, 200, { ok: true, sessionId, keys: accepted })
    }

    /**
     * 从「本次已读」清单里移除指定记录（只删这份记录，不删 Zotero 文献，也不改变文件内容）。
     * 必须落盘，否则重启后又会从 read-items.json 恢复。
     */
    if (sub === '/read-items/remove' && method === 'POST') {
      const body = await readJsonBody(req)
      const sessionId = normalizeSessionId(body.sessionId ?? url.searchParams.get('sessionId'))
      if (!sessionId) return sendJson(res, 400, { error: '缺少 sessionId' })

      const keys = Array.isArray(body.keys) ? body.keys : []
      const wanted = new Set(keys.map((k) => String(k ?? '').trim().toUpperCase()).filter(Boolean))
      if (wanted.size === 0) return sendJson(res, 400, { error: '缺少要删除的 keys' })

      const before = deps.readItems.get(sessionId) ?? []
      const after = before.filter((k) => !wanted.has(k))
      if (after.length === 0) deps.readItems.delete(sessionId)
      else deps.readItems.set(sessionId, after)
      const atMap = deps.readAt?.get(sessionId)
      if (atMap) {
        for (const k of [...atMap.keys()]) if (!after.includes(k)) atMap.delete(k)
        if (atMap.size === 0) deps.readAt.delete(sessionId)
      }
      deps.persistReadItems()
      deps.reportHostDiag({
        event: 'host:read-remove',
        key: sessionId,
        requested: wanted.size,
        removed: before.length - after.length,
        left: after.length,
      })
      return sendJson(res, 200, { ok: true, removed: before.length - after.length, left: after.length })
    }

    if (sub === '/read-items/clear' && method === 'POST') {
      const sessionId = normalizeSessionId(url.searchParams.get('sessionId'))
      deps.readItems.delete(sessionId)
      deps.readAt?.delete(sessionId)
      deps.persistReadItems()
      return sendJson(res, 200, { ok: true })
    }

    // PDF 字节流：阅读器用 pdf.js 直接渲染，支持 Range 以便大文件按需加载
    if (sub === '/pdf') {
      const item = await deps.findItem(url.searchParams.get('key') ?? '')
      const stat = await fsp.stat(item.pdfPath)
      res.setHeader('Content-Type', 'application/pdf')
      res.setHeader('Accept-Ranges', 'bytes')
      res.setHeader('Cache-Control', 'private, max-age=60')
      const range = req.headers.range
      if (range) {
        const m = /bytes=(\d*)-(\d*)/.exec(range)
        const start = m && m[1] ? Number(m[1]) : 0
        const end = m && m[2] ? Math.min(Number(m[2]), stat.size - 1) : stat.size - 1
        if (start >= stat.size || start > end) {
          res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` })
          res.end()
          return
        }
        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${end}/${stat.size}`,
          'Content-Length': String(end - start + 1),
        })
        const handle = await fsp.open(item.pdfPath, 'r')
        try {
          await new Promise((resolve) => {
            const stream = handle.createReadStream({ start, end })
            // 用事件手工转发，而不是 stream.pipe(res)：pipe 要求 res 是完整 Writable 流，
            // 在非标准宿主/测试桩下会抛 "dest.on is not a function"。手工转发只依赖 write/end。
            stream.on('data', (chunk) => {
              try { res.write(chunk) } catch { stream.destroy() }
            })
            stream.on('error', resolve)
            stream.on('end', () => { try { res.end() } catch { /* 已断开 */ } ; resolve() })
          })
        } finally {
          await handle.close().catch(() => {})
        }
        return
      }
      res.writeHead(200, { 'Content-Length': String(stat.size) })
      res.end(await fsp.readFile(item.pdfPath))
      return
    }

    // 文档元信息 + 大纲
    if (sub === '/doc') {
      const item = await deps.findItem(url.searchParams.get('key') ?? '')
      const forceMineru = url.searchParams.get('mineru') === '1'
      const doc = await deps.documentOf(item, { forceMineru })
      sendJson(res, 200, {
        key: item.itemKey,
        title: item.title,
        authors: item.creators,
        year: item.year,
        publication: item.publication,
        abstract: item.abstract?.slice(0, 1200) ?? '',
        pageCount: doc.pageCount,
        source: doc.source,
        approxPages: Boolean(doc.approxPages),
        scanned: Boolean(doc.scanned),
        /**
         * 大纲不在路由层截断。
         *
         * 原来这里是 slice(0, 40)，而书签型大纲（手册/教材）常有几百上千条，
         * 用户看到的是「大纲只显示前面几条」。条数上限交给 outlineOf 统一控制。
         */
        outline: doc.outline,
        ...(doc.mineruError ? { mineruError: doc.mineruError } : {}),
      })
      return
    }

    /**
     * 批注：读。
     * 返回已有高亮/备注 + 附件 key（写入时要靠它定位父条目），
     * 外加本地 API 的可用性，让前端能提前说明「能不能加」。
     */
    if (sub === '/annotations' && method === 'GET') {
      const itemKey = String(url.searchParams.get('key') ?? '').trim()
      if (!itemKey) return sendJson(res, 400, { error: '缺少 key' })
      const cloudIo = deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}
      /**
       * 通道：本地 sqlite 快照优先（Zotero 关着不影响读），
       * 本地库读不出来（没装 Zotero / 数据目录变了 / 快照被锁）才走云端。
       * `via` 告诉前端这一屏数据是哪条通道给的。
       */
      let item = null
      let localError = null
      try {
        item = await deps.findItem(itemKey)
      } catch (error) {
        /**
         * 只有「本地库整体读不出来」才算通道不在；「库里没有这一条」是业务错误，
         * 原样抛出（外层统一回 500），别让云端 404 盖掉真实原因。
         */
        if (!isLocalDataUnavailable(error)) throw error
        localError = errorText(error)
      }
      if (item) {
        try {
          const result = await loadAnnotations(deps.settings, deps.cacheDir, itemKey, readAnnotations)
          const probe = await probeLocalApi()
          const localWritable = probe.available && probe.writable
          /**
           * 本地写不了不等于整体不能写：云端 key 可写时按钮必须保持可用，
           * 否则「不打开 Zotero 也能加批注」在界面上根本点不到。
           * 本地可写 / 没配 key 时不探测云端，省掉一次可能卡几秒的网络往返。
           */
          const cloud = localWritable || !deps.settings.cloudApiKey
            ? { configured: Boolean(deps.settings.cloudApiKey), canWrite: false, reason: null }
            : await cloudWriteCapability(deps.settings, { ...cloudIo, timeoutMs: 4000 })
          const canWrite = localWritable || cloud.canWrite
          return sendJson(res, 200, {
            annotations: result.annotations,
            attachmentKey: result.attachmentKey ?? item.attachmentKey ?? null,
            canWrite,
            /**
             * 原因顺序：云端给了原因就用云端的。
             *
             * 原来是 `probe.reason ?? cloud.reason`（本地优先）。但本地通道不在时
             * probe.reason **必定有值** —— 就是那句「连不上 127.0.0.1:23119 / 本地 API 未启用」，
             * 于是云端失败的真实原因永远被盖住。实测复现：本地 Zotero 启动竞态期间
             * 本地 API 还没起、同时云端 key 也已失效（/keys/current → 403 Invalid key），
             * 界面只报「连不上本地服务，去勾那个设置」，而那个设置本来就是开的
             * （prefs 里 httpServer.localAPI.enabled=true），真正该修的云端 key 一次都没被提示。
             *
             * 云端优先之后，本地原因仍在响应体的 localError 字段里（POST/DELETE 都带），
             * 信息没丢，只是不再拿它盖住结论。
             */
            writeBlockedReason: canWrite ? null : (cloud.reason ?? probe.reason ?? null),
            colors: HIGHLIGHT_COLORS,
            via: 'local',
          })
        } catch (error) {
          if (!isLocalDataUnavailable(error)) throw error
          localError ??= errorText(error)
        }
      }
      if (!localError) localError = '本地读不到这篇文献的批注'
      try {
        const cloudResult = await readAnnotationsViaCloud({
          settings: deps.settings,
          itemKey,
          attachmentKey: url.searchParams.get('attachmentKey'),
          ...cloudIo,
        })
        return sendJson(res, 200, {
          annotations: cloudResult.annotations,
          attachmentKey: cloudResult.attachmentKey,
          canWrite: cloudResult.canWrite === true,
          writeBlockedReason: cloudResult.canWrite === true ? null : (cloudResult.writeBlockedReason ?? null),
          colors: HIGHLIGHT_COLORS,
          via: 'cloud',
          localError,
        })
      } catch (error) {
        const failure = cloudFailureResponse(error)
        return sendJson(res, failure.status, { ...failure.body, via: null, localError })
      }
    }

    /** 批注：新建（高亮 + 可选备注）。 */
    if (sub === '/annotations' && method === 'POST') {
      const body = await readJsonBody(req)
      const itemKey = String(body.itemKey ?? '')
      const kind = String(body.annotationKind ?? 'highlight').toLowerCase()
      /**
       * 只有高亮/下划线必须有选中文字。
       * 便签是「点一个位置留个便条」，可以没有选中文本 —— 以前这里对 note 也强制
       * 要求 text，导致便签根本走不到写入。
       */
      const needsText = kind !== 'note' && kind !== 'freetext' && kind !== 'ink'
      const text = String(body.text ?? '').trim()
      const hasRects = Array.isArray(body.rects) && body.rects.length > 0
      if (needsText && !text) return sendJson(res, 400, { error: '没有选中文字' })
      /**
       * 便签允许是**空的**（只放一个位置标记，内容之后在 Zotero 里写）——
       * 这正是 Zotero 阅读器便签工具的行为。只有连位置都没有时才拦。
       */
      if (!needsText && !text && !String(body.comment ?? '').trim() && !hasRects) {
        return sendJson(res, 400, { error: '便签需要一个位置' })
      }
      const cloudIo = deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}
      /**
       * 附件 key：前端可能已知（从 /annotations 拿到），否则现查一次。
       * 本地库读不出来时**不要立刻 400** —— 云端能按文献 key 自己找附件，
       * 这正是「这台机器上 Zotero 没开 / 没装」时仍然可以写批注的那种情况。
       */
      let item = null
      let localError = null
      try {
        item = await deps.findItem(itemKey)
      } catch (error) {
        // 同 GET：库里没有这条 → 业务错误，不回退云端
        if (!isLocalDataUnavailable(error)) throw error
        localError = errorText(error)
      }
      let attachmentKey = body.attachmentKey ? String(body.attachmentKey) : (item?.attachmentKey ?? null)
      if (!attachmentKey) {
        try {
          const r = await loadAnnotations(deps.settings, deps.cacheDir, itemKey, readAnnotations)
          attachmentKey = r.attachmentKey
        } catch (error) {
          if (!isLocalDataUnavailable(error)) throw error
          localError ??= errorText(error)
        }
      }
      /**
       * 本地确实查过、确实没有 PDF：保持原来的 400，不用去云端碰运气 ——
       * 「这篇文献没有附件」换个通道也一样，提示还能准确指向附件。
       */
      if (!attachmentKey && !localError) {
        return sendJson(res, 400, { error: '这篇文献没有找到 PDF 附件，无法挂批注' })
      }

      const local = attachmentKey
        ? await createAnnotation({
          parentItemKey: itemKey,
          attachmentKey,
          text,
          comment: String(body.comment ?? ''),
          color: String(body.color ?? '#ffd400'),
          pageIndex: Number(body.pageIndex ?? 0),
          rects: Array.isArray(body.rects) ? body.rects : [],
          pageLabel: body.pageLabel,
          // sortIndex 第三段要用页高算「距顶部距离」，前端拿得到 viewport 就传
          pageHeightPt: Number(body.pageHeightPt) || undefined,
          annotationKind: body.annotationKind,
        })
        : null

      if (local?.ok) return sendJson(res, 200, { ok: true, key: local.key, via: 'local' })
      /**
       * 只有「本地通道不在」才改走云端（判定见 localChannelAbsent）。
       * 业务错误原样回给前端，那样才看得见「条目不存在 / 参数非法 / 授权被拒」。
       */
      if (local && !localChannelAbsent(local)) {
        return sendJson(res, local.needAuth ? 401 : 400, { error: local.reason, via: 'local' })
      }

      try {
        const cloud = await writeAnnotationViaCloud({
          settings: deps.settings,
          itemKey,
          attachmentKey,
          text,
          comment: String(body.comment ?? ''),
          color: String(body.color ?? '#ffd400'),
          pageIndex: Number(body.pageIndex ?? 0),
          rects: Array.isArray(body.rects) ? body.rects : [],
          pageLabel: body.pageLabel,
          pageHeightPt: Number(body.pageHeightPt) || undefined,
          annotationKind: body.annotationKind,
          ...cloudIo,
        })
        return sendJson(res, 200, {
          ok: true,
          key: cloud.key,
          via: 'cloud',
          version: cloud.version,
          // 让前端能说明「为什么这次走了云端」，而不是静默换通道
          localError: local ? local.reason : localError,
        })
      } catch (error) {
        const failure = cloudFailureResponse(error)
        /**
         * `via: null`：这次没写成功，两条通道都不认领它。
         * 云端原因在 body.error / body.code，本地原始原因在 localError。
         */
        return sendJson(res, failure.status, {
          ...failure.body,
          via: null,
          localError: local ? local.reason : localError,
        })
      }
    }

    /** 批注：删除。本地通道不在时改走云端（同样要 version）。 */
    if (sub === '/annotations' && method === 'DELETE') {
      const key = url.searchParams.get('annotKey') ?? ''
      if (!key) return sendJson(res, 400, { error: '缺少 annotKey' })
      const cloudIo = deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}
      const result = await deleteAnnotation(key)
      if (result.ok) return sendJson(res, 200, { ok: true, via: 'local' })
      /**
       * 同新建：key 不存在、服务端拒绝删除、授权被拒都是业务错误，原样回；
       * 只有「本地通道不在」才换云端。
       */
      if (!localChannelAbsent(result)) {
        return sendJson(res, result.needAuth ? 401 : 400, { error: result.reason, via: 'local' })
      }
      try {
        const cloud = await deleteAnnotationViaCloud({
          settings: deps.settings,
          annotationKey: key,
          ...cloudIo,
        })
        return sendJson(res, 200, {
          ok: true,
          via: 'cloud',
          // 让前端能说明「这条是在云端删的」，而不是静默换通道
          localError: result.reason,
          parentItem: cloud.parentItem,
        })
      } catch (error) {
        const failure = cloudFailureResponse(error)
        return sendJson(res, failure.status, { ...failure.body, via: null, localError: result.reason })
      }
    }

    /**
     * 批注：修改已有批注（颜色 / 评论 / 标签，可同时传），同步到 Zotero。
     *
     * 向后兼容旧的 `{annotKey, color}` 调用（改色那条已经实测通过，不能弄坏）。
     * 三个字段至少给一个，否则 updateAnnotation 会返回「没有要修改的字段」。
     */
    if (sub === '/annotations' && method === 'PATCH') {
      const body = await readJsonBody(req)
      const key = String(body.annotKey ?? url.searchParams.get('annotKey') ?? '')
      if (!key) return sendJson(res, 400, { error: '缺少 annotKey' })
      const cloudIo = deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}
      /** 四个字段原样传给本地与云端两条通道，归一化只发生在 buildAnnotationPatch。 */
      const patch = {
        color: body.color,
        comment: body.comment,
        tags: body.tags,
        type: body.type,
      }
      const result = await updateAnnotation(key, patch)
      if (result.ok) return sendJson(res, 200, { ok: true, patch: result.patch, via: 'local' })
      /**
       * 同新建：颜色非法、类型不支持、key 不存在、授权被拒都是业务错误，原样回；
       * 只有「本地通道不在」才换云端。
       */
      if (!localChannelAbsent(result)) {
        return sendJson(res, result.needAuth ? 401 : 400, { error: result.reason, via: 'local' })
      }
      try {
        const cloud = await updateAnnotationViaCloud({
          settings: deps.settings,
          annotationKey: key,
          patch,
          ...cloudIo,
        })
        return sendJson(res, 200, {
          ok: true,
          patch: cloud.patch,
          via: 'cloud',
          // 写入前读到的 version：412 就是它过期了，所以一并回给前端便于排查
          version: cloud.version,
          localError: result.reason,
        })
      } catch (error) {
        const failure = cloudFailureResponse(error)
        return sendJson(res, failure.status, { ...failure.body, via: null, localError: result.reason })
      }
    }

    /** Zotero 本地 API 状态：设置面板里用它提示写入是否就绪。 */
    if (sub === '/zotero/status') {
      const probe = await probeLocalApi()
      return sendJson(res, 200, probe)
    }

    /* --------------------------------------------------- 云端 Web API */

    /**
     * 全文搜索：在已收藏 PDF 的正文里找关键词。
     *
     * 数据来自 Zotero 自己的全文索引（独立 fulltext.sqlite，FTS5），
     * 不重新解析 PDF —— 那要几百毫秒一篇，整库跑完是分钟级。
     *
     * 索引不可用（用户从没在 Zotero 里打开过 PDF，或版本过旧）时回
     * `indexed:false` 而不是报错：这是正常状态，不是故障。
     */
    if (sub === '/search/fulltext' && method === 'GET') {
      const q = (url.searchParams.get('q') ?? '').trim()
      if (!q) return sendJson(res, 400, { error: '缺少查询词 q' })
      const limit = clampInt(url.searchParams.get('limit'), 1, 100, 50)
      try {
        const lib = await deps.library()
        const out = await searchFulltext({
          dataDir: lib.dataDir,
          cacheDir: deps.cacheDir,
          query: q,
          limit,
        })
        // 页码要读 ft-cache（文件 IO），只在有结果时才补
        const results = out.results.length > 0
          ? await enrichWithPages(lib.dataDir, out.results, q)
          : []
        return sendJson(res, 200, {
          ok: true,
          indexed: out.indexed,
          query: q,
          total: results.length,
          results,
          ...(out.reason ? { reason: out.reason } : {}),
        })
      } catch (error) {
        return sendJson(res, 200, {
          ok: false,
          indexed: false,
          query: q,
          results: [],
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }

    /**
     * 云端连通性 / key 校验。
     *
     * 三种失败要能区分开，否则用户不知道该改什么：
     *   · 没填 key          → code=no_key
     *   · key 无效          → code=invalid_key（注意云端对这个回 403 纯文本，不是 401）
     *   · 连不上（VPN 没开）→ code=network / timeout
     * 一律回 200 + `{ ok:false, code, error }`：这是「诊断」接口，
     * 用 4xx/5xx 会让前端把可解释的状态当成崩溃。
     */
    if (sub === '/cloud/status' && method === 'GET') {
      const apiKey = deps.settings.cloudApiKey
      if (!apiKey) {
        return sendJson(res, 200, {
          ok: false,
          code: ERROR_CODES.NO_KEY,
          error: '还没有配置云端 API key。请在 zotero.org/settings/keys 创建一个，勾选允许读写。',
          userID: deps.settings.cloudUserID || '',
        })
      }
      try {
        const info = await probeCloudKey(apiKey, { fetchImpl: deps.fetchImpl })
        /**
         * 用 /keys/current 返回的 userID 回填**响应**。
         *
         * 不再自动写盘：配置事实来源已统一到 profile patch，由一个 HTTP 探测
         * 顺手改配置会触发插件重载，把这次请求本身掐断。插件页表单里有 userID 字段，
         * 用户点保存即可。
         */
        return sendJson(res, 200, {
          ok: true,
          userID: info.userID,
          username: info.username,
          canWrite: info.canWrite,
        })
      } catch (error) {
        return sendJson(res, 200, { ...toErrorPayload(error), userID: deps.settings.cloudUserID || '' })
      }
    }

    /**
     * 旧写入口停用：云端 key 已进插件页表单（POST /config）。
     *
     * 保留一条明确的 501，比静默 404 更容易让人知道去哪儿改。
     */
    if (sub === '/cloud/config' && method === 'POST') {
      return sendJson(res, 501, {
        error: '云端 key / userID 已迁移到 DSH 左侧栏「Zotero 伴读」菜单页（整页配置里填写）。',
        // 附带旧槽位 id 仅供老客户端识别 501 语义；该槽位已不再注册表单。
        migratedTo: 'plugins.bundle.config',
      })
    }

    /** 列云端文献（分页）。总数取 Total-Results，拿不到就是 null 而不是 0。 */
    if (sub === '/cloud/items' && method === 'GET') {
      const limit = clampInt(url.searchParams.get('limit'), 1, 100, 25)
      const start = clampInt(url.searchParams.get('start'), 0, 1_000_000, 0)
      try {
        const out = await listCloudItems({
          apiKey: deps.settings.cloudApiKey,
          userID: deps.settings.cloudUserID,
          limit,
          start,
          itemType: url.searchParams.get('itemType') || undefined,
          fetchImpl: deps.fetchImpl,
        })
        return sendJson(res, 200, {
          ok: true,
          items: out.items.map(summarizeCloudItem),
          total: out.total,
          start: out.start,
          limit: out.limit,
        })
      } catch (error) {
        return sendJson(res, 200, toErrorPayload(error))
      }
    }

    /** 读某条目的云端批注。 */
    if (sub === '/cloud/annotations' && method === 'GET') {
      const itemKey = (url.searchParams.get('itemKey') ?? '').trim()
      if (!itemKey) return sendJson(res, 400, { error: '缺少 itemKey' })
      try {
        const out = await listCloudAnnotations({
          apiKey: deps.settings.cloudApiKey,
          userID: deps.settings.cloudUserID,
          itemKey,
          fetchImpl: deps.fetchImpl,
        })
        return sendJson(res, 200, { ok: true, annotations: out.annotations, total: out.total })
      } catch (error) {
        return sendJson(res, 200, toErrorPayload(error))
      }
    }

    /** 写云端批注。版本冲突（412）要原样回给前端，它才知道该刷新。 */
    if (sub === '/cloud/annotations' && method === 'POST') {
      const body = await readJsonBody(req)
      try {
        const out = await createCloudAnnotation({
          apiKey: deps.settings.cloudApiKey,
          userID: deps.settings.cloudUserID,
          fields: {
            parentItem: body.parentItem ?? body.itemKey,
            text: body.text,
            comment: body.comment,
            color: body.color,
            pageLabel: body.pageLabel,
            sortIndex: body.sortIndex,
            position: body.position,
            tags: body.tags,
            annotationType: body.annotationType,
          },
          fetchImpl: deps.fetchImpl,
        })
        return sendJson(res, 200, { ok: true, key: out.key, version: out.version })
      } catch (error) {
        // 参数错用 400（是调用方的问题），其它按诊断结果回 200
        if (error instanceof CloudApiError && error.code === ERROR_CODES.BAD_REQUEST) {
          return sendJson(res, 400, toErrorPayload(error))
        }
        return sendJson(res, 200, toErrorPayload(error))
      }
    }

    /**
     * 云端 PDF 字节流。
     *
     * 与 `/pdf` 的区别：那条读本地 storage，这条读云端已同步的副本。
     * 云端没有（404）时给出明确原因 —— Zotero 只允许下载已同步的附件，
     * 这是它的设计，不是我们的 bug。
     */
    if (sub === '/cloud/pdf' && method === 'GET') {
      const itemKey = (url.searchParams.get('key') ?? '').trim()
      if (!itemKey) return sendJson(res, 400, { error: '缺少 key' })
      try {
        const file = await getCloudFile({
          apiKey: deps.settings.cloudApiKey,
          userID: deps.settings.cloudUserID,
          itemKey,
          fetchImpl: deps.fetchImpl,
        })
        res.writeHead(200, {
          'Content-Type': file.contentType || 'application/pdf',
          'Content-Length': String(file.bytes),
          'Cache-Control': 'no-store',
        })
        res.end(file.buffer)
        return
      } catch (error) {
        return sendJson(res, 200, toErrorPayload(error))
      }
    }

    // 单页文本（划词兜底、提问定位用）
    if (sub === '/page') {
      const item = await deps.findItem(url.searchParams.get('key') ?? '')
      const doc = await deps.documentOf(item)
      const page = clampInt(url.searchParams.get('page'), 1, Math.max(1, doc.pages.length), 1)
      sendJson(res, 200, { page, total: doc.pages.length, text: doc.pages[page - 1] ?? '' })
      return
    }

    // 划词：翻译 / 解释
    if (sub === '/selection' && method === 'POST') {
      const body = await readJsonBody(req)
      const text = String(body.text ?? '').trim()
      if (!text) {
        sendJson(res, 400, { error: '没有选中文本' })
        return
      }
      /**
       * 会话 id 用于取「本会话当前模型」。
       *
       * 前端本来就在别的路由里带 `sessionId`（searched 那套），这里沿用同一个
       * 来源：body 优先，其次 query。取不到不算错 —— 只是退回部署默认模型，
       * 与本次改动之前的行为一致。
       */
      const sessionId = normalizeSessionId(body.sessionId ?? url.searchParams.get('sessionId'))
      const out = await translateSelection(llmFacade(rctx, sessionId), text, {
        mode: body.mode === 'explain' ? 'explain' : 'translate',
        override: selectionOverride(deps.settings, body.mode === 'explain' ? 'explain' : 'translate'),
        // 档位序列来自设置（默认 off→low→模型默认）
        efforts: deps.settings.translateEfforts,
        // 推理档位回退、空结果、超时都要留痕：这些失败在前端都只剩一片空白
        onDiag: deps.reportHostDiag,
      })
      sendJson(res, 200, { text: out, mode: body.mode === 'explain' ? 'explain' : 'translate' })
      return
    }

    sendJson(res, 404, { error: `未知路径 ${sub}` })
  } catch (error) {
    sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
  }
}

export { pickSelection }
