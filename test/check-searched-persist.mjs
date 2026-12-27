/**
 * 验证已读记录的分会话隔离与落盘/回读（只使用临时目录，绝不写用户数据目录）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-read-persist-'))
const file = path.join(dataDir, 'read-items.json')

function normalizeSessionId(value) {
  const raw = String(value ?? '').trim()
  if (!raw) return ''
  return raw.replace(/^session-/, '')
}

// 与 host 侧 recordRead 相同的数据形态：{ sessionId: [itemKey...] }，首次记入顺序去重
const readItems = new Map()
function recordRead(sessionId, keys) {
  const id = normalizeSessionId(sessionId)
  if (!id || keys.length === 0) return
  const list = readItems.get(id) ?? []
  for (const key of keys) {
    const normalized = String(key).toUpperCase()
    if (!list.includes(normalized)) list.push(normalized)
  }
  readItems.set(id, list)
}
function persist() {
  fs.mkdirSync(dataDir, { recursive: true })
  const obj = {}
  for (const [id, list] of readItems) obj[id] = list
  fs.writeFileSync(file, JSON.stringify(obj, null, 2), 'utf8')
}

recordRead('session-AAAA0001', ['KEYA0001', 'KEYA0002'])
recordRead('session-AAAA0001', ['KEYA0002', 'KEYA0003'])
recordRead('BBBB0002', ['KEYB0001'])
persist()

const reparsed = new Map()
try {
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
  for (const [id, list] of Object.entries(saved)) {
    if (Array.isArray(list)) reparsed.set(normalizeSessionId(id), list)
  }
} catch (e) {
  console.log('回读失败:', e.message)
}

const A = reparsed.get('AAAA0001')
const B = reparsed.get('BBBB0002')
const checks = [
  ['会话A 拿到 3 条（去重后）', A?.length === 3],
  ['会话A 内容正确', JSON.stringify(A) === JSON.stringify(['KEYA0001', 'KEYA0002', 'KEYA0003'])],
  ['会话B 只有自己的 1 条', JSON.stringify(B) === JSON.stringify(['KEYB0001'])],
  ['会话A 看不到 B 的记录', !A?.includes('KEYB0001')],
  ['会话B 看不到 A 的记录', !B?.includes('KEYA0001')],
  ['带 session- 前缀被归一化', reparsed.has('AAAA0001') && !reparsed.has('session-AAAA0001')],
]
let ok = true
for (const [label, pass] of checks) {
  if (!pass) ok = false
  console.log(`  ${pass ? 'PASS' : 'FAIL'}  ${label}`)
}
try { fs.rmSync(dataDir, { recursive: true, force: true }) } catch { /* 清理失败不影响结论 */ }
console.log('\n' + (ok ? 'ISOLATION + PERSISTENCE OK' : 'SOMETHING WRONG'))
process.exit(ok ? 0 : 1)
