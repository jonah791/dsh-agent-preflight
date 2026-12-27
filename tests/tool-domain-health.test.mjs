/**
 * toolDomainHealth 单测（WP3 · 2026-12-27）：工具域静态健康黄灯。
 *
 * 覆盖：
 *   - 旧 30 域现场复现（22 config + 13 tools.yml − 5 覆盖）：6 组等价重复 + 6 处已知悬空全检出
 *   - 清理后合法 22 域配置：零告警（everything 兜底域 / resident 重叠 / 常见通配均不误报）
 *   - 判据纯函数：规范化同名、patterns 顺序无关等价、空数组不报、非等价不报
 *   - 局部 YAML 解析：BOM / CRLF / 注释 / 多行 flow / 块序列 / 同缩进块序列 / 引号 / 坏结构
 *   - 缺文件、坏 YAML、坏 tools.yml：fail-open 为 unknown 或带注记的 ok，不崩不假告警
 *
 * 全部在 os.tmpdir() 下建临时树；不触碰真实 profile / 技能目录。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  analyzeToolDomains,
  parseToolDomainConfig,
  parseToolsYmlDomains,
  toolDomainHealthCheck,
} from '../lib/core.js'

/** 旧 30 域现场的 22 个 config 域（审计证据 domains-30.json 的原始模式）。 */
const OLD_CONFIG = [
  "evolution: [ 'evolution_*', 'rewrite_*' ]",
  "plugin-admin: [ 'plugin_*', 'daemon_*', 'preflight_*', 'tool_*' ]",
  "skill-admin: [ 'skill_*' ]",
  "memory-admin: [ 'memory_*', 'forget' ]",
  "quant-research: [ 'wq_*', 'quant_*' ]",
  "media-generation: [ 'comfy_*', 'reze_*', 'video_*', 'anima_*' ]",
  "disk-cleanup: [ 'clyan_*' ]",
  "model-testing: [ 'modeltest_*', 'preset_*' ]",
  "security-engineering: [ 'eng_*', 'posture_*', 'prompt_*' ]",
  "evidence-retrieval: [ 'search_*', 'fetch_*', 'archive_*', 'discover_*', 'lookup_*', 'enum_*', 'intel_*' ]",
  "gui-automation: [ 'cu_*', 'webops_*', 'browser_*', 'sister_*', 'cloak_*', 'mcp__chrome-devtools-mcp__*', 'mcp__nuphus-mcp__*' ]",
  "linux-shell: [ 'wsl_*' ]",
  "harness-introspect: [ 'cordis_inspect_*', 'list_mcp_*', 'read_mcp_resource' ]",
  "access-gates: [ 'idop_*' ]",
  "data-and-infra: [ 'kg_*', 'cluster_*', 'node_*', 'ev_*' ]",
  "ops-management: [ 'manor_*', 'member_*', 'telegram_*', 'opp_*', 'schedule_*', 'trigger_*', 'watchdog_*', 'speculate_*' ]",
  "download: [ 'download_*' ]",
  "experiment: [ 'llmprobe_*' ]",
  "document: [ 'pdf_*' ]",
  "durable: [ 'durable_*' ]",
  'defertest: [ memory_forge_commit ]',
  "everything: [ '*' ]",
]

/** 旧 13 份 tools.yml（同名覆盖 5 个 + 新名 8 个 → 22 + 13 − 5 = 30 域）。 */
const OLD_TOOLS = {
  'alice-evolution': ['evolution_*', 'rewrite_*'],
  'alice-self': ['memory_audit', 'memory_merge', 'memory_relate', 'memory_review_mark', 'memory_recompress', 'memory_version'],
  'app-platform': ['wsl_*'],
  'document-pipeline': ['pdf_*'],
  'dsh-runtime-debug': ['cordis_inspect_*', 'list_mcp_*', 'read_mcp_resource', 'durable_task'],
  'evidence-retrieval': ['search_*', 'fetch_*', 'archive_*', 'discover_*', 'lookup_*', 'enum_*', 'intel_*'],
  'experiment-integrity': ['llmprobe_*'],
  'gui-automation': ['cu_*', 'webops_*', 'browser_*', 'sister_*', 'cloak_*', 'mcp__chrome-devtools-mcp__*', 'mcp__nuphus-mcp__*'],
  'media-generation': ['comfy_*', 'reze_*', 'video_*', 'anima_*'],
  'plugin-authoring': ['plugin_*', 'daemon_*', 'preflight_*', 'tool_*'],
  'quant-research': ['wq_*', 'quant_*'],
  'security-engineering': ['eng_*', 'posture_*', 'prompt_*'],
  'skill-authoring': ['skill_*'],
}

