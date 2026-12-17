/**
 * 安全写入 `~/.dsh/.env` 的密钥存储。
 *
 * 设计约束：
 *   - 只接受合法的环境变量名，拒绝 DSH 启动器禁止在 .env 里设置的引导变量；
 *   - 默认不覆盖同名变量，调用方必须显式 overwrite；
 *   - 不覆盖当前进程/系统环境已提供、且与 .env 中值不同的变量（写用户 .env 不会生效）；
 *   - 只修改目标行，保留其它行、注释、BOM 与换行风格；
 *   - 原子替换，文件权限尽量保持；错误信息与返回值绝不包含密钥值。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseEnv } from 'node:util'

export class EnvStoreError extends Error {
  constructor(message, code = 'ENV_IO', details = []) {
    super(message)
    this.name = 'EnvStoreError'
    this.code = code
    this.details = details
  }
}

const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const MAX_VALUE_CHARS = 8192
const RESERVED_NAMES = new Set([
  'PATH', 'HOME', 'USERPROFILE', 'SHELL', 'NODE_OPTIONS', 'NODE_PATH', 'NODE_EXTRA_CA_CERTS',
  'LD_PRELOAD', 'LD_LIBRARY_PATH', 'LD_AUDIT', 'BASH_ENV', 'ENV', 'SHELLOPTS', 'BASHOPTS',
  'PERL5OPT', 'PERL5LIB', 'PYTHONSTARTUP', 'PYTHONPATH', 'RUBYOPT', 'RUBYLIB',
  'JAVA_TOOL_OPTIONS', '_JAVA_OPTIONS', 'JDK_JAVA_OPTIONS', 'PYTHONHOME',
  'GIT_SSH', 'GIT_SSH_COMMAND', 'GIT_EXTERNAL_DIFF', 'GIT_PAGER', 'GIT_EDITOR', 'GIT_ASKPASS',
  'SSH_ASKPASS', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_COUNT',
  'EDITOR', 'VISUAL', 'PAGER', 'BROWSER',
  'DEEPSEEK_BASE_URL', 'DEEPSEEK_SEARCH_BASE_URL',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE', 'NODE_TLS_REJECT_UNAUTHORIZED',
])
const RESERVED_PREFIXES = ['DSH_', 'XDG_', 'DYLD_', 'BASH_FUNC_']

/** `DSH_HOME`（若设置）或 `~/.dsh` 下的 `.env`。 */
export function resolveEnvFilePath(env = process.env, homeDir = os.homedir()) {
  const configured = typeof env?.DSH_HOME === 'string' ? env.DSH_HOME.trim() : ''
  const base = configured ? path.resolve(configured) : path.join(homeDir, '.dsh')
  return path.join(base, '.env')
}

/** 校验变量名；返回 trim 后的名字。 */
export function validateEnvName(raw) {
  const name = typeof raw === 'string' ? raw.trim() : ''
  if (!name) throw new EnvStoreError('变量名不能为空', 'ENV_INVALID_NAME')
  if (!NAME_RE.test(name)) throw new EnvStoreError('变量名只能包含英文字母、数字和下划线，且不能以数字开头', 'ENV_INVALID_NAME')
  const upper = name.toUpperCase()
  if (RESERVED_NAMES.has(upper) || RESERVED_PREFIXES.some((prefix) => upper.startsWith(prefix))) {
    throw new EnvStoreError(`变量名 ${name} 属于启动环境保留名称，不能写入 .env`, 'ENV_RESERVED_NAME')
  }
  return name
}

/**
 * 把值编码成 Node `parseEnv` 能原样读回的形式。
 * 编码后立即用 `parseEnv` 往返校验；无法无损表示的值直接拒绝，不猜测。
 */
