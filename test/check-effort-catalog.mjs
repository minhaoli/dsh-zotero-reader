/**
 * 逐模型推理档位契约：GET /models 必须内联每个模型自己的 reasoning。
 *
 * 覆盖：
 *   1. 两个 reasoning 能力不同的假模型，经目录后得到两组不同的 effort 列表
 *   2. 没公布 reasoning 的模型保持 undefined（前端据此走兜底并明确标注）
 *   3. provider 级失败进 failures（带真实 message），不再吞成空数组
 *   4. client 主路径读目录内联 reasoning，不再逐模型打 /model-info
 *
 * 全部本地：桩 llm + 临时 dataDir，不联网。
 *
 * 用法：node test/check-effort-catalog.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'

const tmpDirs = []
const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`)
}

const registered = { routes: [] }

/** 假 llm：alpha 两个模型档位不同；beta 不公布；gamma 直接抛错。 */
const effortPlan = {
  'a-floor': ['low', 'high'],
  'a-wide': ['minimal', 'medium', 'xhigh'],
}

function makeLlm() {
  return {
    stream: async function* () { yield { type: 'text-delta', text: '' } },
    listProviders: () => [
      { id: 'alpha', name: 'Alpha' },
      { id: 'beta', name: 'Beta' },
      { id: 'gamma', name: 'Gamma' },
    ],
    listModels: async (provider) => {
      if (provider === 'alpha') return [{ id: 'a-floor', name: 'A Floor' }, { id: 'a-wide', name: 'A Wide' }]
      if (provider === 'beta') return [{ id: 'b1', name: 'B1' }]
      return [{ id: 'g1', name: 'G1' }]
    },
    resolveModelInfo: async (provider, model) => {
      if (provider === 'gamma') throw new Error('probe failed')
      if (provider === 'beta') return { provider, id: model, name: model }
      const ids = effortPlan[model]
      return {
        provider,
        id: model,
        name: model,
        reasoning: {
          efforts: ids.map((id) => ({ id, name: id.toUpperCase() })),
          defaultEffort: ids[0],
        },
      }
    },
  }
}

function makeCtx(llm) {
  const ctx = {
    tools: { register: () => () => {} },
    effect: (fn) => fn(),
    get: () => undefined,
    fiber: { entry: { options: { id: 'zotero-reader', name: 'dsh-zotero-reader' } } },
    inject: (deps, cb) => cb({
      ...ctx,
      webServer: { register: (opts) => { registered.routes.push(opts); return () => {} } },
      llm,
      agentDefaultModel: { currentSelection: () => ({ provider: 'session-p', model: 'session-m' }) },
    }),
  }
  return ctx
}

function makeReqRes(pathname) {
  const req = { method: 'GET', url: pathname, headers: {}, async *[Symbol.asyncIterator]() {} }
  const chunks = []
  let status = 0
  let finish
  const done = new Promise((resolve) => { finish = resolve })
  const res = {
    setHeader() {},
    writeHead(code) { status = code },
    write(b) { chunks.push(Buffer.from(b)) },
    end(b) { if (b) chunks.push(Buffer.from(b)); if (!res.done) { res.done = true; finish() } },
    get statusCode() { return status },
    get text() { return Buffer.concat(chunks).toString('utf8') },
    get json() { try { return JSON.parse(this.text) } catch { return null } },
    headersSent: false,
    done: false,
  }
  return { req, res, done }
}

async function call(pathname) {
  const route = registered.routes[0]
  if (!route) throw new Error('没有注册路由')
  const { req, res, done } = makeReqRes(pathname)
  route.handler(req, res)
  const outcome = await Promise.race([done, new Promise((resolve) => setTimeout(() => resolve('timeout'), 10_000))])
  if (outcome === 'timeout') throw new Error(`${pathname} 超时`)
  return res
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-effort-'))
tmpDirs.push(dir)
apply(makeCtx(makeLlm()), { dataDir: dir })

const r = await call('/zotero-reader/models')
const body = r.json ?? {}
const alpha = body.models?.alpha ?? []

check('GET /models → 200', r.statusCode === 200, `status=${r.statusCode}`)
check('三个 provider 里只保留有模型的 alpha / beta',
  JSON.stringify(body.providers?.map((p) => p.id)) === JSON.stringify(['alpha', 'beta']),
  JSON.stringify(body.providers))

check('a-floor 与 a-wide 得到两组不同的 effort',
  JSON.stringify(alpha[0]?.reasoning?.efforts?.map((e) => e.id)) === JSON.stringify(['low', 'high'])
  && JSON.stringify(alpha[1]?.reasoning?.efforts?.map((e) => e.id)) === JSON.stringify(['minimal', 'medium', 'xhigh']),
  JSON.stringify(alpha.map((m) => m.reasoning)))

check('每个模型带自己的 defaultEffort',
  alpha[0]?.reasoning?.defaultEffort === 'low' && alpha[1]?.reasoning?.defaultEffort === 'minimal',
  JSON.stringify(alpha.map((m) => m.reasoning?.defaultEffort)))

check('档位只保留 {id,name}（description 可带）',
  alpha.every((m) => (m.reasoning?.efforts ?? []).every((e) => Object.keys(e).sort().join(',') === 'id,name')),
  JSON.stringify(alpha[0]?.reasoning?.efforts?.[0]))

check('未公布 reasoning 的模型不带 reasoning 字段',
  body.models?.beta?.length === 1 && !('reasoning' in body.models.beta[0]),
  JSON.stringify(body.models?.beta))

check('provider 失败进 failures 且带原始 message',
  body.failures?.length === 1 && body.failures[0].id === 'gamma'
  && /probe failed/.test(body.failures[0].message), JSON.stringify(body.failures))

check('失败的 provider 不出现在 providers / models',
  !body.providers?.some((p) => p.id === 'gamma') && !('gamma' in (body.models ?? {})),
  JSON.stringify(body.providers))

/* client 主路径：读目录内联 reasoning；兜底只给没公布的模型，并有明确文案 */
const clientSrc = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
// 设置页恢复单功能推理档位：直接读目录内联 reasoning，不逐模型懒请求；
// 高级选项仍不提供 translateEfforts 文本编辑，host 侧保留默认回退序列。
check('client 不再逐模型请求 /model-info',
  !clientSrc.includes('`${API}/model-info'))
check('client 从目录内联 reasoning 计算每个模型的档位与兜底',
  clientSrc.includes('const effortOptionsOf = (provider, model)') && clientSrc.includes('modelInfoOf(provider, model)?.reasoning?.efforts'))
check('client 展示推理档位兜底与不支持提示',
  clientSrc.includes("t('cfgEffortFallback')") && clientSrc.includes("t('cfgEffortUnsupported')"))
check('client 已移除高级选项的档位回退序列编辑（host 仍用默认序列兜底）',
  !clientSrc.includes('textToEfforts') && !clientSrc.includes("t('cfgEffortsHint')"))

const failed = results.filter((r2) => !r2.ok).length
console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}（共 ${results.length} 项）`)
for (const d of tmpDirs) {
  try { fs.rmSync(d, { recursive: true, force: true }) } catch { /* 清理失败不影响结论 */ }
}
process.exit(failed === 0 ? 0 : 1)
