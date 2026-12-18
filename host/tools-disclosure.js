/**
 * 按需披露 Zotero 工具：默认直接注册全部；可选 toolDisclosure: 'on-demand'。
 *
 * 只通过宿主公开的注册、scoped ctx.tools、guidance 和生命周期事件接入：
 *   1. 选中的工具只注册到 exec.agent 自己的 ctx.tools，不写入全局，不串会话。
 *   2. 每个可加载定义带与 loader 相同的 guidance section；真实 DSH 只把该 section 中
 *      对当前 scope 已解析的工具名传给回调，普通工具加载前不在其中、加载后才出现，插件据此隐藏。
 *      guidance 回调没有 scope 时保守展示完整目录；没有 guidance 机制的旧宿主退回全部工具直接注册。
 *   3. 保存选择只淘汰非活跃历史会话；本进程注册或宿主 live agents 中的会话保留原选择与 LRU。
 *      坏文件、坏行、失效工具名只告警且保留原文件；当前进程仍可加载并记选择，但不覆盖坏文件。
 *   4. 按会话 ID 保存工具名到 dataDir/tool-disclosure.json，在 agent 重建或插件重载时恢复；
 *      旧实例的 scoped 注册仍释放，不保存对话内容或旧注册对象。
 */
import fs from 'node:fs'
import path from 'node:path'


export const TOOL_LOADER_NAME = 'zotero_load_tools'
export const TOOL_GUIDANCE_SECTION = 'zotero:on-demand-tools'
const STORE_VERSION = 1
const MAX_SAVED_SESSIONS = 256
const MAX_STORE_BYTES = 2 * 1024 * 1024

function catalogText(tools, loaded = null) {
  // 真实 ToolsService 传的是本 guidance 组在 scope 已解析的工具名，不是整个会话的工具列表。
  // 非数组表示回调没有可用的宿主上下文：保守显示目录，不把缺失数据误判为“全部已加载”。
  const present = Array.isArray(loaded) ? new Set(loaded) : null
  const list = [...tools.values()].sort((a, b) => a.name.localeCompare(b.name))
  const pending = present ? list.filter((t) => !present.has(t.name)) : list
  if (pending.length === 0) return ''
  const lines = pending.map((t) => `- ${t.name}: ${String(t.description ?? '').trim().split(/\n/, 1)[0].slice(0, 160)}`)
  return [
    '### Zotero 工具（按需加载）',
    '这些工具当前不在你的工具列表里。调用前先用 ' + TOOL_LOADER_NAME + ' 加载需要的工具（可一次传多个名称）。已加载的工具会从下方目录消失，本会话后续可直接调用。',
    lines.join('\n'),
  ].join('\n\n')
}

/**
 * 构建按需披露运行时。它只构造定义、不注册；调用 register() 后才生效。
 * @param {object} options
 * @param {object[]} options.tools 所有可加载工具的 ToolDefinition 数组（不含加载器）
 * @param {object} options.ctx 插件上下文（提供 ctx.on / ctx.effect / ctx.tools）
 * @param {Function} options.defineLoader 可选：测试注入加载器定义工厂；默认使用 defineTool
 * @param {string|null} options.storePath 可选：会话加载选择持久化文件；省略则只在内存按会话保存
 * @param {Function} options.listAgents 可选：插件重载时列出存活会话（默认读取 ctx.get('agents').list()）
 * @param {object} options.ctx 插件上下文（提供 ctx.on / ctx.effect / ctx.tools；真实 guidance 还需注册表的 guidanceTools 与 guidanceText）
 * @param {Function} options.warn 可选：警告输出
 * @returns {{loader: object, register: Function, listLoaded: Function, loadedTools: Function, status: Function}}
 */