/** 清理后的 22 域：config 14 + tools.yml 12 − 4 个同名覆盖。 */
const CLEAN_CONFIG = [
  "memory-admin: [ 'memory_*', 'forget' ]",
  "media-generation: [ 'comfy_*', 'reze_*', 'video_*', 'anima_*' ]",
  "disk-cleanup: [ 'clyan_*' ]",
  "model-testing: [ 'modeltest_*', 'preset_*' ]",
  "security-engineering: [ 'eng_*', 'posture_*', 'prompt_*' ]",
  "evidence-retrieval: [ 'search_*', 'fetch_*', 'archive_*', 'discover_*', 'lookup_*', 'enum_*', 'intel_*' ]",
  "gui-automation: [ 'cu_*', 'webops_*', 'browser_*', 'sister_*', 'cloak_*' ]",
  "access-gates: [ 'idop_*' ]",
  "data-and-infra: [ 'kg_*', 'cluster_*', 'node_*', 'ev_*' ]",
  "ops-management: [ 'manor_*', 'member_*', 'telegram_*', 'opp_*', 'schedule_*', 'trigger_*', 'watchdog_*', 'speculate_*' ]",
  "download: [ 'download_*' ]",
  "durable: [ 'durable_*' ]",
  'defertest: [ memory_forge_commit ]',
  "everything: [ '*' ]",
]

const CLEAN_TOOLS = {
  'alice-evolution': ['evolution_*', 'rewrite_*'],
  'alice-self': ['memory_audit', 'memory_merge', 'memory_relate', 'memory_review_mark', 'memory_recompress', 'memory_version'],
  'app-platform': ['wsl_env', 'wsl_path'],
  'document-pipeline': ['pdf_*'],
  'dsh-runtime-debug': ['list_mcp_*', 'read_mcp_resource'],
  'evidence-retrieval': ['search_*', 'fetch_*', 'archive_*', 'discover_*', 'lookup_*', 'enum_*', 'intel_*'],
  'experiment-integrity': ['llmprobe_*'],
  'gui-automation': ['cu_*', 'webops_*', 'browser_*', 'sister_*', 'cloak_*'],
  'media-generation': ['comfy_*', 'reze_*', 'video_*', 'anima_*'],
  'plugin-authoring': ['plugin_*', 'daemon_*', 'preflight_*', 'tool_*'],
  'security-engineering': ['eng_*', 'posture_*', 'prompt_*'],
  'skill-authoring': ['skill_*'],
}

function patchText(domains, opts = {}) {
  const body = [
    '# - id: preset-alice-v4 (注释里的假 preset 必须忽略)',
    '- insert:',
    '    - id: preset-alice-v4',
    "      name: '@deepseek-ai/dsh-agent-preset'",
    '      config:',
    '        id: alice-v4',
    '        plugins:',
    '          # - id: toolface (注释里的假行必须忽略)',
    '          - id: persona',
    "            name: '@deepseek-ai/dsh-persona'",
    '            config:',
    '              prefix: |-',
    '                这是人格文本：不是结构行',
    '                含 domains: [ fake ] 字样也不该被当成 toolface 的 domains',
    '          - id: toolface',
    '            name: dsh-agent-toolface',
    '            config:',
    '              mode: domain',
    '              deny:',
    "                - 'wq_*'",
    '              resident:',
    "                - 'wsl'",
    '                - mcp__aoci__*',
    '              domains:',
    ...domains.map((l) => '                ' + l),
    '          - id: skill-router',
    '            name: dsh-skill-router',
    '            config:',
    '              domains: []',
  ]
  return (opts.bom === true ? '\uFEFF' : '') + body.join('\n') + '\n'
}

