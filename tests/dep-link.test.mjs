import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pluginDepLinkCheck } from '../lib/core.js'

/** 造 workspace/self-plugins/<name>/node_modules 骨架。 */
function makePlugin(root, name) {
  const dir = join(root, 'self-plugins', name)
  mkdirSync(join(dir, 'node_modules'), { recursive: true })
  return dir
}

/**
 * 造一条悬空链接：先建 junction 指向一个真实目录，再把那个目录删掉。
 * Windows 上 junction 不需要管理员权限（`ln -s` 会报 Operation not permitted），
 * 而 Node 的 'dir' 类型 symlink 需要开发者模式 —— junction 是唯一在 CI/本机都能建的形态。
 */
function makeDangling(linkPath, scratchTarget) {
  mkdirSync(scratchTarget, { recursive: true })
  symlinkSync(scratchTarget, linkPath, 'junction')
  rmSync(scratchTarget, { recursive: true, force: true })
}

test('悬空链接 → 必报（构建会失败）', () => {
  const root = mkdtempSync(join(tmpdir(), 'pf-deplink-'))
  try {
    const dir = makePlugin(root, 'plug-dangling')
    makeDangling(join(dir, 'node_modules', 'gone-pkg'), join(root, 'gone-target'))

    const issues = pluginDepLinkCheck({ workspace: root })
    assert.equal(issues.length, 1)
    assert.match(issues[0], /plug-dangling\/node_modules\/gone-pkg/)
    assert.match(issues[0], /目标不存在/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('scoped 包悬空（@types/node）→ 必报（2026-12-05 真实事故形状）', () => {
  const root = mkdtempSync(join(tmpdir(), 'pf-deplink-'))
  try {
    const dir = makePlugin(root, 'plug-scoped')
    const scopeDir = join(dir, 'node_modules', '@types')
    mkdirSync(scopeDir, { recursive: true })
    makeDangling(join(scopeDir, 'node'), join(root, 'gone-types'))

    const issues = pluginDepLinkCheck({ workspace: root })
    assert.equal(issues.length, 1)
    assert.match(issues[0], /@types\/node/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('完好链接 → 不报', () => {
  const root = mkdtempSync(join(tmpdir(), 'pf-deplink-'))
  try {
    const dir = makePlugin(root, 'plug-ok')
    const target = join(root, 'alive-target')
    mkdirSync(target, { recursive: true })
    // 目标必须是**真的 npm 包**（有 package.json）才算完好。空目录不是包，
    // 在 node_modules/<name> 位置指向空目录正是「残缺空壳」，见下一条测试。
    writeFileSync(join(target, 'package.json'), '{"name":"alive-pkg","version":"1.0.0"}')
    symlinkSync(target, join(dir, 'node_modules', 'alive-pkg'), 'junction')

    assert.deepEqual(pluginDepLinkCheck({ workspace: root }), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

/**
 * 2026-12-08 真实形状：宿主删包后留下 `lib/` + `node_modules/` 的空壳目录，
 * `existsSync` 照样 true ⇒ 原判据（只看目标在不在）放行，预检全绿而引用会失败。
 * 判据必须是「目标里有 package.json」，因为 `node_modules/<name>` 这个位置定义的就是一个包。
 */
test('目标目录存在但缺 package.json（残留空壳）→ 必报（2026-12-08 agent-team-profile 形状）', () => {
  const root = mkdtempSync(join(tmpdir(), 'pf-deplink-'))
  try {
    const dir = makePlugin(root, 'plug-husk')
    const target = join(root, 'husk-target')
    // 空壳：有子目录，就是没有 package.json
    mkdirSync(join(target, 'lib'), { recursive: true })
    symlinkSync(target, join(dir, 'node_modules', 'husk-pkg'), 'junction')

    const issues = pluginDepLinkCheck({ workspace: root })
    assert.equal(issues.length, 1)
    assert.match(issues[0], /plug-husk\/node_modules\/husk-pkg/)
    assert.match(issues[0], /缺 package\.json/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('普通目录 / 普通文件（不是链接）→ 不报', () => {
  const root = mkdtempSync(join(tmpdir(), 'pf-deplink-'))
  try {
    const dir = makePlugin(root, 'plug-plain')
    mkdirSync(join(dir, 'node_modules', 'plain-pkg'), { recursive: true })
    writeFileSync(join(dir, 'node_modules', 'plain-file'), 'x')

    assert.deepEqual(pluginDepLinkCheck({ workspace: root }), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('备份目录（非法 scope @x.BAK-y）里的悬空链接 → 不报（真实数据首跑的 17 条假阳性）', () => {
  const root = mkdtempSync(join(tmpdir(), 'pf-deplink-'))
  try {
    const dir = makePlugin(root, 'plug-bak')
    const bakScope = join(dir, 'node_modules', '@deepseek-ai.BAK-20260926-081113')
    mkdirSync(bakScope, { recursive: true })
    makeDangling(join(bakScope, 'cordis'), join(root, 'gone-cordis'))

    assert.deepEqual(pluginDepLinkCheck({ workspace: root }), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

/**
 * 2026-12-07 真实事故形状：WSL 侧 `pnpm install` 把 profile 里全部 `link:` 软链改写成
 * Linux 相对路径（`../E:/alice/self-plugins/xxx`），重启后表现为
 * `EACCES: permission denied, realpath`——读不出「有 82 个软链悬空」。
 * 彼时预检报的是「依赖链接 OK」，因为原实现只扫 self-plugins，把 profile 列为已知盲区。
 */
test('profile 依赖根悬空 → 必报（2026-12-07 事故形状，原实现的已知盲区）', () => {
  const root = mkdtempSync(join(tmpdir(), 'pf-deplink-'))
  try {
    // workspace 下没有任何 self-plugins 问题
    mkdirSync(join(root, 'self-plugins'), { recursive: true })
    // profile 根下有一条悬空链接
    const profileMods = join(root, 'dsh', 'profiles', 'web', 'node_modules')
    mkdirSync(profileMods, { recursive: true })
    makeDangling(join(profileMods, 'dsh-agent-memory'), join(root, 'gone-plugin'))

    const issues = pluginDepLinkCheck({ workspace: root, dshHome: join(root, 'dsh'), profile: 'web' })
    assert.equal(issues.length, 1)
    assert.match(issues[0], /web\/node_modules\/dsh-agent-memory/)
    assert.match(issues[0], /目标不存在/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('缺 dshHome/profile 时跳过 profile 扫描，不拼出 undefined 假路径', () => {
  const root = mkdtempSync(join(tmpdir(), 'pf-deplink-'))
  try {
    mkdirSync(join(root, 'self-plugins'), { recursive: true })
    assert.deepEqual(pluginDepLinkCheck({ workspace: root }), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

