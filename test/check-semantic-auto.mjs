/** Offline background-index regression tests. All index files and Zotero sources are temporary. */
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import assert from 'node:assert/strict'
import { createAutoUpdater, AUTO_INTERVAL_MS, AUTO_RETRY_MS } from '../host/semantic-auto.js'
import { manageIndex, indexDbPath, inspectOwnIndex, resolveIndexDir } from '../host/semantic.js'
import { withIndexLock, CONTROL } from '../host/semantic-lock.js'
import { apply } from '../index.js'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zr-auto-test-'))
const checks = []
async function test(name, fn) {
  try { await fn(); checks.push(name); console.log('PASS', name) } catch (e) { console.error('FAIL', name, e); process.exitCode = 1 }
}
const items = [{ itemKey: 'A', title: '猫一', abstract: '第一版', version: 1 }, { itemKey: 'B', title: '狗二', abstract: '不变', version: 1 }]
function fakeTimerHarness() {
  let now = 1_800_000_000_000
  let nextId = 0
  const pending = new Map()
  return {
    clock: () => now,
    timers: {
      setTimeout: (fn, delay) => { const id = ++nextId; pending.set(id, { fn, at: now + delay }); return id },
      clearTimeout: (id) => { pending.delete(id) },
    },
    get due() { return [...pending.values()].sort((a, b) => a.at - b.at) },
    tick: (ms) => { now += ms },
  }
}
function setup(name, library, opts = {}) {
  const dir = path.join(root, `${name}-${++setup.n}`)
  const own = { embeddingApiKey: 'stub-only', embeddingApiKeyEnv: 'ZR_OFFLINE_AUTO_TEST', semanticIndexDir: path.join(dir, 'index') }
  const settings = { ...own, ...(opts.settings ?? {}), semanticIndexFulltext: false, embeddingBatchSize: opts.batch ?? 2, semanticAutoUpdate: true }
  const f = fakeTimerHarness()
  const calls = []
  let respond = null
  const fetchImpl = async (url, init) => {
    const input = JSON.parse(init.body).input
    const call = { input }
    calls.push(call)
    if (respond) await respond(call)
    return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ data: input.map((s, i) => ({ index: i, embedding: /猫/.test(s) ? [1, 0] : /狗/.test(s) ? [0, 1] : [1, 1] })) }) }
  }
  const updater = createAutoUpdater({ ...f, ...opts, settings, dataDir: dir, cacheDir: path.join(dir, 'cache'), fetchImpl, libraryProvider: async () => ({ items: library(), dataDir: dir }), sleep: async () => {}, timeoutMs: 500 })
  return { dir, settings, indexDir: resolveIndexDir(settings, dir), f, updater, calls, setResponse: (fn) => { respond = fn } }
}
setup.n = 0

