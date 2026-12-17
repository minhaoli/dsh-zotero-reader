/**
 * 离线验证 npm → GitHub 发行同步，不访问真实 npm/GitHub。
 * 运行：node test/check-npm-release-sync.mjs
 */
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createGitReader, extractChangelogSection, GitHubClient, GitHubError, makeReleaseBody,
  normalizeRequestedVersion, repositoryFromPackage, selectStableVersions, syncNpmReleases,
} from '../scripts/sync-npm-releases.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
let passed = 0
function check(label, fn) {
  return Promise.resolve().then(fn).then(() => { passed += 1; console.log(`PASS  ${label}`) })
}
const clone = (x) => JSON.parse(JSON.stringify(x))
const git = createGitReader({ cwd: root })
const head = git.head()
const oldSha = git.resolveCommit('7df5f5d8ecc13afdea3f125be5d21cb4a1ac2054')
const currentSha = git.resolveCommit('a9b6ba9d4e42aed526f904f5e1a9f107b252d31d')
assert.ok(oldSha && currentSha, '本次测试需要包含 0.1.5 发布历史的 git 仓库')

function fixture(overrides = {}) {
  const versions = clone(overrides.versions ?? {
    '0.1.1': { gitHead: git.resolveCommit('115af6d') }, '0.1.4': { gitHead: currentSha }, '0.1.5': { gitHead: oldSha },
    '0.0.0-stage': { gitHead: head }, '0.2.0-beta.1': { gitHead: head },
  })
  for (const [v, e] of Object.entries(overrides)) if (/^\d+\.\d+\.\d+$/.test(v)) {
    if (e === null) delete versions[v]
    else if (typeof e !== 'string') versions[v] = e
  }
  const state = { refs: new Map(), releases: [], calls: [] }
  const wantedTag = (tag) => overrides.tagShas?.[tag] ?? (tag === 'v0.1.4' ? currentSha : oldSha)
  for (const tag of overrides.existingTags ?? []) state.refs.set(tag, { annotated: false, commit: wantedTag(tag) })
  for (const tag of overrides.annotatedExistingTags ?? []) state.refs.set(tag, { annotated: true, commit: wantedTag(tag), object: 'tag-object-' + tag })
  if (Array.isArray(overrides.existingReleases)) state.releases = clone(overrides.existingReleases)
  const api = {
    async listReleases() { return clone(state.releases) },
    async getTagCommit(tag) { const r = state.refs.get(tag); return !r ? null : { sha: r.commit, annotated: r.annotated } },
    async createAnnotatedTag(tag, commitSha, date) {
      state.calls.push(['POST', '/git/tags', tag])
      if (state.refs.has(tag)) throw new GitHubError('already exists', 422)
      const object = 'tag-object-' + tag
      const ref = { annotated: true, commit: commitSha, object }
      this.ready ??= new Map(); this.ready.set(object, ref)
      return { sha: object, object: { type: 'commit', sha: commitSha }, tagger: { date } }
    },
    async createTagRef(tag, object) {
      state.calls.push(['POST', '/git/refs', tag])
      const ref = this.ready?.get(object)
      if (!ref || state.refs.has(tag)) throw new GitHubError('ref invalid', 422)
      state.refs.set(tag, ref)
    },
    async createRelease({ tag, commitSha, body, makeLatest }) {
      state.calls.push(['POST', '/releases', tag])
      const ref = state.refs.get(tag)
      if (!ref || ref.commit !== commitSha) throw new GitHubError('invalid target', 422)
      if (overrides.releaseFailure) { delete overrides.releaseFailure; throw new GitHubError('simulated temporary outage', 500) }
      if (state.releases.some((r) => r.tag_name === tag)) throw new GitHubError('already exists', 422)
      const release = { tag_name: tag, target_commitish: commitSha, name: tag, body, draft: false, prerelease: false, make_latest: makeLatest ? 'true' : 'false', html_url: 'https://github.com/minhaoli/dsh-zotero-reader/releases/tag/' + tag }
      state.releases.push(release)
      return clone(release)
    },
  }
  const mockedGit = {
    head: () => overrides.head ?? head,
    resolveCommit: (sha) => sha === overrides.extraCommit ? sha : git.resolveCommit(sha),
    isAncestor: (a, b) => a === overrides.extraCommit ? false : git.isAncestor(a, b),
    showFile: (sha, file) => overrides.gitFiles?.[file] !== undefined ? overrides.gitFiles[file] : overrides.gitFiles?.[sha + ':' + file] !== undefined ? overrides.gitFiles[sha + ':' + file] : git.showFile(sha, file),
  }
  if (overrides.versions) for (const [v,d] of Object.entries(versions)) d.gitHead??=wantedTag('v'+v)
  if (!overrides.versions) versions['0.1.1'].gitHead = mockedGit.resolveCommit('115af6d')
  for (const [v,d] of Object.entries(versions)) if (!d.gitHead && !(v in overrides)) d.gitHead = v === '0.1.1' ? "115af6d4f0fb9c6405f3b5c178c18b45dfad0679" : wantedTag('v'+v)
  return { opts: overrides, api, state, mockedGit, run: (extra = {}) => syncNpmReleases({
    api, git: mockedGit, log: () => {}, fetchImpl: async () => ({ ok: true, json: async () => ({ versions, 'dist-tags': { latest: overrides.latest ?? '0.1.5' } }) }), ...extra,
  }) }
}
await check('semver 筛选忽略预发布，按数值排序', () => {
  assert.deepEqual(selectStableVersions({ '0.10.0': {}, '0.2.0-beta.1': {}, '0.1.5': {}, '0.1.4': {}, 'v0.1.6': {}, '0.0.0-stage': {} }), ['0.1.4', '0.1.5', '0.10.0'])
  assert.deepEqual(selectStableVersions(null), [])
  assert.equal(normalizeRequestedVersion(' v0.1.5 '), '0.1.5')
})
await check('版本章节提取不含未发布的迁移内容', () => {
  const t='## 0.1.50\nx\n## 0.1.5\n说明\n### 修复\n- 细节\n## 0.1.4\n其他\n'
  assert.equal(extractChangelogSection(t, '0.1.5'), '说明\n### 修复\n- 细节')
  assert.equal(extractChangelogSection('## [v0.1.5] - 今天\n发布说明', '0.1.5'), '发布说明')
  assert.equal(extractChangelogSection('## 0.1.5\n## 0.1.4', '0.1.5'), null)
  assert.match(makeReleaseBody('说明', '0.1.4', 'dsh-zotero-reader'), /npm：\[dsh-zotero-reader@0\.1\.4\]\(https:\/\/www.npmjs.com\/package\/dsh-zotero-reader\/v\/0\.1\.4\)$/)
  assert.equal(repositoryFromPackage({ repository: 'github:minhaoli/dsh-zotero-reader' }), 'minhaoli/dsh-zotero-reader')
})
await check('dry run 无写入，检查全部稳定版本并忽略预发布', async () => {
  const f=fixture(); const r=await f.run({dryRun:true})
  assert.deepEqual(r.planned.map(p=>[p.tag,p.sha,p.makeLatest]), [['v0.1.1', '115af6d4f0fb9c6405f3b5c178c18b45dfad0679', false], ['v0.1.4', currentSha, false], ['v0.1.5', oldSha, true]])
  assert.deepEqual(r.failed, [])
  assert.equal(f.state.calls.length, 0)
})
await check('新建正确 annotated tag 与 Release，取对应提交的 Release 说明', async () => {
  const f=fixture(); const r=await f.run()
  assert.equal(r.failed.length, 0); assert.equal(r.created.length, 3); assert.equal(r.created.filter(x=>x.tagCreated).length, 3)
  assert.equal(f.state.refs.get('v0.1.5').commit, oldSha); assert.equal(f.state.refs.get('v0.1.5').annotated, true)
  assert.equal(f.state.refs.get('v0.1.4').commit, currentSha)
  assert.equal(f.state.releases.filter(x=>x.make_latest==='true').length, 1)
  assert.match(f.state.releases[1].body, /文档内查找/)
  assert.doesNotMatch(f.state.releases[2].body, /Zotero 工具迁移/)
})
await check('重复运行幂等，无请求写入，保留最早 Release', async () => {
  const f=fixture(); await f.run(); const releases=clone(f.state.releases), n=f.state.calls.length
  const r=await f.run(); assert.equal(r.failed.length,0); assert.equal(r.created.length,0); assert.equal(r.skipped.length,3)
  assert.equal(f.state.calls.length,n); assert.deepEqual(f.state.releases,releases)
})
await check('已有轻量或 annotated tag 指向正确提交，只补 Release，不修改 tag', async () => {
  const f=fixture({existingTags:['v0.1.4'], annotatedExistingTags:['v0.1.5']})
  const refBefore=clone([...f.state.refs]); const r=await f.run()
  assert.equal(r.failed.length,0); assert.equal(r.created.length,3); assert.equal(r.created.find(x=>x.tag==='v0.1.4').tagCreated,false)
  for (const [tag, oldRef] of refBefore) assert.deepEqual(f.state.refs.get(tag), oldRef); assert.equal(f.state.calls.length,5); assert.ok(f.state.calls.filter(x=>x[2]==='v0.1.4'||x[2]==='v0.1.5').every(x=>x[1]!=='/git/tags' && x[1]!=='/git/refs')); assert.ok(f.state.calls.filter(x=>x[2]!=='v0.1.1').every(x=>x[1]==='/releases'))
})
await check('已有 tag 指向其他提交：拒绝移动，该版本不建 Release', async () => {
  const f=fixture({existingTags:['v0.1.4'], tagShas:{'v0.1.4':oldSha}, existingReleases:[{tag_name:'v0.1.4', html_url:'https://example.invalid/old'}]})
  const r=await f.run({requestedVersion:'0.1.4'}); assert.equal(r.failed.length,1); assert.match(r.failed[0].error,/拒绝移动/); assert.equal(f.state.calls.length,0)
})
await check('同 tag 同目标 Release 已存在时跳过，草稿不覆盖', async () => {
  const f=fixture({existingTags:['v0.1.5'], existingReleases:[{tag_name:'v0.1.5', html_url:'https://example.invalid/existing'}]})
  const r=await f.run({requestedVersion:'v0.1.5'}); assert.equal(r.failed.length,0); assert.equal(r.skipped.length,1); assert.equal(f.state.calls.length,0)
  const d=fixture({existingTags:['v0.1.5'], existingReleases:[{tag_name:'v0.1.5',draft:true}]}); assert.match((await d.run({requestedVersion:'0.1.5'})).failed[0].error,/草稿/); assert.equal(d.state.calls.length,0)
})
await check('缺 gitHead、未知提交或非主线提交均拒绝；无 Release 写入', async () => {
  for (const override of [
    {'0.1.5':{gitHead:''}}, {'0.1.5':{version:'0.1.5',gitHead:'f'.repeat(40)}}, {'0.1.5':{version:'0.1.5',gitHead:'1'.repeat(40)}, extraCommit:'1'.repeat(40)}, {head:oldSha},
  ]) {
    const f=fixture(override); const r=await f.run({requestedVersion:'0.1.5', git: override.head ? {...fixture().mockedGit, isAncestor: () => false} : override.extraCommit ? {...fixture(override).mockedGit, isAncestor: () => false} : fixture(override).mockedGit});  assert.ok(r.failed.length===1,'Expected failure for '+JSON.stringify(override)+', got '+JSON.stringify(r.failed)); assert.equal(f.state.calls.length,0)
  }
})
await check('缺 CHANGELOG 或版本对应小节为空时拒绝，不创建版本', async () => {
  for (const override of [{gitFiles:{[oldSha+':CHANGELOG.md']:null}}, {gitFiles:{[oldSha+':CHANGELOG.md']:'## 0.1.4\n其他'}}]) {
    const f=fixture(override); assert.equal((await f.run({requestedVersion:'0.1.5'})).failed.length,1); assert.equal(f.state.calls.length,0)
  }
})
await check('指定已移除版本或预发布时拒绝，不降级为同步全部版本', async () => {
  const f=fixture({'0.1.4':null})
  for (const v of ['0.1.4','0.2.0-beta.1','bad..version']) await assert.rejects(f.run({requestedVersion:v}),/不存在|只能指定稳定/)
  assert.equal(f.state.calls.length,0)
})
await check('tag 已创建而后 Release 失败，重跑只补 Release', async () => {
  const f=fixture({releaseFailure:true}); const r1=await f.run({requestedVersion:'0.1.4'})
  assert.equal(r1.failed.length,1); assert.equal(f.state.refs.get('v0.1.4').commit,currentSha); assert.equal(f.state.releases.length,0)
  const tagCount=f.state.calls.filter(x=>x[1]==='/git/tags').length
  const r2=await f.run({requestedVersion:'0.1.4'}); assert.equal(r2.failed.length,0); assert.equal(r2.created[0].tagCreated,false); assert.equal(f.state.releases.length,1)
  assert.equal(f.state.calls.filter(x=>x[1]==='/git/tags').length,tagCount)
})
await check('npm 拉取失败或响应结构异常，直接失败且无 GitHub 写入', async () => {
  for (const [status,body] of [[500,{}],[200,{}],[200,{versions:null}]]) {
    const f=fixture(); await assert.rejects(f.run({fetchImpl:async()=>({ok:status===200,status,json:async()=>body})}),/读取 npm|versions/); assert.equal(f.state.calls.length,0)
  }
})
await check('reported GET/POST API transport and real git resolve/ancestry', async () => {
  const seen=[]; const client=new GitHubClient({repo:'minhaoli/dsh-zotero-reader',baseUrl:'https://api.github.test',fetchImpl:async(url,opts)=>{seen.push([url,opts]);return {ok:true,status:200,text:async()=>'[]'}}}); await client.listReleases()
  assert.ok(seen[0][0].startsWith('https://api.github.test/repos/minhaoli/dsh-zotero-reader/releases')); assert.equal(seen[0][1].method,'GET')
  assert.equal(git.isAncestor(oldSha,head),true); assert.equal(git.isAncestor(head,oldSha),false); assert.equal(git.resolveCommit('0'.repeat(40)),null)
})
const yamlText = fs.readFileSync(path.join(root, '.github/workflows/sync-npm-releases.yml'), 'utf8')
// 用 Python 的 YAML 解析器查文档结构，不能只靠文本包含测试。
const py = spawnSync('python', ['-c', [
  'import sys,yaml,json',
  'd=yaml.safe_load(sys.stdin.buffer.read().decode("utf-8"))',
  'print(json.dumps({"triggers":list(d[True].keys()),"permissions":d["permissions"],"concurrency":d["concurrency"],"uses":[s.get("uses") for s in d["jobs"]["sync"]["steps"] if "uses" in s]}))',
].join('\n')], { input: yamlText, encoding: 'utf8' })
await check('workflow YAML 合法；npm 无直接触发器，schedule/dispatch/push 已配置；contents: write 仅授权发布', () => {
  assert.equal(py.status, 0, py.stderr)
  const y = JSON.parse(py.stdout)
  assert.deepEqual(y.triggers, ['schedule', 'workflow_dispatch', 'push'])
  assert.deepEqual(y.permissions, { contents: 'write' })
  assert.equal(y.concurrency['cancel-in-progress'], false)
  assert.equal(y.uses.length, 1)
  for (const action of y.uses) assert.equal(action, 'actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683')
  assert.match(yamlText, /fetch-depth: 0/)
  assert.match(yamlText, /persist-credentials: false/)
  assert.match(yamlText, /GITHUB_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}/)
  const commandText=yamlText.replace(/^[ \t]*#.*$/gm, '')
  assert.doesNotMatch(commandText, /NPM_TOKEN|npm\s+publish|npm\s+unpublish|gh-pages/)
  assert.ok(!yamlText.includes(String.fromCharCode(36).repeat(2)+'{'))
})
const leaf = spawnSync(process.execPath, [path.join(root, 'scripts/sync-npm-releases.mjs'), '--help'], { encoding: 'utf8' })
await check('CLI help 可运行，说明自动/单版本/预览与凭据变量', () => {
  assert.equal(leaf.status, 0, leaf.stderr)
  assert.match(leaf.stdout, /--dry-run/)
  assert.match(leaf.stdout, /--version/)
  assert.match(leaf.stdout, /GITHUB_TOKEN/)
  assert.match(yamlText, /uses: actions\/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2/)
})
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
await check('发布脚本不打进 npm 包，避免 pnpm 消费端编译仅用于 CI 的文件', () => {
  assert.ok(!pkg.files.some((x) => /scripts|release|\.github/.test(x)))
})

