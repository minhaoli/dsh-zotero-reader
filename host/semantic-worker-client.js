/**
 * Main-thread client for the semantic-index worker.
 *
 * SQLite work runs in a dedicated worker thread; this module only routes
 * requests/results and forwards pause/stop controls. A worker is spawned on
 * demand and released after an idle period so short test processes and plugin
 * reloads do not accumulate threads. Requests ref the worker while in flight.
 */
import { Worker } from 'node:worker_threads'

const WORKER_URL = new URL('./semantic-worker.js', import.meta.url)
const IDLE_SHUTDOWN_MS = 60_000

let worker = null
let nextRequestId = 1
const pending = new Map()
let idleTimer = null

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

function deserializeError(payload) {
  const error = new Error(String(payload?.message ?? payload ?? '语义索引后台线程错误'))
  if (payload?.name) error.name = payload.name
  if (payload?.stack) error.stack = payload.stack
  if (payload?.code !== undefined) error.code = payload.code
  return error
}

function clearIdleTimer() {
  if (idleTimer) {
    clearTimeout(idleTimer)
    idleTimer = null
  }
}

function scheduleIdleShutdown() {
  if (pending.size > 0 || !worker) return
  worker.unref()
  clearIdleTimer()
  idleTimer = setTimeout(() => {
    idleTimer = null
    shutdownSemanticWorker(new Error('语义索引后台线程空闲关闭'))
  }, IDLE_SHUTDOWN_MS)
  idleTimer.unref?.()
}

function rejectAllPending(error) {
  for (const entry of pending.values()) {
    try { entry.reject(error) } catch { /* ignore */ }
  }
  pending.clear()
}

function failWorker(w, error) {
  if (worker !== w) return
  worker = null
  clearIdleTimer()
  rejectAllPending(error)
  try { w.terminate() } catch { /* ignore */ }
}

function handleMessage(w, message) {
  if (worker !== w || !message || typeof message !== 'object') return
  if (message.type === 'rpc') {
    const entry = pending.get(message.id)
    const reply = (ok, value) => {
      try {
        w.postMessage(ok
          ? { type: 'rpc-result', callId: message.callId, ok: true, value }
          : { type: 'rpc-result', callId: message.callId, ok: false, error: serializeError(value) })
      } catch { /* worker already gone */ }
    }
    if (!entry || typeof entry.onRpc !== 'function') {
      reply(false, new Error('主线程没有注册对应的后台请求处理器'))
      return
    }
    Promise.resolve()
      .then(() => entry.onRpc(message.method, message.payload))
      .then((value) => reply(true, value), (error) => reply(false, error))
    return
  }
  if (message.type === 'result') {
    const entry = pending.get(message.id)
    if (!entry) return
    pending.delete(message.id)
    if (message.ok) entry.resolve(message.result)
    else entry.reject(deserializeError(message.error))
    if (pending.size === 0) scheduleIdleShutdown()
  }
}

function ensureWorker() {
  if (worker) return worker
  clearIdleTimer()
  const w = new Worker(WORKER_URL, { name: 'dsh-zotero-reader-semantic-index' })
  worker = w
  w.on('message', (message) => handleMessage(w, message))
  w.on('error', (error) => failWorker(w, error instanceof Error ? error : new Error(String(error))))
  w.on('exit', (code) => {
    if (worker !== w) return
    worker = null
    clearIdleTimer()
    if (pending.size > 0) {
      rejectAllPending(new Error(`语义索引后台线程意外退出（exit ${code}）`))
    }
  })
  w.unref()
  return w
}

/**
 * Run one operation in the worker. `onRpc` handles worker→host callbacks for
 * this request (embedding network calls and injected library providers).
 */
export function requestSemanticWorker(op, payload = {}, onRpc = null) {
  const w = ensureWorker()
  clearIdleTimer()
  const id = nextRequestId++
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, onRpc })
    w.ref()
    try {
      w.postMessage({ type: 'request', id, op, payload })
    } catch (error) {
      pending.delete(id)
      reject(error)
      if (pending.size === 0) scheduleIdleShutdown()
    }
  })
}

/** Forward process-local pause/stop flags to an active worker job. */
export function sendSemanticWorkerControl(indexDir, ctl) {
  if (!worker) return
  try {
    worker.postMessage({
      type: 'control',
      indexDir: String(indexDir ?? ''),
      stop: ctl?.stop === true,
      pause: ctl?.pause === true,
    })
  } catch { /* idle worker may be shutting down */ }
}

/** Stop the worker and fail any pending calls. Used for shutdown/tests. */
export function shutdownSemanticWorker(reason = new Error('语义索引后台线程已关闭')) {
  clearIdleTimer()
  const w = worker
  worker = null
  rejectAllPending(reason)
  if (w) {
    try { w.terminate() } catch { /* ignore */ }
  }
}
