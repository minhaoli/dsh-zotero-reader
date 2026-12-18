import fsp from 'node:fs/promises'
import path from 'node:path'
import {
  manageIndex, resolveDataDir, resolveIndexDir,
  inspectOwnIndexAsync, resolveModel, resolveBaseUrl, validateZoteusMeta,
} from './semantic.js'
import { indexLockDir, withIndexLock, controlOf } from './semantic-lock.js'
import { DEFAULT_AUTO_UPDATE_INTERVAL, parseAutoUpdateInterval } from './semantic-interval.js'

export const AUTO_INTERVAL_MS = 60 * 60 * 1000
export const AUTO_RETRY_MS = 60000
const MAX_TIMER_MS = 2_147_483_647

function textOf(error) {
  return String(error instanceof Error ? error.message : error ?? '')
}

function isGone(error) {
  return error?.code === 'ENOENT' || error?.code === 'ENOTEMPTY'
}

/** A new lock directory has no owner. Only a crashed owner's old directory is reclaimed. */
async function acquireLease(lockDir, timeoutMs, clock) {
  const token = `${process.pid}-${clock()}`
  const deadline = clock() + timeoutMs
  await fsp.mkdir(path.dirname(lockDir), { recursive: true })
  for (;;) {
    let claimed = false
    try { await fsp.mkdir(lockDir); claimed = true } catch (e) { if (e?.code !== 'EEXIST') throw e }
    if (claimed) {
      try { await fsp.writeFile(path.join(lockDir, 'owner.json'), JSON.stringify({ token }), { flag: 'wx' }) } catch (e) { await fsp.rm(lockDir, { recursive: true, force: true }).catch(() => {}); throw e }
      return async () => {
        try {
          const owner = JSON.parse(await fsp.readFile(path.join(lockDir, 'owner.json'), 'utf8'))
          if (owner?.token !== token) return
          await fsp.rm(lockDir, { recursive: true, force: true })
        } catch (e) {
          if (!isGone(e)) throw e
        }
      }
    }
    let stale = false
    try {
      // Do not reclaim a brand-new directory before its owner writes owner.json.
      const stat = await fsp.stat(lockDir)
      if (clock() - stat.mtimeMs > 60_000) {
        const owner = JSON.parse(await fsp.readFile(path.join(lockDir, 'owner.json'), 'utf8'))
        stale = typeof owner?.token === 'string'
      }
    } catch (e) {
      if (isGone(e) || e instanceof SyntaxError) continue
      throw e
    }
    if (stale) {
      try { await fsp.rm(lockDir, { recursive: true, force: true }) } catch (e) { if (!isGone(e)) throw e }
      continue
    }
    if (Date.now() >= deadline) return null
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

async function checkOwnIndex(indexDir, settings) {
  try {
    const info = await inspectOwnIndexAsync(indexDir)
    if (!info.exists) return { skip: 'uninitialized' }
    if (info.corrupt) return { skip: 'unavailable', reason: '自建索引文件无法读取' }
    if (Number(info.passages) === 0) return { skip: 'empty' }
    const compat = validateZoteusMeta({ embedderId: info.embedderId, dim: info.dim }, resolveModel(settings), { baseUrl: resolveBaseUrl(settings) })
    if (!compat.compatible) return { skip: 'incompatible', reason: compat.reason }
    return {}
  } catch (e) {
    return { skip: 'unavailable', reason: textOf(e) }
  }
}

/**
 * Periodic incremental update of an existing plugin-owned index.
 * No initial build, implicit resume, model migration or refresh. Every write shares
 * the same lock with manual index actions, including across plugin generations.
 */
export function createAutoUpdater({
  settings, cacheDir, dataDir, fetchImpl, libraryProvider, sleep, timeoutMs,
  clock = Date.now, timers = globalThis, log = () => {},
} = {}) {
  const resolvedDataDir = resolveDataDir(dataDir)
  const indexDir = resolveIndexDir(settings, resolvedDataDir)
  const lockDir = indexLockDir(indexDir)
  const parsedPolicy = parseAutoUpdateInterval(settings?.semanticAutoUpdateInterval ?? DEFAULT_AUTO_UPDATE_INTERVAL)
  const intervalPolicy = parsedPolicy.ok ? parsedPolicy : parseAutoUpdateInterval(DEFAULT_AUTO_UPDATE_INTERVAL)
  const onceOnly = intervalPolicy.once === true
  const intervalMs = onceOnly ? 0 : intervalPolicy.intervalMs
  let running = false
  let activeRun = null
  let stopped = false
  let started = false
  let timerPromise = null
  let ownTimer = null
  let nextRunAt = 0
  let health = { state: 'starting', lastAttemptAt: '', lastSuccessAt: '', error: '', deferred: false }
  const ownGeneration = () => !stopped
  const set = (patch) => { health = { ...health, ...patch } }

  function schedule(at) {
    if (ownTimer !== null) {
      timers.clearTimeout(ownTimer)
      ownTimer = null
    }
    if (!ownGeneration()) return
    nextRunAt = at
    const remaining = Math.max(1, at - clock())
    if (remaining > MAX_TIMER_MS) {
      // setTimeout accepts at most 2^31-1 ms; re-arm until the target time
      // instead of firing an extra update early for very long intervals.
      ownTimer = timers.setTimeout(() => {
        if (ownGeneration()) schedule(at)
        else ownTimer = null
      }, MAX_TIMER_MS)
      ownTimer?.unref?.()
      return
    }
    const timeoutFn = () => {
      const promise = run()
      timerPromise = promise
      promise.catch((e) => {
        set({ state: 'error', error: '定时更新失败：' + textOf(e) })
        log(e)
        if (!onceOnly) schedule(clock() + AUTO_RETRY_MS)
      }).finally(() => { if (timerPromise === promise) timerPromise = null })
    }
    ownTimer = timers.setTimeout(timeoutFn, remaining)
    ownTimer?.unref?.()
  }

  async function run() {
    if (started && !ownGeneration()) return { action: 'update', stopped: true }
    if (running) return { action: 'update', skipped: 'running' }
    if (timerPromise) return { action: 'update', skipped: 'running' }
    if (ownTimer) {
      timers.clearTimeout(ownTimer)
      ownTimer = null
    }
    const promise = runOnce()
    activeRun = promise
    return promise.finally(() => { if (activeRun === promise) activeRun = null })
  }

  async function runOnce() {
    running = true
    set({ state: 'checking', error: '', deferred: false })
    let retry = false
    let nextDelay = intervalMs
    try {
      const result = await withIndexLock(indexDir, async () => {
        if (started && !ownGeneration()) return { action: 'update', stopped: true }
        const lease = await acquireLease(lockDir, Math.min(timeoutMs ?? 3000, 3000), Date.now)
        if (!lease) {
          set({ state: 'deferred' })
          return { action: 'update', skipped: 'locked' }
        }
        try {
          if (!ownGeneration()) return { action: 'update', stopped: true }
          const status = await manageIndex({ settings, dataDir: resolvedDataDir, args: { action: 'status' }, fetchImpl, libraryProvider, sleep, timeoutMs })
          if (status.paused || status.stopped || status.stale || !status.exists) {
            return { ...status, skipped: status.paused ? 'paused' : status.stopped ? 'stopped' : status.stale ? 'incompatible' : 'uninitialized' }
          }
          const info = await checkOwnIndex(indexDir, settings)
          if (info.skip) return { ...status, skipped: info.skip, reason: info.reason }
          set({ lastAttemptAt: new Date(clock()).toISOString() })
          let result = await manageIndex({
            settings, cacheDir, dataDir: resolvedDataDir, args: { action: 'update' },
            fetchImpl, libraryProvider, sleep, timeoutMs,
          })
          if (result.paused || result.stopped) result = { ...result, action: 'update' }
          if (started && !ownGeneration()) return { action: 'update', stopped: true }
          if (Number.isInteger(result.processedItems)) {
            set({ lastSuccessAt: new Date(clock()).toISOString() })
          }
          return result
        } finally {
          await lease()
        }
      })
      if (started && !ownGeneration()) return result
      if (result.skipped === 'locked') {
        // Do not spin while a manual build or another plugin generation holds the lease.
        nextDelay = AUTO_RETRY_MS
        return result
      }
      if (result.stopped) set({ state: 'stopped' })
      else if (result.paused) set({ state: 'paused' })
      else if (result.skipped) set({ state: result.skipped === 'incompatible' ? 'incompatible' : result.skipped === 'unavailable' ? 'error' : result.skipped, error: result.reason ?? '', lastAttemptAt: '', lastSuccessAt: '' })
      else set({ state: 'idle' })
      return result
    } catch (e) {
      if (ownGeneration()) {
        set({ state: 'error', error: '定时更新失败：' + textOf(e) })
        log(e)
        retry = true
        nextDelay = AUTO_RETRY_MS
      }
      return { action: 'update', error: textOf(e), skipped: 'error' }
    } finally {
      if (ownGeneration()) {
        if (onceOnly) nextRunAt = 0
        else schedule(clock() + (retry ? AUTO_RETRY_MS : nextDelay))
      }
      running = false
    }
  }

  function start() {
    if (started) return stop
    started = true
    schedule(clock())
    return stop
  }

  function stop() {
    if (stopped) return
    stopped = true
    if (ownTimer) timers.clearTimeout(ownTimer)
    ownTimer = null
    nextRunAt = 0
    if (running) set({ state: 'stopping' })
    if (activeRun) void activeRun.finally(() => {
      if (running) return
      if (controlOf(indexDir).running) controlOf(indexDir).stop = true
      // Clear an expired lock left by a crashed process; only after this run has finished.
      const probe = lockDir + '.reclaim-' + process.pid + '-' + clock()
      fsp.mkdir(probe).then(async () => {
        try {
          const stat = await fsp.stat(lockDir)
          if (clock() - stat.mtimeMs > 60_000) await fsp.rm(lockDir, { recursive: true, force: true })
        } catch { /* another owner */ }
      }).catch(() => {}).finally(() => fsp.rm(probe, { recursive: true, force: true }).catch(() => {}))
    })
  }

  function status() {
    const { state, ...fields } = health
    return {
      enabled: true, indexDir, state: state === 'starting' ? 'idle' : state,
      running, nextRunAt, interval: intervalPolicy.value, intervalMs, once: onceOnly,
      ...fields,
    }
  }

  return { start, stop, run, status }
}
