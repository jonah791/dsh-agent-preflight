/**
 * warnedChecks：WARN 级读数必须进轨迹（2026-12-10 · lh-750be576 观察期空转驱动）。
 *
 * 事故形状：`depLinks` / `pluginBackup` / `peerDeps` 三项**永远 pass()**（按设计不阻断重启），
 * 有警告时只在 `detail` 里写「（警告：…）」。而轨迹只留 `failedChecks` ⇒
 * 「观察 N 次重启里有没有这类警告」**无法回溯**。实测：trace 6724 行无一含 depLink，
 * 5 天观察期一行留痕都没有，只能靠人当场看输出——那一刻没看就等于没发生。
 *
 * 这里验三件，缺一件这个改动就是无分辨力的：
 *   ① 判据本身（命中 / 不命中 / 半角 / 否定 / 失败项不混入）
 *   ② 序列化往返（真的落得下去、读得回来）
 *   ③ 向后兼容（旧行没有这个字段时是 undefined，不是空数组）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { collectWarnedChecks } from '../lib/core.js'
import { parseTraceEntries, serializeTraceEntry } from '../lib/trace.js'

/** 一行最小的 verdict 记录（序列化要求前七个字段齐）。 */
const baseEntry = (extra) => ({
  atMs: 1_700_000_000_000,
  phase: 'verdict',
  mode: 'full',
  build: 'b@1',
  pid: 1,
  builds: [],
  durationMs: 5,
  ...extra,
})

test('collectWarnedChecks：ok=true 且 detail 含「（警告：」才命中', () => {
  assert.deepEqual(
    collectWarnedChecks({
      depLinks: { ok: true, detail: '依赖链接 OK（警告：plug-x/node_modules/gone 悬空）' },
      pluginBackup: { ok: true, detail: '插件备份 OK' },
      peerDeps: { ok: true, detail: '依赖完整性 OK（警告：peer 范围不符）' },
    }),
    ['depLinks', 'peerDeps'],
  )
})

test('collectWarnedChecks：失败项不进 warnedChecks（两个清单不重叠，否则读的人会把 warn 当 fail）', () => {
  assert.deepEqual(
    collectWarnedChecks({
      trialRun: { ok: false, detail: '组合无法加载（警告：这一行只是长得像）' },
      env: { ok: true, detail: '环境变量 OK' },
    }),
    [],
  )
})

test('collectWarnedChecks：半角括号 / 否定形态 / 缺冒号都不误命中', () => {
  assert.deepEqual(
    collectWarnedChecks({
      halfwidth: { ok: true, detail: '依赖链接 OK (警告: 半角括号)' },
      negated: { ok: true, detail: '依赖链接 OK（无警告：真的没有）' },
      nocolon: { ok: true, detail: '依赖链接 OK（警告）' },
    }),
    [],
  )
})

test('serializeTraceEntry：warnedChecks 紧跟在 verdict 之后（无 failedChecks 时）', () => {
  const keys = Object.keys(JSON.parse(serializeTraceEntry(baseEntry({
    verdict: 'PASS', warnedChecks: ['depLinks'],
  }))))
  assert.equal(keys.includes('warnedChecks'), true)
  assert.equal(keys.indexOf('warnedChecks'), keys.indexOf('verdict') + 1)
})

test('往返：warnedChecks 落得下去也读得回来', () => {
  const text = serializeTraceEntry(baseEntry({ verdict: 'PASS', warnedChecks: ['depLinks', 'pluginBackup'] }))
  const back = parseTraceEntries(text)
  assert.equal(back.length, 1)
  assert.deepEqual(back[0].warnedChecks, ['depLinks', 'pluginBackup'])
})

test('向后兼容：旧行（无 warnedChecks）解析后是 undefined，不是空数组', () => {
  const [entry] = parseTraceEntries(serializeTraceEntry(baseEntry({ verdict: 'PASS' })))
  assert.equal(entry.warnedChecks, undefined)
  // 空数组会被误读成「查过、确认没有警告」，undefined 才是「这条记录没这个字段」
  assert.notDeepEqual(entry.warnedChecks, [])
})
