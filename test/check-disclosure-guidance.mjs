/**
 * 按需披露的 guidance 分组语义回归（离线，不依赖 DSH 包或真实 profile）。
 *
 * 真实 DSH ToolsService.guidanceText 只传给回调与加载器共用 section、且对该 scope
 * 已解析的工具名；普通工具未加载时不会出现在分组里。这里的独立最小注册表按该契约
 * 分组、过滤，驱动插件真实 host/tools-disclosure.js 注册、加载和渲染目录。
 * 维护时另用安装版 ToolsService 的隔离副本验证同一行为，测试不依赖本机绝对路径。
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
const names = (agent) => agent.ctx.tools.getAll().map((tool) => tool.name).sort().join(',')

/** Minimal ToolsService contract: guidance groups + scope-resolved names for the same section only. */
function makeRegistry() {
  const global = new Map()
  const agents = new Map()
  const guidanceTools = new Map()
  const groupOf = (tool) => guidanceTools.get(tool.guidance.section) ?? []
  const visible = (agent) => {
    const out = new Map(global)
    for (const [name, tool] of agents.get(agent) ?? []) out.set(name, tool)
    return out
  }
  const register = (tool, agent = null) => {
    const own = agent ? (agents.get(agent) ?? (agents.set(agent, new Map()), agents.get(agent))) : null
    const table = own ?? global
    if (table.has(tool.name)) throw new Error(`tool "${tool.name}" is already registered in this scope`)
    table.set(tool.name, tool)
    if (tool.guidance?.section) {
      const group = guidanceTools.get(tool.guidance.section) ?? []
      group.push(tool); guidanceTools.set(tool.guidance.section, group)
    }
    return () => {
      if (table.get(tool.name) !== tool) return
      table.delete(tool.name)
      const group = tool.guidance?.section && guidanceTools.get(tool.guidance.section)
      if (group) { const i = group.indexOf(tool); if (i >= 0) group.splice(i, 1); if (group.length === 0) guidanceTools.delete(tool.guidance.section) }
    }
  }
  // Mirrors real guidanceText: only exact registered tools sharing the guidance handle are passed to the callback.
  const guidanceText = (group, guidance, context = {}) => {
    const scopeView = visible(context.scope)
    const resolved = group.filter((tool) => tool.guidance === guidance && scopeView.get(tool.name) === tool)
    return resolved.length === 0 ? '' : guidance.text(resolved.map((tool) => tool.name).sort(), context)
  }
  return { global, agents, guidanceTools, register, guidanceText }
}
function makeContext(reg) {
  const listeners = new Map()
  const effects = []
  return {
    tools: {
      register: (def) => reg.register(def), guidanceTools: reg.guidanceTools, guidanceText: reg.guidanceText,
      getAll(scope) { return [...(scope ? reg.agents.get(scope) ?? new Map() : reg.global).values()] },
      get(name, scope) { return (scope ? reg.agents.get(scope) : reg.global)?.get(name) },
    },
    on(name, fn) { if (!listeners.has(name)) listeners.set(name, new Set()); listeners.get(name).add(fn); return () => listeners.get(name).delete(fn) },
    effect(fn) { const dispose = fn(); effects.push(dispose); return dispose },
    emit(name, { agent }) { for (const fn of [...(listeners.get(name) ?? [])]) fn({ agent }) },
    get() { return undefined }, _effects: effects,
  }
}
function makeAgent(reg, id) {
  const own = new Map(); const agent = { id, session: { id } }; reg.agents.set(agent, own)
  agent.ctx = { tools: {
    register: (tool) => reg.register(tool, agent), get: (name) => own.get(name), getAll: () => [...own.values()],
  } }
  return agent
}
const makeTools = () => ['alpha', 'beta', 'gamma'].map((id) => defineTool({ name: 'zotero_' + id, description: id + ' 搜索', parameters: {}, output: { schema: { type: 'object' }, render: () => [] }, execute: async () => ({ id }) }))
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-guidance-contract-'))
try {
  const reg = makeRegistry(); const ctx = makeContext(reg); const warnings = []
  const rt = createOnDemandRuntime({ tools: makeTools(), ctx, storePath: path.join(tmp, 'tool-disclosure.json'), warn: (...m) => warnings.push(m[0]) })
  rt.register()
  const group = () => reg.guidanceTools.get(TOOL_GUIDANCE_SECTION) ?? []
  const render = (scope) => reg.guidanceText(group(), rt.loader.guidance, { scope })
  check('真实契约：未加载时实际分组只含 loader，目录却可列出未加载工具', group().map((t) => t.name).join() === TOOL_LOADER_NAME && ['- zotero_alpha: alpha 搜索', '- zotero_beta: beta 搜索', '- zotero_gamma: gamma 搜索'].every((s) => render(undefined).includes(s)) && render(undefined).includes('这些工具当前不在你的工具列表里'))
  const a = makeAgent(reg, 'S-A'); const b = makeAgent(reg, 'S-B')
  const resA = await rt.loader.execute({ tools: ['zotero_alpha'] }, { agent: a })
  check('加载 A 后实际分组有 loader 与 alpha，不含未加载的普通工具', group().map((t) => t.name).sort().join() === 'zotero_alpha,zotero_load_tools', group().map((t) => t.name).join())
  const textA = render(a)
  check('真实分组回调：加载后 A 目录隐藏 alpha，保留 beta/gamma 与说明', resA.loaded.join() === 'zotero_alpha' && !textA.includes('- zotero_alpha') && !textA.includes('zotero_alpha: alpha 搜索') && textA.includes('- zotero_beta') && textA.includes('- zotero_gamma') && textA.includes('这些工具当前不在你的工具列表里'))
  check('同组不同会话：B 与全局目录仍列出三个工具', ['- zotero_alpha:', '- zotero_beta:', '- zotero_gamma:'].every((s) => render(b).includes(s) && render(undefined).includes(s)))
  check('A 自己的 registrations 保有 alpha，B 没有 alpha', names(a) === 'zotero_alpha' && names(b) === '')
  await rt.loader.execute({ tools: ['zotero_alpha', 'zotero_beta'] }, { agent: a })
  check('增量加载后目录隐藏 alpha/beta、仅剩 gamma', !render(a).includes('- zotero_alpha') && !render(a).includes('- zotero_beta') && render(a).includes('- zotero_gamma'))
  await rt.loader.execute({ tools: ['zotero_gamma'] }, { agent: a })
  check('全加载后 A guidance 为空；B 目录仍显示未加载项', render(a) === '' && render(b).includes('- zotero_gamma:'))
  check('直接回调缺作用域上下文时保守显示全量目录，不误称全部已加载', rt.loader.guidance.text(undefined).includes('- zotero_alpha:') && rt.loader.guidance.text([]).includes('- zotero_alpha:'))
  ctx.emit('agent/disposed', { agent: a })
  check('A 释放后分组只剩 loader，B 目录与 registrations 不受影响', group().map((t) => t.name).join() === TOOL_LOADER_NAME && render(b).includes('- zotero_alpha:') && names(b) === '')
  const rebuilt = makeAgent(reg, 'S-A')
  ctx.emit('agent/created', { agent: rebuilt })
  check('宿主重建 A：恢复后真实分组目录再次隐藏三个已加载工具', names(rebuilt) === 'zotero_alpha,zotero_beta,zotero_gamma' && render(rebuilt) === '' && render(b).includes('- zotero_alpha:'))
  check('guidance 流程无意外告警', warnings.length === 0, warnings.join('; '))
  for (const dispose of ctx._effects) if (typeof dispose === 'function') dispose()
  check('运行时卸载后分组清空，所有 scoped/全局注册关闭', reg.guidanceTools.size === 0 && names(rebuilt) === '' && names(b) === '' && reg.global.size === 0)

  const registered = []
  const legacy = { tools: { register(tool) { registered.push(tool); return () => { const i = registered.indexOf(tool); if (i >= 0) registered.splice(i, 1) } } }, on() { return () => {} }, effect(fn) { return fn() } }
  const legacyRt = createOnDemandRuntime({ tools: makeTools(), ctx: legacy }); let err = null
  try { legacyRt.register() } catch (error) { err = error }
  check('缺真实 guidance 接口的旧宿主拒绝 on-demand 并用可读错误提示退化，不遗留 loader', err && /guidance/.test(err.message) && registered.length === 0 && legacyRt.loaded === false, err?.message)
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}
const failed = results.filter((r) => !r.ok).length
console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}（共 ${results.length} 项）`)
process.exitCode = failed === 0 ? 0 : 1
