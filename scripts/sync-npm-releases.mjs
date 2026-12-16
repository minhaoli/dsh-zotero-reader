#!/usr/bin/env node
/**
 * 把已经发布到 npm 的稳定版本同步成 GitHub tag + Release。
 *
 * 只读 npm registry 与本地 git 历史；所有远端写入都走 GitHub REST API。
 * 不调用 npm publish，不需要 npm token。每个版本对应 npm 发布元数据里的
 * gitHead，不按当前 package.json 或分支最新提交猜版本。
 */
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_API_URL = 'https://api.github.com'
const DEFAULT_REGISTRY_URL = 'https://registry.npmjs.org'
const USER_AGENT = 'dsh-zotero-reader-release-sync'
const BOT = { name: 'github-actions[bot]', email: '41898282+github-actions[bot]@users.noreply.github.com' }
const STABLE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

export class GitHubError extends Error {
  constructor(message, status, data) {
    super(message)
    this.name = 'GitHubError'
    this.status = status
    this.data = data
  }
}

/** 只选 x.y.z 稳定版本；0.0.0-stage 等预发布版本不同步。 */
export function selectStableVersions(versions) {
  return Object.keys(versions ?? {})
    .filter((version) => STABLE.test(version))
    .sort((a, b) => {
      const x = a.split('.').map(Number)
      const y = b.split('.').map(Number)
      return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]
    })
}

export function normalizeRequestedVersion(input) {
  return String(input ?? '').trim().replace(/^v(?=\d)/i, '')
}

export function extractChangelogSection(markdown, version) {
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const heading = new RegExp(`^##\\s+\\[?v?${escaped}\\]?(?:\\s+[-–—].*|\\s*)\\r?$`, 'm')
  const match = heading.exec(markdown)
  if (!match) return null
  const next = /^##[ \t]+\S/m.exec(markdown.slice(match.index + match[0].length))
  const end = next ? match.index + match[0].length + next.index : markdown.length
  const section = markdown.slice(match.index + match[0].length, end).trim()
  return section || null
}

export function makeReleaseBody(section, version, packageName) {
  const npmUrl = `https://www.npmjs.com/package/${packageName}/v/${version}`
  return `${section}\n\n---\n\nnpm：[${packageName}@${version}](${npmUrl})`
}

