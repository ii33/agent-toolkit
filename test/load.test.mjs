/**
 * 装载测试：用假的 ctx 按每个 preset 的能力数组真实调用 apply，
 * 并按 harness 支持的 JSON Schema 子集校验每个工具定义。
 *
 * 它替代了"装进 profile 才发现挂载失败"的反馈回路：
 *   - 能力名写错 → 这里就抛；
 *   - output.schema 用了不支持的键（harness 会 assertSupportedJsonSchema 拒绝并让 preset 挂载失败）→ 这里就报；
 *   - 工具缺 name/description/parameters/render → 这里就报。
 *
 * 运行：node test/load.test.mjs
 */
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// **必须在 import 插件模块之前**把状态目录指到临时目录：
// apply() 会写 effective.json（生效快照），不隔离就会把仓库里真实的快照
// 覆盖成测试用的能力组合（实测发生过：真实快照变成了 enabled:['fs']）。
// 注意 ESM 的 import 会被提升，所以这里用动态 import 保证顺序。
process.env.DSH_AGENTKIT_STATE_DIR = mkdtempSync(join(tmpdir(), 'agentkit-load-'))

const { shippedGenericCapabilities } = await import('./deps.mjs')
const { apply } = await import('../index.js')
const guardModule = await import('../tools/guard.js')
  const {
    BANNED_TOOL_NAMES, JOB_WAIT_LIMIT_MS, SHELL_WAIT_LIMIT_S,
    SLEEP_BUDGET_MAX_CALLS, SLEEP_BUDGET_MAX_SECONDS, SLEEP_BUDGET_WINDOW_MS,
    denyReasonFor, jobWaitReason, planModeShellReason, sleepBudgetExceeded,
    sleepSecondsIn, sleepWaitReason, standaloneWaitSeconds
  } = guardModule

/** harness 支持的 schema 子集（dsh-tools 的 JsonSchemaNode）。 */
const ALLOWED_KEYS = new Set([
  'type', 'oneOf', 'properties', 'required', 'additionalProperties',
  'items', 'enum', 'const', 'description', 'title', 'default', 'examples'
])
const ALLOWED_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'])

/** 递归校验一个 schema 节点只使用受支持的键。 */
function checkSchema(node, path, violations) {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) {
    violations.push(`${path} 必须是对象`)
    return
  }
  for (const key of Object.keys(node)) {
    if (!ALLOWED_KEYS.has(key)) violations.push(`${path}.${key} 不在支持子集内`)
  }
  if (node.type !== undefined && !ALLOWED_TYPES.has(node.type)) violations.push(`${path}.type=${node.type} 非法`)
  if (node.required !== undefined) {
    if (!Array.isArray(node.required) || node.required.some((name) => typeof name !== 'string')) {
      violations.push(`${path}.required 必须是字符串数组（DSL 的 required:true 已被 defineTool 转换，手写定义要用数组）`)
    }
  }
  if (node.properties !== undefined) {
    if (typeof node.properties !== 'object' || Array.isArray(node.properties)) violations.push(`${path}.properties 必须是对象`)
    else for (const [key, child] of Object.entries(node.properties)) checkSchema(child, `${path}.properties.${key}`, violations)
  }
  if (node.items !== undefined) checkSchema(node.items, `${path}.items`, violations)
  if (node.oneOf !== undefined) {
    if (!Array.isArray(node.oneOf)) violations.push(`${path}.oneOf 必须是数组`)
    else node.oneOf.forEach((child, index) => checkSchema(child, `${path}.oneOf[${index}]`, violations))
  }
}

/**
 * 装载组合。
 *
 * `generic` 直接取自出货 `cordis.patch.yml`（唯一真源，见 test/deps.mjs 的
 * shippedGenericCapabilities）—— 这里不再另抄一份清单，避免三方打架。
 * 其余是覆盖不同能力子集的**合成组合**，只用于验证装载逻辑本身，不是出货预设
 * （当前 profile 只保留 generic 一个）。
 */