function toolsYmlText(patterns) {
  return [
    '# 注释行：skill/description 不参与解析',
    'skill: demo',
    'description: 「tools:」下面的列表才是模式；这项是说明',
    'tools:',
    ...patterns.map((p) => `- '${p}'`),
    '',
  ].join('\n')
}

function scaffoldRoot(opts) {
  const root = mkdtempSync(join(tmpdir(), 'pf-domains-'))
  const workspace = join(root, 'ws')
  const dshHome = join(root, 'home')
  const profileDir = join(dshHome, 'profiles', 'web')
  mkdirSync(profileDir, { recursive: true })
  writeFileSync(join(profileDir, 'cordis.patch.yml'), opts.patch ?? patchText(opts.domains ?? CLEAN_CONFIG), 'utf8')
  const skillRoot = opts.skillRoot ?? join(root, 'skills')
  if (opts.tools !== undefined) {
    mkdirSync(skillRoot, { recursive: true })
    for (const [name, patterns] of Object.entries(opts.tools)) {
      const dir = join(skillRoot, name)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'tools.yml'), opts.toolsRaw?.[name] ?? toolsYmlText(patterns), 'utf8')
    }
  }
  return { root, workspace, dshHome, skillRoot }
}

function cfgOf(s, extra = {}) {
  return {
    workspace: s.workspace,
    dshHome: s.dshHome,
    profile: 'web',
    toolDomainHealth: { patchPath: join(s.dshHome, 'profiles', 'web', 'cordis.patch.yml'), skillRoots: [s.skillRoot] },
    ...extra,
  }
}

test('旧 30 域现场：6 组等价重复 + 6 处已知悬空全部检出（含合并语义）', () => {
  const s = scaffoldRoot({ domains: OLD_CONFIG, tools: OLD_TOOLS, skillRoot: undefined })
  try {
    const r = toolDomainHealthCheck(cfgOf(s))
    assert.equal(r.status, 'warn')
    assert.equal(r.checkedDomains, 30, '22 config + 13 tools.yml − 5 同名覆盖 = 30')
    assert.equal(r.mergedDomains['quant-research'].join(','), 'wq_*,quant_*')
    assert.equal(r.mergedDomains['everything'].join(','), '*')

    const dups = r.findings.filter((f) => f.kind === 'duplicate-domains')
    assert.equal(dups.length, 6, `应恰好 6 组重复，实得 ${dups.length}`)
    const pairs = dups.map((f) => [...f.domains].sort().join('|')).sort()
    assert.deepEqual(pairs, [
      'alice-evolution|evolution',
      'app-platform|linux-shell',
      'document|document-pipeline',
      'experiment|experiment-integrity',
      'plugin-admin|plugin-authoring',
      'skill-admin|skill-authoring',
    ].sort())
    for (const f of dups) {
      assert.ok(f.reason.includes('patterns') || f.reason.includes('旧名'), `应带原因：${f.reason}`)
    }

    const dangling = r.findings.filter((f) => f.kind === 'dangling-pattern')
    assert.equal(dangling.length, 6, 'wsl_*×2 + wq_*/quant_* 各 1 + cordis_inspect_*×2 = 6')
    const hits = dangling.map((f) => `${f.patterns[0]}@${f.domains[0]}`).sort()
    assert.deepEqual(hits, [
      'cordis_inspect_*@dsh-runtime-debug',
      'cordis_inspect_*@harness-introspect',
      'quant_*@quant-research',
      'wq_*@quant-research',
      'wsl_*@app-platform',
      'wsl_*@linux-shell',
    ].sort())

    // 输出可定位：命中域/模式/原因都要在 detail 一行里；并明确声明是静态清单
    assert.match(r.detail, /等价重复域 6 组/)
    assert.match(r.detail, /已知悬空模式 6 处/)
    assert.match(r.detail, /wsl_\*@linux-shell（[^）]*wsl[^）]*）/)
    assert.match(r.detail, /cordis_inspect_\*@dsh-runtime-debug（[^）]*cordis_inspect[^）]*）/)
    assert.match(r.detail, /静态已知清单，非实时工具枚举/)
    assert.match(r.detail, /合并 30 域（配置 22 \+ 技能 tools\.yml 13，其中覆盖 5/)
  } finally {
    rmSync(s.root, { recursive: true, force: true })
  }
})