export function formatEnvValue(value) {
  const text = String(value ?? '')
  if (!text) throw new EnvStoreError('密钥值不能为空', 'ENV_INVALID_VALUE')
  if (text.length > MAX_VALUE_CHARS) throw new EnvStoreError(`密钥值过长（上限 ${MAX_VALUE_CHARS} 字符）`, 'ENV_INVALID_VALUE')
  if (/[\u0000-\u001f\u007f]/.test(text)) throw new EnvStoreError('密钥值包含换行或控制字符，无法安全写入 .env', 'ENV_INVALID_VALUE')
  let encoded
  if (/^[A-Za-z0-9_./+:@-]+$/.test(text)) encoded = text
  else if (!text.includes("'")) encoded = `'${text}'`
  else if (!text.includes('"') && !text.includes('\\')) encoded = `"${text}"`
  else throw new EnvStoreError('密钥值包含引号或反斜杠，无法安全写入 .env；请手动编辑该文件', 'ENV_INVALID_VALUE')
  let parsed
  try { parsed = parseEnv(`ZR_ENV_ROUNDTRIP=${encoded}`).ZR_ENV_ROUNDTRIP } catch { parsed = undefined }
  if (parsed !== text) throw new EnvStoreError('密钥值无法无损写入 .env；请手动编辑该文件', 'ENV_INVALID_VALUE')
  return encoded
}

/** 校验并归一化请求里的密钥写入项（不读写文件）。 */
export function normalizeEnvWrites(raw) {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw new EnvStoreError('envKeyWrites 必须是数组', 'ENV_INVALID_REQUEST')
  if (raw.length > 3) throw new EnvStoreError('一次最多写入 3 个密钥', 'ENV_INVALID_REQUEST')
  const out = []
  const seen = new Set()
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new EnvStoreError('密钥写入项必须是对象', 'ENV_INVALID_REQUEST')
    const name = validateEnvName(item.name)
    if (seen.has(name)) throw new EnvStoreError(`变量名 ${name} 在本次请求中重复`, 'ENV_DUPLICATE')
    seen.add(name)
    if (typeof item.value !== 'string') throw new EnvStoreError(`变量 ${name} 的密钥值必须是字符串`, 'ENV_INVALID_VALUE')
    const value = item.value.trim()
    if (!value) throw new EnvStoreError(`变量 ${name} 的密钥值不能为空`, 'ENV_INVALID_VALUE')
    if (item.overwrite !== undefined && typeof item.overwrite !== 'boolean') throw new EnvStoreError('overwrite 必须是布尔值', 'ENV_INVALID_REQUEST')
    out.push({ name, value, overwrite: item.overwrite === true })
  }
  return out
}

function readText(file) {
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile()) throw new EnvStoreError('密钥路径不是普通文件，拒绝写入', 'ENV_IO')
    const text = fs.readFileSync(file, 'utf8')
    return { exists: true, text, mode: stat.mode & 0o777 }
  } catch (error) {
    if (error instanceof EnvStoreError) throw error
    if (error?.code === 'ENOENT') return { exists: false, text: '', mode: 0o600 }
    throw new EnvStoreError('无法读取 ~/.dsh/.env；未写入任何内容', 'ENV_IO')
  }
}

function parseExisting(text) {
  const hasBom = text.charCodeAt(0) === 0xFEFF
  const body = hasBom ? text.slice(1) : text
  try {
    const values = parseEnv(body)
    // Node 的 parseEnv 很宽松：未闭合的引号、没有等号的行会被静默忽略或当作裸值。
    // 现有文件若这样，重写/追加可能改变别的内容，因此只接受语法干净的文件：
    // 逐行检查引号配对与赋值结构（注释、空行、export 前缀允许）。
    for (const rawLine of body.split('\n')) {
      const line = rawLine.replace(/\r$/, '')
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      const assign = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line)
      if (!assign) throw new Error('line is not an assignment')
      const valuePart = assign[2].trim()
      if (valuePart.startsWith('"') || valuePart.startsWith("'")) {
        const quote = valuePart[0]
        // 允许闭合引号后跟空白与注释；未闭合或多余的引号内容都拒绝。
        const rest = valuePart.slice(1)
        const close = rest.indexOf(quote)
        if (close < 0) throw new Error('unclosed quote')
        const tail = rest.slice(close + 1).trim()
        if (tail && !tail.startsWith('#')) throw new Error('trailing characters after quote')
      }
    }
    if (Object.keys(values).length === 0 && body.split('\n').some((line) => /^\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=/.test(line))) throw new Error('no assignments parsed')
    return { hasBom, body, values }
  } catch {
    throw new EnvStoreError('现有 ~/.dsh/.env 无法解析，未写入任何内容；请先手动检查该文件', 'ENV_MALFORMED')
  }
}

