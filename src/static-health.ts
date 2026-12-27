/**
 * dsh-agent-preflight 静态健康检查（WP3 · 2026-12-27）：两项高信噪比黄灯。
 *
 * 两项都只做**纯本地只读**检查，结果由 `core.ts` 以 `pass()` 写入 checks（detail 带
 * 「（警告：…」），沿用 `collectWarnedChecks` 的 WARN 级约定——不改变总 `ok:true` 语义，
 * 不提升失败阈值：
 *   1. `toolDomainHealth`（quick + full）：工具域配置的等价重复域与已知悬空模式。
 *   2. `skillMirrorDrift`（仅 full）：技能真源与 repos/alice-self-assets/skills 镜像漂移。
 *
 * 诚实边界：
 *   - 工具域检查是**静态**的：duplicate 判据是「域名规范化同名 / patterns 完全等价 / 审计
 *     已证实的 6 组旧名=规范名」；悬空判据是**明确的静态已知清单**（依据 2026-12-27
 *     `_audit/toolface-skill-lifecycle/` 的实测：domains-30.json 逐模式命中 +
 *     tool-list-tools-raw.json 的 114 项可直调工具）。它不枚举运行时注册的全部工具，
 *     不把 MCP 动态模式、未登记的新通配或重复 resident/域重叠当告警。
 *   - 配置来源取「profile patch 的 preset-alice-v4.config.plugins 中 toolface 行的
 *     config.domains」+「技能根 tools.yml」；合并顺序逐字对齐 dsh-agent-toolface：
 *     tools.yml 覆盖同名 config 域，技能根先 user 后 DSH_HOME/skills、同名先到先得。
 *     局部 YAML 解析只覆盖当前 patch 形态用到的子集（块映射、块/流序列、引号标量、
 *     注释、BOM、多行流序列）；读不到/解析不了时返回 `unknown`（不可判定），不制造假告警。
 *   - 技能镜像检查逐字对齐 `repos/alice-self-assets/scripts/sync-skills.ps1` 的
 *     `-Check` 语义：真源 user/project/DSH_HOME/skills（存在才纳入）、镜像
 *     `<workspace>/repos/alice-self-assets/skills`，逐文件 SHA-256，临时文件两侧跳过，
 *     真源之间同名不同内容报冲突；镜像或真源目录不存在/读不了时返回 `unknown`。
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 两项静态检查需要的最小配置面（`PreflightCoreConfig` 结构兼容）。 */
export interface HealthConfigInput {
  dshHome: string
  profile: string
  workspace: string
  toolDomainHealth?: ToolDomainHealthOptions
  skillMirrorDrift?: SkillMirrorDriftOptions
}

export interface ToolDomainHealthOptions {
  /** 覆盖 profile patch 路径（缺省 `<dshHome>/profiles/<profile>/cordis.patch.yml`，再退 `<workspace>/.dsh/...`）。 */
  patchPath?: string
  /** 覆盖技能根（含 tools.yml）；缺省 `[<home>/.agents/skills, <dshHome>/skills]`，与 toolface 载入顺序一致。 */
  skillRoots?: readonly string[]
}

export interface SkillMirrorDriftOptions {
  /** 覆盖技能真源根（存在者才扫描）；缺省 user / project / DSH_HOME 三个位置。 */
  sources?: readonly string[]
  /** 覆盖镜像目录；缺省 `<workspace>/repos/alice-self-assets/skills`。 */
  mirror?: string
}

export type ToolDomainFindingKind = 'duplicate-domains' | 'dangling-pattern'

export interface ToolDomainFinding {
  kind: ToolDomainFindingKind
  /** duplicate：两个等价域；dangling：命中域（单元素）。 */
  domains: string[]
  /** duplicate：共同模式；dangling：命中的悬空模式（单元素）。 */
  patterns: string[]
  reason: string
}

export interface ToolDomainHealthResult {
  status: 'ok' | 'warn' | 'unknown'
  detail: string
  findings: ToolDomainFinding[]
  checkedDomains: number
  mergedDomains?: Record<string, string[]>
}

export interface SkillMirrorDriftResult {
  status: 'ok' | 'warn' | 'unknown'
  detail: string
  sourceSkills: number
  sourceFiles: number
  mirrorSkills: number
  mirrorFiles: number
  onlyLive: string[]
  onlyMirror: string[]
  changed: string[]
  extra: string[]
  conflicts: string[]
  skippedTemp: number
  mirror: string
  sources: string[]
}

function errorMessage(e: unknown): string {
  return String((e as Error)?.message ?? e).replace(/\s+/gu, ' ').slice(0, 240)
}

// ─────────────────────────────────────────────────────────────────────────────
// 局部 YAML 子集解析（只服务 profile patch 的 toolface.domains 与工具 tools.yml）
// ─────────────────────────────────────────────────────────────────────────────

interface YLine {
  no: number
  indent: number
  /** 已剥注释并 trim 的内容（空行/纯注释行不进入列表）。 */
  text: string
}

/** 剥 YAML 行内注释：只在引号外、且 `#` 前是空白（或行首）时截断。 */
function stripYamlComment(line: string): string {
  let single = false
  let double = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!
    if (single) {
      if (ch === "'") {
        if (line[i + 1] === "'") i++
        else single = false
      }
      continue
    }
    if (double) {
      if (ch === '\\') { i++; continue }
      if (ch === '"') double = false
      continue
    }
    if (ch === "'") { single = true; continue }
    if (ch === '"') { double = true; continue }
    if (ch === '#' && (i === 0 || /\s/u.test(line[i - 1] ?? ''))) return line.slice(0, i)
  }
  return line
}