test('清理后合法 22 域配置：零告警（everything 兜底域 / 域内 resident 重叠 / 常见通配不误报）', () => {
  const s = scaffoldRoot({ domains: CLEAN_CONFIG, tools: CLEAN_TOOLS, skillRoot: undefined })
  try {
    const r = toolDomainHealthCheck(cfgOf(s))
    assert.equal(r.status, 'ok', `不应有告警：${r.detail}`)
    assert.deepEqual(r.findings, [])
    assert.equal(r.checkedDomains, 22, 'config 14 + tools.yml 12 − 4 同名覆盖 = 22')
    assert.ok(!r.detail.includes('警告'), '健康详情不得含警告字样')
    assert.equal(r.mergedDomains['app-platform'].join(','), 'wsl_env,wsl_path')
    assert.equal(r.mergedDomains['dsh-runtime-debug'].join(','), 'list_mcp_*,read_mcp_resource')
    assert.equal(r.mergedDomains['everything'].join(','), '*')
    assert.match(r.detail, /静态已知清单，非实时工具枚举/)
  } finally {
    rmSync(s.root, { recursive: true, force: true })
  }
})

test('判据纯函数：不同模式/空域/兜底 everything/常见通配不误报；相等与规范化同名必检', () => {
  assert.deepEqual(analyzeToolDomains({
    'domain-a': ['foo_*'],
    'domain-b': ['bar_*'],
    'everything': ['*'],
    'pdf-tools': ['pdf_*'],
    'wsl-tools': ['wsl_env', 'wsl_path'],
    'memory-admin': ['memory_*', 'forget'],
    'alice-self': ['memory_audit', 'memory_merge'],
    'empty-one': [],
    'empty-two': [],
  }), [])

  // patterns 完全等价：顺序无关、重复项不改变签名
  const dup = analyzeToolDomains({
    'alpha-domain': ['x_*', 'y_*'],
    'beta-domain': ['y_*', 'x_*', 'y_*'],
  })
  assert.equal(dup.length, 1)
  assert.equal(dup[0].kind, 'duplicate-domains')
  assert.deepEqual(dup[0].domains, ['alpha-domain', 'beta-domain'])
  assert.match(dup[0].reason, /patterns 完全等价/)
  assert.deepEqual(dup[0].patterns, ['x_*', 'y_*'])

  // 域名规范化同名（大小写/连字符/下划线）
  const norm = analyzeToolDomains({
    'Tool-Admin': ['one_*'],
    'tool_admin': ['two_*'],
  })
  assert.equal(norm.length, 1)
  assert.match(norm[0].reason, /域名规范化后同名/)
})

test('悬空模式静态清单：wsl_* / wq_* / quant_* / cordis_inspect_* 逐条带原因；良性通配不误报', () => {
  const findings = analyzeToolDomains({
    'a': ['wsl_*'],
    'b': ['wq_*'],
    'c': ['quant_*'],
    'd': ['cordis_inspect_*'],
  })
  assert.equal(findings.length, 4)
  assert.deepEqual(findings.map((f) => f.patterns[0]), ['wsl_*', 'wq_*', 'quant_*', 'cordis_inspect_*'])
  assert.deepEqual(findings.map((f) => f.domains[0]), ['a', 'b', 'c', 'd'])
  assert.match(findings[0].reason, /wsl（/)
  assert.match(findings[3].reason, /cordis_inspect（/)

  const benign = analyzeToolDomains({
    'wsl-domain': ['wsl_env', 'wsl_path'],
    'misc': ['wsl', 'wsl_*x', '*x', 'quant_research_*', 'mcp__amb__*', 'durable_task', 'memory_*'],
    'runtime': ['list_mcp_*', 'read_mcp_resource'],
  })
  assert.deepEqual(benign, [], '只按静态已知清单命中，不泛化为「有下划线前缀就悬空」')
})

