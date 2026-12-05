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
    symlinkSync(target, join(dir, 'node_modules', 'alive-pkg'), 'junction')

    assert.deepEqual(pluginDepLinkCheck({ workspace: root }), [])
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