function toYamlLines(text: string): YLine[] {
  const clean = text.replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n')
  const rows = clean.split('\n')
  const out: YLine[] = []
  for (let i = 0; i < rows.length; i++) {
    const raw = rows[i] ?? ''
    const stripped = stripYamlComment(raw).trimEnd()
    const trimmed = stripped.trim()
    if (trimmed === '') continue
    const indent = stripped.length - stripped.trimStart().length
    out.push({ no: i + 1, indent, text: trimmed })
  }
  return out
}

/** 解析 YAML 标量（单引号/双引号/plain）。失败返回 undefined。 */
function parseYamlScalar(raw: string): string | undefined {
  const s = raw.trim()
  if (s === '') return undefined
  if (s.startsWith("'")) {
    if (s.length < 2 || !s.endsWith("'")) return undefined
    return s.slice(1, -1).replace(/''/gu, "'")
  }
  if (s.startsWith('"')) {
    if (s.length < 2 || !s.endsWith('"')) return undefined
    try {
      const v: unknown = JSON.parse(s)
      return typeof v === 'string' ? v : undefined
    } catch {
      return s.slice(1, -1).replace(/\\"/gu, '"')
    }
  }
  return s
}

/** 找第一个「引号外、花括号/方括号深度 0」的 `key:` 分隔冒号。 */
function splitKeyValue(text: string): { keyRaw: string; rest: string } | null {
  let single = false
  let double = false
  let depth = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (single) {
      if (ch === "'") {
        if (text[i + 1] === "'") i++
        else single = false
      }
      continue
    }
    if (double) {
      if (ch === '\\') { i++; continue }
      if (ch === '"') double = false
      continue
    }
    if (ch === "'") { single = true; continue }
    if (ch === '"') { double = true; continue }
    if (ch === '[' || ch === '{') { depth++; continue }
    if (ch === ']' || ch === '}') { depth--; continue }
    if (ch === ':' && depth === 0) {
      const next = text[i + 1]
      if (next === undefined || /\s/u.test(next)) {
        return { keyRaw: text.slice(0, i), rest: text.slice(i + 1) }
      }
    }
  }
  return null
}

/** 块末尾（exclusive）：下一条缩进 <= 给定缩进的非注释行。 */
function blockEnd(lines: readonly YLine[], startIdx: number, indent: number): number {
  let i = startIdx + 1
  while (i < lines.length) {
    const l = lines[i]!
    if (l.indent <= indent) break
    i++
  }
  return i
}

interface ChildKeyHit {
  found: boolean
  ambiguous?: boolean
  index?: number
  indent?: number
  rest?: string
}

/** 在 [start,end) 内找指定 key 的「直接子项」：最小缩进层里唯一命中。 */
function findDirectChild(lines: readonly YLine[], start: number, end: number, keyName: string, parentIndent: number): ChildKeyHit {
  let bestIndent = Number.POSITIVE_INFINITY
  const hits: Array<{ index: number; rest: string }> = []
  for (let i = start; i < end; i++) {
    const l = lines[i]!
    if (l.indent <= parentIndent) continue
    if (l.indent > bestIndent) continue
    if (l.text.startsWith('- ')) continue
    const kv = splitKeyValue(l.text)
    if (kv === null) continue
    if (parseYamlScalar(kv.keyRaw) !== keyName) continue
    if (l.indent < bestIndent) {
      bestIndent = l.indent
      hits.length = 0
    }
    hits.push({ index: i, rest: kv.rest.trim() })
  }
  if (hits.length === 0) return { found: false }
  if (hits.length > 1) return { found: true, ambiguous: true, indent: bestIndent }
  return { found: true, ambiguous: false, index: hits[0]!.index, indent: bestIndent, rest: hits[0]!.rest }
}

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string }

/** 检查 flow 序列（`[...]`）是否闭合（忽略引号内的括号）。 */
function flowClosed(buf: string): boolean {
  let single = false
  let double = false
  let depth = 0
  let seen = false
  for (let i = 0; i < buf.length; i++) {
    const ch = buf[i]!
    if (single) {
      if (ch === "'") {
        if (buf[i + 1] === "'") i++
        else single = false
      }
      continue
    }
    if (double) {
      if (ch === '\\') { i++; continue }
      if (ch === '"') double = false
      continue
    }
    if (ch === "'") { single = true; continue }
    if (ch === '"') { double = true; continue }
    if (ch === '[') { depth++; seen = true; continue }
    if (ch === ']') {
      depth--
      if (depth <= 0) return seen && depth === 0
    }
  }
  return false
}

function splitFlowItems(inner: string): Parsed<string[]> {
  const parts: string[] = []
  let cur = ''
  let single = false
  let double = false
  let depth = 0
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!
    if (single) {
      cur += ch
      if (ch === "'") {
        if (inner[i + 1] === "'") { cur += "'"; i++ }
        else single = false
      }
      continue
    }
    if (double) {
      cur += ch
      if (ch === '\\') { if (inner[i + 1] !== undefined) { cur += inner[i + 1]; i++ } }
      else if (ch === '"') double = false
      continue
    }
    if (ch === "'") { single = true; cur += ch; continue }
    if (ch === '"') { double = true; cur += ch; continue }
    if (ch === '[' || ch === '{') { depth++; cur += ch; continue }
    if (ch === ']' || ch === '}') { depth--; cur += ch; continue }
    if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; continue }
    cur += ch
  }
  if (single || double || depth !== 0) return { ok: false, error: 'flow 序列括号/引号不配对' }
  parts.push(cur)
  return { ok: true, value: parts }
}