const GENERIC_CAPABILITIES = shippedGenericCapabilities()
const PRESETS = {
  generic: GENERIC_CAPABILITIES,
  'coverage-a': ['fs', 'split', 'run', 'sh', 'env', 'doc', 'img', 'sftp', 'tasks', 'guard'],
  'coverage-b': ['fs', 'split', 'run', 'sh', 'env', 'doc', 'img', 'tasks', 'guard'],
  'coverage-c': ['fs', 'run', 'sh', 'env', 'doc', 'img', 'sftp', 'tasks', 'guard'],
  'coverage-d': ['fs', 'run', 'sh', 'doc', 'img', 'tasks', 'guard'],
  'coverage-e': ['fs', 'run', 'sh', 'doc', 'sftp', 'tasks', 'guard']
}

/** 每个能力应当注册的工具名。 */
const EXPECTED = {
  fs: ['read', 'read_many', 'write', 'edit', 'list_dir'],
  split: ['split_file'],
  run: ['run'],
  sh: ['sh'],
  pwsh: ['pwsh'],
  env: ['pip_install', 'env_setup'],
  proxy: ['net_check'],
  doc: ['ocr_doc', 'merge_files', 'pack'],
  img: ['read_image', 'image_info', 'crop_image', 'resize_image'],
  sftp: ['sftp_hosts', 'search_remote'],
  tasks: ['plan_init', 'task_update', 'task_show', 'stage_set'],
  preset: ['preset_create', 'preset_list', 'preset_delete', 'preset_inject', 'preset_eject'],
  guard: []
}

/** 造一个足够让 apply() 跑起来的假 ctx，并收集注册结果。 */
function fakeCtx() {
  const state = { tools: [], contexts: [], listeners: [], logs: [] }
  const ctx = {
    tools: { register: (definition) => { state.tools.push(definition); return () => {} } },
    systemPrompt: { context: (entry) => { state.contexts.push(entry); return () => {} } },
    on: (event, listener) => { state.listeners.push({ event, listener }); return () => {} },
    effect: (fn) => fn(),
    get: () => undefined,
    logger: { info: (line) => state.logs.push(line) },
    waterfall: async () => undefined,
    emit: () => {}
  }
  return { ctx, state }
}

let passed = 0
function check(name, fn) {
  fn()
  passed += 1
  console.log(`  ok  ${name}`)
}

console.log('load')

for (const [preset, capabilities] of Object.entries(PRESETS)) {
  check(`preset ${preset} 装载 ${capabilities.length} 个能力`, () => {
    const { ctx, state } = fakeCtx()
    apply(ctx, { tools: capabilities })
    const names = state.tools.map((tool) => tool.name)
    const expected = capabilities.flatMap((name) => EXPECTED[name])
    assert.deepEqual([...names].sort(), [...expected].sort(), `${preset} 注册的工具名不符`)
    assert.equal(state.logs.length, 2, '挂载日志 + 生效摘要各一行')
    assert.match(state.logs[0], /agent-toolkit: tools = /)
    // 生效摘要让"开关有没有真的生效"在日志里可见，而不是只剩一句"已保存"
    assert.match(state.logs[1], /agent-toolkit: 生效工具 \d+ 个/)
    assert.match(state.logs[1], /快照 /)
  })
}

check('出货 generic 的能力清单与 index.js 的能力表一致', () => {
  assert.deepEqual(
    [...GENERIC_CAPABILITIES].sort(),
    Object.keys(EXPECTED).sort(),
    'cordis.patch.yml 的 generic 与 index.js 的 CAPABILITIES 必须一一对应（新增能力别忘了挂进出货预设）'
  )
})

check('所有工具定义结构合法且 schema 在支持子集内', () => {
  const { ctx, state } = fakeCtx()
  apply(ctx, { tools: Object.keys(EXPECTED) })
  assert.ok(state.tools.length > 0, '应当注册了工具')
  for (const tool of state.tools) {
    assert.equal(typeof tool.name, 'string', 'name 必须是字符串')
    assert.ok(tool.name.length > 0, 'name 不能为空')
    assert.equal(typeof tool.description, 'string', `${tool.name} 缺少 description`)
    assert.ok(tool.description.length > 0, `${tool.name} description 为空`)
    assert.equal(typeof tool.execute, 'function', `${tool.name} 缺少 execute`)
    const violations = []
    checkSchema(tool.parameters, `${tool.name}.parameters`, violations)
    checkSchema(tool.output?.schema, `${tool.name}.output.schema`, violations)
    assert.deepEqual(violations, [], `${tool.name} schema 违规：\n${violations.join('\n')}`)
    assert.equal(typeof tool.output?.render, 'function', `${tool.name} 缺少 output.render`)
    assert.equal(tool.output.schema.type, 'object', `${tool.name} 的 output.schema 必须是对象根`)
  }
})