try {
  await test('construction does not schedule; stop cancels scheduled work', async () => {
    const h = setup('disabled', () => items)
    h.updater.start()
    assert.equal(h.f.due.length, 1)
    h.updater.stop()
    assert.equal(h.f.due.length, 0)
    assert.equal(await fs.stat(indexDbPath(h.settings.semanticIndexDir)).catch(() => null), null)
  })
  await test('auto interval defaults to 1h; custom 30m and 30d are scheduled correctly', async () => {
    assert.equal(AUTO_INTERVAL_MS, 3_600_000)
    const hDefault = setup('cadence-default', () => items)
    hDefault.updater.start()
    const initial = hDefault.updater.status()
    assert.equal(initial.interval, '1h')
    assert.equal(initial.intervalMs, AUTO_INTERVAL_MS)
    assert.equal(initial.once, false)
    assert.equal(hDefault.f.due.length, 1)
    hDefault.updater.stop()
    assert.equal(hDefault.updater.status().nextRunAt, 0)
    const hDefaultRun = setup('cadence-default-run', () => items)
    await hDefaultRun.updater.run()
    assert.equal(hDefaultRun.f.due.length, 1)
    assert.equal(hDefaultRun.f.due[0].at - hDefaultRun.f.clock(), AUTO_INTERVAL_MS)
    hDefaultRun.updater.stop()

    const hCustom = setup('cadence-custom', () => items, { settings: { semanticAutoUpdateInterval: '30m' } })
    await hCustom.updater.run()
    assert.equal(hCustom.updater.status().interval, '30m')
    assert.equal(hCustom.updater.status().intervalMs, 30 * 60 * 1000)
    assert.equal(hCustom.f.due.length, 1)
    assert.equal(hCustom.f.due[0].at - hCustom.f.clock(), 30 * 60 * 1000)
    hCustom.updater.stop()

    const hLong = setup('cadence-long', () => items, { settings: { semanticAutoUpdateInterval: '30d' } })
    await hLong.updater.run()
    assert.equal(hLong.updater.status().interval, '30d')
    assert.equal(hLong.updater.status().intervalMs, 30 * 86_400_000)
    assert.equal(hLong.f.due.length, 1)
    assert.equal(hLong.f.due[0].at - hLong.f.clock(), 2_147_483_647)
    hLong.f.tick(2_147_483_647)
    hLong.f.due[0].fn()
    assert.equal(hLong.f.due.length, 1)
    assert.equal(hLong.f.due[0].at - hLong.f.clock(), 30 * 86_400_000 - 2_147_483_647)
    hLong.updater.stop()
  })
  await test('inf runs a single startup check and never schedules another check or retry', async () => {
    const lib = structuredClone(items)
    const h = setup('inf-once', () => lib, { settings: { semanticAutoUpdateInterval: 'inf' } })
    await manageIndex({
      settings: { ...h.settings, semanticAutoUpdate: false }, dataDir: h.dir, args: { action: 'build' },
      libraryProvider: async () => ({ items: lib }),
      fetchImpl: async (url, init) => ({ ok: true, status: 200, text: async () => JSON.stringify({ data: JSON.parse(init.body).input.map((_, i) => ({ index: i, embedding: [1, 0] })) }) }),
    })
    h.calls.length = 0
    h.updater.start()
    const initial = h.updater.status()
    assert.equal(initial.once, true)
    assert.equal(initial.interval, 'inf')
    assert.equal(h.f.due.length, 1)
    h.f.due[0].fn()
    let settled = null
    for (let i = 0; i < 400; i += 1) {
      const s = h.updater.status()
      if (!s.running && s.state !== 'checking') { settled = s; break }
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.ok(settled, JSON.stringify(h.updater.status()))
    assert.equal(settled.state, 'idle')
    assert.equal(settled.nextRunAt, 0)
    assert.equal(h.f.due.length, 0)
    assert.equal(h.calls.length, 0)
    h.updater.stop()

    const libErr = structuredClone(items)
    const hErr = setup('inf-error', () => libErr, { settings: { semanticAutoUpdateInterval: 'INF' } })
    await manageIndex({
      settings: { ...hErr.settings, semanticAutoUpdate: false }, dataDir: hErr.dir, args: { action: 'build' },
      libraryProvider: async () => ({ items: libErr }),
      fetchImpl: async (url, init) => ({ ok: true, status: 200, text: async () => JSON.stringify({ data: JSON.parse(init.body).input.map((_, i) => ({ index: i, embedding: [1, 0] })) }) }),
    })
    libErr.push({ itemKey: 'C', title: '新增失败条目' })
    hErr.calls.length = 0
    hErr.setResponse(async () => { throw new Error('offline failure') })
    hErr.updater.start()
    assert.equal(hErr.updater.status().interval, 'inf')
    hErr.f.due[0].fn()
    let failedStatus = null
    for (let i = 0; i < 400; i += 1) {
      const s = hErr.updater.status()
      if (!s.running && s.state !== 'checking') { failedStatus = s; break }
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.ok(failedStatus, JSON.stringify(hErr.updater.status()))
    assert.equal(failedStatus.state, 'error')
    assert.equal(failedStatus.nextRunAt, 0)
    assert.equal(hErr.f.due.length, 0)
    assert.ok(hErr.calls.length >= 1)
    hErr.updater.stop()
  })
  await test('existing own index: startup runs, new/changed/deleted items and chunks update incrementally; unchanged does not embed', async () => {
    const lib = structuredClone(items)
    const h = setup('incremental', () => lib)
    const initial = await manageIndex({ settings: { ...h.settings, semanticAutoUpdate: false }, dataDir: h.dir, args: { action: 'build' }, libraryProvider: async () => ({ items: lib }), fetchImpl: async (url, init) => { const texts = JSON.parse(init.body).input; return { ok: true, status: 200, text: async () => JSON.stringify({ data: texts.map((_, i) => ({ index: i, embedding: /猫/.test(texts[i]) ? [1, 0] : [0, 1] })) }) } } })
    assert.equal(initial.embeddedPassages, 2)
    h.calls.length = 0
    const first = await h.updater.run()
    assert.equal(first.embeddedPassages, 0)
    assert.equal(h.calls.length, 0)
    assert.equal(h.updater.status().lastSuccessAt !== '', true)
    lib[0] = { ...lib[0], abstract: '第二版', version: 2 }
    lib.push({ itemKey: 'C', title: '第三篇', abstract: '新增' })
    const second = await h.updater.run()
    assert.equal(second.embeddedPassages, 2)
    assert.equal(second.skippedItems, 1)
    assert.equal(h.calls.length, 1)
    assert.equal(h.calls[0].input.some((t) => t.includes('不变')), false)
    const db = new DatabaseSync(indexDbPath(h.settings.semanticIndexDir), { readOnly: true })
    try {
      assert.equal(db.prepare('SELECT COUNT(*) n FROM passages').get().n, 3)
      assert.equal(db.prepare("SELECT text FROM passages WHERE id='A#meta'").get().text.includes('第二版'), true)
    } finally { db.close() }
    lib.splice(0, 1)
    const removed = await h.updater.run()
    assert.equal(removed.removedItems, 1)
    assert.equal(removed.embeddedPassages, 0)
    assert.equal(inspectOwnIndex(h.settings.semanticIndexDir).items, 2)
    h.updater.stop()
  })
  await test('missing/corrupt/model-mismatch: never auto-build or auto-refresh', async () => {
    const lib = structuredClone(items)
    const h = setup('uninitialized', () => lib)
    assert.equal((await h.updater.run()).skipped, 'uninitialized')
    assert.equal(h.calls.length, 0)
    assert.equal(await fs.stat(h.settings.semanticIndexDir).catch(() => null), null)
    await manageIndex({ settings: { ...h.settings, semanticAutoUpdate: false }, dataDir: h.dir, args: { action: 'build' }, fetchImpl: async (url, init) => ({ ok: true, status: 200, text: async () => JSON.stringify({ data: JSON.parse(init.body).input.map((_, i) => ({ index: i, embedding: [1, 0] })) }) }), libraryProvider: async () => ({ items: lib }) })
    h.calls.length = 0
    h.updater.stop()
    const stale = setup('mismatch', () => lib, { settings: { semanticIndexDir: h.settings.semanticIndexDir, embeddingModel: 'different/model' }, batch: 1 })
    assert.equal((await stale.updater.run()).skipped, 'incompatible')
    assert.equal(stale.calls.length, 0)
    stale.updater.stop()
    const damaged = setup('damaged', () => lib)
    await fs.mkdir(damaged.settings.semanticIndexDir, { recursive: true })
    await fs.writeFile(indexDbPath(damaged.settings.semanticIndexDir), 'not sqlite')
    assert.equal((await damaged.updater.run()).skipped, 'unavailable')
    assert.equal(damaged.calls.length, 0)
    damaged.updater.stop()
  })
  await test('API failure: retry once per short backoff; next successful cycle resumes only missing work', async () => {
    const lib = structuredClone(items)
    const h = setup('retry', () => lib, { batch: 1 })
    await manageIndex({ settings: { ...h.settings, semanticAutoUpdate: false }, dataDir: h.dir, args: { action: 'build' }, fetchImpl: async (url, init) => { const texts = JSON.parse(init.body).input; return { ok: true, status: 200, text: async () => JSON.stringify({ data: JSON.parse(init.body).input.map((_, i) => ({ index: i, embedding: /猫/.test(texts[i]) ? [1, 0] : [0, 1] })) }) } }, libraryProvider: async () => ({ items: lib }) })
    h.calls.length = 0
    lib.push({ itemKey: 'C', title: '新增' })
    h.setResponse(async () => { throw new Error('offline') })
    h.updater.start()
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(h.f.due.length, 1)
    h.f.due[0].fn()
    await new Promise((r) => setTimeout(r, 100))
    const failed = h.updater.status()
    assert.equal(failed.state, 'error')
    assert.equal(h.f.due.at(-1).at - h.f.clock(), AUTO_RETRY_MS)
    h.setResponse(null)
    await h.updater.run()
    assert.equal(h.updater.status().state, 'idle', JSON.stringify(h.updater.status()))
    assert.equal(h.calls.at(-1).input.length, 1, JSON.stringify({ calls: h.calls, status: h.updater.status() }))
    assert.equal(h.f.due.at(-1).at - h.f.clock(), AUTO_INTERVAL_MS)
    h.updater.stop()
    assert.equal(h.f.due.length, 0)
  })
  await test('pause and stop are honored in-flight and across restart; resume or explicit build needed', async () => {
    const lib = structuredClone(items)
    const h = setup('pause', () => lib, { batch: 1 })
    let pause = null
    await manageIndex({ settings: { ...h.settings, semanticAutoUpdate: false }, dataDir: h.dir, args: { action: 'build' }, fetchImpl: async (url, init) => { const texts = JSON.parse(init.body).input; return { ok: true, status: 200, text: async () => JSON.stringify({ data: texts.map((_, i) => ({ index: i, embedding: [1, 0] })) }) } }, libraryProvider: async () => ({ items: lib }) })
    lib.push({ itemKey: 'C', title: '新增一' }, { itemKey: 'D', title: '新增二' })
    h.setResponse(async () => { if (!pause) pause = await manageIndex({ settings: h.settings, dataDir: h.dir, args: { action: 'pause' } }) })
    const paused = await h.updater.run()
    assert.equal(paused.paused, true, JSON.stringify({ paused, pause, status: h.updater.status() }))
    assert.equal(h.calls.length, 1)
    assert.equal(paused.embeddedPassages, 1)
    assert.equal((await manageIndex({ settings: h.settings, dataDir: h.dir, args: { action: 'update' }, fetchImpl: async () => { throw new Error('must not embed when paused') } })).paused, true)
    h.updater.stop()
    const again = setup('pause', () => lib, { settings: { semanticIndexDir: h.settings.semanticIndexDir }, batch: 1 })
    assert.equal((await again.updater.run()).skipped, 'paused')
    await manageIndex({ settings: h.settings, dataDir: h.dir, args: { action: 'resume' } })
    h.setResponse(null)
    const resumed = await again.updater.run()
    assert.equal(resumed.paused, false)
    assert.equal(resumed.embeddedPassages, 1)
    assert.equal(resumed.skippedItems, 3)
    const stopppedManual = await manageIndex({ settings: h.settings, dataDir: h.dir, args: { action: 'stop' } })
    assert.equal(stopppedManual.stopped, true)
    again.updater.stop()
    const stopped = setup('pause', () => lib, { settings: { semanticIndexDir: h.settings.semanticIndexDir }, batch: 1 })
    assert.equal((await stopped.updater.run()).skipped, 'stopped')
    assert.equal(stopped.calls.length, 0)
    stopped.updater.stop()
  })
  await test('no overlaps: duplicate triggers ignored; stop queued during embedding; stopped persisted', async () => {
    const lib = structuredClone(items)
    const h = setup('serial', () => lib, { batch: 1 })
    await manageIndex({ settings: h.settings, dataDir: h.dir, args: { action: 'build' }, libraryProvider: async () => ({ items: lib }), fetchImpl: async (url, init) => ({ ok: true, status: 200, text: async () => JSON.stringify({ data: JSON.parse(init.body).input.map((_, i) => ({ index: i, embedding: [1, 0] })) }) }) })
    lib.push({ itemKey: 'C', title: '新增' })
    let release
    let entered
    const gate = new Promise((r) => { release = r })
    const started = new Promise((r) => { entered = r })
    let active = 0
    let beforeRelease = null
    let stopAnswer = null
    h.setResponse(async () => {
      active++
      try {
        if (!beforeRelease) {
          beforeRelease = manageIndex({ settings: h.settings, dataDir: h.dir, args: { action: 'stop' } })
          stopAnswer = await beforeRelease
        }
        if (!beforeRelease) throw new Error('expected in-flight updater')
        entered()
        await gate
      } finally { active-- }
    })
    const first = h.updater.run()
    await started
    assert.equal((await h.updater.run()).skipped, 'running')
    const queued = beforeRelease
    const reply = await queued
    assert.equal(reply.stopped, true)
    assert.equal(stopAnswer.stopped, true)
    assert.equal(active, 1)
    release()
    const done = await first
    assert.equal(done.stopped, true)
    assert.equal(active, 0)
    assert.equal((await h.updater.run()).skipped, 'stopped')
    assert.equal((await h.updater.run()).skipped, 'stopped')
    h.updater.stop()
    await manageIndex({ settings: h.settings, dataDir: h.dir, args: { action: 'resume' } })
  })
  await test('disposal during network request does not trigger next run or auto-resume manual stop', async () => {
    const lib = structuredClone(items)
    const h = setup('dispose', () => lib, { batch: 1 })
    await manageIndex({ settings: h.settings, dataDir: h.dir, args: { action: 'build' }, libraryProvider: async () => ({ items: lib }), fetchImpl: async (url, init) => ({ ok: true, status: 200, text: async () => JSON.stringify({ data: JSON.parse(init.body).input.map((_, i) => ({ index: i, embedding: [1, 0] })) }) }) })
    lib.push({ itemKey: 'C', title: '新增' })
    let entered
    let release
    const started = new Promise((r) => { entered = r })
    const gate = new Promise((r) => { release = r })
    h.setResponse(async () => { entered(); await gate })
    const run = h.updater.run()
    await started
    h.updater.stop()
    release()
    await run
    assert.equal(h.f.due.length, 0)
    assert.equal(h.updater.status().running, false)
    assert.equal(CONTROL.get(h.settings.semanticIndexDir).running, false)
    assert.equal((await manageIndex({ settings: h.settings, dataDir: h.dir, args: { action: 'status' } })).paused, false)
  })
  await test('withIndexLock serializes requests and removes idle map entries', async () => {
    const seq = []
    let release
    const gate = new Promise((r) => { release = r })
    const a = withIndexLock(path.join(root, 'mutex'), async () => { seq.push(1); await gate; seq.push(2); return 'first' })
    const b = withIndexLock(path.join(root, 'mutex'), async () => { seq.push(3); return 'second' })
    await new Promise((r) => setTimeout(r, 20))
    assert.deepEqual(seq, [1])
    release()
    assert.deepEqual(await Promise.all([a, b]), ['first', 'second'])
    assert.deepEqual(seq, [1, 2, 3])
  })
  await test('independent updater honors another process lock and stops mid-flight', async () => {
    const lib = structuredClone(items)
    const now = Date.now()
    const h = setup('cross', () => lib, { batch: 1, clock: () => now, timers: globalThis })
    const build = await manageIndex({ settings: { ...h.settings, semanticAutoUpdate: false }, dataDir: h.dir, args: { action: 'build' }, libraryProvider: async () => ({ items: lib }), fetchImpl: async (url, init) => ({ ok: true, status: 200, text: async () => JSON.stringify({ data: JSON.parse(init.body).input.map((_, i) => ({ index: i, embedding: [1, 0] })) }) }) })
    assert.equal(build.embeddedPassages, 2)
    lib.push({ itemKey: 'C', title: '新' })
    const lockDir = `${h.indexDir}.lock`
    await fs.mkdir(lockDir)
    await fs.writeFile(path.join(lockDir, 'owner.json'), JSON.stringify({ token: 'other-owner' }))
    await fs.utimes(lockDir, new Date(now), new Date(now))
    h.updater.start()
    const contention = h.updater.run()
    const outcome = await Promise.race([contention, new Promise((r) => setTimeout(() => r({ skipped: 'stuck' }), 700))])
    assert.equal(outcome.skipped, 'locked', JSON.stringify({ outcome, state: h.updater.status(), calls: h.calls }))
    assert.equal(h.calls.length, 0)
    await fs.rm(lockDir, { recursive: true, force: true })
    h.f.tick(1000)
    h.setResponse(async () => { await h.updater.stop() })
    const stopped = await Promise.race([h.updater.run(), new Promise((r) => setTimeout(() => r('stuck'), 700))])
    assert.equal(stopped.stopped, true, JSON.stringify({ stopped, status: h.updater.status(), ctl: CONTROL.get(h.indexDir) }))
    assert.equal(h.calls.length, 1)
    assert.equal(h.f.due.length, 0)
  })
  await test('plugin owns the timer independently of disclosure; disposal clears it', async () => {
    const dir = path.join(root, 'lifecycle')
    let registered = 0
    let route
    let stop
    const ctx = {
      get: () => undefined,
      tools: {
        guidanceTools: new Map(),
        guidanceText: () => '',
        register(tool) {
          registered++
          const section = tool?.guidance?.section
          if (section) {
            if (!this.guidanceTools.has(section)) this.guidanceTools.set(section, [])
            this.guidanceTools.get(section).push(tool)
          }
          return () => {
            registered = Math.max(0, registered - 1)
            const group = this.guidanceTools.get(section)
            if (group) {
              const i = group.indexOf(tool)
              if (i >= 0) group.splice(i, 1)
              if (group.length === 0) this.guidanceTools.delete(section)
            }
          }
        },
      },
      on: () => () => {},
      effect(fn) { stop = fn() },
      inject(_deps, fn) { fn({ ...ctx, webServer: { register(options) { route = options.handler; return () => {} } } }) },
    }
    apply(ctx, { dataDir: dir, semanticAutoUpdate: true, toolDisclosure: 'on-demand', __fetchImpl: async () => { throw new Error('must not embed without an own index') } })
    assert.equal(registered, 1)
    assert.equal(typeof stop, 'function')
    const response = { status: 0, chunks: [], writeHead(code) { this.status = code }, end(chunk) { if (chunk) this.chunks.push(Buffer.from(chunk)) } }
    await route({ method: 'GET', url: '/zotero-reader/config', headers: {} }, response, {})
    for (let i = 0; i < 150 && response.status === 0; i += 1) await new Promise((r) => setTimeout(r, 20))
    assert.equal(response.status, 200)
    const { config, autoUpdate } = JSON.parse(Buffer.concat(response.chunks).toString())
    assert.equal(config.toolDisclosure, 'on-demand')
    assert.equal(config.semanticAutoUpdate, true)
    assert.equal(autoUpdate.enabled, true)
    assert.equal(autoUpdate.running, false)
    assert.equal(autoUpdate.state, 'uninitialized')
    assert.equal(autoUpdate.nextRunAt > 0, true)
    assert.equal(autoUpdate.interval, '1h')
    assert.equal(autoUpdate.once, false)
    stop()
    await fs.rm(dir, { recursive: true, force: true })
  })
} finally {
  await fs.rm(root, { recursive: true, force: true })
}
console.log(`Completed ${checks.length} cases`)