function parseFlowSequence(text: string): Parsed<string[]> {
  const s = text.trim()
  if (!s.startsWith('[') || !s.endsWith(']')) return { ok: false, error: '不是完整的 flow 序列（应以 [ 开始、] 结束）' }
  const inner = s.slice(1, -1).trim()
  if (inner === '') return { ok: true, value: [] }
  const split = splitFlowItems(inner)
  if (!split.ok) return split
  const out: string[] = []
  for (let i = 0; i < split.value.length; i++) {
    const part = split.value[i]!.trim()
    if (part === '') {
      // 允许尾随逗号；其余空项视为格式异常
      if (i === split.value.length - 1) continue
      return { ok: false, error: 'flow 序列含空元素' }
    }
    if (part.startsWith('[') || part.startsWith('{')) return { ok: false, error: 'flow 序列不支持嵌套集合' }
    const scalar = parseYamlScalar(part)
    if (scalar === undefined) return { ok: false, error: `flow 序列元素无法解析: ${part.slice(0, 40)}` }
    out.push(scalar)
  }
  return { ok: true, value: out }
}

function collectFlow(
  lines: readonly YLine[],
  startIdx: number,
  firstText: string,
  end: number,
): Parsed<{ text: string; next: number }> {
  let buf = firstText.trim()
  let j = startIdx
  while (!flowClosed(buf)) {
    j++
    if (j >= end) return { ok: false, error: 'flow 序列未闭合（缺 ]）' }
    if (j - startIdx > 500) return { ok: false, error: 'flow 序列过长（>500 行）' }
    buf += ' ' + lines[j]!.text
  }
  return { ok: true, value: { text: buf, next: j + 1 } }
}

function parseDomainsBlock(lines: readonly YLine[], start: number, end: number): Parsed<Record<string, string[]>> {
  if (start >= end) return { ok: true, value: {} }
  let keyIndent = Number.POSITIVE_INFINITY
  for (let i = start; i < end; i++) keyIndent = Math.min(keyIndent, lines[i]!.indent)
  if (!Number.isFinite(keyIndent)) return { ok: true, value: {} }
  const out: Record<string, string[]> = {}
  let i = start
  while (i < end) {
    const l = lines[i]!
    if (l.indent !== keyIndent) return { ok: false, error: `第 ${l.no} 行缩进异常（domain 映射键应在缩进 ${keyIndent}）` }
    if (l.text.startsWith('- ')) return { ok: false, error: `第 ${l.no} 行：domain 映射处出现孤立列表项` }
    const kv = splitKeyValue(l.text)
    if (kv === null) return { ok: false, error: `第 ${l.no} 行：不是「域名: 模式数组」` }
    const key = parseYamlScalar(kv.keyRaw)
    if (key === undefined || key === '') return { ok: false, error: `第 ${l.no} 行：域名 key 不合法` }
    if (Object.prototype.hasOwnProperty.call(out, key)) return { ok: false, error: `第 ${l.no} 行：域名 key 重复（${key}）` }
    const rest = kv.rest.trim()
    let patterns: string[] = []
    let next = i + 1
    if (rest !== '') {
      if (rest === '[]') {
        patterns = []
      } else if (rest.startsWith('[')) {
        const flow = collectFlow(lines, i, rest, end)
        if (!flow.ok) return { ok: false, error: `第 ${l.no} 行（${key}）：${flow.error}` }
        const parsed = parseFlowSequence(flow.value.text)
        if (!parsed.ok) return { ok: false, error: `第 ${l.no} 行（${key}）：${parsed.error}` }
        patterns = parsed.value
        next = flow.value.next
      } else {
        return { ok: false, error: `第 ${l.no} 行（${key}）：不支持的 domains 值（需字符串数组）` }
      }
    } else if (next < end) {
      const n = lines[next]!
      if (n.indent === keyIndent && n.text.startsWith('- ')) {
        // YAML 允许块序列与键同缩进
        const itemIndent = n.indent
        while (next < end) {
          const it = lines[next]!
          if (it.indent !== itemIndent || !it.text.startsWith('- ')) break
          const rawScalar = it.text.slice(1).trim()
          if (rawScalar.startsWith('[') || rawScalar.startsWith('{')) {
            return { ok: false, error: `第 ${it.no} 行（${key}）：tools 列表项不支持嵌套集合` }
          }
          const scalar = parseYamlScalar(rawScalar)
          if (scalar === undefined || scalar === '') return { ok: false, error: `第 ${it.no} 行（${key}）：空/非法模式` }
          patterns.push(scalar)
          next++
        }
      } else if (n.indent > keyIndent) {
        if (n.text.startsWith('[')) {
          const flow = collectFlow(lines, next, n.text, end)
          if (!flow.ok) return { ok: false, error: `第 ${n.no} 行（${key}）：${flow.error}` }
          const parsed = parseFlowSequence(flow.value.text)
          if (!parsed.ok) return { ok: false, error: `第 ${n.no} 行（${key}）：${parsed.error}` }
          patterns = parsed.value
          next = flow.value.next
        } else if (n.text.startsWith('- ')) {
          const itemIndent = n.indent
          while (next < end) {
            const it = lines[next]!
            if (it.indent !== itemIndent || !it.text.startsWith('- ')) break
            const rawScalar = it.text.slice(1).trim()
            if (rawScalar.startsWith('[') || rawScalar.startsWith('{')) {
              return { ok: false, error: `第 ${it.no} 行（${key}）：模式列表项不支持嵌套集合` }
            }
            const scalar = parseYamlScalar(rawScalar)
            if (scalar === undefined || scalar === '') return { ok: false, error: `第 ${it.no} 行（${key}）：空/非法模式` }
            patterns.push(scalar)
            next++
          }
        } else {
          return { ok: false, error: `第 ${n.no} 行（${key}）：不支持的 domains 值形态（需字符串数组）` }
        }
      }
    }
    out[key] = patterns
    i = next
  }
  return { ok: true, value: out }
}