test('局部 YAML 解析：BOM / CRLF / 注释 / 引号 / 单行与多行 flow / 块序列（含同缩进）/ 空数组', () => {
  const text = '\uFEFF' + [
    '# 注释里的假预设 - id: preset-alice-v4 不算',
    '- insert:',
    '    - id: preset-alice-v4',
    '      config:',
    '        plugins:',
    '          - id: toolface',
    '            name: dsh-agent-toolface',
    '            config:',
    '              domains:',
    '                # 注释行：bad: [ [ [',
    "                alpha: [ 'a_*', \"b_*\" ]   # 行内注释",
    "                'quoted-key': [ 'x#y', 'z' ]",
    '                beta:',
    '                  [',
    "                    'c_*', # 项内注释",
    "                    'd_*'",
    '                  ]',
    '                gamma:',
    '                - e_*',
    '                - "f_*"',
    '                delta: []',
    '                epsilon:',
    '                  - g_*',
    '                zeta:',
    '            # 非结构行：not-a-domain',
    '          - id: other',
    '            config:',
    '              domains: [ broken',
  ].join('\r\n')
  const parsed = parseToolDomainConfig(text)
  assert.equal(parsed.ok, true, parsed.ok ? '' : parsed.error)
  assert.deepEqual(parsed.value, {
    alpha: ['a_*', 'b_*'],
    'quoted-key': ['x#y', 'z'],
    beta: ['c_*', 'd_*'],
    gamma: ['e_*', 'f_*'],
    delta: [],
    epsilon: ['g_*'],
    zeta: [],
  })
})

test('解析器：缺 preset / 坏 flow / 重复 toolface / 缺失字段都返回 ok:false 而非乱猜或抛错', () => {
  const noPreset = parseToolDomainConfig('- insert:\n    - id: demo\n      config:\n        domains:\n          a: [ x_* ]\n')
  assert.equal(noPreset.ok, false)
  assert.match(noPreset.error, /preset-alice-v4/)

  const badFlow = parseToolDomainConfig(patchText(["broken: [ 'a_*', 'b_*'", "next: 'c_*'"]))
  assert.equal(badFlow.ok, false)
  assert.match(badFlow.error, /未闭合/)

  const badValue = parseToolDomainConfig(patchText(['scalar-domain: just-a-string']))
  assert.equal(badValue.ok, false)
  assert.match(badValue.error, /不支持的 domains 值/)

  const dupTf = parseToolDomainConfig([
    '- insert:',
    '    - id: preset-alice-v4',
    '      config:',
    '        plugins:',
    '          - id: toolface',
    '            config:',
    '              domains:',
    "                a: [ 'x_*' ]",
    '          - id: toolface',
    '            config:',
    '              domains:',
    "                b: [ 'y_*' ]",
  ].join('\n'))
  assert.equal(dupTf.ok, false)
  assert.match(dupTf.error, /toolface 行出现 2 次/)

  const dupKey = parseToolDomainConfig(patchText(["a: [ 'x_*' ]", "a: [ 'y_*' ]"]))
  assert.equal(dupKey.ok, false)
  assert.match(dupKey.error, /域名 key 重复/)
})

test('tools.yml 解析：块列表 / 引号 / 注释 / BOM / 行内 flow；坏内容返回 ok:false', () => {
  const block = parseToolsYmlDomains("\uFEFF# c\nskill: s\ntools:\n- 'a_*'\n- \"b_*\" # inline\n# ignored\n- c_*\nother: x\n")
  assert.deepEqual(block, { ok: true, value: { patterns: ['a_*', 'b_*', 'c_*'] } })
  assert.deepEqual(parseToolsYmlDomains('skill: s\ntools: [ x_*, y_* ]\n'), { ok: true, value: { patterns: ['x_*', 'y_*'] } })
  assert.deepEqual(parseToolsYmlDomains('skill: s\n'), { ok: true, value: { patterns: [] } })
  const bad = parseToolsYmlDomains("tools:\n- 'unterminated\n")
  assert.equal(bad.ok, false)
})

