/**
 * skillMirrorDrift 单测（WP3 · 2026-12-27）：技能真源/镜像漂移黄灯（仅 full）。
 *
 * 覆盖：
 *   - 真源与镜像一致 ⇒ ok、零告警；临时文件（*.bak* / *.new* / *.tmp* / *.draft* / *.orig* / *.rej）
 *     与顶层非技能文件/.git 跳过，不产生噪声
 *   - 名单向缺失（真源独有 / 镜像独有）、内容差异、镜像多出文件、真源间冲突 ⇒ warn 且带明细
 *   - 镜像不存在 / 真源根都不存在 ⇒ unknown（诚实不可判定，不抛错、不冒充健康）
 *   - 接线：quick 完全不出现 skillMirrorDrift（不拖慢 quick）；full 出现
 *   - 接线：漂移只进 warnedChecks（黄灯），checks.skillMirrorDrift.ok=true 且总 pass=true（不红）；
 *     一致时无警告；坏 patch 在 quick 里 fail-open 为「未检查（不可判定：…）」；缺镜像在 full 里同样 fail-open
 *
 * 全部写 os.tmpdir()；full 接线测试只探活本机 127.0.0.1 的临时 HTTP 桩（不 spawn 真 web、不出网）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { skillMirrorDriftCheck, runPreflightCore } from '../lib/core.js'
import { readTraceEntries } from '../lib/trace.js'

function writeFiles(root, map) {
  for (const [rel, content] of Object.entries(map)) {
    const p = join(root, rel)
    mkdirSync(dirname(p), { recursive: true })
    writeFileSync(p, content, 'utf8')
  }
}

function tempRoot(prefix) {
  return mkdtempSync(join(tmpdir(), prefix))
}

test('镜像一致：ok 零告警；临时文件两侧跳过；顶层文件与点目录忽略', () => {
  const root = tempRoot('pf-mirror-ok-')
  try {
    const source = join(root, 'source')
    const mirror = join(root, 'mirror')
    const tree = {
      'alpha/SKILL.md': '# alpha v1\n',
      'alpha/references/a.md': 'ref a\n',
      'beta/SKILL.md': '# beta\n',
      'beta/SKILL.zh-CN.md': '合法多语言版本\n',
      '.git/config': 'ignored hidden dir\n',
      'README.md': 'top-level file ignored\n',
    }
    writeFiles(source, tree)
    writeFiles(mirror, tree)
    // 顶层文件不同、源侧多一个点目录、两侧各有一堆临时文件——都不参与漂移判定
    writeFiles(source, { 'README.md': 'source readme\n', '.hidden/anything.md': 'x\n' })
    writeFiles(mirror, { 'README.md': 'mirror readme\n' })
    writeFiles(source, {
      'alpha/SKILL.md.bak-20261227': 'old\n',
      'alpha/SKILL.new2.md': 'draft\n',
      'beta/notes.tmp': 'tmp\n',
      'beta/notes.draft': 'draft\n',
      'beta/notes.orig': 'orig\n',
      'beta/notes.rej': 'rej\n',
      'beta/older.bak': 'bak\n',
    })
    writeFiles(mirror, { 'alpha/SKILL.md.bak': 'mirror bak\n' })

    const r = skillMirrorDriftCheck({
      workspace: root,
      dshHome: join(root, 'home'),
      profile: 'web',
      skillMirrorDrift: { sources: [source, join(root, 'does-not-exist')], mirror },
    })
    assert.equal(r.status, 'ok', r.detail)
    assert.deepEqual(r.onlyLive, [])
    assert.deepEqual(r.onlyMirror, [])
    assert.deepEqual(r.changed, [])
    assert.deepEqual(r.extra, [])
    assert.deepEqual(r.conflicts, [])
    assert.equal(r.sourceSkills, 2)
    assert.equal(r.mirrorSkills, 2)
    assert.equal(r.sourceFiles, 4)
    assert.equal(r.mirrorFiles, 4)
    assert.equal(r.skippedTemp, 8)
    assert.deepEqual(r.sources, [source])
    assert.match(r.detail, /一致/)
    assert.match(r.detail, /跳过临时文件 8/)
    assert.ok(!r.detail.includes('警告'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('镜像漂移：真源独有 / 镜像独有 / 内容差异 / 缺失文件 / 镜像多出文件全部报 warn 带明细', () => {
  const root = tempRoot('pf-mirror-bad-')
  try {
    const source = join(root, 'source')
    const mirror = join(root, 'mirror')
    writeFiles(source, {
      'alpha/SKILL.md': 'alpha new\n',             // 与镜像内容不同
      'alpha/references/new.md': 'only in source\n', // 镜像缺失
      'beta/SKILL.md': 'beta only source\n',       // 真源独有技能
    })
    writeFiles(mirror, {
      'alpha/SKILL.md': 'alpha old\n',
      'alpha/old-only.md': 'mirror extra file\n',  // 镜像多出文件
      'legacy/SKILL.md': 'legacy only mirror\n',   // 镜像独有技能
    })
    const r = skillMirrorDriftCheck({
      workspace: root, dshHome: join(root, 'home'), profile: 'web',
      skillMirrorDrift: { sources: [source], mirror },
    })
    assert.equal(r.status, 'warn')
    assert.equal(r.sourceSkills, 2)
    assert.equal(r.mirrorSkills, 2)
    assert.equal(r.sourceFiles, 3)
    assert.equal(r.mirrorFiles, 3)
    assert.deepEqual(r.onlyLive, ['beta'])
    assert.deepEqual(r.onlyMirror, ['legacy'])
    assert.deepEqual(r.changed, ['alpha/SKILL.md', 'alpha/references/new.md', 'beta/SKILL.md'])
    assert.deepEqual(r.extra, ['alpha/old-only.md', 'legacy/SKILL.md'])
    assert.deepEqual(r.conflicts, [])
    assert.match(r.detail, /发现 7 项/)
    assert.match(r.detail, /真源独有技能 1（beta）/)
    assert.match(r.detail, /镜像独有技能 1（legacy）/)
    assert.match(r.detail, /内容有差异\/缺失的文件 3（alpha\/SKILL\.md, alpha\/references\/new\.md, beta\/SKILL\.md）/)
    assert.match(r.detail, /镜像多出文件 2（alpha\/old-only\.md, legacy\/SKILL\.md）/)
    assert.match(r.detail, /真源 2 技能 \/ 3 文件 ↔ 镜像 2 技能 \/ 3 文件/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('真源间同名冲突：报 warn 且不选边（镜像即使匹配先读到的源也不算健康）', () => {
  const root = tempRoot('pf-mirror-conflict-')
  try {
    const s1 = join(root, 's1')
    const s2 = join(root, 's2')
    const mirror = join(root, 'mirror')
    writeFiles(s1, { 'alpha/SKILL.md': 'from s1\n' })
    writeFiles(s2, { 'alpha/SKILL.md': 'from s2\n' })
    writeFiles(mirror, { 'alpha/SKILL.md': 'from s1\n' })
    const r = skillMirrorDriftCheck({
      workspace: root, dshHome: join(root, 'home'), profile: 'web',
      skillMirrorDrift: { sources: [s1, s2], mirror },
    })
    assert.equal(r.status, 'warn')
    assert.equal(r.conflicts.length, 1)
    assert.match(r.conflicts[0], /alpha\/SKILL\.md/)
    assert.deepEqual(r.changed, [])
    assert.deepEqual(r.extra, [])
    assert.match(r.detail, /真源间同名冲突 1/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('不可判定不冒充健康：镜像不存在 / 镜像非目录 / 真源根全缺 ⇒ unknown，不抛错', () => {
  const root = tempRoot('pf-mirror-unknown-')
  try {
    const source = join(root, 'source')
    const mirror = join(root, 'mirror')
    writeFiles(source, { 'alpha/SKILL.md': 'a\n' })
    writeFiles(mirror, { 'alpha/SKILL.md': 'a\n' })

    const noMirror = skillMirrorDriftCheck({
      workspace: root, dshHome: join(root, 'home'), profile: 'web',
      skillMirrorDrift: { sources: [source], mirror: join(root, 'nope') },
    })
    assert.equal(noMirror.status, 'unknown')
    assert.match(noMirror.detail, /镜像目录不存在/)
    assert.ok(!noMirror.detail.includes('（警告：'))

    const notDir = join(root, 'afile')
    writeFileSync(notDir, 'x', 'utf8')
    const fileMirror = skillMirrorDriftCheck({
      workspace: root, dshHome: join(root, 'home'), profile: 'web',
      skillMirrorDrift: { sources: [source], mirror: notDir },
    })
    assert.equal(fileMirror.status, 'unknown')
    assert.match(fileMirror.detail, /不是目录/)

    const noSource = skillMirrorDriftCheck({
      workspace: root, dshHome: join(root, 'home'), profile: 'web',
      skillMirrorDrift: { sources: [join(root, 'src-a'), join(root, 'src-b')], mirror },
    })
    assert.equal(noSource.status, 'unknown')
    assert.match(noSource.detail, /技能真源根均不存在/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ── 接线测试（runPreflightCore quick/full）─────────────────────────────────────

const CLEAN_PATCH = [
  '- insert:',
  '    - id: preset-alice-v4',
  '      config:',
  '        plugins:',
  '          - id: toolface',
  '            name: dsh-agent-toolface',
  '            config:',
  '              domains:',
  "                everything: [ '*' ]",
  "                memory-admin: [ 'memory_*', 'forget' ]",
  "                alice-self: [ 'memory_audit', 'memory_merge' ]",
  '',
].join('\n')

const DIRTY_PATCH = [
  '- insert:',
  '    - id: preset-alice-v4',
  '      config:',
  '        plugins:',
  '          - id: toolface',
  '            name: dsh-agent-toolface',
  '            config:',
  '              domains:',
  "                evolution: [ 'evolution_*', 'rewrite_*' ]",
  "                alice-evolution: [ 'evolution_*', 'rewrite_*' ]",
  "                quant-research: [ 'wq_*', 'quant_*' ]",
  "                everything: [ '*' ]",
  '',
].join('\n')

const MALFORMED_PATCH = [
  '- insert:',
  '    - id: preset-alice-v4',
  '      config:',
  '        plugins:',
  '          - id: toolface',
  '            name: dsh-agent-toolface',
  '            config:',
  '              domains:',
  "                broken: [ 'a_*'",
  '',
].join('\n')

function scaffold(prefix, opts = {}) {
  const root = tempRoot(prefix)
  const workspace = join(root, 'ws')
  const dshHome = join(root, 'home')
  mkdirSync(join(workspace, 'self-plugins', 'demo', 'lib'), { recursive: true })
  writeFileSync(join(workspace, 'self-plugins', 'demo', 'package.json'), JSON.stringify({ name: 'demo' }), 'utf8')
  writeFileSync(join(workspace, 'self-plugins', 'demo', 'lib', 'index.js'), '// demo\n', 'utf8')
  const profileDir = join(dshHome, 'profiles', 'web')
  mkdirSync(profileDir, { recursive: true })
  writeFileSync(join(profileDir, 'package.json'), JSON.stringify({ name: 'web' }), 'utf8')
  const patchPath = join(profileDir, 'cordis.patch.yml')
  writeFileSync(patchPath, opts.patch ?? CLEAN_PATCH, 'utf8')
  const source = join(root, 'source-skills')
  const mirror = join(root, 'mirror-skills')
  writeFiles(source, opts.sourceFiles ?? { 'alpha/SKILL.md': '# alpha\n', 'beta/SKILL.md': '# beta\n' })
  if (opts.createMirror !== false) {
    writeFiles(mirror, opts.mirrorFiles ?? { 'alpha/SKILL.md': '# alpha\n', 'beta/SKILL.md': '# beta\n' })
  }
  return { root, workspace, dshHome, patchPath, source, mirror }
}

function cfgOf(s, extra = {}) {
  return {
    workspace: s.workspace,
    dshHome: s.dshHome,
    profile: 'web',
    bin: 'dummy-bin.js',
    targetPort: 59999,
    preflightReadyMs: 500,
    preflightGraceMs: 100,
    probeExistingFirst: true,
    toolDomainHealth: { patchPath: s.patchPath, skillRoots: [] },
    skillMirrorDrift: { sources: [s.source], mirror: s.mirror },
    ...extra,
  }
}

async function withTraceHome(dshHome, fn) {
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = dshHome
  try {
    return await fn()
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
  }
}

/** 本机临时 HTTP 200 桩：full 模式的 trialRun 在 probeExistingFirst=true 时短路，不 spawn 真 web。 */
async function withShortcutServer(fn) {
  const server = createServer((req, res) => {
    res.statusCode = 200
    res.end('ok')
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const addr = server.address()
  const port = typeof addr === 'object' && addr !== null ? addr.port : 0
  try {
    return await fn(port)
  } finally {
    await new Promise((resolve) => server.close(() => resolve()))
  }
}

test('接线 quick：跑 toolDomainHealth（黄灯进 warnedChecks），完全不出现 skillMirrorDrift', async () => {
  const s = scaffold('pf-health-quick-', {
    patch: DIRTY_PATCH,
    // 镜像故意有漂移；若 quick 误跑镜像检查就会多出警告
    sourceFiles: { 'alpha/SKILL.md': '# alpha changed\n', 'only-src/SKILL.md': 'x\n' },
    mirrorFiles: { 'alpha/SKILL.md': '# alpha old\n' },
  })
  try {
    await withTraceHome(s.dshHome, async () => {
      const r = await runPreflightCore(cfgOf(s), 'quick')
      assert.equal(r.pass, true, '黄灯不得把总 pass 拉红')
      assert.equal('skillMirrorDrift' in r.checks, false, 'quick 不得出现 skillMirrorDrift 键（未执行）')
      assert.equal('trialRun' in r.checks, false)
      assert.equal(r.checks.toolDomainHealth.ok, true)
      assert.match(r.checks.toolDomainHealth.detail, /（警告：等价重复域 1 组/)
      assert.match(r.checks.toolDomainHealth.detail, /已知悬空模式 2 处：wq_\*@quant-research/)
      const lines = readTraceEntries(join(s.dshHome, 'preflight-trace.jsonl'))
      const verdict = lines.at(-1)
      assert.equal(verdict.phase, 'verdict')
      assert.equal(verdict.verdict, 'PASS')
      assert.deepEqual(verdict.warnedChecks, ['toolDomainHealth'])
      assert.equal(verdict.failedChecks, undefined)
    })
  } finally {
    rmSync(s.root, { recursive: true, force: true })
  }
})

test('接线 quick：坏 patch 解析失败 fail-open 为「未检查（不可判定：…）」，不崩不假告警', async () => {
  const s = scaffold('pf-health-quick-bad-', { patch: MALFORMED_PATCH })
  try {
    await withTraceHome(s.dshHome, async () => {
      const r = await runPreflightCore(cfgOf(s), 'quick')
      assert.equal(r.pass, true)
      assert.equal(r.checks.toolDomainHealth.ok, true)
      assert.match(r.checks.toolDomainHealth.detail, /未检查（不可判定：/)
      assert.match(r.checks.toolDomainHealth.detail, /解析失败/)
      assert.ok(!r.checks.toolDomainHealth.detail.includes('（警告：'))
      const verdict = readTraceEntries(join(s.dshHome, 'preflight-trace.jsonl')).at(-1)
      assert.equal(verdict.warnedChecks, undefined)
    })
  } finally {
    rmSync(s.root, { recursive: true, force: true })
  }
})

test('接线 full：镜像漂移只进 warnedChecks —— skillMirrorDrift.ok=true、总 pass=true 不红', async () => {
  const s = scaffold('pf-health-full-warn-', {
    patch: CLEAN_PATCH,
    sourceFiles: {
      'alpha/SKILL.md': '# alpha new\n',       // 内容差异
      'alpha/new.md': 'new\n',                  // 缺失
      'beta/SKILL.md': '# beta\n',              // 真源独有技能
    },
    mirrorFiles: {
      'alpha/SKILL.md': '# alpha old\n',
      'legacy/SKILL.md': 'old\n',               // 镜像独有技能
    },
  })
  try {
    await withShortcutServer(async (port) => {
      await withTraceHome(s.dshHome, async () => {
        const r = await runPreflightCore(cfgOf(s, { targetPort: port }), 'full')
        assert.equal(r.pass, true, `黄灯不得拉红总预检：${JSON.stringify(r.checks)}`)
        assert.equal('skillMirrorDrift' in r.checks, true, 'full 必须执行并出现 skillMirrorDrift')
        assert.equal(r.checks.skillMirrorDrift.ok, true)
        assert.match(r.checks.skillMirrorDrift.detail, /^技能镜像检查 OK（警告：发现 \d+ 项：/)
        assert.match(r.checks.skillMirrorDrift.detail, /真源独有技能 1（beta）/)
        assert.match(r.checks.skillMirrorDrift.detail, /镜像独有技能 1（legacy）/)
        assert.equal(r.checks.toolDomainHealth.ok, true)
        assert.ok(!r.checks.toolDomainHealth.detail.includes('（警告：'))
        assert.equal(Object.values(r.checks).every((c) => c.ok), true, '没有任何红项')
        const verdict = readTraceEntries(join(s.dshHome, 'preflight-trace.jsonl')).at(-1)
        assert.equal(verdict.phase, 'verdict')
        assert.equal(verdict.verdict, 'PASS')
        assert.deepEqual(verdict.warnedChecks, ['skillMirrorDrift'])
        assert.equal(verdict.failedChecks, undefined)
      })
    })
  } finally {
    rmSync(s.root, { recursive: true, force: true })
  }
})

test('接线 full：镜像一致 ⇒ skillMirrorDrift 出现且无警告，warnedChecks 不出现', async () => {
  const s = scaffold('pf-health-full-ok-', { patch: CLEAN_PATCH })
  try {
    await withShortcutServer(async (port) => {
      await withTraceHome(s.dshHome, async () => {
        const r = await runPreflightCore(cfgOf(s, { targetPort: port }), 'full')
        assert.equal(r.pass, true)
        assert.equal(r.checks.skillMirrorDrift.ok, true)
        assert.match(r.checks.skillMirrorDrift.detail, /一致/)
        assert.ok(!r.checks.skillMirrorDrift.detail.includes('（警告：'))
        assert.equal(r.checks.toolDomainHealth.ok, true)
        assert.ok(!r.checks.toolDomainHealth.detail.includes('（警告：'))
        const verdict = readTraceEntries(join(s.dshHome, 'preflight-trace.jsonl')).at(-1)
        assert.equal(verdict.verdict, 'PASS')
        assert.equal(verdict.warnedChecks, undefined)
        assert.equal(verdict.failedChecks, undefined)
      })
    })
  } finally {
    rmSync(s.root, { recursive: true, force: true })
  }
})

test('接线 full：镜像目录不存在 ⇒ skillMirrorDrift 出现但标「未检查（不可判定：…）」，不红不假告警', async () => {
  const s = scaffold('pf-health-full-nomirror-', { patch: CLEAN_PATCH, createMirror: false })
  try {
    await withShortcutServer(async (port) => {
      await withTraceHome(s.dshHome, async () => {
        const r = await runPreflightCore(cfgOf(s, { targetPort: port }), 'full')
        assert.equal(r.pass, true)
        assert.equal('skillMirrorDrift' in r.checks, true)
        assert.equal(r.checks.skillMirrorDrift.ok, true)
        assert.match(r.checks.skillMirrorDrift.detail, /未检查（不可判定：/)
        assert.match(r.checks.skillMirrorDrift.detail, /镜像目录不存在/)
        assert.ok(!r.checks.skillMirrorDrift.detail.includes('（警告：'))
        const verdict = readTraceEntries(join(s.dshHome, 'preflight-trace.jsonl')).at(-1)
        assert.equal(verdict.warnedChecks, undefined)
        assert.equal(verdict.failedChecks, undefined)
      })
    })
  } finally {
    rmSync(s.root, { recursive: true, force: true })
  }
})