/**
 * 从 profile patch 文本读取 `preset-alice-v4.config.plugins` 中 `id: toolface` 行的
 * `config.domains`。任何结构不符/歧义/解析失败都返回 `ok:false`（调用方按不可判定处理）。
 */
export function parseToolDomainConfig(text: string): Parsed<Record<string, string[]>> {
  const lines = toYamlLines(text)
  const presetHits: Array<{ index: number; indent: number }> = []
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!
    const m = /^-\s+id:\s*(.*)$/u.exec(l.text)
    if (m === null) continue
    if (parseYamlScalar(m[1]!) === 'preset-alice-v4') presetHits.push({ index: i, indent: l.indent })
  }
  if (presetHits.length === 0) return { ok: false, error: '未找到 preset-alice-v4 行（patch 中无该预设声明）' }
  if (presetHits.length > 1) return { ok: false, error: `preset-alice-v4 出现 ${presetHits.length} 次，无法判定生效行` }
  const preset = presetHits[0]!
  const presetEnd = blockEnd(lines, preset.index, preset.indent)
  const cfgKey = findDirectChild(lines, preset.index + 1, presetEnd, 'config', preset.indent)
  if (!cfgKey.found) return { ok: false, error: 'preset-alice-v4 缺 config:' }
  if (cfgKey.ambiguous === true) return { ok: false, error: 'preset-alice-v4.config 重复，无法判定' }
  if (cfgKey.rest !== '') return { ok: false, error: 'preset-alice-v4.config 不是块形态，不支持解析' }
  const cfgIndent = cfgKey.indent!
  const cfgEnd = blockEnd(lines, cfgKey.index!, cfgIndent)

  const plKey = findDirectChild(lines, cfgKey.index! + 1, cfgEnd, 'plugins', cfgIndent)
  if (!plKey.found) return { ok: false, error: 'preset-alice-v4.config 缺 plugins:' }
  if (plKey.ambiguous === true) return { ok: false, error: 'preset-alice-v4.config.plugins 重复，无法判定' }
  if (plKey.rest !== '') return { ok: false, error: 'preset-alice-v4.config.plugins 不是块列表，不支持解析' }
  const plIndent = plKey.indent!
  const plEnd = blockEnd(lines, plKey.index!, plIndent)

  let itemIndent = Number.POSITIVE_INFINITY
  for (let i = plKey.index! + 1; i < plEnd; i++) {
    const l = lines[i]!
    if (l.text.startsWith('- ')) { itemIndent = l.indent; break }
  }
  if (!Number.isFinite(itemIndent)) return { ok: false, error: 'preset-alice-v4.config.plugins 为空，未找到 toolface 行' }
  const tfHits: Array<{ index: number; indent: number }> = []
  for (let i = plKey.index! + 1; i < plEnd; i++) {
    const l = lines[i]!
    if (l.indent !== itemIndent || !l.text.startsWith('- ')) continue
    const m = /^-\s+id:\s*(.*)$/u.exec(l.text)
    if (m === null) continue
    if (parseYamlScalar(m[1]!) === 'toolface') tfHits.push({ index: i, indent: l.indent })
  }
  if (tfHits.length === 0) return { ok: false, error: 'preset-alice-v4.config.plugins 中未找到 id: toolface 行' }
  if (tfHits.length > 1) return { ok: false, error: `preset-alice-v4.config.plugins 中 toolface 行出现 ${tfHits.length} 次，无法判定` }
  const tf = tfHits[0]!
  const tfEnd = blockEnd(lines, tf.index, tf.indent)
  const tfCfg = findDirectChild(lines, tf.index + 1, tfEnd, 'config', tf.indent)
  if (!tfCfg.found) return { ok: false, error: 'toolface 行缺 config:' }
  if (tfCfg.ambiguous === true) return { ok: false, error: 'toolface.config 重复，无法判定' }
  if (tfCfg.rest !== '') return { ok: false, error: 'toolface.config 不是块形态，不支持解析' }
  const tfCfgIndent = tfCfg.indent!
  const tfCfgEnd = blockEnd(lines, tfCfg.index!, tfCfgIndent)

  const domKey = findDirectChild(lines, tfCfg.index! + 1, tfCfgEnd, 'domains', tfCfgIndent)
  if (!domKey.found) return { ok: true, value: {} } // toolface 的 domains 可缺省为空
  if (domKey.ambiguous === true) return { ok: false, error: 'toolface.config.domains 重复，无法判定' }
  if (domKey.rest === '{}') return { ok: true, value: {} }
  if (domKey.rest !== '') return { ok: false, error: 'toolface.config.domains 不是块映射，不支持解析' }
  const domIndent = domKey.indent!
  const domEnd = blockEnd(lines, domKey.index!, domIndent)
  return parseDomainsBlock(lines, domKey.index! + 1, domEnd)
}

/**
 * 解析技能 `tools.yml` 的 `tools:` 字符串数组。无 `tools:` 或无模式返回空数组；
 * 引号/流序列坏了返回 `ok:false`（调用方记为不可读并跳过，不打断整项检查）。
 */