test('异常 fail-open：缺 patch / 无 preset / 坏 YAML → unknown，status 非 warn、不抛错', () => {
  const s = scaffoldRoot({ domains: CLEAN_CONFIG, tools: CLEAN_TOOLS })
  try {
    const missing = toolDomainHealthCheck({
      ...cfgOf(s),
      toolDomainHealth: { patchPath: join(s.root, 'nope.yml'), skillRoots: [] },
    })
    assert.equal(missing.status, 'unknown')
    assert.match(missing.detail, /profile patch 不存在/)
    assert.deepEqual(missing.findings, [])

    const noPresetPath = join(s.dshHome, 'profiles', 'web', 'no-preset.yml')
    writeFileSync(noPresetPath, '- insert:\n    - id: demo\n      name: demo\n', 'utf8')
    const noPreset = toolDomainHealthCheck({
      ...cfgOf(s),
      toolDomainHealth: { patchPath: noPresetPath, skillRoots: [] },
    })
    assert.equal(noPreset.status, 'unknown')
    assert.match(noPreset.detail, /preset-alice-v4/)

    const badYamlPath = join(s.dshHome, 'profiles', 'web', 'bad.yml')
    writeFileSync(badYamlPath, patchText(["broken: [ 'a_*'"]), 'utf8')
    const bad = toolDomainHealthCheck({
      ...cfgOf(s),
      toolDomainHealth: { patchPath: badYamlPath, skillRoots: [] },
    })
    assert.equal(bad.status, 'unknown')
    assert.match(bad.detail, /解析失败/)
    assert.ok(!bad.detail.includes('（警告：'))
    assert.ok(!bad.detail.includes('健康 OK'))
  } finally {
    rmSync(s.root, { recursive: true, force: true })
  }
})

test('坏 tools.yml 只记不可读注记并跳过，不拖垮其余域，也不产生假告警', () => {
  const s = scaffoldRoot({ domains: CLEAN_CONFIG, tools: CLEAN_TOOLS })
  try {
    writeFileSync(join(s.skillRoot, 'alice-self', 'tools.yml'), "tools:\n- 'unterminated\n", 'utf8')
    const r = toolDomainHealthCheck(cfgOf(s))
    assert.equal(r.status, 'ok', r.detail)
    assert.deepEqual(r.findings, [])
    assert.match(r.detail, /部分 tools\.yml 不可读已跳过/)
    assert.match(r.detail, /alice-self\/tools\.yml 解析失败/)
    assert.equal(r.checkedDomains, 21, '坏的 alice-self tools.yml 被跳过；config 14 + 有效 tools 11 − 覆盖 4 = 21')
  } finally {
    rmSync(s.root, { recursive: true, force: true })
  }
})

test('非默认布局：patch 带 BOM 也能解析；缺 domains 键按空映射处理并与 tools.yml 合并', () => {
  const root = mkdtempSync(join(tmpdir(), 'pf-domains-nodom-'))
  try {
    const profileDir = join(root, 'home', 'profiles', 'web')
    mkdirSync(profileDir, { recursive: true })
    const patch = [
      '- insert:',
      '    - id: preset-alice-v4',
      '      config:',
      '        plugins:',
      '          - id: toolface',
      '            name: dsh-agent-toolface',
      '            config:',
      '              mode: domain',
    ].join('\n')
    writeFileSync(join(profileDir, 'cordis.patch.yml'), '\uFEFF' + patch + '\n', 'utf8')
    const skillRoot = join(root, 'skills')
    mkdirSync(join(skillRoot, 'app-platform'), { recursive: true })
    writeFileSync(join(skillRoot, 'app-platform', 'tools.yml'), toolsYmlText(['wsl_env', 'wsl_path']), 'utf8')
    const r = toolDomainHealthCheck({
      workspace: join(root, 'ws'), dshHome: join(root, 'home'), profile: 'web',
      toolDomainHealth: { skillRoots: [skillRoot] },
    })
    assert.equal(r.status, 'ok', r.detail)
    assert.equal(r.checkedDomains, 1)
    assert.deepEqual(r.mergedDomains, { 'app-platform': ['wsl_env', 'wsl_path'] })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
