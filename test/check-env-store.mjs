#!/usr/bin/env node
/**
 * API key 可视化写入的本地回归：全部使用临时目录和桩环境，不读也不写真实 ~/.dsh/.env。
 * 覆盖值编码往返、保留其它内容、不覆盖已有变量、拒绝保留名/进程遮蔽、
 * 以及 POST /config 的完整流程（只回变量名、不泄漏值、配置失败时回滚 .env）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { parseEnv } from 'node:util'
import {
  validateEnvName, formatEnvValue, normalizeEnvWrites, prepareEnvWrites, commitEnvWrite,
  inspectEnvFile, resolveEnvFilePath, EnvStoreError,
} from '../host/env-store.js'
import { apply } from '../index.js'

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail && !ok ? ` — ${detail}` : ''}`)
}
const throwsCode = (fn, code) => {
  try { fn(); return false } catch (e) { return e instanceof EnvStoreError && e.code === code }
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-env-'))
const secret = 'sk-ENV-STORE-SECRET-0123456789'

try {
  check('合法变量名通过并 trim', validateEnvName('  MY_API_KEY_2 ') === 'MY_API_KEY_2')
  for (const bad of ['', '1ABC', 'A-B', 'A B', 'A=B', 'A\nB', '中文']) check(`拒绝非法变量名 ${JSON.stringify(bad)}`, throwsCode(() => validateEnvName(bad), 'ENV_INVALID_NAME'))
  for (const reserved of ['PATH', 'DSH_HOME', 'NODE_OPTIONS', 'HTTP_PROXY', 'GIT_ASKPASS']) check(`拒绝启动保留名 ${reserved}`, throwsCode(() => validateEnvName(reserved), 'ENV_RESERVED_NAME'))

  for (const value of [secret, 'abc#def', 'has space', 'a"b', "it's", 'dollar$HOME`cmd`', 'trailing\\', 'ünïcode值']) {
    const encoded = formatEnvValue(value)
    const parsed = parseEnv(`VALUE=${encoded}`).VALUE
    check(`值往返一致：${value.slice(0, 10)}…`, parsed === value)
  }
  for (const value of ['', 'line1\nline2', 'tab\tvalue', 'null\u0000byte', "both'and\"quotes", 'back\\slash\'and"quote']) {
    check(`拒绝不安全/无法无损表示的值：${JSON.stringify(value.slice(0, 12))}`, throwsCode(() => formatEnvValue(value), 'ENV_INVALID_VALUE'))
  }

  check('写入项校验：必须为数组', throwsCode(() => normalizeEnvWrites({ name: 'X', value: 'y' }), 'ENV_INVALID_REQUEST'))
  check('写入项校验：重名拒绝', throwsCode(() => normalizeEnvWrites([{ name: 'X', value: '1' }, { name: 'X', value: '2' }]), 'ENV_DUPLICATE'))
  check('写入项校验：值必须为字符串', throwsCode(() => normalizeEnvWrites([{ name: 'X', value: 123 }]), 'ENV_INVALID_VALUE'))
  check('写入项校验：空值拒绝', throwsCode(() => normalizeEnvWrites([{ name: 'X', value: '  ' }]), 'ENV_INVALID_VALUE'))

  // 不覆盖同名变量；勾选 overwrite 后才替换，并只改目标行。
  const file = path.join(tmp, '.env')
  const original = '# header\r\nOTHER=keep#value\r\nEXIST=old-value\r\nEMPTY_LINE=\r\n\r\n# tail comment'
  fs.writeFileSync(file, original, 'utf8')
  check('已有同名变量默认拒绝，错误不含密钥', (() => {
    try { prepareEnvWrites(file, [{ name: 'EXIST', value: secret, overwrite: false }], { processEnv: {} }); return false } catch (e) { return e.code === 'ENV_EXISTS' && !String(e.message).includes(secret) }
  })())
  const plan = prepareEnvWrites(file, [
    { name: 'EXIST', value: secret, overwrite: true },
    { name: 'NEW_ONE', value: 'abc#def', overwrite: false },
    { name: 'NEW_TWO', value: "it's spaced", overwrite: false },
  ], { processEnv: {}, allowedNames: new Set(['EXIST', 'NEW_ONE', 'NEW_TWO']) })
  check('写入计划只列变量名，不含明文值', !JSON.stringify({ ...plan, nextText: undefined }).includes(secret) && plan.changed.join(',') === 'EXIST,NEW_ONE,NEW_TWO')
  check('提交前原文件完全未动', fs.readFileSync(file, 'utf8') === original)
  commitEnvWrite(plan)
  const after = fs.readFileSync(file, 'utf8')
  const parsedAfter = parseEnv(after)
  check('提交后目标值正确', parsedAfter.EXIST === secret && parsedAfter.NEW_ONE === 'abc#def' && parsedAfter.NEW_TWO === "it's spaced")
  check('其它变量、注释、空行与 CRLF 原样保留',
    parsedAfter.OTHER === 'keep' && after.includes('# header\r\nOTHER=keep#value\r\n') && after.includes('EMPTY_LINE=\r\n\r\n# tail comment')
    && after.includes('EXIST=' + secret + '\r\n') && after.includes('NEW_ONE=\'abc#def\'\r\n'))
  check('没有残留临时文件', fs.readdirSync(tmp).filter((n) => n.includes('.zr-')).length === 0)
  check('再次写同一值是幂等 no-op', (() => { const p = prepareEnvWrites(file, [{ name: 'EXIST', value: secret, overwrite: true }], { processEnv: {} }); return p.changed.length === 0 && p.unchanged.join(',') === 'EXIST' })())
  check('不允许写不属于当前插件密钥字段的变量', throwsCode(() => prepareEnvWrites(file, [{ name: 'OTHER', value: 'x', overwrite: true }], { processEnv: {}, allowedNames: new Set(['EXIST']) }), 'ENV_NOT_ALLOWED'))
  check('变量已被进程外部环境提供时拒绝写（不会生效）', throwsCode(() => prepareEnvWrites(file, [{ name: 'EXIST', value: 'changed', overwrite: true }], { processEnv: { EXIST: 'from-system' } }), 'ENV_SHADOWED'))
  check('进程值等于文件值（启动时加载）允许替换', (() => { const p = prepareEnvWrites(file, [{ name: 'EXIST', value: 'new-val', overwrite: true }], { processEnv: { EXIST: secret } }); return p.changed.join(',') === 'EXIST' && parseEnv(p.nextText).EXIST === 'new-val' })())
  check('拒绝畸形环境文件而不写入', (() => {
    const bad = path.join(tmp, 'bad.env')
    fs.writeFileSync(bad, 'GOOD=1\nBROKEN="unterminated\n', 'utf8')
    const before = fs.readFileSync(bad, 'utf8')
    return throwsCode(() => prepareEnvWrites(bad, [{ name: 'NEW_X', value: 'v' }], { processEnv: {} }), 'ENV_MALFORMED') && fs.readFileSync(bad, 'utf8') === before
  })())
  check('文件不存在时新建：只有一行、LF、无 BOM', (() => {
    const fresh = path.join(tmp, 'sub', '.env')
    commitEnvWrite(prepareEnvWrites(fresh, [{ name: 'FRESH_KEY', value: secret }], { processEnv: {} }))
    const raw = fs.readFileSync(fresh, 'utf8')
    return raw === `FRESH_KEY=${secret}\n` && parseEnv(raw).FRESH_KEY === secret
  })())
  check('原文件无末尾换行时先补换行再追加，不粘到上一行', (() => {
    const f = path.join(tmp, 'noeol.env')
    fs.writeFileSync(f, 'A=1', 'utf8')
    commitEnvWrite(prepareEnvWrites(f, [{ name: 'B', value: '2' }], { processEnv: {} }))
    const vals = parseEnv(fs.readFileSync(f, 'utf8'))
    return vals.A === '1' && vals.B === '2'
  })())
  check('保留 UTF-8 BOM 与原换行风格', (() => {
    const f = path.join(tmp, 'bom.env')
    fs.writeFileSync(f, '\uFEFFA=1\nB=2\n', 'utf8')
    const p = prepareEnvWrites(f, [{ name: 'C', value: '3' }], { processEnv: {} })
    return p.nextText.startsWith('\uFEFF') && parseEnv(p.nextText).C === '3'
  })())

  const shadowFile = path.join(tmp, 'shadow.env')
  fs.writeFileSync(shadowFile, 'EXIST=old\n', 'utf8')
  check('inspectEnvFile 区分已加载/待重启/外部遮蔽，不回值', (() => {
    const info = inspectEnvFile(shadowFile, { a: 'EXIST', b: 'NEW' }, { EXIST: 'old', NEW: 'from-system' })
    const text = JSON.stringify(info)
    return info.keys.a.loaded && info.keys.a.inFile && !info.keys.a.pending && !info.keys.a.shadowed
      && !info.keys.b.inFile && info.keys.b.shadowed
      && !text.includes('old') && !text.includes('from-system')
  })())
  const inspectPending = inspectEnvFile(shadowFile, { a: 'EXIST' }, { EXIST: 'previous-process-value' })
  check('文件值变了但进程仍旧值 → pending，提醒重启', inspectPending.keys.a.pending && inspectPending.keys.a.inFile)
  check('resolveEnvFilePath 遵循 DSH_HOME 或 ~/.dsh', resolveEnvFilePath({ DSH_HOME: tmp }, '/ignored') === path.join(tmp, '.env')
    && resolveEnvFilePath({}, 'C:/fakehome') === path.join('C:/fakehome', '.dsh', '.env'))

  /* ---------------- HTTP /config 集成 ---------------- */
  const registered = { routes: [] }
  let failEdit = null
  /** 与真实宿主一致：entries() 每次返回新对象，edit 修改持久配置存储。 */
  const makeSnapshotCtx = (configEditor) => {
    const c = {
      tools: { register: () => () => {} }, effect: (fn) => fn(), fiber: { entry: { options: { id: 'zotero-reader' } } },
      get: (name) => (name === 'configEditor' ? configEditor : undefined),
      inject: (_deps, cb) => cb({ ...c, webServer: { register: (opts) => { registered.routes.push(opts); return () => {} } }, llm: {}, agentDefaultModel: { currentSelection: () => null } }),
    }
    return c
  }
  const editorEntry = { options: { id: 'zotero-reader', name: 'dsh-zotero-reader', config: {} }, fiber: { state: 'active' } }
  const editor = {
    state: { edits: [] },
    entries: () => [editorEntry],
    async edit(entry, change) {
      if (failEdit) throw failEdit
      const next = change(structuredClone(entry.options.config ?? {}), {})
      this.state.edits.push(structuredClone(next))
      entry.options.config = structuredClone(next)
    },
  }
  const ctx = {
    tools: { register: () => () => {} }, effect: (fn) => fn(), fiber: { entry: { options: { id: 'zotero-reader' } } },
    get: (name) => (name === 'configEditor' ? editor : undefined),
    inject: (_deps, cb) => cb({ ...ctx, webServer: { register: (opts) => { registered.routes.push(opts); return () => {} } }, llm: {}, agentDefaultModel: { currentSelection: () => null } }),
  }
  const envFailBase = path.join(tmp, 'env-fail')
  fs.mkdirSync(path.join(envFailBase, '.env'), { recursive: true })
  process.env.DSH_HOME = envFailBase
  const dir = path.join(tmp, 'data')
  const savedHome = process.env.DSH_HOME
  const savedEmbedEnv = process.env.SILICONFLOW_API_KEY
  process.env.DSH_HOME = path.join(tmp, 'dsh-home')
  // 模拟 DSH 启动时已从 .env 读到旧值：文件与进程一致，随后替换应提示重启。
  process.env.SILICONFLOW_API_KEY = 'old-value'
  const envPath = resolveEnvFilePath(process.env)
  fs.mkdirSync(path.dirname(envPath), { recursive: true })
  fs.writeFileSync(envPath, '# mine\nKEEP=untouched\nSILICONFLOW_API_KEY=old-value\n', 'utf8')
  apply(ctx, { dataDir: dir })
  const call = async (pathname, opts = {}) => {
    const body = opts.body
    const req = { method: opts.method ?? 'GET', url: pathname, headers: {}, async *[Symbol.asyncIterator]() { if (body !== undefined) yield Buffer.from(JSON.stringify(body)) } }
    const chunks = []; let status = 0; let finish; const finished = new Promise((r) => { finish = r })
    const res = { writeHead(s) { status = s }, end(b) { if (b) chunks.push(Buffer.from(b)); if (!res.done) { res.done = true; finish() } }, done: false }
    registered.routes[0].handler(req, res)
    await Promise.race([finished, new Promise((r) => setTimeout(() => r('timeout'), 4000))])
    const text = Buffer.concat(chunks).toString('utf8')
    return { status, text, json: (() => { try { return JSON.parse(text) } catch { return null } })() }
  }
  const payload = { embeddingApiKeyEnv: 'SILICONFLOW_API_KEY', envKeyWrites: [{ name: 'SILICONFLOW_API_KEY', value: secret, overwrite: true }] }
  const ok = await call('/zotero-reader/config', { method: 'POST', body: payload })
  const rawEnv = fs.readFileSync(envPath, 'utf8')
  check('POST /config + envKeyWrites → 200，值写入 .env', ok.status === 200 && parseEnv(rawEnv).SILICONFLOW_API_KEY === secret && parseEnv(rawEnv).KEEP === 'untouched')
  check('响应与 profile 配置都不含密钥值，只留变量名', !ok.text.includes(secret) && ok.json?.config?.embeddingApiKeyEnv === 'SILICONFLOW_API_KEY'
    && !JSON.stringify(editor.state.edits).includes(secret) && ok.json?.env?.saved?.join(',') === 'SILICONFLOW_API_KEY')
  check('响应提示需重启 DSH 加载新密钥', ok.json?.env?.restartRequired === true && /重启 DSH/.test(ok.json?.note ?? ''))
  const get1 = await call('/zotero-reader/config')
  check('GET /config 只回 envFile 元数据，不回值；保存后同进程立即读到新值', !get1.text.includes(secret) && get1.json?.envFile?.keys?.embedding?.inFile === true
    && get1.json?.envFile?.keys?.embedding?.loaded === true && get1.json?.envFile?.keys?.embedding?.pending === false
    && get1.json?.config?.embeddingApiKeyPresent === true)
  check('保存后进程内同步了值，其它功能无需等到重启才可读', process.env.SILICONFLOW_API_KEY === secret)

  const beforeConflict = fs.readFileSync(envPath, 'utf8')
  const conflict = await call('/zotero-reader/config', { method: 'POST', body: { ...payload, envKeyWrites: [{ name: 'SILICONFLOW_API_KEY', value: 'other-secret', overwrite: false }] } })
  check('已有同名变量且未确认覆盖 → 409，不覆盖也不写配置', conflict.status === 409 && fs.readFileSync(envPath, 'utf8') === beforeConflict && !conflict.text.includes('other-secret') && editor.state.edits.length === 1)
  const invalidName = await call('/zotero-reader/config', { method: 'POST', body: { ...payload, envKeyWrites: [{ name: 'DSH_HOME', value: secret }] } })
  check('保留名写入 → 400，值不回显', invalidName.status === 400 && invalidName.json?.code === 'ENV_RESERVED_NAME' && !invalidName.text.includes(secret))
  const wrongField = await call('/zotero-reader/config', { method: 'POST', body: { ...payload, envKeyWrites: [{ name: 'UNRELATED_KEY', value: secret }] } })
  check('不属于当前凭据字段的变量名被拒绝 → 400', wrongField.status === 400 && wrongField.json?.code === 'ENV_NOT_ALLOWED' && fs.readFileSync(envPath, 'utf8') === beforeConflict)
  const badValue = await call('/zotero-reader/config', { method: 'POST', body: { ...payload, envKeyWrites: [{ name: 'SILICONFLOW_API_KEY', value: 'bad\nINJECTED=1', overwrite: true }] } })
  check('值里带换行不能注入新变量 → 400，文件未动', badValue.status === 400 && !badValue.text.includes('INJECTED') && fs.readFileSync(envPath, 'utf8') === beforeConflict)
  const badJson = await call('/zotero-reader/config', { method: 'POST', body: { ...payload, envKeyWrites: [{ name: 'SILICONFLOW_API_KEY', value: secret, overwrite: 'yes' }] } })
  check('overwrite 非布尔 → 400', badJson.status === 400 && badJson.json?.code === 'ENV_INVALID_REQUEST')

  failEdit = new Error('Configuration for "zotero-reader" is overridden by a home patch')
  const rollback = await call('/zotero-reader/config', { method: 'POST', body: { ...payload, envKeyWrites: [{ name: 'SILICONFLOW_API_KEY', value: 'rollback-secret', overwrite: true }] } })
  failEdit = null
  check('配置写入失败 → 409 且 .env 回滚到原字节（不留半成功）', rollback.status === 409 && fs.readFileSync(envPath, 'utf8') === beforeConflict && !rollback.text.includes('rollback-secret'))
  check('回滚时进程内旧值也未被替换', process.env.SILICONFLOW_API_KEY === secret)
  const noEnvWrite = await call('/zotero-reader/config', { method: 'POST', body: { cloudUserID: '123' } })
  check('不带 envKeyWrites 的旧请求仍按原逻辑保存配置，不碰 .env', noEnvWrite.status === 200 && fs.readFileSync(envPath, 'utf8') === beforeConflict && editor.state.edits.length === 2)
  // .env 写入失败时（上面目录名 .env 使写入失败）自动恢复写配置前的快照，不留下半成功状态。
  {
    const before = structuredClone(editor.entries()[0].options.config)
    // 与真实宿主一致：configEditor 每次 entries() 返回快照副本，edit 修改配置存储。
    // 通过测试钩子让 .env 的最终提交失败（prepare 已通过、writeConfig 已成功），验证回滚分支。
    const configStore = { value: structuredClone(editor.entries()[0].options.config) }
    const editsFromSnapshot = []
    const snapshotEditor = {
      entries: () => [{ options: { id: 'zotero-reader', name: 'dsh-zotero-reader', config: structuredClone(configStore.value) }, fiber: { state: 'active' } }],
      async edit(entry, change) {
        const changed = change(structuredClone(entry.options.config ?? {}), {})
        configStore.value = structuredClone(changed)
        editsFromSnapshot.push(structuredClone(configStore.value))
      },
    }
    process.env.DSH_HOME = path.join(tmp, 'dsh-home')
    registered.routes.length = 0
    apply(makeSnapshotCtx(snapshotEditor), { dataDir: path.join(tmp, 'data-snapshot-fail'), __commitEnvWrite: () => { throw new EnvStoreError('写入失败', 'ENV_IO') } })
    const failed = await call('/zotero-reader/config', { method: 'POST', body: { embeddingApiKeyEnv: 'NEW_ENV_NAME', envKeyWrites: [{ name: 'NEW_ENV_NAME', value: secret }] } })
    check('配置成功但 .env 提交失败 → 500 并恢复写配置前的快照', failed.status === 500 && failed.json?.code === 'ENV_IO'
      && JSON.stringify(configStore.value) === JSON.stringify(before) && editsFromSnapshot.length === 2
      && editsFromSnapshot[0].embeddingApiKeyEnv === 'NEW_ENV_NAME' && editsFromSnapshot[1].embeddingApiKeyEnv === 'SILICONFLOW_API_KEY'
      && !failed.text.includes(secret), JSON.stringify({ status: failed.status, code: failed.json?.code, edits: editsFromSnapshot.length, before, after: configStore.value }))
    process.env.DSH_HOME = path.join(tmp, 'dsh-home')
  }
  if (savedHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = savedHome
  if (savedEmbedEnv === undefined) delete process.env.SILICONFLOW_API_KEY; else process.env.SILICONFLOW_API_KEY = savedEmbedEnv
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ }
}
const failed = results.filter((r) => !r.ok).length
console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}（共 ${results.length} 项）`)
process.exitCode = failed === 0 ? 0 : 1