export function createOnDemandRuntime({ tools, ctx, defineLoader, storePath = null, listAgents, warn } = {}) {
  if (!Array.isArray(tools) || tools.length === 0) throw new Error('按需披露需要非空的工具列表')
  if (!ctx?.tools || !ctx?.effect) throw new Error('按需披露缺少插件上下文')
  const offered = new Map()
  for (const tool of tools) {
    if (!tool || typeof tool.name !== 'string' || !tool.name) throw new Error('工具缺少 name')
    if (tool.name === TOOL_LOADER_NAME) throw new Error('工具列表不能包含加载器名称')
    if (offered.has(tool.name)) throw new Error(`工具名重复：${tool.name}`)
    offered.set(tool.name, tool)
  }
  const logWarn = typeof warn === 'function'
    ? warn
    : (message, error) => console.warn(`[dsh-zotero-reader] ${message}${error ? '：' + (error instanceof Error ? error.message : String(error)) : ''}`)
  const loader = makeLoader()
  // guidance 是宿主识别同组工具的句柄。给每个可加载定义加的就是同一个 loader guidance；
  // 真实 ToolsService 注册后，guidanceTools(section) 才同时包含 loader 与已加载工具。
  for (const [name, tool] of offered) offered.set(name, { ...tool, guidance: loader.guidance })
  /** agent → { names: Set<string>, disposers: Map<string, Function> }，只代表当前 agent 实例上的 scoped 注册。 */
  const registrations = new Map()
  /** 会话 ID → 已加载名称。跨 agent 重建、插件重载保留；只有明确移除名称/失效工具才删。 */
  const saved = new Map()
  let storeLoaded = false
  let storeUnsafe = false
  let published = false

  function sessionIdOf(agent) {
    const id = agent?.session?.id ?? agent?.id ?? ''
    return typeof id === 'string' ? id.trim() : String(id ?? '').trim()
  }

  /** 具有按需披露所需的 guidance 组查询能力。 */
  function canDisclose() {
    return typeof loader.guidance?.text === 'function'
      && typeof ctx.tools.guidanceText === 'function'
      && ctx.tools.guidanceTools instanceof Map
  }

  function makeLoader() {
    const definition = {
      name: TOOL_LOADER_NAME,
      host: 'independent',
      description: '按需加载 Zotero 工具：把选中的工具加入当前会话的工具列表。先查看系统提示中的「Zotero 工具（按需加载）」目录，再调用本工具。tools 参数可传一个或多个工具名；已加载的名称会按会话保存，并在会话重新激活或插件重载后自动恢复。',
      parameters: {
        tools: { type: 'array', required: true, items: { type: 'string' }, description: '要加载的 Zotero 工具名（与目录中的名称完全一致，例如 zotero_search_items）。可传多个。' },
      },
      output: {
        schema: { type: 'object', properties: { ok: { type: 'boolean' }, loaded: { type: 'array', items: { type: 'string' } }, alreadyLoaded: { type: 'array', items: { type: 'string' } }, unknown: { type: 'array', items: { type: 'string' } } }, required: ['ok', 'loaded', 'alreadyLoaded', 'unknown'] },
        render: (_args, v) => {
          const lines = []
          if (v.loaded?.length) lines.push(`已加载：${v.loaded.join(', ')}`)
          if (v.alreadyLoaded?.length) lines.push(`已在此会话加载：${v.alreadyLoaded.join(', ')}`)
          if (v.unknown?.length) lines.push(`未找到：${v.unknown.join(', ')}`)
          if (!v.ok) lines.push('请从系统提示中的 Zotero 工具目录选择名称。')
          return [{ type: 'text', text: lines.join('\n') || '没有加载任何工具。' }]
        },
      },
      guidance: {
        section: TOOL_GUIDANCE_SECTION,
        order: 'MCP_SERVERS',
        // available 是共用本 guidance section、并在当前 scope 已解析的工具名（含加载器自身）。
        // 普通工具加载前不会出现在列表中，加载后才出现，因此才能隐藏已加载项。
        text: (available) => (published ? catalogText(offered, available) : null),
      },
      execute: async (args, exec) => {
        const names = Array.isArray(args?.tools) ? args.tools : (typeof args?.tools === 'string' ? [args.tools] : [])
        const wanted = [...new Set(names.map((s) => String(s ?? '').trim()).filter(Boolean))]
        if (wanted.length === 0) throw new Error(`${TOOL_LOADER_NAME} 需要至少一个工具名（tools 数组）`)
        const agent = exec?.agent
        if (!agent) throw new Error(`${TOOL_LOADER_NAME} 只能在会话内调用（缺少当前 agent 上下文）`)
        return loadInto(agent, wanted)
      },
    }
    return typeof defineLoader === 'function' ? defineLoader(definition) : definition
  }

  /**
   * 只淘汰没有存活会话的历史选择；仍在本进程注册表或宿主 live agents 中的会话不淘汰。
   * 宿主列出的存活数超过容量时允许临时超限，而非丢弃当前会话。
   */
  function trimSaved() {
    if (saved.size <= MAX_SAVED_SESSIONS) return
    const live = new Set()
    for (const agent of liveAgents()) {
      const sid = sessionIdOf(agent)
      if (!sid) continue
      live.add(sid)
      touchSaved(sid)
    }
    for (const agent of registrations.keys()) {
      const sid = sessionIdOf(agent)
      if (sid) live.add(sid)
    }
    for (const sid of saved.keys()) {
      if (saved.size <= MAX_SAVED_SESSIONS) break
      if (!live.has(sid)) saved.delete(sid)
    }
  }

  /** Map 插入顺序就是 LRU 顺序；每次登记、加载或恢复将该项移到最后。 */
  function touchSaved(sid) {
    const names = saved.get(sid)
    if (!names) return
    saved.delete(sid)
    saved.set(sid, names)
  }
  /**
   * 只写工具名与会话 ID，不写会话内容；原子替换，失败不阻止当前会话加载工具。
   * 读到坏文件/行/未知工具时保留原文件，不无备份覆盖；当前进程仍正常加载和记录选择。
   */
  function persist() {
    if (!storePath) return
    trimSaved()
    if (storeUnsafe) {
      logWarn('保存按需工具选择失败：原文件未通过读取或格式检查，为避免覆盖已保留原文件。当前会话仍可使用已加载工具。')
      return
    }
    const tmp = `${storePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
    try {
      fs.mkdirSync(path.dirname(storePath), { recursive: true })
      const sessions = Object.create(null)
      for (const [id, names] of saved) {
        if (names.size > 0) sessions[id] = [...names].sort()
      }
      const payload = JSON.stringify({ version: STORE_VERSION, sessions }, null, 2)
      if (Buffer.byteLength(payload, 'utf8') > MAX_STORE_BYTES) {
        logWarn(`按需工具选择超过 ${MAX_STORE_BYTES} 字节上限，保留上一份磁盘文件。当前会话仍可使用已加载工具。`)
        return
      }
      fs.writeFileSync(tmp, payload, 'utf8')
      fs.renameSync(tmp, storePath)
    } catch (error) {
      try { fs.rmSync(tmp, { force: true }) } catch { /* 忽略清理失败 */ }
      logWarn('保存按需工具选择失败；当前会话仍可使用已加载工具', error)
    }
  }

  /**
   * 读取有效记录；无效文件、会话行或失效名称都发可读警告。
   * 全坏与部分坏共用同一策略：忽略坏项、使用其余有效项恢复，整份原文件保持不动。
   * 新加载仍保存在本进程内存；修复或移走原文件后，下次启动即可正常保存。
   */
  function loadStore() {
    if (storeLoaded) return
    storeLoaded = true
    if (!storePath) return
    let raw
    try {
      raw = fs.readFileSync(storePath, 'utf8')
    } catch (error) {
      if (error?.code !== 'ENOENT') { storeUnsafe = true; logWarn('读取按需工具选择失败，忽略旧记录并保留原文件', error) }
      return
    }
    try {
      if (Buffer.byteLength(raw, 'utf8') > MAX_STORE_BYTES) throw new Error(`文件超过 ${MAX_STORE_BYTES} 字节上限`)
      const parsed = JSON.parse(raw)
      const rows = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed.sessions : null
      if (!rows || typeof rows !== 'object' || Array.isArray(rows)) throw new Error('缺少 sessions 对象')
      let badRows = 0
      let droppedNames = 0
      for (const [id, list] of Object.entries(rows)) {
        if (typeof id !== 'string' || !id || id.length > 256 || !Array.isArray(list)) { badRows += 1; continue }
        const names = [...new Set(list.filter((n) => typeof n === 'string' && offered.has(n)))]
        droppedNames += list.length - names.length
        if (names.length > 0) saved.set(id, new Set(names))
        else badRows += 1
      }
      if (badRows > 0 || droppedNames > 0) {
        storeUnsafe = true
        logWarn(`按需工具选择含 ${badRows} 条无效会话记录、${droppedNames} 个无效或失效工具名；已忽略这些记录并使用其余有效项，原文件保持不动。`)
      }
    } catch (error) {
      saved.clear()
      storeUnsafe = true
      logWarn('按需工具选择文件无效，已忽略；原文件保持不动以便修复或备份。', error)
      return
    }
    trimSaved()
  }

  /**
   * 在指定 agent 自己的 scoped registry 上注册名称，并把成功项记入会话选择。
   * 任何一项抛错都会回滚本批新增项，且不把本批写入持久化记录。
   */
  function registerNames(agent, names) {
    const scopedTools = agent?.ctx?.tools
    if (!scopedTools || typeof scopedTools.register !== 'function') {
      throw new Error('当前 agent 没有可用的 scoped ctx.tools；无法注册按需工具')
    }
    let entry = registrations.get(agent)
    if (!entry) entry = { names: new Set(), disposers: new Map() }
    const added = []
    try {
      for (const name of names) {
        if (entry.names.has(name)) continue
        const dispose = scopedTools.register(offered.get(name))
        added.push([name, dispose])
        entry.names.add(name)
        entry.disposers.set(name, dispose)
      }
    } catch (e) {
      // 回滚本次已成功注册的项，避免半加载状态。
      for (const [name, dispose] of added.reverse()) {
        try { dispose() } catch { /* ignore */ }
        entry.names.delete(name)
        entry.disposers.delete(name)
      }
      if (entry.names.size === 0 && registrations.get(agent) === entry) registrations.delete(agent)
      throw new Error('加载 Zotero 工具失败：' + (e instanceof Error ? e.message : String(e)))
    }
    if (entry.names.size > 0) {
      registrations.set(agent, entry)
      touchSaved(sessionIdOf(agent))
    }
    if (added.length > 0) {
      const sid = sessionIdOf(agent)
      if (sid) {
        let namesForSession = saved.get(sid)
        if (!namesForSession) {
          namesForSession = new Set()
          saved.set(sid, namesForSession)
        }
        let changed = false
        for (const [name] of added) {
          if (!namesForSession.has(name)) { namesForSession.add(name); changed = true }
        }
        touchSaved(sid)
        trimSaved()
        if (changed) persist()
      }
    }
    return added.map(([name]) => name)
  }
  /** 把已保存的选择恢复到某个 agent 实例；恢复失败只警告，不让宿主创建会话失败。 */
  function restore(agent) {
    const sid = sessionIdOf(agent)
    if (!sid) return []
    const namesForSession = saved.get(sid)
    if (!namesForSession || namesForSession.size === 0) return []
    let changed = false
    for (const name of [...namesForSession]) {
      if (!offered.has(name)) { namesForSession.delete(name); changed = true }
    }
    if (namesForSession.size === 0) { saved.delete(sid); changed = true }
    if (changed) persist()
    if (namesForSession.size === 0) return []
    try {
      return registerNames(agent, [...namesForSession])
    } catch (error) {
      logWarn('恢复本会话已加载的 Zotero 工具失败；可用 ' + TOOL_LOADER_NAME + ' 重新加载', error)
      return []
    }
  }

  /** 把工具注册到当前 agent 自己的作用域（agent.ctx.tools），只对该 agent 可见。 */
  function loadInto(agent, wanted) {
    const scopedTools = agent?.ctx?.tools
    if (!scopedTools || typeof scopedTools.register !== 'function') {
      throw new Error('当前 agent 没有可用的 scoped ctx.tools；无法注册按需工具')
    }
    const unknown = wanted.filter((name) => !offered.has(name))
    // 官方目录里的名称应完全一致；未知名称不注册任何工具，也不污染会话注册表。
    if (unknown.length > 0) return { ok: false, loaded: [], alreadyLoaded: [], unknown }
    const entry = registrations.get(agent)
    const alreadyLoaded = []
    const toLoad = []
    for (const name of wanted) {
      if (entry?.names.has(name)) alreadyLoaded.push(name)
      else toLoad.push(name)
    }
    const loaded = toLoad.length > 0 ? registerNames(agent, toLoad) : []
    return { ok: unknown.length === 0, loaded, alreadyLoaded, unknown }
  }

  function disposeAgent(agent) {
    const entry = registrations.get(agent)
    if (!entry) return
    registrations.delete(agent)
    for (const dispose of entry.disposers.values()) {
      try { dispose() } catch { /* ignore */ }
    }
  }

  function disposeAll() {
    for (const agent of [...registrations.keys()]) disposeAgent(agent)
  }

  function liveAgents() {
    try {
      if (typeof listAgents === 'function') {
        const result = listAgents()
        return Array.isArray(result) ? result : []
      }
      const service = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
      return typeof service?.list === 'function' ? service.list() : []
    } catch (error) {
      logWarn('读取存活会话失败，稍后由 agent/created 恢复按需工具', error)
      return []
    }
  }

  return {
    loader,
    get loaded() { return published },
    register() {
      if (published) throw new Error('按需披露运行时已注册，不能重复注册')
      // 在对外发布前确认宿主有可用的会话生命周期接口；不支持就抛错让插件退回 eager。
      if (typeof ctx.on !== 'function' || typeof ctx.effect !== 'function') throw new Error('当前 DSH 上下文不支持按需披露所需的生命周期接口')
      // 先临时注册 loader，确认宿主原生 guidance 回调实际存在且 loader 自身属于分组；
      // 不可用时撤掉注册，由 index.js 退化为直接注册全部工具。
      const registerLoader = ctx.tools.register(loader)
      if (!canDisclose()) {
        try { registerLoader?.() } catch { /* ignore */ }
        throw new Error('当前 DSH 不支持按需披露的工具 guidance（已加载工具不能从待加载目录隐藏）')
      }
      const guidance = ctx.tools.guidanceTools.get(TOOL_GUIDANCE_SECTION)
      if (!Array.isArray(guidance) || !guidance.includes(loader)) {
        try { registerLoader?.() } catch { /* ignore */ }
        throw new Error('当前 DSH 未把加载器放入可渲染的 guidance 分组')
      }
      loadStore()
      const listeners = []
      let cleaned = false
      const cleanup = () => {
        if (cleaned) return
        cleaned = true
        published = false
        for (const off of listeners.splice(0)) {
          try { if (typeof off === 'function') off() } catch { /* ignore */ }
        }
        try { registerLoader?.() } catch { /* ignore */ }
        // 只撤掉当前存活 agent 的 scoped 注册；saved 和磁盘记录保留，供插件重载恢复。
        disposeAll()
      }
      let effectDispose = null
      const activation = { enqueued: false }
      published = true
      try {
        listeners.push(ctx.on('agent/disposed', ({ agent }) => { disposeAgent(agent) }))
        listeners.push(ctx.on('agent/created', ({ agent }) => {
          if (!published) return
          try { restore(agent) } catch (error) { logWarn('恢复按需工具时出错', error) }
        }))
        // ctx.effect 的回调可能同步调用 disposer（卸载）或返回 disposer（装载）；两者都兼容。
        try { const maybeDispose = ctx.effect(() => { activation.enqueued = true; return cleanup }); effectDispose = typeof maybeDispose === 'function' ? maybeDispose : null } catch (e) { cleanup(); throw e }
        if (!activation.enqueued) { try { effectDispose?.() } catch { /* ignore */ } cleanup() }
        else if (published) {
          // 插件热重载不会重建会话，也不会发 agent/created；主动把选择恢复到仍存活的 agent。
          for (const agent of liveAgents()) {
            try { restore(agent) } catch (error) { logWarn('插件重载后恢复按需工具时出错', error) }
          }
        }
      } catch (error) {
        cleanup()
        throw error
      }
      return () => {
        try { effectDispose?.() } catch { /* ignore */ }
        cleanup()
        return undefined
      }
    },
    listLoaded(agent) { return [...(registrations.get(agent)?.names ?? [])] },
    loadedTools(agent) { return [...(registrations.get(agent)?.names ?? [])].map((n) => offered.get(n)) },
    status() { return { mode: 'on-demand', offered: offered.size, loader: TOOL_LOADER_NAME, sessions: registrations.size, savedSessions: saved.size, ...(storeUnsafe ? { storeUnsafe: true } : {}) } },
  }
}
