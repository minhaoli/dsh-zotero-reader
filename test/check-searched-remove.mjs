/**
 * 实测「本次已读」记录路由：/read-items/mark /sync /remove /clear。
 * 验证：
 *   1. 手动打开或阅读器同步的已读记录会落盘；
 *   2. 单条/批量删除只影响清单，删空时整条会话被清掉；
 *   3. 删除、同步都持久化，重启 apply 后正确恢复；
 *   4. 不存在的 key、缺 sessionId、无效 itemKey 的参数处理。
 *
 * 为了不污染用户的 ~/.dsh-zotero-reader，本脚本用临时 dataDir。
 * 用法：node test/check-searched-remove.mjs
 */
import { apply } from '../index.js'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const registered = { tools: [], routes: [] }

function makeCtx() {
  const ctx = {
    tools: { register: (def) => { registered.tools.push(def); return () => {} } },
    effect: (fn) => fn(),
    inject: (deps, cb) => {
      cb({
        ...ctx,
        webServer: { register: (opts) => { registered.routes.push(opts); return () => {} } },
        llm: { stream: async function* () { yield { type: 'text-delta', text: '' } } },
        agentDefaultModel: { currentSelection: () => ({ provider: 'stub', model: 'stub' }) },
      })
    },
  }
  return ctx
}

function makeReqRes(pathname, { method = 'GET', headers = {}, body } = {}) {
  const req = {
    method,
    url: pathname,
    headers,
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
    },
  }
  const chunks = []
  let status = 0
  let resolveFinish
  const finished = new Promise((resolve) => { resolveFinish = resolve })
  const res = {
    setHeader() {},
    writeHead(code) { status = code },
    write(b) { chunks.push(Buffer.from(b)) },
    end(b) {
      if (b) chunks.push(Buffer.from(b))
      if (!res.done) { res.done = true; resolveFinish() }
    },
    get statusCode() { return status },
    get text() { return Buffer.concat(chunks).toString('utf8') },
    get json() { try { return JSON.parse(this.text) } catch { return null } },
    headersSent: false,
    done: false,
    finished,
  }
  return { req, res }
}