export function parseToolsYmlDomains(text: string): Parsed<{ patterns: string[] }> {
  const lines = toYamlLines(text)
  let toolsIdx = -1
  let toolsRest = ''
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!
    if (l.text.startsWith('- ')) continue
    const kv = splitKeyValue(l.text)
    if (kv === null) continue
    if (parseYamlScalar(kv.keyRaw) !== 'tools') continue
    toolsIdx = i
    toolsRest = kv.rest.trim()
    break
  }
  if (toolsIdx < 0) return { ok: true, value: { patterns: [] } }
  if (toolsRest !== '') {
    if (toolsRest === '[]') return { ok: true, value: { patterns: [] } }
    if (!toolsRest.startsWith('[')) return { ok: false, error: 'tools 不是字符串数组' }
    const parsed = parseFlowSequence(toolsRest)
    if (!parsed.ok) return { ok: false, error: parsed.error }
    return { ok: true, value: { patterns: parsed.value } }
  }
  const patterns: string[] = []
  for (let j = toolsIdx + 1; j < lines.length; j++) {
    const l = lines[j]!
    if (!l.text.startsWith('- ')) break
    const raw = l.text.slice(1).trim()
    if (raw === '') return { ok: false, error: `第 ${l.no} 行：tools 列表项为空` }
    if (raw.startsWith('[') || raw.startsWith('{')) return { ok: false, error: `第 ${l.no} 行：tools 列表项不支持嵌套集合` }
    const scalar = parseYamlScalar(raw)
    if (scalar === undefined || scalar === '') return { ok: false, error: `第 ${l.no} 行：tools 列表项非法` }
    patterns.push(scalar)
  }
  return { ok: true, value: { patterns } }
}

// ─────────────────────────────────────────────────────────────────────────────
// ① 工具域静态健康
// ─────────────────────────────────────────────────────────────────────────────

/** 审计（2026-12-27）已证实的旧名→规范名等价组。 */
const LEGACY_DOMAIN_ALIASES: ReadonlyArray<{ legacy: string; canonical: string }> = [
  { legacy: 'evolution', canonical: 'alice-evolution' },
  { legacy: 'linux-shell', canonical: 'app-platform' },
  { legacy: 'document', canonical: 'document-pipeline' },
  { legacy: 'experiment', canonical: 'experiment-integrity' },
  { legacy: 'plugin-admin', canonical: 'plugin-authoring' },
  { legacy: 'skill-admin', canonical: 'skill-authoring' },
]

/**
 * 静态已知悬空模式清单（依据 2026-12-27 实测审计，**不是实时工具枚举**）：
 *   - `wsl_*`：真实工具名是 `wsl`（无下划线尾缀），通配零命中；
 *   - `wq_*` / `quant_*`：当时整域 0 命中（wq-bridge 未挂载，无 quant_* 注册工具）；
 *   - `cordis_inspect_*`：真实工具名是 `cordis_inspect`（已常驻），通配零命中。
 * 刻意不把 MCP `mcp__*`（动态 own 层）与「模式与 resident 重叠」列进来，避免误报。
 */
const KNOWN_DANGLING_PATTERNS: Readonly<Record<string, string>> = Object.freeze({
  'wsl_*': '实际工具名是 wsl（无下划线尾缀），通配零命中',
  'wq_*': '实测整域 0 命中（wq-bridge 未挂载，无 wq_* 工具）',
  'quant_*': '实测整域 0 命中（无 quant_* 注册工具）',
  'cordis_inspect_*': '实际工具名是 cordis_inspect（已常驻），通配零命中',
})

