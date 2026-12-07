import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pluginBackupCheck } from '../lib/core.js'

/**
 * 造一个插件目录：`self-plugins/<name>/package.json`。
 * 只有带 package.json 的目录才算「器官」——空的 docs/ 这类不该被报。
 */
function makePlugin(root, name) {
  const dir = join(root, 'self-plugins', name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), '{"name":"' + name + '"}')
  return dir
}

/** 造一个「有 .git 且有 remote」的仓（只需 config 文件，本检查不跑 git 命令）。 */
function makeRepoWithRemote(dir) {
  const gitDir = join(dir, '.git')
  mkdirSync(gitDir, { recursive: true })
  writeFileSync(join(gitDir, 'config'), '[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = git@example.com:x/y.git\n')
}

/** 造一个「有 .git 但无 remote」的仓。 */
function makeRepoNoRemote(dir) {
  const gitDir = join(dir, '.git')
  mkdirSync(gitDir, { recursive: true })
  writeFileSync(join(gitDir, 'config'), '[core]\n\trepositoryformatversion = 0\n')
}

/** 造一个父仓：`.git/index` 里含给定路径的字节（git index 是二进制，路径按 NUL 分隔）。 */
function makeParentRepo(root, trackedPaths) {
  const gitDir = join(root, '.git')
  mkdirSync(gitDir, { recursive: true })
  const body = trackedPaths.map(p => `\0${p}\0`).join('')
  writeFileSync(join(gitDir, 'index'), Buffer.from(body, 'utf8'))
}

test('有 .git 且有 remote → 不报（唯一健康档）', () => {
  const root = mkdtempSync(join(tmpdir(), 'pf-backup-'))
  try {
    const dir = makePlugin(root, 'plug-backed')
    makeRepoWithRemote(dir)
    assert.deepEqual(pluginBackupCheck({ workspace: root }), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('有 .git 但无 remote → 报「无异地」（黄档）', () => {
  const root = mkdtempSync(join(tmpdir(), 'pf-backup-'))
  try {
    const dir = makePlugin(root, 'plug-local-only')
    makeRepoNoRemote(dir)
    const issues = pluginBackupCheck({ workspace: root })
    assert.equal(issues.length, 1)
    assert.match(issues[0], /plug-local-only/)
    assert.match(issues[0], /无 remote/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('无 .git 但父仓已跟踪 → 报「有本地记录，无异地」（黄档）', () => {
  const root = mkdtempSync(join(tmpdir(), 'pf-backup-'))
  try {
    makeParentRepo(root, ['self-plugins/plug-in-parent/src/index.ts'])
    makePlugin(root, 'plug-in-parent')
    const issues = pluginBackupCheck({ workspace: root })
    assert.equal(issues.length, 1)
    assert.match(issues[0], /plug-in-parent/)
    assert.match(issues[0], /父仓已跟踪/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('无 .git 且父仓未跟踪 → 报「零备份」（红档，2026-10-09 未修的那一类）', () => {
  const root = mkdtempSync(join(tmpdir(), 'pf-backup-'))
  try {
    makeParentRepo(root, ['self-plugins/some-other-thing/x.ts'])
    makePlugin(root, 'plug-naked')
    const issues = pluginBackupCheck({ workspace: root })
    assert.equal(issues.length, 1)
    assert.match(issues[0], /plug-naked/)
    assert.match(issues[0], /零备份/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('没有 package.json 的目录不算插件 → 不报（空 docs/ 的真实形状）', () => {
  const root = mkdtempSync(join(tmpdir(), 'pf-backup-'))
  try {
    mkdirSync(join(root, 'self-plugins', 'docs'), { recursive: true })
    assert.deepEqual(pluginBackupCheck({ workspace: root }), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('父仓 .git 存在但没有 index → 判不了就不猜（undefined 档，不误报成未跟踪）', () => {
  const root = mkdtempSync(join(tmpdir(), 'pf-backup-'))
  try {
    mkdirSync(join(root, '.git'), { recursive: true }) // 无 index
    makePlugin(root, 'plug-unknown')
    assert.deepEqual(pluginBackupCheck({ workspace: root }), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