check('未知能力会直接报错（不静默忽略）', () => {
  const { ctx } = fakeCtx()
  assert.throws(() => apply(ctx, { tools: ['fs', 'nope'] }), /未知能力 nope/)
})

check('空 tools 数组会报错', () => {
  const { ctx } = fakeCtx()
  assert.throws(() => apply(ctx, { tools: [] }), /非空数组/)
})

check('不传 config 时挂载全部能力', () => {
  const { ctx, state } = fakeCtx()
  apply(ctx)
  const names = state.tools.map((tool) => tool.name).sort()
  const all = Object.values(EXPECTED).flat().sort()
  assert.deepEqual(names, all)
})

check('tasks 能力注册了面板注入与 agent 监听', () => {
  const { ctx, state } = fakeCtx()
  apply(ctx, { tools: ['tasks'] })
  const panels = state.contexts.filter((entry) => entry.name === 'doc-pipeline:panel')
  assert.equal(panels.length, 1)
  assert.equal(typeof panels[0].text, 'function')
  assert.equal(panels[0].text({ scope: {} }), '', '无账本时面板应为空串')
  assert.ok(state.listeners.some((entry) => entry.event === 'agent/created'))
})

check('能力清单注册为系统提示词上下文（避免模型靠试探猜能力开关）', () => {
  const { ctx, state } = fakeCtx()
  apply(ctx, { tools: ['fs', 'sh'] })
  const capabilityContext = state.contexts.find((entry) => entry.name === 'agentkit:capabilities')
  assert.ok(capabilityContext !== undefined, '应注册 agentkit:capabilities 上下文')
  assert.equal(capabilityContext.order, 110)
  assert.equal(typeof capabilityContext.text, 'function', '必须是动态 text：静态字符串会让关掉的能力一直留在旧会话里')
  const text = capabilityContext.text({ scope: {} })
  assert.match(text, /- fs: read, read_many, write, edit, list_dir/)
  assert.doesNotMatch(text, /- sftp:/, '未启用的能力不应出现')
})

check('仅 guard 时仍注册清单上下文（承载纪律条款）', () => {
  const { ctx, state } = fakeCtx()
  apply(ctx, { tools: ['guard'] })
  const found = state.contexts.filter((entry) => entry.name === 'agentkit:capabilities')
  assert.equal(found.length, 1, '纪律条款必须始终出现，即使本插件没挂任何工具')
  assert.match(found[0].text({ scope: {} }), /纪律：发现工具行为与描述不符/)
})

check('guard 能力注册 agent/created 监听', () => {
  const { ctx, state } = fakeCtx()
  apply(ctx, { tools: ['guard'] })
  assert.equal(state.tools.length, 0)
  assert.ok(state.listeners.some((entry) => entry.event === 'agent/created'))
})

check('禁令名单绝不能命中本工具集自己的工具（否则自家 shell 会被自己拦掉）', () => {
  const { ctx, state } = fakeCtx()
  apply(ctx, { tools: Object.keys(EXPECTED) })
  const ownNames = state.tools.map((tool) => tool.name)
  const collisions = ownNames.filter((name) => BANNED_TOOL_NAMES.includes(name))
  assert.deepEqual(collisions, [], `禁令名单与本工具集冲突：${collisions.join(', ')}`)
  // 明确断言：pwsh（PowerShell 7）与 sh（bash）必须放行
  assert.equal(BANNED_TOOL_NAMES.includes('pwsh'), false)
  assert.equal(BANNED_TOOL_NAMES.includes('sh'), false)
  // 明确断言：Windows PowerShell 5.1 与 cmd 必须禁用
  assert.equal(BANNED_TOOL_NAMES.includes('powershell'), true)
  assert.equal(BANNED_TOOL_NAMES.includes('cmd'), true)
})