export function repositoryFromPackage(pkg) {
  const raw = (typeof pkg?.repository === 'string' ? pkg.repository : pkg?.repository?.url)
    ?.trim().replace(/^github:/i, 'https://github.com/')
  const match = String(raw ?? '').replace(/\/$/, '').match(/github\.com[/:]([^/]+)\/([^/#]+?)(?:\.git)?$/)
  return match ? `${match[1]}/${match[2]}` : ''
}

export function createGitReader({ cwd = ROOT } = {}) {
  function git(args) {
    return execFileSync('git', args, {
      cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
    })
  }
  return {
    head() {
      return git(['rev-parse', 'HEAD']).trim()
    },
    resolveCommit(sha) {
      if (!/^[0-9a-f]{40}$/.test(sha)) return null
      try {
        return git(['rev-parse', '--verify', '--quiet', `${sha}^{commit}`]).trim()
      } catch {
        return null
      }
    },
    isAncestor(ancestor, descendant) {
      const result = spawnSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], { cwd })
      if (result.status === 0) return true
      if (result.status === 1) return false
      throw new Error(`git merge-base failed: ${String(result.stderr ?? '').trim()}`)
    },
    showFile(sha, file) {
      try {
        return git(['show', `${sha}:${file}`])
      } catch {
        return null
      }
    },
  }
}

export class GitHubClient {
  constructor({ token = '', repo, baseUrl = DEFAULT_API_URL, fetchImpl = globalThis.fetch } = {}) {
    if (!repo || !/^[^/]+\/[^/]+$/.test(repo)) throw new Error('缺少有效的 GITHUB_REPOSITORY（owner/repo）')
    this.token = token
    this.repo = repo
    this.baseUrl = String(baseUrl).replace(/\/+$/, '')
    this.fetchImpl = fetchImpl
  }

  async request(method, endpoint, { body, allow404 = false } = {}) {
    const headers = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': USER_AGENT,
    }
    if (this.token) headers.Authorization = `Bearer ${this.token}`
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    const response = await this.fetchImpl(`${this.baseUrl}${endpoint}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30000),
    })
    if (response.status === 404 && allow404) return null
    const text = await response.text()
    let data = null
    try {
      data = text ? JSON.parse(text) : null
    } catch {
      // 保留原始响应摘要给报错，不把它当 JSON 解析。
    }
    if (!response.ok) {
      const detail = data?.message ?? text.slice(0, 300)
      throw new GitHubError(`GitHub API ${method} ${endpoint} → HTTP ${response.status}${detail ? `：${detail}` : ''}`, response.status, data)
    }
    return data
  }

  async listReleases() {
    const releases = []
    for (let page = 1; page <= 1000; page += 1) {
      const batch = await this.request('GET', `/repos/${this.repo}/releases?per_page=100&page=${page}`)
      if (!Array.isArray(batch)) throw new Error('GitHub API releases 返回格式不是数组')
      releases.push(...batch)
      if (batch.length < 100) return releases
    }
    throw new Error('GitHub Releases 分页超过安全上限')
  }

  /** 读取 tag 指向的 commit；annotated tag 需要再解引用一层。404 表示 tag 尚不存在。 */
  async getTagCommit(tag) {
    const ref = await this.request('GET', `/repos/${this.repo}/git/ref/tags/${encodeURIComponent(tag)}`, { allow404: true })
    if (!ref) return null
    if (ref.object?.type === 'commit') return { sha: ref.object.sha, annotated: false }
    if (ref.object?.type === 'tag') {
      const annotated = await this.request('GET', `/repos/${this.repo}/git/tags/${ref.object.sha}`)
      if (annotated?.object?.type !== 'commit') throw new Error(`tag ${tag} 没有指向 commit`)
      return { sha: annotated.object.sha, annotated: true }
    }
    throw new Error(`tag ${tag} 的 ref 类型无法识别`)
  }

  async createAnnotatedTag(tag, commitSha, date) {
    return this.request('POST', `/repos/${this.repo}/git/tags`, {
      body: { tag, message: `Release ${tag}`, object: commitSha, type: 'commit', tagger: { ...BOT, date } },
    })
  }

  async createTagRef(tag, tagObjectSha) {
    return this.request('POST', `/repos/${this.repo}/git/refs`, {
      body: { ref: `refs/tags/${tag}`, sha: tagObjectSha },
    })
  }

  async createRelease({ tag, commitSha, body, makeLatest }) {
    return this.request('POST', `/repos/${this.repo}/releases`, {
      body: {
        tag_name: tag, target_commitish: commitSha, name: tag, body, draft: false, prerelease: false,
        make_latest: makeLatest ? 'true' : 'false',
      },
    })
  }
}

export async function fetchNpmPackument(packageName, { fetchImpl = globalThis.fetch, registryUrl = DEFAULT_REGISTRY_URL } = {}) {
  const endpoint = `${String(registryUrl).replace(/\/+$/, '')}/${encodeURIComponent(packageName)}`
  const response = await fetchImpl(endpoint, {
    headers: { Accept: 'application/json', 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(30000),
  })
  if (!response.ok) throw new Error(`读取 npm ${packageName} 失败：HTTP ${response.status}`)
  const packument = await response.json()
  if (!packument || typeof packument.versions !== 'object' || packument.versions === null) {
    throw new Error(`npm ${packageName} 返回的元数据没有 versions`)
  }
  return packument
}

/**
 * 同步入口。可注入 fetchImpl / api / git，测试完全离线。
 * 单版本失败记入 failed 并继续其他版本；任何失败由 CLI 置非零退出码。
 */
export async function syncNpmReleases({
  packageName = 'dsh-zotero-reader', registryUrl = DEFAULT_REGISTRY_URL, fetchImpl = globalThis.fetch,
  api, git = createGitReader(), dryRun = false, requestedVersion = '', log = console.log, now = new Date(),
} = {}) {
  if (!api) throw new Error('syncNpmReleases 需要 GitHubClient')
  const packument = await fetchNpmPackument(packageName, { fetchImpl, registryUrl })
  const versions = packument.versions
  const npmLatest = packument['dist-tags']?.latest ?? ''
  let targets
  if (requestedVersion) {
    const wanted = normalizeRequestedVersion(requestedVersion)
    if (!STABLE.test(wanted)) throw new Error(`只能指定稳定版本 x.y.z，收到：${requestedVersion}`)
    if (!Object.hasOwn(versions, wanted)) throw new Error(`npm 上不存在 ${packageName}@${wanted}（已撤回的版本不会补发）`)
    targets = [wanted]
  } else {
    targets = selectStableVersions(versions)
  }
  log(`npm ${packageName}: latest=${npmLatest || '(none)'}; checking ${targets.length} stable version(s): ${targets.join(', ') || '(none)'}`)
  const head = git.head()
  const existingReleases = await api.listReleases()
  const releasesByTag = new Map(existingReleases.map((release) => [release.tag_name, release]))
  const planned = []
  const created = []
  const skipped = []
  const failed = []

  // 先完成全部预检，再开始任何写入；冲突版本不会产生半成品 tag。
  for (const version of targets) {
    const tag = `v${version}`
    try {
      const info = versions[version]
      const expected = String(info.gitHead ?? '').trim().toLowerCase()
      if (!/^[0-9a-f]{40}$/.test(expected)) throw new Error('npm 元数据没有有效的 gitHead，无法确认发布提交')
      const sha = git.resolveCommit(expected)
      if (!sha) throw new Error(`gitHead ${expected} 不在本地 git 历史中（需要完整历史 / fetch-depth: 0）`)
      if (!git.isAncestor(sha, head)) throw new Error(`gitHead ${sha} 不是 ${head} 的祖先，拒绝为未进入主线的提交发布`)
      const changelog = git.showFile(sha, 'CHANGELOG.md')
      if (changelog === null) throw new Error(`提交 ${sha} 没有 CHANGELOG.md，无法生成 Release 说明`)
      const section = extractChangelogSection(changelog, version)
      if (!section) throw new Error(`提交 ${sha} 的 CHANGELOG.md 缺少非空的 ## ${version} 小节`)
      const release = releasesByTag.get(tag) ?? null
      const existingTag = await api.getTagCommit(tag)
      if (existingTag && existingTag.sha !== sha) {
        throw new Error(`tag ${tag} 已指向 ${existingTag.sha}，但 npm gitHead 是 ${sha}；拒绝移动已有 tag`)
      }
      if (release?.draft) throw new Error(`已有草稿 Release ${tag}，不自动覆盖或发布它`)
      if (release || existingTag) {
        if (!existingTag) throw new Error(`Release ${tag} 存在但远端 tag 不存在，状态不一致`)
        if (release) {
          planned.push({ action: 'skip', version, tag, sha, releaseUrl: release.html_url })
          continue
        }
        // 已经指向正确提交的 tag 可以先存在，例如由历史发布操作创建；
        // audit 只补缺失的 Release，不修改 tag，也不覆盖既有内容。
        planned.push({ action: 'release-only', version, tag, sha, notes: makeReleaseBody(section, version, packageName), makeLatest: version === npmLatest })
      } else {
        planned.push({
          action: 'create', version, tag, sha, notes: makeReleaseBody(section, version, packageName), makeLatest: version === npmLatest,
        })
      }
    } catch (error) {
      failed.push({ version, tag, error: error.message })
      log(`[error] ${tag}: ${error.message}`)
    }
  }

  for (const plan of planned) {
    const { version, tag, sha } = plan
    if (plan.action === 'skip') {
      log(`[skip] ${tag} 已有 Release（${plan.releaseUrl}），不重复创建`)
      skipped.push({ version, tag, sha, reason: 'release-exists', html_url: plan.releaseUrl })
      continue
    }
    if (dryRun) {
      log(`[plan] ${tag} → ${sha}：${plan.action === 'create' ? '创建 annotated tag + Release' : '复用已有 tag，创建 Release'}；make_latest=${plan.makeLatest}`)
      continue
    }
    let tagCreated = false
    if (plan.action === 'create') {
      try {
        const tagObject = await api.createAnnotatedTag(tag, sha, now.toISOString())
        try {
          await api.createTagRef(tag, tagObject.sha)
        } catch (error) {
          // 并发的另一轮同步可能刚好先创建了同名 ref；只在它指向同一提交时接受。
          if (!(error instanceof GitHubError) || error.status !== 422) throw error
          const raced = await api.getTagCommit(tag)
          if (!raced || raced.sha !== sha) throw error
        }
        tagCreated = true
        log(`[tag] 已创建 ${tag} → ${sha}`)
      } catch (error) {
        failed.push({ version, tag, error: `创建 tag 失败：${error.message}` })
        log(`[error] ${tag}: 创建 tag 失败：${error.message}`)
        continue
      }
    }
    try {
      const release = await api.createRelease({ tag, commitSha: sha, body: plan.notes, makeLatest: plan.makeLatest })
      if (!release?.html_url) throw new Error('GitHub 创建 Release 的响应缺少 html_url，请到仓库核对是否已创建')
      created.push({ version, tag, sha, tagCreated, html_url: release.html_url })
      log(`[release] 已创建 ${tag}（make_latest=${plan.makeLatest}）：${release.html_url}`)
    } catch (error) {
      if (error instanceof GitHubError && error.status === 422) {
        const raced = (await api.listReleases()).find((release) => release.tag_name === tag && !release.draft)
        if (raced) {
          log(`[skip] ${tag} 已由另一轮同步创建 Release：${raced.html_url}`)
          skipped.push({ version, tag, sha, reason: 'release-exists', html_url: raced.html_url })
          continue
        }
      }
      const suffix = tagCreated ? '（tag 已创建；重跑只会补 Release）' : ''
      failed.push({ version, tag, error: `创建 Release 失败${suffix}：${error.message}` })
      log(`[error] ${tag}: 创建 Release 失败${suffix}：${error.message}`)
      // 连续写失败时及时停下，避免剩下每个版本都先创建了 tag 却建不了 Release。
      if (error instanceof GitHubError && [401, 403, 404, 429].includes(error.status)) {
        planned.slice(planned.indexOf(plan) + 1).forEach((pending) => {
          failed.push({ version: pending.version, tag: pending.tag, error: '上一项 Release 请求失败，停止后续写入' })
        })
        break
      }
    }
  }
  log(`Summary: created ${created.length}, already synced ${skipped.length}, failed ${failed.length}${dryRun ? ' (dry run: no GitHub writes)' : ''}`)
  return { dryRun, latest: npmLatest, targets, planned, created, skipped, failed }
}