const ASSIGN_RE = /^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_]*)(\s*=\s*).*$/

/** 把内容按 `\n` 切行，保留每行结尾的 `\r`；不改动任何非目标行。 */
function splitKeepCrlf(text) {
  return text.split('\n').map((line) => (line.endsWith('\r') ? { core: line.slice(0, -1), cr: '\r' } : { core: line, cr: '' }))
}

function joinKeepCrlf(lines) {
  return lines.map((line) => `${line.core}${line.cr}`).join('\n')
}

function findAssignments(lines, name) {
  const found = []
  lines.forEach((line, index) => {
    const match = ASSIGN_RE.exec(line.core)
    if (match && match[2] === name) found.push({ index, prefix: match[1], spacing: match[3] })
  })
  return found
}

function eolOf(text) {
  const crlf = (text.match(/\r\n/g) ?? []).length
  const lf = (text.match(/(?<!\r)\n/g) ?? []).length
  return crlf > lf ? '\r\n' : '\n'
}

/**
 * 生成写入计划（纯内存，不落盘）。返回的 plan 只含变量名/文件路径/下一版文本，
 * 不返回密钥值；调用方在配置校验通过后再 commitEnvWrite(plan)。
 */
export function prepareEnvWrites(filePath, writes, options = {}) {
  const list = Array.isArray(writes) ? writes : []
  if (list.length === 0) return null
  const processEnv = options.processEnv ?? process.env
  const allowed = options.allowedNames instanceof Set ? options.allowedNames : null
  for (const write of list) {
    if (allowed && !allowed.has(write.name)) throw new EnvStoreError(`变量 ${write.name} 不是当前插件使用的密钥变量，拒绝写入`, 'ENV_NOT_ALLOWED')
  }
  const original = readText(filePath)
  const parsedExisting = parseExisting(original.text)
  const before = { ...parsedExisting.values }
  let currentText = parsedExisting.body
  const changed = []
  const unchanged = []
  const saved = []

  for (const write of list) {
    const { name, value, overwrite } = write
    const encoded = formatEnvValue(value)
    const inFile = Object.prototype.hasOwnProperty.call(before, name)
    const processValue = processEnv?.[name]
    const loadedFromFile = inFile && typeof processValue === 'string' && processValue === before[name]
    if (processValue !== undefined && !loadedFromFile) {
      throw new EnvStoreError(
        `变量 ${name} 已由当前进程或系统/项目环境提供，写入 ~/.dsh/.env 不会覆盖它；请在原来源中修改，或换一个变量名`,
        'ENV_SHADOWED',
        [{ name, reason: 'shadowed' }],
      )
    }
    if (inFile && before[name] === value) {
      saved.push(name)
      unchanged.push(name)
      continue
    }
    if (inFile && !overwrite) {
      throw new EnvStoreError(
        `变量 ${name} 已存在于 ~/.dsh/.env，未覆盖。要替换请勾选「替换已存在的同名变量」后再保存`,
        'ENV_EXISTS',
        [{ name, reason: 'exists' }],
      )
    }
    const lines = splitKeepCrlf(currentText)
    if (inFile) {
      const matches = findAssignments(lines, name)
      if (matches.length !== 1) {
        throw new EnvStoreError(`变量 ${name} 在 ~/.dsh/.env 中的定义不唯一或不是单行赋值，无法安全替换；请手动编辑该文件`, 'ENV_MALFORMED', [{ name, reason: 'complex' }])
      }
      const match = matches[0]
      const line = lines[match.index]
      lines[match.index] = { core: `${match.prefix}${name}=${encoded}`, cr: line.cr }
      const candidate = joinKeepCrlf(lines)
      const check = parseExisting(candidate).values
      if (check[name] !== value) throw new EnvStoreError(`变量 ${name} 的写入结果无法通过校验，未写入`, 'ENV_MALFORMED', [{ name, reason: 'roundtrip' }])
      for (const [key, oldValue] of Object.entries(before)) {
        if (key !== name && check[key] !== oldValue) throw new EnvStoreError(`替换 ${name} 会影响其它变量，未写入`, 'ENV_MALFORMED', [{ name, reason: 'collateral' }])
      }
      currentText = candidate
    } else {
      const eol = eolOf(currentText)
      const sep = currentText && !currentText.endsWith('\n') ? eol : ''
      const line = `${name}=${encoded}`
      currentText = `${currentText}${sep}${line}${eol}`
      const check = parseExisting(currentText).values
      if (check[name] !== value) throw new EnvStoreError(`变量 ${name} 的写入结果无法通过校验，未写入`, 'ENV_MALFORMED', [{ name, reason: 'roundtrip' }])
      for (const [key, oldValue] of Object.entries(before)) {
        if (key !== name && check[key] !== oldValue) throw new EnvStoreError(`追加 ${name} 会影响其它变量，未写入`, 'ENV_MALFORMED', [{ name, reason: 'collateral' }])
      }
    }
    before[name] = value
    changed.push(name)
    saved.push(name)
  }

  return {
    filePath,
    nextText: parsedExisting.hasBom ? `\uFEFF${currentText}` : currentText,
    changed,
    unchanged,
    saved,
    mode: original.exists ? original.mode : 0o600,
    exists: original.exists,
  }
}