check('禁 shell：禁 powershell/cmd，放行 pwsh/sh', () => {
  assert.equal(typeof denyReasonFor('powershell', true), 'string')
  assert.equal(typeof denyReasonFor('cmd', true), 'string')
    // 终端类工具曾被一并禁用（那时它们不可控）；持久终端成为官方 bundle 后解禁：
    // 现在终端只在**计划模式**下被拦（见 PLAN_MODE_SHELL_TOOLS），普通模式放行。
    assert.equal(denyReasonFor('terminal_open', true), undefined)
    assert.equal(denyReasonFor('terminal_send', true), undefined)
    assert.equal(typeof planModeShellReason('terminal_open', true), 'string')
    assert.equal(typeof planModeShellReason('terminal_send', true), 'string')
    assert.equal(planModeShellReason('terminal_read', true), undefined)
    assert.equal(planModeShellReason('terminal_close', true), undefined)
  assert.equal(denyReasonFor('pwsh', true), undefined)
  assert.equal(denyReasonFor('sh', true), undefined)
  assert.equal(denyReasonFor('run', true), undefined)
})

check('自家工具名永不与禁令冲突（写工具已用内置名 read/write/edit）', () => {
  for (const name of ['read', 'write', 'edit', 'list_dir', 'sh', 'pwsh', 'run', 'read_image', 'write_text', 'edit_text']) {
    assert.equal(denyReasonFor(name), undefined, `${name} 不应被禁`)
  }
  assert.equal(typeof denyReasonFor('powershell'), 'string')
  assert.equal(typeof denyReasonFor('cmd'), 'string')
})

check('宿主行（settingsOnly）不注册任何工具，只承载设置页', () => {
  const { ctx, state } = fakeCtx()
  apply(ctx, { settingsOnly: true, capabilities: { fs: true } })
  assert.equal(state.tools.length, 0)
})

check('设置页的全局闸门与 preset 行的 tools 取交集', () => {
  const { ctx, state } = fakeCtx()
  ctx.get = (name) => (name === 'settings'
    ? { describe: () => [{ ns: 'agentkit', value: { capabilities: { fs: true, sh: true } } }] }
    : undefined)
  apply(ctx, { tools: ['fs', 'run', 'sh'] })
  assert.deepEqual(state.tools.map((tool) => tool.name).sort(), ['edit', 'list_dir', 'read', 'read_many', 'sh', 'write'])
})

console.log('计划模式下禁用 shell')

await check('计划模式开启时 sh / pwsh / run 被拒，读写与检索照常', () => {
  // 计划模式的定义是「只做只读探索」，但 sh 里一句重定向就能改进度 —— 实测模型
  // 在探索阶段很容易为了「看一眼」执行带副作用的命令，所以直接禁掉 shell 能力。
  const { planModeShellReason } = guardModule
  // 名单要覆盖出货工具名（bash）与本工具集的名字（sh/pwsh/run）：
  // standard 预设里出货 bash 与本工具集的 sh 可能同时存在，漏一个就等于没拦。
  for (const name of ['sh', 'bash', 'pwsh', 'run', 'shell', 'cmd', 'powershell']) {
    assert.equal(typeof planModeShellReason(name, true), "string", `${name} 在计划模式下应被拒绝`)
    assert.equal(planModeShellReason(name, false), undefined, `${name} 在普通模式下应放行`)
  }
  for (const name of ['read', 'grep', 'glob', 'list_dir', 'web_fetch', 'edit']) {
    assert.equal(planModeShellReason(name, true), undefined, `${name} 不应被计划模式拦截`)
  }
})

await check('拒绝理由要给出可行替代，而不是只说不行', () => {
  const { planModeShellReason } = guardModule
  const reason = planModeShellReason('sh', true)
  assert.match(reason, /read/)
  assert.match(reason, /grep|glob|list_dir/)
  assert.match(reason, /退出计划模式/)
})

await check('既有的 cmd / powershell 禁令不受计划模式影响', () => {
  const { denyReasonFor, planModeShellReason } = guardModule
  for (const name of ['cmd', 'powershell']) {
    assert.equal(typeof denyReasonFor(name), "string", `${name} 任何时候都应被拒`)
    assert.equal(planModeShellReason(name, false), undefined, "计划的开关不应改变这条")
  }
})

console.log('计划模式状态以会话日志为准')