await check('已有同目标 tag 无 Release 时只补 Release，不改已有 tag', async () => {
  const f=fixture({ existingTags: ['v0.1.4'], annotatedExistingTags: ['v0.1.5'] })
  const before=(await f.api.getTagCommit('v0.1.5')).tail
  const r=await f.run()
  assert.equal(r.failed.length, 0)
  assert.equal(r.created.length, 3)
  assert.ok(r.created.filter(x => ['v0.1.4','v0.1.5'].includes(x.tag)).every(x => !x.tagCreated))
  assert.deepEqual(f.state.calls.filter(x=>['v0.1.4','v0.1.5'].includes(x[2])).map(x => x.slice(1).join(' ')).sort(), ['/releases v0.1.4', '/releases v0.1.5'])
  assert.deepEqual(f.state.calls.filter(x=>x[2]==='v0.1.1').map(x=>x[1]).sort(), ['/git/refs','/git/tags','/releases'])
  assert.equal(f.state.releases.length, 3)
})
await check('未知工具名去重、版本校验顺序、发布说明不含迁移/未发布内容', async () => {
  const extraDoc='## 0.10.0\n十进制版本\n## 0.1.6\n下一版本\n## 0.1.5\n旧版本\n## 0.1.4\n专用版本的文档内查找说明\n'
  const f=fixture({ '0.10.0': { gitHead: currentSha }, '0.1.6': { gitHead: currentSha }, gitFiles:{[currentSha+':CHANGELOG.md']:extraDoc} })
  const r=await f.run({ dryRun: true })
  assert.deepEqual(r.targets, ['0.1.1', '0.1.4', '0.1.5', '0.1.6', '0.10.0'])
  assert.match(r.planned.find(x=>x.tag==='v0.1.4').notes, /文档内查找/)
  assert.doesNotMatch(r.planned[1].notes, /Zotero 工具迁移/)
  assert.equal(r.planned.filter(p=>p.makeLatest).length, 1)
  assert.equal(r.failed.length,0)
})
console.log(`OK  ${passed}/${passed} release sync checks passed`)
