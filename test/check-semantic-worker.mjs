/**
 * Offline integration checks for the worker-backed semantic index runtime.
 * All SQLite files, Zotero items and HTTP stubs are temporary/in-memory.
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  inspectOwnIndexAsync, indexDbPath, manageIndex, resolveIndexDir,
} from '../host/semantic.js'
import { shutdownSemanticWorker } from '../host/semantic-worker-client.js'
import { CONTROL } from '../host/semantic-lock.js'

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'zr-semantic-worker-test-'))
const cacheDir = path.join(root, 'cache')
const dataDir = path.join(root, 'data')
const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok: !!ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`)
}
const key = 'sk-worker-test-secret-not-real'
const settings = {
  semanticIndexDir: path.join(root, 'index'),
  embeddingModel: 'BAAI/bge-m3',
  embeddingBaseUrl: 'https://api.siliconflow.cn/v1',
  semanticIndexFulltext: false,
  semanticAutoUpdate: false,
  embeddingApiKey: key,
  embeddingApiKeyEnv: 'ZR_WORKER_TEST_KEY',
  embeddingBatchSize: 2,
}
const indexDir = resolveIndexDir(settings, dataDir)
const okResponse = (url, init) => {
  const texts = JSON.parse(init.body).input
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    text: async () => JSON.stringify({ data: texts.map((t, i) => ({ index: i, embedding: [1 + t.length / 100, 0, 1] })) }),
  }
}

try {
  // Missing index reads from the worker and reports the same empty overview.
  const missing = await inspectOwnIndexAsync(indexDir)
  check('GET overview via worker: missing index reports exists=false', missing.exists === false && missing.passages === 0)

  let fetchCalls = 0
  const fetchImpl = async (url, init) => { fetchCalls += 1; return okResponse(url, init) }
  const libraryProvider = async () => ({
    items: [
      { itemKey: 'W1', title: 'Worker 猫', abstract: '关于猫的工作线程测试', creators: ['Alice'] },
      { itemKey: 'W2', title: 'Worker 狗', abstract: '关于狗的增量测试' },
    ],
    dataDir,
  })
  const built = await manageIndex({ settings, cacheDir, dataDir, args: { action: 'build' }, fetchImpl, libraryProvider, sleep: async () => {} })
  check('manageIndex build runs through worker RPC and returns summary', built.items === 2 && built.passages === 2 && built.embeddedPassages === 2 && fetchCalls === 1 && fs.existsSync(indexDbPath(indexDir)), JSON.stringify(built))
  check('main control object is reset after worker job settles', CONTROL.get(indexDir)?.running === false && CONTROL.get(indexDir)?.active === false)

  const info = await inspectOwnIndexAsync(indexDir)
  check('worker inspect reads own format, counts and embedder', info.exists === true && info.ownFormat === true && info.items === 2 && info.passages === 2 && info.indexedPassages === 2 && /siliconflow:BAAI/.test(info.embedderId), JSON.stringify(info))

  // Concurrent read requests are all answered and remain isolated by id.
  const many = await Promise.all(Array.from({ length: 12 }, () => inspectOwnIndexAsync(indexDir)))
  check('concurrent inspect requests all resolve to the same overview', many.length === 12 && many.every((x) => x.items === 2 && x.passages === 2))

  const callsBeforeNoop = fetchCalls
  const noop = await manageIndex({ settings, cacheDir, dataDir, args: { action: 'update' }, fetchImpl: async () => { throw new Error('must not embed unchanged items') }, libraryProvider, sleep: async () => {} })
  check('incremental no-op update skips all items without embedding requests', noop.processedItems === 0 && noop.embeddedPassages === 0 && noop.skippedItems === 2 && fetchCalls === callsBeforeNoop && noop.passages === 2, JSON.stringify(noop))

  // While a manage job waits on host embedding RPC, inspect still runs in the
  // same worker (no deadlock/interleaving issue).
  let releaseEmbed
  let embedStarted
  const embedGate = new Promise((resolve) => { releaseEmbed = resolve })
  const started = new Promise((resolve) => { embedStarted = resolve })
  const pausedFetch = async (url, init) => {
    embedStarted()
    await embedGate
    return okResponse(url, init)
  }
  const changed = [
    { itemKey: 'W1', title: 'Worker 猫', abstract: '关于猫的工作线程测试', creators: ['Alice'] },
    { itemKey: 'W2', title: 'Worker 狗', abstract: '关于狗的增量测试' },
    { itemKey: 'W3', title: 'Worker 新条目', abstract: '新加的一段' },
  ]
  const runningJob = manageIndex({ settings, cacheDir, dataDir, args: { action: 'update' }, fetchImpl: pausedFetch, libraryProvider: async () => ({ items: changed, dataDir }), sleep: async () => {} })
  await started
  const [duringInfo, duringStatus] = await Promise.all([inspectOwnIndexAsync(indexDir), manageIndex({ settings, dataDir, args: { action: 'status' } })])
  check('inspect/status answer while update awaits embedding RPC', duringInfo.exists === true && duringStatus.action === 'status' && Number.isInteger(duringStatus.passages))
  check('main sees running control while worker job is in flight', CONTROL.get(indexDir)?.running === true && CONTROL.get(indexDir)?.active === true)
  releaseEmbed()
  const completed = await runningJob
  check('gated update completes after release', completed.items === 3 && completed.passages === 3 && completed.embeddedPassages === 1 && completed.processedItems === 1, JSON.stringify(completed))
  check('post-job inspect sees new counts and resets control', (await inspectOwnIndexAsync(indexDir)).passages === 3 && CONTROL.get(indexDir)?.running === false)

  // Explicit shutdown rejects pending requests, and the next request respawns.
  let rejectEmbed
  const embedBlocked = new Promise((_, reject) => { rejectEmbed = reject })
  let blockedStarted
  const blockedSignal = new Promise((resolve) => { blockedStarted = resolve })
  const waiting = manageIndex({ settings, cacheDir, dataDir, args: { action: 'refresh' }, fetchImpl: async () => { blockedStarted(); return await new Promise((_, reject) => { embedBlocked.catch(reject) }) }, libraryProvider, sleep: async () => {} })
  await blockedSignal
  shutdownSemanticWorker(new Error('test shutdown'))
  let shutdownErr = null
  try { await waiting } catch (e) { shutdownErr = e }
  check('shutdown rejects the pending worker request with a readable error', shutdownErr instanceof Error && /test shutdown/.test(shutdownErr.message), shutdownErr?.message)
  const revived = await inspectOwnIndexAsync(indexDir)
  check('a subsequent request respawns the worker after shutdown', revived.exists === true)
  try { rejectEmbed(new Error('cleanup')) } catch { /* ignored by already rejected request */ }
} catch (error) {
  console.error('FAIL  worker test error:', error?.stack || error)
  results.push({ name: 'test harness', ok: false })
  process.exitCode = 1
} finally {
  try { shutdownSemanticWorker() } catch { /* ignore */ }
  await fsp.rm(root, { recursive: true, force: true })
}

const failed = results.filter((r) => !r.ok).length
console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}（共 ${results.length} 项）`)
if (failed > 0) process.exitCode = 1