await check('plan/mode 事件决定状态，退出后立刻恢复', async () => {
  const { planModeActive } = await import('../lib/plan-mode-state.js')
  const events = [{ type: 'turn/start', data: {} }]
  const session = { seq: 1, ownEvents: () => events }
  const agent = { session }
  const add = (event) => { events.push(event); session.seq += 1 }

  // 没进过计划模式 → false；进入 → true；退出 → 立刻回到 false。
  // 这一条防的是「退出后仍被禁」：曾用 exit_plan_mode 的工具准入当判据，
  // 而该准入是粘性的（进过就永久留在集合里），导致退出后 shell 仍被拦。
  assert.equal(planModeActive(agent), false)
  add({ type: 'plan/mode', data: { active: true } })
  assert.equal(planModeActive(agent), true)
  add({ type: 'tool/call', data: {} })
  assert.equal(planModeActive(agent), true)
  add({ type: 'plan/mode', data: { active: false } })
  assert.equal(planModeActive(agent), false)
})

await check('无法判定时返回 undefined（让调用方回退，而不是猜）', async () => {
  const { planModeActive } = await import('../lib/plan-mode-state.js')
  assert.equal(planModeActive({}), undefined)
  assert.equal(planModeActive({ session: { seq: 1 } }), undefined)
})

console.log('计划模式自动注入 grill-me 技能')

