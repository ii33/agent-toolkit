/**
 * 工具可用性改造的自测：
 *   - read 默认不带行号（正文可直接进 edit 的 old_string）
 *   - edit-observation 只放行 FS_NOT_OBSERVED，其它拒绝原样抛
 *   - 能力清单上下文按启用项渲染，全关时为空
 * 运行：node test/tooling-ergonomics.test.mjs
 */
import assert from 'node:assert/strict'
import { applyEditObservation } from '../lib/edit-observation.js'
import { applyCapabilitiesContext, renderCapabilities } from '../lib/capabilities-context.js'

let passed = 0
function check(name, fn) {
  fn()
  passed += 1
  console.log(`  ok  ${name}`)
}

async function acheck(name, fn) {
  await fn()
  passed += 1
  console.log(`  ok  ${name}`)
}

/** 最小 ctx：只提供 on/effect，用来观察瀑布包装行为。 */
function miniCtx() {
  const listeners = []
  const ctx = {
    on(event, listener) {
      listeners.push([event, listener])
      return () => {}
    },
    effect(fn) { fn() }
  }
  return { ctx, listeners }
}

console.log('edit-observation')

await acheck('FS_NOT_OBSERVED 被放行成 undefined（不加版本前提）', async () => {
  const { ctx, listeners } = miniCtx()
  assert.equal(applyEditObservation(ctx), true)
  const [, listener] = listeners.find(([e]) => e === 'fs/edit-intent')
  const gate = async () => {
    const error = new Error('edit requires reading "a.txt" first')
    error.code = 'FS_NOT_OBSERVED'
    throw error
  }
  assert.equal(await listener({ displayPath: 'a.txt' }, {}, gate), undefined)
})

await acheck('观测到的版本原样透传', async () => {
  const { ctx, listeners } = miniCtx()
  applyEditObservation(ctx)
  const [, listener] = listeners.find(([e]) => e === 'fs/edit-intent')
  assert.deepEqual(await listener({}, {}, async () => ({ version: 42 })), { version: 42 })
})

await acheck('FS_NOT_FOUND 继续抛出（不能靠放宽绕过存在性检查）', async () => {
  const { ctx, listeners } = miniCtx()
  applyEditObservation(ctx)
  const [, listener] = listeners.find(([e]) => e === 'fs/edit-intent')
  const gate = async () => { const e = new Error('not found'); e.code = 'FS_NOT_FOUND'; throw e }
  await assert.rejects(() => listener({}, {}, gate), /not found/)
})

await acheck('沙箱拒绝继续抛出', async () => {
  const { ctx, listeners } = miniCtx()
  applyEditObservation(ctx)
  const [, listener] = listeners.find(([e]) => e === 'fs/edit-intent')
  const gate = async () => { const e = new Error('sandbox denied'); e.code = 'FS_SANDBOX_DENIED'; throw e }
  await assert.rejects(() => listener({}, {}, gate), /sandbox denied/)
})

await acheck('没有 on() 的上下文安全降级', () => {
  assert.equal(applyEditObservation({}), false)
})

console.log('\ncapabilities-context')

check('列出已启用能力的工具名', () => {
  const text = renderCapabilities(['fs', 'sh', 'tasks'])
  assert.match(text, /- fs: read, read_many, write, edit, list_dir/)
  assert.match(text, /- sh: sh/)
  assert.match(text, /- tasks: plan_init/)
  assert.doesNotMatch(text, /- sftp:/)
})

check('全关时为空串（不产生提示词）', () => {
  assert.equal(renderCapabilities([]), '')
  assert.equal(renderCapabilities(undefined), '')
  // 注意：['guard'] 不再为空 —— guard 不注册工具，但纪律条款仍要出现，见下方专项用例。
})

check('传入注册报告时只列实际注册成功的工具', () => {
  // fs 能力声明 5 个工具，但 write 被让出（出货工具占用）、list_dir 重入跳过
  const report = { registered: ['read', 'read_many', 'edit'], takenOver: [], yielded: ['write'], reentrant: ['list_dir'] }
  const text = renderCapabilities(['fs'], report)
  assert.match(text, /- fs: read, read_many, edit/)
  assert.doesNotMatch(text, /write/, '被让出的工具不能出现在提示词里')
  assert.doesNotMatch(text, /list_dir/, '重入跳过的工具不能出现在提示词里')
})

check('能力被关闭时该能力整行消失', () => {
  const report = { registered: ['read', 'edit', 'sh'], takenOver: [], yielded: [], reentrant: [] }
  const text = renderCapabilities(['fs', 'sh'], report)
  assert.match(text, /- fs: read, edit/)
  assert.match(text, /- sh: sh/)
  assert.doesNotMatch(text, /- sftp:/)
  assert.doesNotMatch(text, /- tasks:/)
})

check('某能力的工具全被让出时整行不出现', () => {
  const report = { registered: [], takenOver: [], yielded: ['read', 'read_many', 'write', 'edit', 'list_dir'], reentrant: [] }
  const text = renderCapabilities(['fs'], report)
  assert.doesNotMatch(text, /- fs:/, '全被让出时不应列出 fs 行')
  assert.match(text, /纪律：发现工具行为与描述不符/, '但纪律条款仍要在')
})