/** 原子写入 prepareEnvWrites 生成的计划；只返回变量名摘要，不含值。 */
export function commitEnvWrite(plan) {
  if (!plan || plan.changed.length === 0) return { file: plan?.filePath ?? '', saved: plan?.saved ?? [], changed: [], unchanged: plan?.unchanged ?? [] }
  const dir = path.dirname(plan.filePath)
  try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }) } catch { throw new EnvStoreError('无法创建密钥目录，未写入', 'ENV_IO') }
  const tmp = path.join(dir, `.env.zr-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`)
  let fd = null
  try {
    fd = fs.openSync(tmp, 'wx', 0o600)
    fs.writeFileSync(fd, plan.nextText, 'utf8')
    try { fs.fsyncSync(fd) } catch { /* 某些文件系统不支持 fsync，不影响写入 */ }
    fs.closeSync(fd)
    fd = null
    try { fs.chmodSync(tmp, plan.mode ?? 0o600) } catch { /* Windows 无 POSIX 权限位 */ }
    fs.renameSync(tmp, plan.filePath)
  } catch {
    try { if (fd !== null) fs.closeSync(fd) } catch { /* ignore */ }
    try { fs.unlinkSync(tmp) } catch { /* ignore */ }
    throw new EnvStoreError('写入 ~/.dsh/.env 失败，未改动原文件；请检查文件权限后重试', 'ENV_IO')
  }
  return { file: plan.filePath, saved: plan.saved, changed: plan.changed, unchanged: plan.unchanged }
}

/**
 * 给设置页的只读元数据：每个变量是否在 .env 中、是否已由进程读到、是否被外部环境遮蔽。
 * 绝不返回变量值。
 */
export function inspectEnvFile(filePath, fields = {}, processEnv = process.env) {
  const out = { path: filePath, exists: false, readable: false, keys: {} }
  let parsed = null
  try {
    const stat = fs.statSync(filePath)
    out.exists = stat.isFile()
    if (out.exists) {
      const text = fs.readFileSync(filePath, 'utf8')
      const body = text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text
      parsed = parseEnv(body)
      out.readable = true
    }
  } catch { /* 不存在或无法读取：只返回可读性标记 */ }
  for (const [id, rawName] of Object.entries(fields)) {
    const name = typeof rawName === 'string' ? rawName.trim() : ''
    const inFile = Boolean(parsed && name && Object.prototype.hasOwnProperty.call(parsed, name))
    const processValue = name ? processEnv?.[name] : undefined
    const loaded = typeof processValue === 'string' && processValue.length > 0
    // pending：文件里已是新值，但当前进程仍持有启动时加载的旧值（重启后生效）。
    // shadowed：进程里已有该变量，但文件里没有——来自系统/项目环境，写 .env 无法覆盖。
    const pending = Boolean(out.readable && inFile && loaded && parsed[name] !== processValue)
    const shadowed = Boolean(loaded && !inFile)
    out.keys[id] = { name, inFile, loaded, pending, shadowed }
  }
  return out
}