await check('注入段落只在计划模式下有正文', async () => {
  const { applyPlanGrill } = await import('../lib/plan-grill.js')
  const sections = []
  const fakeCtx = {
    systemPrompt: { section: (def) => { sections.push(def); return () => {} }, getSectionOrder: () => 500 },
    effect: (fn) => fn()
  }
  applyPlanGrill(fakeCtx)
  assert.equal(sections.length, 1, '应注册一个段落')
  assert.equal(sections[0].name, 'agentkit:plan-grill')

  const events = [{ type: 'turn/start', data: {} }, { type: 'plan/mode', data: { active: true } }]
  const agent = { session: { seq: 2, ownEvents: () => events } }
  const injected = sections[0].text({ agent })
  assert.ok(injected.length > 300, `计划模式下应注入正文，实际 ${injected.length} 字符`)
  assert.match(injected, /grill-me/)

  // 退出计划模式后必须立刻变空：否则盘问纪律会一直压在普通对话上。
  events.push({ type: 'plan/mode', data: { active: false } })
  const exited = { session: { seq: 3, ownEvents: () => events } }
  assert.equal(sections[0].text({ agent: exited }), '')
  assert.equal(sections[0].text({}), '')
})

  await check('技能正文去掉 frontmatter 且能读回', async () => {
    const { readSkillBody, stripFrontmatter } = await import('../lib/plan-grill.js')
    assert.equal(stripFrontmatter('---\nname: x\n---\n\n正文').trim(), '正文')
    const body = readSkillBody()
    assert.ok(body.length > 200, '应读到技能正文')
    assert.equal(body.startsWith('---'), false)
  })

  await check('后台作业：长等待被拒，短等待与后台调用放行', async () => {
    // 全库实测：3446 次 job_output(wait:true) 里 3406 次 timeout_ms > 60s，
    // 平均 674 秒 —— 会话被"等待"钉死，而设计上作业完成会自动唤醒。
    assert.equal(JOB_WAIT_LIMIT_MS, 60_000)

    const longWait = jobWaitReason('job_output', { wait: true, timeout_ms: 600_000 })
    assert.equal(typeof longWait, 'string', '超过 60 秒的等待必须被拒绝')
    assert.match(longWait, /不得超过 60 秒/)
    assert.match(longWait, /自动唤醒/, '拒绝理由要给出正确做法，不能只说不行')

    assert.equal(jobWaitReason('job_output', { wait: true, timeout_ms: 60_000 }), undefined, '恰好 60 秒放行')
    assert.equal(jobWaitReason('job_output', { wait: true }), undefined, '不传 timeout_ms 时默认 30 秒，放行')
    assert.equal(jobWaitReason('job_output', { timeout_ms: 600_000 }), undefined, '不带 wait 的调用不阻塞，不该拦')
    assert.equal(jobWaitReason('job_output', { wait: false, timeout_ms: 600_000 }), undefined)
    assert.equal(jobWaitReason('pwsh', { wait: true, timeout_ms: 600_000 }), undefined, '只拦 job_output')
    assert.equal(typeof jobWaitReason('job_output', { wait: true, timeout_ms: '900000' }), 'string', '字符串数字也要按毫秒解析')
    assert.equal(jobWaitReason('job_output', { wait: true, timeout_ms: 'abc' }), undefined, '非法值不拦（交给工具自己报参数错误）')
  })

  await check('禁止用 sleep 干等：纯等待被拒，轮询与真实工作放行', async () => {
    // 模型常用的阻塞姿势：sleep 60 / Start-Sleep -Seconds 120，
    // 而作业完成会主动唤醒（实测 20 秒作业在无人查询时自动推送结果）。
    assert.equal(SHELL_WAIT_LIMIT_S, 15)

    const longSleep = sleepWaitReason('sh', { command: 'sleep 60' })
    assert.equal(typeof longSleep, 'string', 'sleep 60 必须被拒绝')
    assert.match(longSleep, /不要用 sleep 干等/)
    assert.match(longSleep, /自动唤醒/, '拒绝理由要给出替代做法')

    assert.equal(typeof sleepWaitReason('pwsh', { command: 'Start-Sleep -Seconds 120' }), 'string')
    assert.equal(typeof sleepWaitReason('sh', { command: 'sleep 30 && echo done' }), 'string', '后面跟一句 echo 仍算纯等待')
    // run 是 argv 直连：真正的干等写作 program:'sleep', args:['30']。
    assert.equal(typeof sleepWaitReason('run', { program: 'sleep', args: ['30'] }), 'string')
    assert.equal(sleepWaitReason('run', { program: 'python', args: ['train.py'] }), undefined)

    assert.equal(sleepWaitReason('sh', { command: 'sleep 0.5' }), undefined, '短 sleep 放行')
    assert.equal(sleepWaitReason('sh', { command: 'cd /c/a && sleep 5 && ls' }), undefined, '脚本里的短 sleep 放行')
    assert.equal(sleepWaitReason('sh', { command: 'while ! test -f ok; do sleep 5; done' }), undefined, '轮询循环放行')
    assert.equal(sleepWaitReason('sh', { command: 'scp a host:/b; sleep 20; ssh host ls' }), undefined, '有真实工作时放行')
    assert.equal(sleepWaitReason('job_output', { command: 'sleep 60' }), undefined, '只拦 shell 工具')
    assert.equal(standaloneWaitSeconds(undefined), 0)
  })

  await check('跨轮次 sleep 预算：连跑「睡一下再 ssh 查」会被拦', async () => {
    // 实测的坏习惯：`sleep 13; timeout 60 ssh … tail log` 连跑十几次查下载进度。
    // 单次都有"真实工作"（ssh），纯等待规则会放行，但它把整轮会话钉住了。
    const pollCommand = 'sleep 13; timeout 60 ssh -o ConnectTimeout=20 host tail -1 log'
    assert.equal(sleepSecondsIn(pollCommand), 13)
    assert.equal(sleepSecondsIn('ls -la'), 0)
    assert.equal(sleepSecondsIn('Start-Sleep -Milliseconds 500'), 0.5)

    assert.equal(SLEEP_BUDGET_MAX_CALLS, 3)
    assert.equal(SLEEP_BUDGET_MAX_SECONDS, 30)
    assert.equal(SLEEP_BUDGET_WINDOW_MS, 10 * 60_000)

    const now = Date.now()
    const history = []
    const results = []
    for (let i = 1; i <= 4; i += 1) {
      history.push({ at: now - (4 - i) * 30_000, seconds: 13 })
      results.push(sleepBudgetExceeded(history, now))
    }
    assert.equal(results[0].exceeded, false, '第 1 次放行')
    assert.equal(results[1].exceeded, false, '第 2 次放行')
    assert.equal(results[2].exceeded, true, '第 3 次累计 39 秒，必须拦')
    assert.equal(results[3].count, 4)
    // 窗口外的旧记录不算数：否则一次长 sleep 会让会话永久被拦。
    assert.equal(sleepBudgetExceeded([{ at: now - SLEEP_BUDGET_WINDOW_MS - 1, seconds: 600 }], now).exceeded, false)
  })

  console.log(`\n${passed} 项通过`)
