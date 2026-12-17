/**
 * 按需披露 Zotero 工具：默认全部直接注册；可选 toolDisclosure: 'on-demand'。
 *
 * 复用 DSH 已有机制，不修改宿主、不直接 import DSH 内部包：
 *   1. 每个会话的 exec.agent 自带 scoped 的 agent.ctx.tools；把选中的工具注册到
 *      agent.ctx.tools，不注册到全局，也不影响其他会话。
 *   2. 工具上的 guidance 是系统提示词说明段。加载器用同一段列出未加载工具目录；
 *      加载后 guidance 自动从目录中移除，加载器本身始终保留。
 */
export const TOOL_LOADER_NAME = 'zotero_load_tools'
export const TOOL_GUIDANCE_SECTION = 'zotero:on-demand-tools'

function catalogText(tools, available = null) {
  // available 是 DSH guidance 回调传入的“当前 scope 可解析的工具名”列表（含加载器自身）；
  // 只列尚未解析的工具。available=null 表示测试/首次渲染时的全量目录。
  const present = Array.isArray(available) ? new Set(available) : null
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
 * @returns {{loader: object, register: Function, listLoaded: Function, status: Function}}
 * @returns {{loader: object, loaded: boolean, register: Function, listLoaded: Function, status: Function}}
 */
export function createOnDemandRuntime({ tools, ctx, defineLoader } = {}) {
  if (!Array.isArray(tools) || tools.length === 0) throw new Error('按需披露需要非空的工具列表')
  if (!ctx?.tools || !ctx?.effect) throw new Error('按需披露缺少插件上下文')
  const offered = new Map()
  for (const tool of tools) {
    if (!tool || typeof tool.name !== 'string' || !tool.name) throw new Error('工具缺少 name')
    if (tool.name === TOOL_LOADER_NAME) throw new Error('工具列表不能包含加载器名称')
    if (offered.has(tool.name)) throw new Error(`工具名重复：${tool.name}`)
    offered.set(tool.name, tool)
  }
  const loader = makeLoader()
  const registrations = new Map() // agent -> { names: Set<string>, disposers: Map<string, Function> }
  let published = false

  function makeLoader() {
    const definition = {
      name: TOOL_LOADER_NAME,
      host: 'independent',
      description: '按需加载 Zotero 工具：把选中的工具加入当前会话的工具列表。先查看系统提示中的「Zotero 工具（按需加载）」目录，再调用本工具。tools 参数可传一个或多个工具名；已加载的名称会保持可用。',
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
        // 官方 guidance 回调收到的是当前 scope 已解析的本工具名列表（含加载器自身）；据此把已加载项从目录隐藏。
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

  /** 把工具注册到当前 agent 自己的作用域（agent.ctx.tools），只对该 agent 可见。 */
  function loadInto(agent, wanted) {
    const scopedTools = agent?.ctx?.tools
    if (!scopedTools || typeof scopedTools.register !== 'function') {
      throw new Error('当前 agent 没有可用的 scoped ctx.tools；无法注册按需工具')
    }
    let entry = registrations.get(agent)
    if (!entry) {
      entry = { names: new Set(), disposers: new Map() }
      registrations.set(agent, entry)
    }
    const unknown = wanted.filter((name) => !offered.has(name))
    // 官方目录里的名称应完全一致；未知名称不注册任何工具，也不污染会话注册表。
    if (unknown.length > 0) return { ok: false, loaded: [], alreadyLoaded: [], unknown }
    const alreadyLoaded = []
    const toLoad = []
    for (const name of wanted) {
      if (entry.names.has(name)) alreadyLoaded.push(name)
      else toLoad.push(name)
    }
    const loaded = []
    const added = []
    try {
      for (const name of toLoad) {
        const dispose = scopedTools.register(offered.get(name))
        added.push([name, dispose])
        entry.names.add(name)
        entry.disposers.set(name, dispose)
        loaded.push(name)
      }
    } catch (e) {
      // 回滚本次已成功注册的项，避免半加载状态。
      for (const [name, dispose] of added.reverse()) {
        try { dispose() } catch { /* ignore */ }
        entry.names.delete(name)
        entry.disposers.delete(name)
      }
      throw new Error('加载 Zotero 工具失败：' + (e instanceof Error ? e.message : String(e)))
    }
    return { ok: unknown.length === 0, loaded, alreadyLoaded, unknown }
  }

  function disposeAll() {
    for (const entry of registrations.values()) {
      for (const dispose of entry.disposers.values()) { try { dispose() } catch { /* ignore */ } }
    }
    registrations.clear()
  }

  return {
    loader,
    get loaded() { return published },
    register() {
      if (published) throw new Error('按需披露运行时已注册，不能重复注册')
      // 在对外发布前确认宿主有可用的会话生命周期接口；不支持就抛错让插件退回 eager。
      if (typeof ctx.on !== 'function' || typeof ctx.effect !== 'function') throw new Error('当前 DSH 上下文不支持按需披露所需的生命周期接口')
      const registerLoader = ctx.tools.register(loader)
      const cleanup = () => { if (!published) return; published = false; try { registerLoader?.() } catch { /* ignore */ } disposeAll() }
      const onDisposed = ctx.on?.('agent/disposed', ({ agent }) => {
        const entry = registrations.get(agent)
        if (!entry) return
        registrations.delete(agent)
        for (const dispose of entry.disposers.values()) { try { dispose() } catch { /* ignore */ } }
      })
      // ctx.effect 的回调可能同步调用 disposer（卸载）或返回 disposer（装载）；两者都兼容。
      let effectDispose = null
      const activation = { enqueued: false }
      published = true
      try { const maybeDispose = ctx.effect(() => { activation.enqueued = true; return cleanup }); effectDispose = typeof maybeDispose === 'function' ? maybeDispose : null } catch (e) { cleanup(); try { onDisposed?.() } catch { /* ignore */ } throw e }
      if (!activation.enqueued) { try { effectDispose?.() } catch { /* ignore */ } cleanup() }
      return () => {
        try { effectDispose?.() } catch { /* ignore */ }
        try { onDisposed?.() } catch { /* ignore */ }
        cleanup()
        return undefined
      }
    },
    listLoaded(agent) { return [...(registrations.get(agent)?.names ?? [])] },
    loadedTools(agent) { return [...(registrations.get(agent)?.names ?? [])].map((n) => offered.get(n)) },
    status() { return { mode: 'on-demand', offered: offered.size, loader: TOOL_LOADER_NAME, sessions: registrations.size } },
  }
}
