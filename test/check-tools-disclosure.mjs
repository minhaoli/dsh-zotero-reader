import path from 'node:path'
import os from 'node:os'
import fsp from 'node:fs/promises'
/**
 * 按需披露 Zotero 工具的离线回归（不启动真实 DSH，不修改宿主）。
 *
 * 用一个小型 scoped registry 桩验证：eager 与 on-demand 的注册面、加载器目录、
 * 同一会话重复加载、不同会话隔离、未知/非法参数、卸载与 agent/disposed 清理。
 */
import assert from 'node:assert/strict'
import { createOnDemandRuntime, TOOL_LOADER_NAME, TOOL_GUIDANCE_SECTION } from '../host/tools-disclosure.js'
import { defineTool } from '../host/define-tool.js'

const results = []
const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`) }
const plain = (v) => JSON.parse(JSON.stringify(v))

function makeAgent(id) {
  const own = new Map()
  return {
    id,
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
  const global = new Map(); const listeners = new Map(); const effects = []; const guidanceTools = new Map()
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
      // 只提供能力检查接口；完整的真实分组/scope 回调语义由 check-disclosure-guidance 覆盖。
      guidanceText() { return '' },
    },
    on(name, fn) { if (!listeners.has(name)) listeners.set(name, new Set()); listeners.get(name).add(fn); return () => listeners.get(name)?.delete(fn) },
    effect(fn) { const dispose = fn(); effects.push(dispose); return dispose },
    emit(name, payload) { for (const fn of listeners.get(name) ?? []) fn(payload) },
    _global: global, _listeners: listeners, _effects: effects,
  }
  return ctx
}
const makeTools = () => [
  defineTool({ name: 'zotero_alpha', host: 'independent', description: 'Alpha 搜索\n第二行不显示', parameters: { q: { type: 'string' } }, output: { schema: { type: 'object' }, render: (_a, v) => [{ type: 'text', text: 'alpha:' + v.q }] }, execute: async (args) => ({ q: args.q ?? '' }) }),
  defineTool({ name: 'zotero_beta', host: 'independent', description: 'Beta 全文', parameters: {}, output: { schema: { type: 'object' }, render: () => [{ type: 'text', text: 'beta' }] }, execute: async () => ({ ok: true }) }),
  defineTool({ name: 'zotero_gamma', host: 'independent', description: 'Gamma 写入', parameters: {}, output: { schema: { type: 'object' }, render: () => [{ type: 'text', text: 'gamma' }] }, execute: async () => ({ ok: true }) }),
]

/* 默认 eager：插件照常把所有工具直接注册，不包含加载器 */
{
  const ctx = makeHost(); const tools = makeTools()
  for (const t of tools) ctx.tools.register(t)
  check('eager：所有工具直接注册', ctx.tools.getAll().length === 3 && ctx.tools.getAll().every((t) => t.guidance === undefined))
  check('eager：没有加载器', !ctx.tools.getAll().some((t) => t.name === TOOL_LOADER_NAME))
}

/* on-demand：只注册加载器，目录包含全部工具 */
{
  const ctx = makeHost(); const tools = makeTools(); const runtime = createOnDemandRuntime({ tools, ctx, defineLoader: defineTool })
  const unregister = runtime.register()
  const all = ctx.tools.getAll()
  check('on-demand：全局只暴露加载器', all.length === 1 && all[0].name === TOOL_LOADER_NAME, all.map((t) => t.name).join(','))
  check('加载器 schema 是 tools 字符串数组且必填', all[0].parameters.properties.tools.type === 'array' && all[0].parameters.properties.tools.items.type === 'string' && JSON.stringify(all[0].parameters.required) === '["tools"]')
  const catalog = all[0].guidance.text([])
  check('目录列出所有可加载工具、首行摘要与加载器说明', ['zotero_alpha: Alpha 搜索', 'zotero_beta: Beta 全文', 'zotero_gamma: Gamma 写入', TOOL_LOADER_NAME].every((s) => catalog.includes(s)) && !catalog.includes('第二行不显示'), catalog.slice(0, 100))
  check('guidance 使用 MCP_SERVERS 段且 section 唯一', all[0].guidance.order === 'MCP_SERVERS' && all[0].guidance.section === TOOL_GUIDANCE_SECTION)
  check('目录纯文本、稳定排序', catalog.indexOf('zotero_alpha') < catalog.indexOf('zotero_beta') && catalog.indexOf('zotero_beta') < catalog.indexOf('zotero_gamma'))
  const a = makeAgent('A'); const b = makeAgent('B')
  let out = await all[0].execute({ tools: ['zotero_alpha'] }, { agent: a })
  check('加载单个工具返回纯数据 loaded', out.ok && out.loaded.join() === 'zotero_alpha' && out.alreadyLoaded.length === 0 && out.unknown.length === 0 && JSON.stringify(plain(out)) === JSON.stringify(out))
  check('加载后当前会话 scoped ctx 可见 alpha', a.ctx.tools.getAll().map((t) => t.name).join() === 'zotero_alpha')
  check('其他会话不受影响', b.ctx.tools.getAll().length === 0)
  const rendered = a.ctx.tools.get('zotero_alpha').output.render({}, { q: 'x' })[0].text
  check('加载的工具仍可正常执行和 render', (await a.ctx.tools.get('zotero_alpha').execute({ q: 'x' }))?.q === 'x' && rendered === 'alpha:x')
  out = await all[0].execute({ tools: ['zotero_alpha', 'zotero_beta', 'zotero_beta'] }, { agent: a })
  check('重复加载幂等，不重复注册', out.loaded.join() === 'zotero_beta' && out.alreadyLoaded.join() === 'zotero_alpha' && a.ctx.tools.getAll().length === 2)
  out = await all[0].execute({ tools: ['zotero_beta', 'not_a_tool', 'zotero_gamma'] }, { agent: a })
  check('未知名称整批拒绝且不部分加载', out.ok === false && out.alreadyLoaded.length === 0 && out.loaded.length === 0 && out.unknown.join() === 'not_a_tool' && a.ctx.tools.getAll().length === 2)
  out = await all[0].execute({ tools: ['zotero_gamma'] }, { agent: a })
  check('拒绝后合法名称仍可加载', out.ok === true && out.loaded.join() === 'zotero_gamma' && a.ctx.tools.getAll().length === 3)
  check('加载器 render 给出清晰状态', /已加载.*zotero_alpha/.test(all[0].output.render({}, { ok: true, loaded: ['zotero_alpha'], alreadyLoaded: [], unknown: [] })[0].text) && /未找到：bad/.test(all[0].output.render({}, { ok: false, loaded: [], alreadyLoaded: [], unknown: ['bad'] })[0].text))
  // B loads separately
  out = await all[0].execute({ tools: ['zotero_beta'] }, { agent: b })
  check('另一会话独立加载自己的工具', out.loaded.join() === 'zotero_beta' && b.ctx.tools.getAll().map((t) => t.name).join() === 'zotero_beta' && a.ctx.tools.getAll().length === 3)
  check('runtime.listLoaded 按会话隔离', runtime.listLoaded(a).join() === 'zotero_alpha,zotero_beta,zotero_gamma' && runtime.listLoaded(b).join() === 'zotero_beta')
  let err = null
  try { await all[0].execute({ tools: [] }, { agent: a }) } catch (e) { err = e }
  check('空 tools 数组抛可读错误', err && /至少一个工具名/.test(err.message))
  err = null
  try { await all[0].execute({ tools: ['zotero_alpha'] }, {}) } catch (e) { err = e }
  check('无 agent 上下文拒绝注册（不污染全局）', err && /只能在会话内调用/.test(err.message) && ctx.tools.getAll().length === 1)
  err = null
  try { await all[0].execute({ tools: ['zotero_alpha'] }, { agent: {} }) } catch (e) { err = e }
  check('agent 没有 scoped ctx.tools 时给出可读错误', err && /scoped ctx\.tools/.test(err.message))
  // agent/disposed 清理
  ctx.emit('agent/disposed', { agent: a })
  check('agent/disposed 清理该实例的 scoped 注册，不影响其他会话', runtime.listLoaded(a).length === 0 && a.ctx.tools.getAll().length === 0 && runtime.listLoaded(b).join() === 'zotero_beta')
  // unregister cleanup
  unregister()
  check('卸载运行时移除加载器与所有已加载工具', ctx.tools.getAll().length === 0 && b.ctx.tools.getAll().length === 0 && runtime.status().sessions === 0)
  err = null
  try { await all[0].execute({ tools: ['zotero_alpha'] }, { agent: a }) } catch (e) { err = e }
  // loader definition can still be called directly after unregister; registering again is separate
  unregister() // idempotent
  check('卸载幂等', true)
}

/* 与官方 guidance 回调一致的目录过滤：已加载项隐藏 */
{
  const ctx = makeHost(); const tools = makeTools(); const rt = createOnDemandRuntime({ tools, ctx })
  rt.register()
  const loader = ctx.tools.get(TOOL_LOADER_NAME)
  const before = loader.guidance.text([TOOL_LOADER_NAME])
  check('目录回调：尚未加载时列出全部工具', ['zotero_alpha', 'zotero_beta', 'zotero_gamma'].every((n) => before.includes(n)))
  const a = makeAgent('A')
  await loader.execute({ tools: ['zotero_alpha'] }, { agent: a })
  const after = loader.guidance.text([TOOL_LOADER_NAME, 'zotero_alpha'])
  check('目录回调：已加载项从目录消失，未加载项仍在', !after.includes('zotero_alpha') && after.includes('zotero_beta') && after.includes('zotero_gamma'))
  await loader.execute({ tools: ['zotero_beta', 'zotero_gamma'] }, { agent: a })
  check('全部加载后目录为空（不再占系统提示）', loader.guidance.text([TOOL_LOADER_NAME, 'zotero_alpha', 'zotero_beta', 'zotero_gamma']) === '')
  check('目录不会显示加载器自身', !before.includes('- ' + TOOL_LOADER_NAME + ':'))
}

/* 半加载失败回滚（scoped register 对某个名称抛错时不留下本次已加载的工具） */
{
  const ctx = makeHost(); const rt = createOnDemandRuntime({ tools: makeTools(), ctx }); rt.register()
  const loader = ctx.tools.get(TOOL_LOADER_NAME)
  const agent = makeAgent('F'); let failOnce = true
  const orig = agent.ctx.tools.register
  agent.ctx.tools.register = (def) => {
    if (def.name === 'zotero_beta' && failOnce) { failOnce = false; throw new Error('injected failure') }
    return orig(def)
  }
  let err = null
  try { await loader.execute({ tools: ['zotero_alpha', 'zotero_beta', 'zotero_gamma'] }, { agent }) } catch (e) { err = e }
  check('注册中途失败会回滚本次加载并抛可读错误', err && /加载 Zotero 工具失败/.test(err.message) && agent.ctx.tools.getAll().length === 0 && rt.listLoaded(agent).length === 0)
  const out = await loader.execute({ tools: ['zotero_beta'] }, { agent })
  check('失败后重试可成功', out.ok && out.loaded.join() === 'zotero_beta' && agent.ctx.tools.getAll().length === 1)
}

/* 宿主异常时插件不崩：使用真实 apply 接线与最小 ctx 桩 */
{
  const { apply } = await import('../index.js')
  const registeredTools = []; const routes = []
  const makeHostCtx = (config) => {
    const ctx = {
      tools: { register: (d) => { registeredTools.push(d); return () => { const i = registeredTools.indexOf(d); if (i >= 0) registeredTools.splice(i, 1) } } },
      effect: (fn) => fn(),
      inject: (deps, cb) => cb({ ...ctx, webServer: { register: (o) => { routes.push(o); return () => {} } }, llm: {}, agentDefaultModel: { currentSelection: () => ({ provider: 'stub', model: 'stub' }) }, agents: { list: () => [] } }),
    }
    return ctx
  }
  const dir = path.join(os.tmpdir(), 'zr-disclosure-host-' + Date.now()); await fsp.mkdir(dir, { recursive: true })
  // 故意让 fake ctx 没有 on/effect：runtime.register 会抛错 -> 应安全回退到 eager 全部注册，而不是让 apply 失败。
  apply(makeHostCtx(), { zoteroDataDir: '', mineruMode: 'none', dataDir: dir, toolDisclosure: 'on-demand' })
  check('on-demand 接线在运行时异常时安全退回 eager（不拖垮阅读器）', registeredTools.length === 31 && registeredTools.some((t) => t.name === 'zotero_search_items') && !registeredTools.some((t) => t.name === TOOL_LOADER_NAME), 'registered=' + registeredTools.length)
  registeredTools.length = 0
  // 默认 eager 仍注册全部 31 个工具，不含加载器
  apply(makeHostCtx(), { zoteroDataDir: '', mineruMode: 'none', dataDir: dir })
  check('默认 eager：apply 注册全部 31 个工具且无加载器', registeredTools.length === 31 && !registeredTools.some((t) => t.name === TOOL_LOADER_NAME))
  await fsp.rm(dir, { recursive: true, force: true })
}

/* 异常配置 */
{
  const ctx = makeHost()
  assert.throws(() => createOnDemandRuntime({ tools: [], ctx }), /非空/)
  assert.throws(() => createOnDemandRuntime({ tools: [{ name: TOOL_LOADER_NAME }], ctx }), /加载器名称/)
  assert.throws(() => createOnDemandRuntime({ tools: [{ name: 'a' }, { name: 'a' }], ctx }), /重复/)
  const rt = createOnDemandRuntime({ tools: makeTools(), ctx })
  rt.register()
  assert.throws(() => rt.register(), /不能重复注册/)
  check('非法配置与重复注册抛出可读错误', true)
}

const failed = results.filter((r) => !r.ok).length
console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}（共 ${results.length} 项）`)
process.exitCode = failed === 0 ? 0 : 1