/** 纯函数：对合并后的 domains 做等价重复域 + 已知悬空模式判定。 */
export function analyzeToolDomains(domains: Record<string, readonly string[]>): ToolDomainFinding[] {
  const ids = Object.keys(domains)
  const findings: ToolDomainFinding[] = []
  const seenPairs = new Set<string>()
  const pairKey = (a: string, b: string): string => (a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`)
  const addPair = (a: string, b: string, reason: string, patterns: readonly string[]): void => {
    if (a === b) return
    const k = pairKey(a, b)
    if (seenPairs.has(k)) return
    seenPairs.add(k)
    findings.push({ kind: 'duplicate-domains', domains: [a, b], patterns: [...patterns], reason })
  }
  const uniquePatterns = (patterns: readonly string[] | undefined): string[] =>
    [...new Set((patterns ?? []).map(p => p.trim()).filter(p => p !== ''))].sort()
  const byLower = new Map<string, string>()
  for (const id of ids) byLower.set(id.toLowerCase(), id)

  // (a) 已证实的旧名/规范名等价组（patterns 可能因清理而变化，但既是旧名就仍等价）
  for (const { legacy, canonical } of LEGACY_DOMAIN_ALIASES) {
    const a = byLower.get(canonical.toLowerCase())
    const b = byLower.get(legacy.toLowerCase())
    if (a === undefined || b === undefined || a === b) continue
    const shared = uniquePatterns([...(domains[a] ?? []), ...(domains[b] ?? [])])
    addPair(a, b, `已知旧名等价（${legacy} → ${canonical}）；patterns ${shared.join(', ') || '（空）'}`, shared)
  }

  // (b) 域名规范化后同名（忽略大小写/连字符/下划线/空白）
  const normGroups = new Map<string, string[]>()
  for (const id of ids) {
    const norm = id.toLowerCase().replace(/[-_\s]+/gu, '')
    if (norm === '') continue
    const group = normGroups.get(norm)
    if (group === undefined) normGroups.set(norm, [id])
    else group.push(id)
  }
  for (const [norm, group] of normGroups) {
    if (group.length < 2) continue
    const sorted = [...group].sort()
    for (let i = 0; i < sorted.length; i++) {
      for (let j = i + 1; j < sorted.length; j++) {
        const pats = uniquePatterns(domains[sorted[i]!])
        addPair(sorted[i]!, sorted[j]!, `域名规范化后同名（${norm}）；patterns ${pats.join(', ') || '（空）'}`, pats)
      }
    }
  }

  // (c) patterns 集合完全等价（顺序无关、去重；空模式列表不算重复）
  const sigGroups = new Map<string, { ids: string[]; patterns: string[] }>()
  for (const id of ids) {
    const pats = uniquePatterns(domains[id])
    if (pats.length === 0) continue
    const sig = pats.join('\u0001')
    const g = sigGroups.get(sig)
    if (g === undefined) sigGroups.set(sig, { ids: [id], patterns: pats })
    else g.ids.push(id)
  }
  for (const g of sigGroups.values()) {
    if (g.ids.length < 2) continue
    const sorted = [...g.ids].sort()
    for (let i = 0; i < sorted.length; i++) {
      for (let j = i + 1; j < sorted.length; j++) {
        addPair(sorted[i]!, sorted[j]!, `patterns 完全等价（${g.patterns.join(', ')}）`, g.patterns)
      }
    }
  }

  // (d) 已知悬空模式（命中域/模式/原因逐条列出）
  for (const id of ids) {
    const seenPatterns = new Set<string>()
    for (const raw of domains[id] ?? []) {
      const pat = raw.trim()
      if (pat === '' || seenPatterns.has(pat)) continue
      seenPatterns.add(pat)
      if (!Object.prototype.hasOwnProperty.call(KNOWN_DANGLING_PATTERNS, pat)) continue
      findings.push({ kind: 'dangling-pattern', domains: [id], patterns: [pat], reason: KNOWN_DANGLING_PATTERNS[pat]! })
    }
  }
  return findings
}

function homeDir(): string {
  try {
    const h = homedir()
    if (h !== '') return h
  } catch { /* fall through */ }
  return process.env.USERPROFILE ?? process.env.HOME ?? ''
}

/** 与 dsh-agent-toolface 的 skillRoots() 一致：user 根优先，再 DSH_HOME/skills。 */
function defaultToolSkillRoots(dshHome: string): string[] {
  const roots: string[] = []
  const home = homeDir()
  if (home !== '') roots.push(join(home, '.agents', 'skills'))
  if (dshHome !== '') roots.push(join(dshHome, 'skills'))
  return roots
}

interface ToolSnapshot {
  domains: Record<string, string[]>
  configCount: number
  skillCount: number
  overrideCount: number
  notes: string[]
}

function buildToolDomainSnapshot(cfg: HealthConfigInput, opts: ToolDomainHealthOptions): Parsed<ToolSnapshot> {
  let patchPath: string
  if (opts.patchPath !== undefined) {
    patchPath = opts.patchPath
  } else {
    const primary = join(cfg.dshHome, 'profiles', cfg.profile, 'cordis.patch.yml')
    const fallback = join(cfg.workspace, '.dsh', 'profiles', cfg.profile, 'cordis.patch.yml')
    patchPath = existsSync(primary) ? primary : (existsSync(fallback) ? fallback : primary)
  }
  if (!existsSync(patchPath)) return { ok: false, error: `profile patch 不存在：${patchPath}` }
  let patchText: string
  try {
    patchText = readFileSync(patchPath, 'utf8')
  } catch (e) {
    return { ok: false, error: `profile patch 读取失败：${patchPath}（${errorMessage(e)}）` }
  }
  const parsedConfig = parseToolDomainConfig(patchText)
  if (!parsedConfig.ok) return { ok: false, error: `toolface.config.domains 解析失败（${patchPath}）：${parsedConfig.error}` }
  const configDomains = parsedConfig.value

  const roots = opts.skillRoots ?? defaultToolSkillRoots(cfg.dshHome)
  const skillDomains: Record<string, string[]> = {}
  const notes: string[] = []
  let skillCount = 0
  for (const root of roots) {
    if (root === '') continue
    let names: string[] = []
    try {
      names = readdirSync(root).sort()
    } catch {
      // 缺失的候选根是正常状态（如 DSH_HOME/skills 兼容位）；根存在但不可读下面单独记
      if (existsSync(root)) notes.push(`技能根不可读，已跳过：${root}`)
      continue
    }
    for (const name of names) {
      if (name.startsWith('.')) continue
      if (Object.prototype.hasOwnProperty.call(skillDomains, name)) continue // 先到先得，同 toolface
      const dir = join(root, name)
      try {
        if (!statSync(dir).isDirectory()) continue
      } catch { continue }
      const file = join(dir, 'tools.yml')
      if (!existsSync(file)) continue
      let raw: string
      try {
        raw = readFileSync(file, 'utf8')
      } catch (e) {
        notes.push(`${name}/tools.yml 不可读（${errorMessage(e)}）`)
        continue
      }
      const parsed = parseToolsYmlDomains(raw)
      if (!parsed.ok) {
        notes.push(`${name}/tools.yml 解析失败（${parsed.error}）`)
        continue
      }
      if (parsed.value.patterns.length === 0) continue
      skillDomains[name] = parsed.value.patterns
      skillCount++
    }
  }
  const merged: Record<string, string[]> = { ...configDomains, ...skillDomains }
  const overrideCount = Object.keys(skillDomains).filter(k => Object.prototype.hasOwnProperty.call(configDomains, k)).length
  return {
    ok: true,
    value: { domains: merged, configCount: Object.keys(configDomains).length, skillCount, overrideCount, notes },
  }
}

/** ① 工具域静态健康检查：任何异常都 fail-open 为 `unknown`（不抛出）。 */
export function toolDomainHealthCheck(cfg: HealthConfigInput): ToolDomainHealthResult {
  try {
    const snap = buildToolDomainSnapshot(cfg, cfg.toolDomainHealth ?? {})
    if (!snap.ok) return { status: 'unknown', detail: snap.error, findings: [], checkedDomains: 0 }
    const merged = snap.value.domains
    const findings = analyzeToolDomains(merged)
    const domainCount = Object.keys(merged).length
    const coverage = `合并 ${domainCount} 域（配置 ${snap.value.configCount} + 技能 tools.yml ${snap.value.skillCount}，其中覆盖 ${snap.value.overrideCount}；静态已知清单，非实时工具枚举）`
      + (snap.value.notes.length > 0 ? `；部分 tools.yml 不可读已跳过：${snap.value.notes.slice(0, 3).join('；')}` : '')
    if (findings.length === 0) {
      return { status: 'ok', detail: coverage, findings, checkedDomains: domainCount, mergedDomains: merged }
    }
    const dups = findings.filter(f => f.kind === 'duplicate-domains')
    const dangling = findings.filter(f => f.kind === 'dangling-pattern')
    const chunks: string[] = []
    if (dups.length > 0) {
      const shown = dups.slice(0, 8).map(f => `${f.domains.join('=')}（${f.reason}）`).join('；')
      chunks.push(`等价重复域 ${dups.length} 组：${shown}${dups.length > 8 ? ` …等 ${dups.length} 组` : ''}`)
    }
    if (dangling.length > 0) {
      const shown = dangling.slice(0, 12).map(f => `${f.patterns[0] ?? '?'}@${f.domains[0] ?? '?'}（${f.reason}）`).join('；')
      chunks.push(`已知悬空模式 ${dangling.length} 处：${shown}${dangling.length > 12 ? ` …等 ${dangling.length} 处` : ''}`)
    }
    return {
      status: 'warn',
      detail: chunks.join('；') + '；' + coverage,
      findings,
      checkedDomains: domainCount,
      mergedDomains: merged,
    }
  } catch (e) {
    return { status: 'unknown', detail: `工具域检查异常：${errorMessage(e)}`, findings: [], checkedDomains: 0 }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// ② 技能真源/镜像漂移（仅 full）
// ─────────────────────────────────────────────────────────────────────────────

/** 缺省真源根（存在者才扫描）：user、project（workspace/.agents/skills）、DSH_HOME/skills。 */
function defaultSkillSourceRoots(cfg: HealthConfigInput): string[] {
  const roots: string[] = []
  const home = homeDir()
  if (home !== '') roots.push(join(home, '.agents', 'skills'))
  if (cfg.workspace !== '') roots.push(join(cfg.workspace, '.agents', 'skills'))
  if (cfg.dshHome !== '') roots.push(join(cfg.dshHome, 'skills'))
  return roots
}

/** 与 sync-skills.ps1 的临时文件过滤同义：*.bak / *.bak-* / *.new* / *.tmp* / *.draft* / *.orig* / *.rej。 */
function isTemporarySkillFile(name: string): boolean {
  const lower = name.toLowerCase()
  return lower.endsWith('.bak') || lower.includes('.bak-')
    || lower.includes('.new') || lower.includes('.tmp') || lower.includes('.draft')
    || lower.includes('.orig') || lower.endsWith('.rej')
}

interface SkillTree {
  /** 顶层技能目录名（跳过以点开头的，如同 sync 脚本跳过 .git）。 */
  skills: string[]
  /** rel（'/' 分隔）→ SHA-256。 */
  files: Map<string, string>
}

function walkSkillTree(root: string, errors: string[], skipped: Set<string>): SkillTree {
  const skills: string[] = []
  const files = new Map<string, string>()
  let top: string[] = []
  try {
    top = readdirSync(root).sort()
  } catch (e) {
    errors.push(`${root}: ${errorMessage(e)}`)
    return { skills, files }
  }
  for (const name of top) {
    if (name.startsWith('.')) continue
    const abs = join(root, name)
    let st: ReturnType<typeof statSync>
    try {
      st = statSync(abs)
    } catch (e) {
      errors.push(`${abs}: ${errorMessage(e)}`)
      continue
    }
    if (!st.isDirectory()) continue
    skills.push(name)
    const stack: Array<{ abs: string; rel: string }> = [{ abs, rel: name }]
    while (stack.length > 0) {
      const cur = stack.pop()!
      let names: string[] = []
      try {
        names = readdirSync(cur.abs).sort()
      } catch (e) {
        errors.push(`${cur.rel}: ${errorMessage(e)}`)
        continue
      }
      const dirs: Array<{ abs: string; rel: string }> = []
      for (const n of names) {
        const absChild = join(cur.abs, n)
        const rel = `${cur.rel}/${n}`
        let childStat: ReturnType<typeof statSync>
        try {
          childStat = statSync(absChild)
        } catch (e) {
          errors.push(`${rel}: ${errorMessage(e)}`)
          continue
        }
        if (childStat.isDirectory()) {
          dirs.push({ abs: absChild, rel })
          continue
        }
        if (!childStat.isFile()) continue
        if (isTemporarySkillFile(n)) {
          skipped.add(rel)
          continue
        }
        try {
          const hash = createHash('sha256').update(readFileSync(absChild)).digest('hex')
          files.set(rel, hash)
        } catch (e) {
          errors.push(`${rel}: ${errorMessage(e)}`)
        }
      }
      for (const d of dirs.reverse()) stack.push(d)
    }
  }
  return { skills, files }
}

function baseMirrorResult(
  status: SkillMirrorDriftResult['status'],
  detail: string,
  mirror: string,
  sources: readonly string[],
): SkillMirrorDriftResult {
  return {
    status,
    detail,
    sourceSkills: 0,
    sourceFiles: 0,
    mirrorSkills: 0,
    mirrorFiles: 0,
    onlyLive: [],
    onlyMirror: [],
    changed: [],
    extra: [],
    conflicts: [],
    skippedTemp: 0,
    mirror,
    sources: [...sources],
  }
}

function listPreview(items: readonly string[], max: number): string {
  const head = items.slice(0, max).join(', ')
  return items.length > max ? `${head} …等 ${items.length} 项` : head
}

/** ② 技能真源/镜像漂移检查（仅由 runPreflightCore 在 full 模式调用；任何异常 fail-open）。 */
export function skillMirrorDriftCheck(cfg: HealthConfigInput): SkillMirrorDriftResult {
  const opts = cfg.skillMirrorDrift ?? {}
  const mirror = opts.mirror ?? join(cfg.workspace, 'repos', 'alice-self-assets', 'skills')
  const candidates = opts.sources ?? defaultSkillSourceRoots(cfg)
  try {
    let mst: ReturnType<typeof statSync>
    try {
      mst = statSync(mirror)
    } catch (e) {
      return baseMirrorResult('unknown', `镜像目录不存在或不可读：${mirror}（${errorMessage(e)}）`, mirror, [])
    }
    if (!mst.isDirectory()) return baseMirrorResult('unknown', `镜像路径不是目录：${mirror}`, mirror, [])

    const sources: string[] = []
    for (const s of candidates) {
      if (s === '') continue
      try {
        if (statSync(s).isDirectory()) sources.push(s)
      } catch { /* 候选真源根不存在（如 project/.agents/skills）是正常状态，跳过 */ }
    }
    if (sources.length === 0) {
      return baseMirrorResult('unknown', `技能真源根均不存在（候选：${candidates.filter(s => s !== '').join('、') || '无'}）`, mirror, [])
    }

    const errors: string[] = []
    const skipped = new Set<string>()
    const mirrorTree = walkSkillTree(mirror, errors, skipped)
    if (errors.length > 0) {
      return baseMirrorResult('unknown', `镜像目录读取失败：${errors.slice(0, 3).join('；')}`, mirror, sources)
    }

    const sourceFiles = new Map<string, { hash: string; root: string }>()
    const sourceSkillSet = new Set<string>()
    for (const root of sources) {
      const tree = walkSkillTree(root, errors, skipped)
      if (errors.length > 0) {
        return baseMirrorResult('unknown', `技能真源读取失败：${errors.slice(0, 3).join('；')}`, mirror, sources)
      }
      for (const name of tree.skills) sourceSkillSet.add(name)
      for (const [rel, hash] of tree.files) {
        const prev = sourceFiles.get(rel)
        if (prev === undefined) sourceFiles.set(rel, { hash, root })
        else if (prev.hash !== hash) errors.push(`同名冲突 ${rel}（${prev.root} vs ${root}）`)
      }
    }
    const conflicts = errors.sort()
    const mirrorSkillSet = new Set(mirrorTree.skills)
    const onlyLive = [...sourceSkillSet].filter(n => !mirrorSkillSet.has(n)).sort()
    const onlyMirror = [...mirrorSkillSet].filter(n => !sourceSkillSet.has(n)).sort()
    const changed = [...sourceFiles.entries()]
      .filter(([rel, e]) => mirrorTree.files.get(rel) !== e.hash)
      .map(([rel]) => rel)
      .sort()
    const extra = [...mirrorTree.files.keys()].filter(rel => !sourceFiles.has(rel)).sort()

    const base: SkillMirrorDriftResult = {
      status: 'ok',
      detail: '',
      sourceSkills: sourceSkillSet.size,
      sourceFiles: sourceFiles.size,
      mirrorSkills: mirrorTree.skills.length,
      mirrorFiles: mirrorTree.files.size,
      onlyLive,
      onlyMirror,
      changed,
      extra,
      conflicts,
      skippedTemp: skipped.size,
      mirror,
      sources,
    }
    const coverage = `真源 ${sourceSkillSet.size} 技能 / ${sourceFiles.size} 文件 ↔ 镜像 ${mirrorTree.skills.length} 技能 / ${mirrorTree.files.size} 文件`
    const drift = onlyLive.length + onlyMirror.length + changed.length + extra.length + conflicts.length
    if (drift === 0) {
      base.detail = `${coverage}一致（真源根 ${sources.length} 个；跳过临时文件 ${skipped.size}）`
      return base
    }
    const parts: string[] = []
    if (conflicts.length > 0) parts.push(`真源间同名冲突 ${conflicts.length}（${listPreview(conflicts, 4)}）`)
    if (onlyLive.length > 0) parts.push(`真源独有技能 ${onlyLive.length}（${listPreview(onlyLive, 8)}）`)
    if (onlyMirror.length > 0) parts.push(`镜像独有技能 ${onlyMirror.length}（${listPreview(onlyMirror, 8)}）`)
    if (changed.length > 0) parts.push(`内容有差异/缺失的文件 ${changed.length}（${listPreview(changed, 8)}）`)
    if (extra.length > 0) parts.push(`镜像多出文件 ${extra.length}（${listPreview(extra, 8)}）`)
    base.status = 'warn'
    base.detail = `发现 ${drift} 项：${parts.join('；')}；${coverage}（跳过临时文件 ${skipped.size}）`
    return base
  } catch (e) {
    return baseMirrorResult('unknown', `技能镜像检查异常：${errorMessage(e)}`, mirror, [])
  }
}