async function call(pathname, opts) {
  const route = registered.routes[0]
  const { req, res } = makeReqRes(pathname, opts)
  route.handler(req, res)
  const outcome = await Promise.race([res.finished, new Promise((r) => setTimeout(() => r('timeout'), 15_000))])
  if (outcome === 'timeout') throw new Error(`${pathname} 超时`)
  return res
}

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`)
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-read-items-'))
const readItemsFile = path.join(dataDir, 'read-items.json')
const readAtFile = path.join(dataDir, 'read-at.json')
const SID = 'test-session-abc'
const [K1, K2, K3, K4, K5, K6] = ['AAA00001', 'BBB00002', 'CCC00003', 'DDD00004', 'EEE00005', 'FFF00006']

// 预置一份已落盘的已读记录：模拟用户之前读过 4 篇
fs.writeFileSync(readItemsFile, JSON.stringify({ [SID]: [K1, K2, K3, K4] }), 'utf8')
fs.writeFileSync(readAtFile, JSON.stringify({ [SID]: { [K1]: 1000, [K2]: 2000, [K3]: 3000, [K4]: 4000 } }), 'utf8')

apply(makeCtx(), { dataDir, mineruMode: 'none' })

const readDisk = () => JSON.parse(fs.readFileSync(readItemsFile, 'utf8'))
const readAtDisk = () => JSON.parse(fs.readFileSync(readAtFile, 'utf8'))

/* 0) /read-items/mark：记入刚打开的 PDF，刷新阅读时间 */
const m1 = await call('/zotero-reader/read-items/mark', {
  method: 'POST',
  body: { sessionId: `session-${SID}`, keys: [K5.toLowerCase()] },
})
check('mark 新条目 → 200，session 归一化并写入 key', m1.statusCode === 200 && m1.json?.keys?.[0] === K5, m1.text.slice(0, 160))
check('mark 落盘 read-items.json 含新 key', readDisk()[SID]?.includes(K5), JSON.stringify(readDisk()[SID]))
check('mark 落盘 read-at.json 记录阅读时间', typeof readAtDisk()[SID]?.[K5] === 'number' && readAtDisk()[SID][K5] > 0)

/* 0b) /read-items/sync：补交旧版打开列表，不覆盖已有阅读时间 */
const markedAt = readAtDisk()[SID][K5]
const s1 = await call('/zotero-reader/read-items/sync', {
  method: 'POST',
  body: { sessionId: SID, keys: [K5, K6] },
})
check('sync 补交旧记录 → 200', s1.statusCode === 200 && s1.json?.ok === true, s1.text.slice(0, 160))
check('sync 保留已有阅读时间并补入新 key', readDisk()[SID].includes(K6) && readAtDisk()[SID][K1] === 1000 && readAtDisk()[SID][K5] === markedAt && typeof readAtDisk()[SID][K6] === 'number', JSON.stringify(readAtDisk()[SID]))

/* 1) 单条删除 */
const r1 = await call('/zotero-reader/read-items/remove', {
  method: 'POST',
  body: { sessionId: SID, keys: [K2] },
})
check('单条删除 → 200', r1.statusCode === 200, `status=${r1.statusCode}`)
check('返回 removed=1 left=5', r1.json?.removed === 1 && r1.json?.left === 5, r1.text.slice(0, 120))
check('磁盘上已移除 K2 且 read-at 同步清理', !readDisk()[SID].includes(K2) && readAtDisk()[SID][K2] === undefined, JSON.stringify(readAtDisk()[SID]))

/* 2) 批量删除 */
const r2 = await call('/zotero-reader/read-items/remove', {
  method: 'POST',
  body: { sessionId: SID, keys: [K1, K4] },
})
check('批量删除 2 条', r2.json?.removed === 2 && r2.json?.left === 3, r2.text.slice(0, 120))
check('剩余顺序保持 [K3, K5, K6]', JSON.stringify(readDisk()[SID]) === JSON.stringify([K3, K5, K6]), JSON.stringify(readDisk()[SID]))

/* 3) 删不存在的 key：不该报错，也不该动别的 */
const r3 = await call('/zotero-reader/read-items/remove', {
  method: 'POST',
  body: { sessionId: SID, keys: ['ZZZ00000'] },
})
check('删不存在的 key → 200 且 removed=0', r3.statusCode === 200 && r3.json?.removed === 0,
  r3.text.slice(0, 120))
check('不存在的 key 不影响其它条目', JSON.stringify(readDisk()[SID]) === JSON.stringify([K3, K5, K6]))

/* 4) 删空：会话应被整个删掉（不是留个空数组） */
const r4 = await call('/zotero-reader/read-items/remove', {
  method: 'POST',
  body: { sessionId: SID, keys: [K3, K5, K6] },
})
check('删空 → removed=3 left=0', r4.json?.removed === 3 && r4.json?.left === 0, r4.text.slice(0, 120))
check('会话从磁盘移除（不留空数组）', readDisk()[SID] === undefined && readAtDisk()[SID] === undefined, JSON.stringify(readDisk()))

/* 5) 参数校验 */
const r5 = await call('/zotero-reader/read-items/remove', { method: 'POST', body: { keys: [K1] } })
check('缺 sessionId → 400', r5.statusCode === 400, r5.text.slice(0, 100))
const r6 = await call('/zotero-reader/read-items/remove', { method: 'POST', body: { sessionId: SID, keys: [] } })
check('空 keys → 400', r6.statusCode === 400, r6.text.slice(0, 100))
const r7 = await call('/zotero-reader/read-items/mark', { method: 'POST', body: { sessionId: SID, keys: ['bad'] } })
check('mark 非 8 位 key → 400', r7.statusCode === 400, r7.text.slice(0, 100))

/* 6) 模拟「重启」：重新 apply 读回删后的状态，且删除仍落盘 */
fs.writeFileSync(readItemsFile, JSON.stringify({ [SID]: ['K1AAAAA', 'K2BBBBB'] }), 'utf8')
fs.writeFileSync(readAtFile, JSON.stringify({ [SID]: { K1AAAAA: 111, K2BBBBB: 222 } }), 'utf8')
registered.routes.length = 0
apply(makeCtx(), { dataDir, mineruMode: 'none' })
const afterRestart = await call(`/zotero-reader/read-items/remove`, { method: 'POST', body: { sessionId: SID, keys: ['K1AAAAA'] } })
check('重启后删除已读记录生效并落盘', afterRestart.statusCode === 200 && JSON.stringify(readDisk()[SID]) === JSON.stringify(['K2BBBBB']), JSON.stringify(readDisk()))

// 再「重启」一次，确认已删的不会回来（这里直接检查文件；GET /read-items 需要可用的 Zotero 库）
registered.routes.length = 0
apply(makeCtx(), { dataDir, mineruMode: 'none' })
check('再次重启后 K1AAAAA 仍未复活', JSON.stringify(readDisk()[SID]) === JSON.stringify(['K2BBBBB']), JSON.stringify(readDisk()))

/* 7) /read-items/clear 也要落盘 */
await call(`/zotero-reader/read-items/clear?sessionId=${encodeURIComponent(SID)}`, { method: 'POST' })
check('/read-items/clear 也落盘了', readDisk()[SID] === undefined && readAtDisk()[SID] === undefined, JSON.stringify(readDisk()))

const failed = results.filter((r) => !r.ok).length
console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}（共 ${results.length} 项）`)
try { fs.rmSync(dataDir, { recursive: true, force: true }) } catch { /* 清理失败不影响结论 */ }
process.exit(failed === 0 ? 0 : 1)