check('接管（takenOver）的工具算作可用', () => {
  const report = { registered: [], takenOver: ['read'], yielded: [], reentrant: [] }
  assert.match(renderCapabilities(['fs'], report), /- fs: read/)
})

console.log('\napplyCapabilitiesContext 动态性')

check('注册的 text 是函数且每次按当前能力重算', () => {
  const registered = []
  const ctx = { systemPrompt: { context: (entry) => registered.push(entry) } }
  assert.equal(applyCapabilitiesContext(ctx, ['fs', 'sh']), true)
  const entry = registered[0]
  assert.equal(entry.name, 'agentkit:capabilities')
  assert.equal(typeof entry.text, 'function', '必须动态求值：静态字符串会把已关闭的能力留在旧会话提示词里')
  const first = entry.text({ scope: {} })
  assert.match(first, /- sh: sh/)
  // 模拟"能力被关掉"后重新渲染（旧会话下一轮）
  const narrower = renderCapabilities(['fs'])
  assert.doesNotMatch(narrower, /- sh:/)
})

check('能力全关时不注册上下文', () => {
  const registered = []
  const ctx = { systemPrompt: { context: (entry) => registered.push(entry) } }
  // guard 不注册任何工具，但纪律条款仍要挂上 → 返回 true
  assert.equal(applyCapabilitiesContext(ctx, ['guard']), true)
  assert.equal(registered.length, 1)
  assert.match(registered[0].text({ scope: {} }), /纪律：发现工具行为与描述不符/)
  // 真正的"全关"（空数组）才不注册
  assert.equal(applyCapabilitiesContext(ctx, []), false)
  assert.equal(registered.length, 1)
})

check('明确要求优先用工具而不是 shell', () => {
  const text = renderCapabilities(['fs'])
  assert.match(text, /不要用 cat\/head\/tail\/sed -n/)
  assert.match(text, /numbered: true/)
  assert.match(text, /不要用 sed -i/)
})

check('措辞限定作用域，不暗示"这是全部工具"', () => {
  const text = renderCapabilities(['fs', 'sh'])
  // 曾经写「其余能力未启用，不要尝试」，被模型读成"本会话工具全集"，
  // 据此误判 subagent / grep / glob / web_search 不可用而放弃委派。
  assert.doesNotMatch(text, /其余能力未启用/, '不能断言其它来源的工具不可用')
  assert.doesNotMatch(text, /不要尝试/, '不能阻止模型使用本清单之外的工具')
  assert.match(text, /仅描述本插件自己注册的工具/)
  assert.match(text, /其它来源的工具照常可用/)
  assert.match(text, /以你实际看到的工具列表为准/)
})

check('提示检索结果需用 path 限定范围', () => {
  const text = renderCapabilities(['fs'])
  assert.match(text, /glob \/ grep/)
  assert.match(text, /path 限定/)
  assert.match(text, /缓存目录|历史快照/, '要点明污染来源')
})

check('不为本插件不提供的工具写建议（如 grep）', () => {
  // grep/glob 由预设的 search-tools 行提供，不在本能力表里。
  // 早先写 has('grep') 恒为 false，那条建议永远不出现，还容易误导归属。
  const text = renderCapabilities(['fs', 'sh'])
  assert.doesNotMatch(text, /^- 搜内容用 grep/m, '不应声称 grep 是本插件的工具')
})

check('纪律条款：发现工具出错要及时提出', () => {
  const text = renderCapabilities(['fs'])
  // 一句话就够，不要展开成多行说教
  assert.match(text, /纪律：发现工具行为与描述不符/)
  assert.match(text, /立刻在回复里指出/, '要求主动上报')
  assert.match(text, /不要默默绕过去/, '点明具体的错误走法')
  const line = text.split('\n').find((l) => l.startsWith('纪律：'))
  assert.ok(line.endsWith('。'), '应当是一句话')
  assert.ok(line.length < 100, `应保持简短，实际 ${line.length} 字`)
})

check('纪律条款始终存在（本插件无工具时也出现）', () => {
  const report = { registered: [], takenOver: [], yielded: [], reentrant: [] }
  const text = renderCapabilities(['guard'], report)
  assert.match(text, /纪律：发现工具行为与描述不符/, 'guard 不注册工具，但纪律仍要出现')
})

check('空能力列表仍返回空串（不注册上下文）', () => {
  // 与"有 guard 但无工具"区分：完全没能力时不产生任何提示词
  assert.equal(renderCapabilities([]), '')
  assert.equal(renderCapabilities(undefined), '')
})


console.log('提示词渲染绝不能把宿主带崩')

check('apply 期渲染失败 → 跳过注入，不抛出', () => {
  // 这段在 apply() 里跑，抛出去会打断整个预设挂载。
  const bad = new Proxy(['fs'], { get(t, p) { if (p === 'length') throw new Error('boom'); return t[p] } })
  const warnings = []
  const ctx = {
    systemPrompt: { context: () => { throw new Error('不该走到这里') } },
    logger: { warn: (m) => warnings.push(m) }
  }
  assert.equal(applyCapabilitiesContext(ctx, bad, undefined), false)
  assert.ok(warnings.some((m) => m.includes('首次渲染失败')), '要留下日志')
})

