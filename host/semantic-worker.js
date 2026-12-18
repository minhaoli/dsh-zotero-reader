/**
 * Worker-thread host for semantic index SQLite reads/writes and incremental
 * indexing. All synchronous node:sqlite work stays on this thread; embedding
 * HTTP calls are delegated back to the main thread as async RPC so node:sqlite
 * never blocks the DSH event loop.
 */
import fs from 'node:fs'
import { parentPort } from 'node:worker_threads'
import {
  inspectOwnIndex, indexDbPath, resolveDataDir, resolveIndexDir,
  runIndexingCore, loadZoteroItems, openReadonlyZoteusIndex, searchVectorPassages,
} from './semantic.js'
import { controlOf } from './semantic-lock.js'

if (!parentPort) throw new Error('semantic-worker 必须运行在 Node worker_threads 中')
const port = parentPort

const rpcPending = new Map()
let nextCallId = 1
const inspectCache = new Map()
const MAX_INSPECT_CACHE = 32

function serializeError(error) {
  if (error instanceof Error) {
    return {
      name: error.name || 'Error',
      message: error.message || String(error),
      stack: error.stack,
      ...(error.code !== undefined ? { code: error.code } : {}),
    }
  }
  return { name: 'Error', message: String(error ?? '') }
}

function callHost(requestId, method, payload) {
  return new Promise((resolve, reject) => {
    const callId = nextCallId++
    rpcPending.set(callId, { resolve, reject })
    try {
      port.postMessage({ type: 'rpc', id: requestId, callId, method, payload })
    } catch (error) {
      rpcPending.delete(callId)
      reject(error)
    }
  })
}

function inspectCached(indexDir) {
  const dir = String(indexDir ?? '')
  const dbPath = indexDbPath(dir)
  let sig = 'missing'
  try {
    const st = fs.statSync(dbPath)
    sig = `${st.size}:${st.mtimeMs}:${st.ctimeMs}`
  } catch { /* missing or inaccessible; inspectOwnIndex handles it */ }
  const hit = inspectCache.get(dir)
  if (hit && hit.sig === sig) return hit.value
  const value = inspectOwnIndex(dir)
  inspectCache.delete(dir)
  inspectCache.set(dir, { sig, value })
  while (inspectCache.size > MAX_INSPECT_CACHE) {
    const oldest = inspectCache.keys().next().value
    if (oldest === undefined) break
    inspectCache.delete(oldest)
  }
  return value
}

async function handleRequest(message) {
  const { id, op, payload = {} } = message
  try {
    let result
    if (op === 'inspect') {
      result = inspectCached(payload.indexDir)
    } else if (op === 'searchOwn') {
      const indexDir = String(payload.indexDir ?? '')
      let handle = null
      try {
        handle = openReadonlyZoteusIndex(indexDbPath(indexDir))
        result = { ok: true, hits: searchVectorPassages(handle, payload.queryVector, payload.options ?? {}) }
      } catch (error) {
        result = { ok: false, error: serializeError(error) }
      } finally {
        try { handle?.close() } catch { /* ignore */ }
      }
    } else if (op === 'manage') {
      const settings = payload.settings ?? {}
      const cacheDir = payload.cacheDir ?? ''
      const dataDir = payload.dataDir
      const args = payload.args ?? {}
      const indexDir = resolveIndexDir(settings, resolveDataDir(dataDir))
      try {
        result = await runIndexingCore({
          action: args.action,
          settings,
          cacheDir,
          dataDir,
          args,
          timeoutMs: payload.timeoutMs,
          embedImpl: async (texts) => await callHost(id, 'embed', { texts }),
          loadLibraryImpl: async ({ settings: s, cacheDir: c }) => (
            payload.useHostLibrary === true
              ? await callHost(id, 'loadLibrary', {})
              : await loadZoteroItems({ settings: s, cacheDir: c })
          ),
        })
      } finally {
        inspectCache.delete(indexDir)
      }
    } else {
      throw new Error(`未知的语义索引后台操作：${String(op)}`)
    }
    port.postMessage({ type: 'result', id, ok: true, result })
  } catch (error) {
    port.postMessage({ type: 'result', id, ok: false, error: serializeError(error) })
  }
}

port.on('message', (message) => {
  if (!message || typeof message !== 'object') return
  if (message.type === 'rpc-result') {
    const pending = rpcPending.get(message.callId)
    if (!pending) return
    rpcPending.delete(message.callId)
    if (message.ok) pending.resolve(message.value)
    else {
      const error = new Error(String(message.error?.message ?? '后台请求失败'))
      if (message.error?.name) error.name = message.error.name
      if (message.error?.stack) error.stack = message.error.stack
      if (message.error?.code !== undefined) error.code = message.error.code
      pending.reject(error)
    }
    return
  }
  if (message.type === 'control') {
    const ctl = controlOf(String(message.indexDir ?? ''))
    ctl.stop = message.stop === true
    ctl.pause = message.pause === true
    return
  }
  if (message.type === 'request') void handleRequest(message)
})