export function parseArgs(argv) {
  const result = { dryRun: false, requestedVersion: '', help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--dry-run') result.dryRun = true
    else if (arg === '--help' || arg === '-h') result.help = true
    else if (arg === '--version') {
      const value = argv[index + 1]
      if (!value || value.startsWith('--')) throw new Error('--version 后面需要版本号，例如 0.1.5')
      result.requestedVersion = value
      index += 1
    } else if (arg.startsWith('--version=')) {
      result.requestedVersion = arg.slice('--version='.length)
      if (!result.requestedVersion) throw new Error('--version= 后面需要版本号，例如 --version=0.1.5')
    } else throw new Error(`未知参数：${arg}`)
  }
  return result
}

const USAGE = `用法：node scripts/sync-npm-releases.mjs [--dry-run] [--version <x.y.z>]
  不带 --version：同步 npm registry 上全部已发布的稳定版本（忽略预发布版本）
  --version：只同步指定版本；该版本必须仍存在于 npm
  --dry-run：只读取并打印计划，不创建 tag 或 Release
  写入需要 GITHUB_TOKEN（contents:write）与 GITHUB_REPOSITORY；定时/手动运行见 .github/workflows/sync-npm-releases.yml`

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log(USAGE)
    return
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  const repo = process.env.GITHUB_REPOSITORY || repositoryFromPackage(pkg)
  if (!repo) throw new Error('无法确定 GitHub 仓库；请设置 GITHUB_REPOSITORY=owner/repo')
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || ''
  if (!args.dryRun && !token) throw new Error('实际写入需要 GITHUB_TOKEN（contents:write）；只预览请加 --dry-run')
  const api = new GitHubClient({
    token, repo, baseUrl: process.env.GITHUB_API_URL || DEFAULT_API_URL,
  })
  const result = await syncNpmReleases({
    packageName: pkg.name, registryUrl: process.env.NPM_REGISTRY || DEFAULT_REGISTRY_URL,
    api, dryRun: args.dryRun, requestedVersion: args.requestedVersion,
    auditExistingTags: process.env.RELEASE_AUDIT === 'true',
  })
  if (result.failed.length) process.exitCode = 1
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    console.error(`npm → GitHub 同步失败：${error.message}`)
    process.exitCode = 1
  })
}