check('text() 运行期失败 → 返回空串，不抛出', () => {
  // 这是每次请求组装时执行的函数（request/header 前后）。
  // 它一抛就可能把整轮请求乃至宿主进程带下去。
  const registered = []
  const ctx = { systemPrompt: { context: (e) => registered.push(e) }, logger: { warn() {} } }
  let armed = false
  const cap = new Proxy(['fs'], { get(t, p) { if (p === 'length' && armed) throw new Error('runtime boom'); return t[p] } })
  applyCapabilitiesContext(ctx, cap, undefined)
  armed = true
  assert.equal(registered.length, 1)
  assert.equal(registered[0].text({ scope: {} }), '', '失败时必须返回空串而不是抛出')
})

console.log('检索触发条件（只在 web_search 真的可用时出现）')

await check('web_search 可用 → 出现触发条件，且覆盖时效性与设计选型两类场景', () => {
  // 背景：近 7 天 975 个回合里含搜索的只有 1.3%，搜索后平均只抓 0.57 个页面。
  // 提示词原本没有任何"何时该搜"的条件，只有"搜了要引用"。
  const text = renderCapabilities(['fs'], undefined, { webSearch: true })
  assert.match(text, /web_search/u)
  assert.match(text, /最新版本/u, "要覆盖时效性事实")
  assert.match(text, /设计选型|已有方案|既有实现/u, "要覆盖开发与设计调研")
  assert.match(text, /web_fetch|抓 2–3 个来源|抓 2-3 个来源/u, "要要求搜完读正文")
})

await check('web_search 不可用 → 不出现该行（不指向不存在的工具）', () => {
  for (const options of [undefined, {}, { webSearch: false }]) {
    const text = renderCapabilities(['fs'], undefined, options)
    assert.equal(text.includes('web_search'), false, 'options=' + JSON.stringify(options) + ' 时不该出现')
  }
})

await check('探测抛错时按不可用处理，且不向上抛', () => {
  const registered = []
  const ctx = {
    systemPrompt: { context: (e) => registered.push(e) },
    tools: { get: () => { throw new Error('boom') } },
    logger: { warn() {} }
  }
  applyCapabilitiesContext(ctx, ['fs'], undefined)
  const text = registered[0].text({ scope: {}, toolSet: {} })
  assert.equal(text.includes('web_search'), false)
})

await check('探测到 web_search 时动态文本里带上触发条件', () => {
  const registered = []
  const ctx = {
    systemPrompt: { context: (e) => registered.push(e) },
    tools: { get: (name) => (name === 'web_search' ? { name } : undefined) },
    logger: { warn() {} }
  }
  applyCapabilitiesContext(ctx, ['fs'], undefined)
  const text = registered[0].text({ scope: {}, toolSet: {} })
  assert.match(text, /web_search/u)
})

await check('toolSet 形态不符时退回不带 toolSet 的查询（真实服务上踩过）', () => {
  // 真实 tools.get 实现是 toolSet === undefined ? view(scope).visible.get(name)
  //                                        : toolSet.view(scope).get(name)
  // 传一个没有 view 的 toolSet 会抛；不退回的话这一行永远不出现，等于静默失效。
  const registered = []
  const ctx = {
    systemPrompt: { context: (e) => registered.push(e) },
    tools: {
      get: (name, scope, toolSet) => {
        if (toolSet !== undefined) {
          if (typeof toolSet.view !== 'function') throw new TypeError('toolSet.view is not a function')
          return toolSet.view(scope).get(name)
        }
        return name === 'web_search' ? { name } : undefined
      }
    },
    logger: { warn() {} }
  }
  applyCapabilitiesContext(ctx, ['fs'], undefined)
  const text = registered[0].text({ scope: {}, toolSet: {} })
  assert.match(text, /web_search/u, '应当退回并命中')
})

console.log('web_fetch 的抓取路径（CDN 会拒抓，实测 31% 失败）')

await check('web_fetch 可用时提示改走 GitHub API，而不是 raw/CDN', () => {
  // 实测：近 14 天 96 次 web_fetch 失败 31%，27 次 404 里 13 次 raw.githubusercontent.com、
  // 1 次 cdn.jsdelivr.net；用官方 download_url 复测同样 404 —— 地址对、CDN 拒抓。
  const text = renderCapabilities(['fs'], undefined, { webFetch: true })
  assert.match(text, /api\.github\.com/u)
  assert.match(text, /raw\.githubusercontent\.com/u)
  assert.match(text, /cdn\.jsdelivr\.net/u)
})

await check('只有 web_search 时不提 raw 那条（避免无关噪音）', () => {
  const text = renderCapabilities(['fs'], undefined, { webSearch: true })
  assert.equal(text.includes('raw.githubusercontent.com'), false)
})

console.log(`\n${passed} 项通过`)
