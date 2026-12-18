/**
 * 按需披露：宿主重建 agent、插件热重载、进程重启后的会话级恢复。
 * 纯离线：临时目录 + scoped registry 桩；不启动真实 DSH，不读写真实 profile。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createOnDemandRuntime, TOOL_LOADER_NAME, TOOL_GUIDANCE_SECTION } from '../host/tools-disclosure.js'
import { defineTool } from '../host/define-tool.js'

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok: !!ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`)
}

function makeAgent(id, sessionId = id) {
  const own = new Map()
  return {
    id,
    session: { id: sessionId },
    ctx: {
      tools: {
        register(def) {
          if (own.has(def.name)) throw new Error('duplicate ' + def.name)
          own.set(def.name, def)
          return () => { if (own.get(def.name) === def) own.delete(def.name) }
        },
        get(name) { return own.get(name) },
        getAll() { return [...own.values()] },
      },
    },
    _own: own,
  }
}

function makeHost() {
  const global = new Map()
  const listeners = new Map()
  const effects = []
  const guidanceTools = new Map()
  const ctx = {
    tools: {
      register(def) {
        if (global.has(def.name)) throw new Error('duplicate global ' + def.name)
        global.set(def.name, def)
        if (def.guidance?.section) {
          const group = guidanceTools.get(def.guidance.section) ?? []
          group.push(def); guidanceTools.set(def.guidance.section, group)
        }
        return () => {
          if (global.get(def.name) !== def) return
          global.delete(def.name)
          const group = def.guidance?.section && guidanceTools.get(def.guidance.section)
          if (group) { const i = group.indexOf(def); if (i >= 0) group.splice(i, 1); if (group.length === 0) guidanceTools.delete(def.guidance.section) }
        }
      },
      get(name) { return global.get(name) },
      getAll() { return [...global.values()] },
      guidanceTools,
      // 只提供能力检查接口；完整分组/scope 回调语义由 check-disclosure-guidance 覆盖。
      guidanceText() { return '' },
    },
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set())
      listeners.get(name).add(fn)
      return () => listeners.get(name)?.delete(fn)
    },
    effect(fn) { const dispose = fn(); effects.push(dispose); return dispose },
    emit(name, payload) { for (const fn of [...(listeners.get(name) ?? [])]) fn(payload) },
    _global: global, _listeners: listeners, _effects: effects,
  }
  return ctx
}

const makeTools = () => [
  defineTool({ name: 'zotero_alpha', host: 'independent', description: 'Alpha 搜索', parameters: { q: { type: 'string' } }, output: { schema: { type: 'object' }, render: (_a, v) => [{ type: 'text', text: 'alpha:' + v.q }] }, execute: async (args) => ({ q: args.q ?? '' }) }),
  defineTool({ name: 'zotero_beta', host: 'independent', description: 'Beta 全文', parameters: {}, output: { schema: { type: 'object' }, render: () => [{ type: 'text', text: 'beta' }] }, execute: async () => ({ ok: true }) }),
  defineTool({ name: 'zotero_gamma', host: 'independent', description: 'Gamma 写入', parameters: {}, output: { schema: { type: 'object' }, render: () => [{ type: 'text', text: 'gamma' }] }, execute: async () => ({ ok: true }) }),
]

const names = (agent) => agent.ctx.tools.getAll().map((t) => t.name).sort()
const readStore = (file) => JSON.parse(fs.readFileSync(file, 'utf8'))
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-disclosure-persist-'))
try {
  /* 1. 宿主重建 agent：同一会话 ID、新 agent 对象，自动恢复；原对象不共享注册。 */
  {
    const store = path.join(tmp, 'recreated', 'tool-disclosure.json')
    const ctx = makeHost()
    const rt = createOnDemandRuntime({ tools: makeTools(), ctx, storePath: store })
    rt.register()
    const a1 = makeAgent('agent-A1', 'session-A')
    const b1 = makeAgent('agent-B1', 'session-B')
    await rt.loader.execute({ tools: ['zotero_alpha', 'zotero_beta'] }, { agent: a1 })
    await rt.loader.execute({ tools: ['zotero_gamma'] }, { agent: b1 })
    check('加载后保存按会话 ID 归类的名称，不保存 agent 对象', JSON.stringify(readStore(store)) === JSON.stringify({ version: 1, sessions: { 'session-A': ['zotero_alpha', 'zotero_beta'], 'session-B': ['zotero_gamma'] } }), JSON.stringify(readStore(store)))
    check('同一 agent 内后续调用直接命中已加载工具', (await a1.ctx.tools.get('zotero_alpha').execute({ q: 'same-instance' }))?.q === 'same-instance')

    ctx.emit('agent/disposed', { agent: a1 })
    check('agent/disposed 只撤销该实例的 scoped 注册，不删除选择', names(a1).length === 0 && names(b1).join() === 'zotero_gamma' && readStore(store).sessions['session-A'].length === 2 && rt.status().sessions === 1)
    const a2 = makeAgent('agent-A2', 'session-A')
    ctx.emit('agent/created', { agent: a2 })
    check('重建后的新 agent 自动恢复原会话工具', names(a2).join() === 'zotero_alpha,zotero_beta' && rt.listLoaded(a2).join() === 'zotero_alpha,zotero_beta')
    check('恢复的工具直接可调用，旧 agent 不被回填', (await a2.ctx.tools.get('zotero_beta').execute({}))?.ok === true && names(a1).length === 0 && names(b1).join() === 'zotero_gamma')
    check('恢复不改写/不重复保存已加载名称', rt.status().sessions === 2 && readStore(store).sessions['session-A'].length === 2)
    ctx.emit('agent/created', { agent: a2 })
    check('同一新 agent 重复收到 created 不会重复注册', names(a2).join() === 'zotero_alpha,zotero_beta' && rt.status().sessions === 2)
    const c1 = makeAgent('agent-C1', 'session-C')
    ctx.emit('agent/created', { agent: c1 })
    check('未加载过工具的会话不会被塞入工具', names(c1).length === 0)
    const out = await rt.loader.execute({ tools: ['zotero_gamma', 'zotero_alpha'] }, { agent: a2 })
    check('重建后可继续增量加载并合并选择', out.loaded.join() === 'zotero_gamma' && out.alreadyLoaded.join() === 'zotero_alpha' && names(a2).join() === 'zotero_alpha,zotero_beta,zotero_gamma' && readStore(store).sessions['session-A'].length === 3)
    ctx._effects.forEach((d) => { if (typeof d === 'function') d() })
    check('运行时清理移除加载器与存活实例的 scoped 注册', ctx.tools.getAll().length === 0 && names(a2).length === 0 && names(b1).length === 0)
  }

  /* 2. 插件热重载：旧运行时卸载，新运行时用同一份磁盘记录恢复所有存活 agent。 */
  {
    const store = path.join(tmp, 'hot-reload', 'tool-disclosure.json')
    const ctx = makeHost()
    const tools = makeTools()
    const a = makeAgent('A-old', 'session-A')
    const b = makeAgent('B-old', 'session-B')
    const live = [a, b]
    const warnings = []
    const rt1 = createOnDemandRuntime({ tools, ctx, storePath: store, listAgents: () => live, warn: (...m) => warnings.push(m) })
    const dispose1 = rt1.register()
    await rt1.loader.execute({ tools: ['zotero_alpha'] }, { agent: a })
    await rt1.loader.execute({ tools: ['zotero_beta'] }, { agent: b })
    dispose1()
    check('旧插件卸载后工具消失，但记录仍在磁盘', names(a).length === 0 && names(b).length === 0 && readStore(store).sessions['session-A'].join() === 'zotero_alpha' && ctx.tools.getAll().length === 0)
    const rt2 = createOnDemandRuntime({ tools, ctx, storePath: store, listAgents: () => live, warn: (...m) => warnings.push(m) })
    const dispose2 = rt2.register()
    check('插件重载后按各自会话恢复，不串会话', names(a).join() === 'zotero_alpha' && names(b).join() === 'zotero_beta' && ctx.tools.getAll().map((t) => t.name).join() === TOOL_LOADER_NAME && rt2.status().sessions === 2)
    check('热重载恢复没有警告', warnings.length === 0, warnings.map((w) => w[0]).join('; '))
    const out = await rt2.loader.execute({ tools: ['zotero_gamma'] }, { agent: a })
    check('重载后增量加载对当前新运行时生效并保存', out.loaded.join() === 'zotero_gamma' && names(a).join() === 'zotero_alpha,zotero_gamma' && readStore(store).sessions['session-A'].join() === 'zotero_alpha,zotero_gamma')
    dispose2()
    check('第二次卸载同样保留磁盘选择', names(a).length === 0 && readStore(store).sessions['session-A'].length === 2)
  }

  /* 3. 模拟进程重启：全新宿主/运行时只靠磁盘文件恢复。 */
  {
    const store = path.join(tmp, 'restart', 'tool-disclosure.json')
    const h1 = makeHost()
    const rt1 = createOnDemandRuntime({ tools: makeTools(), ctx: h1, storePath: store })
    rt1.register()
    const oldA = makeAgent('old', 'session-A')
    await rt1.loader.execute({ tools: ['zotero_beta'] }, { agent: oldA })
    h1._effects.forEach((d) => { if (typeof d === 'function') d() })
    const h2 = makeHost()
    const rt2 = createOnDemandRuntime({ tools: makeTools(), ctx: h2, storePath: store })
    rt2.register()
    const newA = makeAgent('new', 'session-A')
    h2.emit('agent/created', { agent: newA })
    check('新进程启动后第一次 agent/created 即恢复磁盘选择', names(newA).join() === 'zotero_beta' && h2.tools.get(TOOL_LOADER_NAME)?.name === TOOL_LOADER_NAME)
    const other = makeAgent('other', 'session-other')
    h2.emit('agent/created', { agent: other })
    check('重启恢复仍按会话 ID 隔离', names(other).length === 0 && names(newA).join() === 'zotero_beta')
    h2._effects.forEach((d) => { if (typeof d === 'function') d() })
  }

  /* 4. 无效名称过滤、损坏文件容错。 */
  {
    const store = path.join(tmp, 'sanitize', 'tool-disclosure.json')
    fs.mkdirSync(path.dirname(store), { recursive: true })
    fs.writeFileSync(store, JSON.stringify({ version: 1, sessions: { 's-alpha': ['zotero_alpha', 'zotero_gone', 'zotero_alpha', 42], 's-beta': ['zotero_beta'], 's-bad': 'oops', '': ['zotero_gamma'] } }), 'utf8')
    const ctx = makeHost()
    const warnings = []
    const rt = createOnDemandRuntime({ tools: makeTools(), ctx, storePath: store, warn: (...m) => warnings.push(m) })
    rt.register()
    const original = JSON.stringify({ version: 1, sessions: { 's-alpha': ['zotero_alpha', 'zotero_gone', 'zotero_alpha', 42], 's-beta': ['zotero_beta'], 's-bad': 'oops', '': ['zotero_gamma'] } })
    check('载入时忽略未知/重复/非法名称和空会话，但保留原始文件不动', JSON.stringify(readStore(store)) === original && rt.status().savedSessions === 2 && rt.status().storeUnsafe === true, JSON.stringify(readStore(store)))
    const sa = makeAgent('a1', 's-alpha')
    ctx.emit('agent/created', { agent: sa })
    check('只恢复有效工具，不因坏记录崩溃，且无效项有可读警告', names(sa).join() === 'zotero_alpha' && warnings.length === 1 && /2 条无效会话记录/.test(warnings[0]) && /3 个无效或失效工具名/.test(warnings[0]), warnings.join('; '))
    ctx._effects.forEach((d) => { if (typeof d === 'function') d() })

    const corrupt = path.join(tmp, 'corrupt', 'tool-disclosure.json')
    fs.mkdirSync(path.dirname(corrupt), { recursive: true })
    fs.writeFileSync(corrupt, '{not json', 'utf8')
    const ctx2 = makeHost()
    const warn2 = []
    const rt2 = createOnDemandRuntime({ tools: makeTools(), ctx: ctx2, storePath: corrupt, warn: (...m) => warn2.push(m) })
    rt2.register()
    const ca = makeAgent('a', 's-corrupt')
    const out = await rt2.loader.execute({ tools: ['zotero_alpha'] }, { agent: ca })
    check('损坏记录告警后仍加载当前会话；原始坏文件不被静默重写', out.ok === true && names(ca).join() === 'zotero_alpha' && warn2.length === 2 && fs.readFileSync(corrupt, 'utf8') === '{not json' && rt2.status().storeUnsafe === true && /原文件保持不动/.test(warn2[0]), warn2.join('; '))
    check('坏文件保护不丢当前进程后续选择', (await rt2.loader.execute({ tools: ['zotero_beta'] }, { agent: ca })).loaded.join() === 'zotero_beta' && names(ca).join() === 'zotero_alpha,zotero_beta' && fs.readFileSync(corrupt, 'utf8') === '{not json')
    ctx2._effects.forEach((d) => { if (typeof d === 'function') d() })
  }

  /* 5. 注册失败/未知名称不写入持久化选择；写盘失败不拖垮当前会话。 */
  {
    const store = path.join(tmp, 'failures', 'tool-disclosure.json')
    const ctx = makeHost()
    const warnings = []
    const rt = createOnDemandRuntime({ tools: makeTools(), ctx, storePath: store, warn: (...m) => warnings.push(m) })
    rt.register()
    const f = makeAgent('fail', 'session-fail')
    const orig = f.ctx.tools.register
    let failOnce = true
    f.ctx.tools.register = (def) => {
      if (def.name === 'zotero_beta' && failOnce) { failOnce = false; throw new Error('injected failure') }
      return orig(def)
    }
    let err = null
    try { await rt.loader.execute({ tools: ['zotero_alpha', 'zotero_beta'] }, { agent: f }) } catch (e) { err = e }
    check('注册中途失败会回滚且不把半加载状态写入磁盘', err && /加载 Zotero 工具失败/.test(err.message) && names(f).length === 0 && !fs.existsSync(store))
    let out = await rt.loader.execute({ tools: ['zotero_alpha', 'zotero_nope'] }, { agent: f })
    check('未知名称整批拒绝且不污染已保存记录', out.ok === false && out.unknown.join() === 'zotero_nope' && !fs.existsSync(store))
    out = await rt.loader.execute({ tools: ['zotero_alpha', 'zotero_beta'] }, { agent: f })
    check('失败后重试成功并写入磁盘', out.loaded.join() === 'zotero_alpha,zotero_beta' && readStore(store).sessions['session-fail'].join() === 'zotero_alpha,zotero_beta')
    ctx._effects.forEach((d) => { if (typeof d === 'function') d() })

    const dirPath = path.join(tmp, 'store-is-directory')
    fs.mkdirSync(dirPath, { recursive: true })
    const ctx2 = makeHost()
    const warn2 = []
    const rt2 = createOnDemandRuntime({ tools: makeTools(), ctx: ctx2, storePath: dirPath, warn: (...m) => warn2.push(m) })
    rt2.register()
    const w = makeAgent('w', 'session-w')
    out = await rt2.loader.execute({ tools: ['zotero_alpha'] }, { agent: w })
    check('磁盘不可写时当前会话仍可加载，并记录警告', out.ok === true && names(w).join() === 'zotero_alpha' && warn2.some((m) => /保存按需工具选择失败/.test(m[0])), warn2.map((m) => m[0]).join('; '))
    ctx2._effects.forEach((d) => { if (typeof d === 'function') d() })
  }

  /* 6. 恢复失败只警告，不让宿主创建会话抛错；加载器仍可手动重试。 */
  {
    const store = path.join(tmp, 'restore-failure', 'tool-disclosure.json')
    fs.mkdirSync(path.dirname(store), { recursive: true })
    fs.writeFileSync(store, JSON.stringify({ version: 1, sessions: { 's-restore': ['zotero_alpha'] } }), 'utf8')
    const ctx = makeHost()
    const warnings = []
    const rt = createOnDemandRuntime({ tools: makeTools(), ctx, storePath: store, warn: (...m) => warnings.push(m) })
    rt.register()
    const broken = makeAgent('broken', 's-restore')
    broken.ctx.tools.register = () => { throw new Error('scope disposed') }
    let thrown = null
    try { ctx.emit('agent/created', { agent: broken }) } catch (e) { thrown = e }
    check('恢复失败不向 agent/created 抛错，保留选择供手动重试', thrown === null && warnings.length === 1 && /恢复本会话/.test(warnings[0][0]) && readStore(store).sessions['s-restore'].join() === 'zotero_alpha')
    ctx._effects.forEach((d) => { if (typeof d === 'function') d() })
  }

  /* 7. 既有 status 形状保留，并额外报告磁盘里的会话数。 */
  {
    const store = path.join(tmp, 'status', 'tool-disclosure.json')
    const ctx = makeHost()
    const rt = createOnDemandRuntime({ tools: makeTools(), ctx, storePath: store })
    rt.register()
    const a = makeAgent('a', 's-a')
    await rt.loader.execute({ tools: ['zotero_alpha'] }, { agent: a })
    const st = rt.status()
    check('status 报告当前实例与已保存会话数', st.mode === 'on-demand' && st.offered === 3 && st.loader === TOOL_LOADER_NAME && st.sessions === 1 && st.savedSessions === 1)
    ctx._effects.forEach((d) => { if (typeof d === 'function') d() })
  }

  /* 8. 容量不逐出仍活跃的会话；257 后 S0 增量加载 b，重启仍恢复 a+b；不活跃会话仍会裁剪。 */
  {
    const store = path.join(tmp, 'capacity', 'tool-disclosure.json')
    const ctx = makeHost(); const tools = makeTools(); let live = []
    const rt = createOnDemandRuntime({ tools, ctx, storePath: store, listAgents: () => live, warn: () => {} }); rt.register()
    const first = makeAgent('agent-S0', 'S0'); const others = []
    await rt.loader.execute({ tools: ['zotero_alpha'] }, { agent: first })
    for (let i = 1; i <= 256; i++) {
      const a = makeAgent('agent-S' + i, 'S' + i); others.push(a)
      await rt.loader.execute({ tools: ['zotero_beta'] }, { agent: a })
    }
    check('257 个会话时有持续加载的活跃实例不会被容量静默逐出', rt.status().sessions === 257 && rt.status().savedSessions === 257 && readStore(store).sessions.S0.join() === 'zotero_alpha' && readStore(store).sessions.S256.join() === 'zotero_beta', JSON.stringify(rt.status()))
    await rt.loader.execute({ tools: ['zotero_beta', 'zotero_alpha'] }, { agent: first })
    check('257 后仍在用的 S0 再加载 b：磁盘保留原 a 加 b 且其他会话不受影响', readStore(store).sessions.S0.join() === 'zotero_alpha,zotero_beta' && names(first).join() === 'zotero_alpha,zotero_beta' && readStore(store).sessions.S256.join() === 'zotero_beta')
    // 同一进程内插件重载：原 257 个 agent 仍被宿主报告为存活，不能因换注册表把历史删掉。
    for (const dispose of ctx._effects) if (typeof dispose === 'function') dispose()
    const afterRestart = makeHost(); let liveAfter = [first, ...others]
    const rt3 = createOnDemandRuntime({ tools, ctx: afterRestart, storePath: store, listAgents: () => liveAfter, warn: () => {} }); rt3.register()
    check('同进程插件重载，257 个 live agents 全部恢复且磁盘保留 257 个会话', rt3.status().sessions === 257 && rt3.status().savedSessions === 257 && names(first).join() === 'zotero_alpha,zotero_beta' && names(others[255]).join() === 'zotero_beta', JSON.stringify(rt3.status()))
    // 释放旧实例、只报告 S0 与 S255 为新进程保留的会话：其他历史才可被 LRU 逐出。
    for (const d of afterRestart._effects) if (typeof d === 'function') d()
    const nextCtx = makeHost(); const restored = makeAgent('agent-S0-new', 'S0'); let liveNext = [restored]
    const next = createOnDemandRuntime({ tools, ctx: nextCtx, storePath: store, listAgents: () => liveNext, warn: () => {} }); next.register()
    nextCtx.emit('agent/created', { agent: restored })
    // 载入只恢复、不写盘；非活跃历史可留到下一次写入时再淘汰，S0 的 a+b 不会丢失。
    check('新 runtime 从同一磁盘恢复 S0 为 a+b 而不是只剩新增工具', names(restored).join() === 'zotero_alpha,zotero_beta' && next.status().sessions === 1 && readStore(store).sessions.S0?.join() === 'zotero_alpha,zotero_beta', JSON.stringify(next.status()))
    for (const d of nextCtx._effects) if (typeof d === 'function') d()
    const h4 = makeHost(); const fresh = makeAgent('agent-S255', 'S255'); let live4 = [restored, fresh]
    const rt4 = createOnDemandRuntime({ tools, ctx: h4, storePath: store, listAgents: () => live4, warn: () => {} }); rt4.register()
    await rt4.loader.execute({ tools: ['zotero_gamma'] }, { agent: restored })
    check('在活跃会话数低于容量后写入，能淘汰最久未用的非活跃历史而保留续用会话', rt4.status().savedSessions === 256 && !!readStore(store).sessions.S255 && !!readStore(store).sessions.S0 && ['S1', 'S2', 'S3', 'S4', 'S5'].some((id) => !(id in readStore(store).sessions)), JSON.stringify({ count: rt4.status().savedSessions, S0: 'S0' in readStore(store).sessions, S1: 'S1' in readStore(store).sessions, S255: 'S255' in readStore(store).sessions }))
    for (const d of h4._effects) if (typeof d === 'function') d()
  }

  /* 9. 部分坏行和全坏行采用同一策略：告警、保留原文件、有效项仍可恢复。 */
  {
    const store = path.join(tmp, 'partial-bad', 'tool-disclosure.json'); fs.mkdirSync(path.dirname(store), { recursive: true })
    const original = JSON.stringify({ version: 1, sessions: { keeper: ['zotero_alpha'], bad: 42, second: ['zotero_beta'] } })
    fs.writeFileSync(store, original, 'utf8'); const ctx = makeHost(); const warnings = []
    const rt = createOnDemandRuntime({ tools: makeTools(), ctx, storePath: store, warn: (...m) => warnings.push(m[0]) }); rt.register()
    const keeper = makeAgent('k', 'keeper'); ctx.emit('agent/created', { agent: keeper })
    const second = makeAgent('s2', 'second'); ctx.emit('agent/created', { agent: second })
    check('部分坏行：告警且原文件字节不变，仍恢复其他有效会话', warnings.length === 1 && /1 条无效会话记录/.test(warnings[0]) && fs.readFileSync(store, 'utf8') === original && names(keeper).join() === 'zotero_alpha' && names(second).join() === 'zotero_beta', warnings.join('; '))
    await rt.loader.execute({ tools: ['zotero_beta'] }, { agent: keeper })
    check('部分损坏后当前进程加载不受阻，磁盘坏文件不丢原内容', names(keeper).join() === 'zotero_alpha,zotero_beta' && fs.readFileSync(store, 'utf8') === original && warnings.some((m) => /保存按需工具选择失败/.test(m)))
    for (const d of ctx._effects) if (typeof d === 'function') d()
    const allBad = path.join(tmp, 'all-bad', 'tool-disclosure.json'); fs.mkdirSync(path.dirname(allBad), { recursive: true })
    const rawBad = JSON.stringify({ version: 1, sessions: { bad: 'oops' } }); fs.writeFileSync(allBad, rawBad, 'utf8')
    const c2 = makeHost(); const w2 = []; const r2 = createOnDemandRuntime({ tools: makeTools(), ctx: c2, storePath: allBad, warn: (...m) => w2.push(m[0]) }); r2.register()
    const a = makeAgent('ab', 'new-a'); await r2.loader.execute({ tools: ['zotero_alpha'] }, { agent: a })
    check('全坏行：同样可读告警并保留原文件，当前会话仍可加载', r2.status().savedSessions === 1 && fs.readFileSync(allBad, 'utf8') === rawBad && w2.length === 2 && /1 条无效会话记录/.test(w2[0]) && /原文件/.test(w2[1]), w2.join('; '))
    for (const d of c2._effects) if (typeof d === 'function') d()
  }
} finally {
  await fs.promises.rm(tmp, { recursive: true, force: true })
}

const failed = results.filter((r) => !r.ok).length
console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}（共 ${results.length} 项）`)
process.exitCode = failed === 0 ? 0 : 1
