/**
 * 能力清单上下文：把「本会话实际挂上了哪些能力」写进系统提示词。
 *
 * 问题：generic 预设的能力是按需开关的（`tools: [...]` × 设置页闸门），但开关状态
 * 不在模型可观测范围内。会话开头模型不知道 `doc`/`img`/`split` 开没开，试探成本高于
 * 直接用 shell，于是退化成 `sh -c` 一把梭。
 *
 * 这里注册一条低优先级动态上下文，列出工具名与几个"用哪个"的选择建议。
 * 文本为空时不产生任何提示词（例如能力全关）。
 *
 * @module @local/dsh-agent-toolkit/capabilities-context
 */

/** 每行说明：能力 → 它注册出来的工具名。 */
const TOOL_NAMES = {
  fs: ['read', 'read_many', 'write', 'edit', 'list_dir'],
  sftp: ['sftp_hosts', 'search_remote'],
  run: ['run'],
  sh: ['sh'],
  pwsh: ['pwsh'],
  env: ['env_setup', 'pip_install'],
  proxy: ['net_check'],
  doc: ['ocr_doc', 'merge_files', 'pack'],
  split: ['split_file'],
  img: ['read_image', 'image_info', 'crop_image', 'resize_image'],
  tasks: ['plan_init', 'task_update', 'task_show', 'stage_set'],
  guard: [],
  preset: ['preset_create', 'preset_list', 'preset_delete', 'preset_inject', 'preset_eject']
}

/**
 * 纪律条款：描述可能不准，以实测为准。
 *
 * 为什么单独抽成常量：它不依赖任何具体能力，必须**始终**出现在 generic 会话里，
 * 包括本插件一个工具都没挂上的情况。它提供一条"怀疑通道"——
 * 即使某处清单或提示词写错了，接手者也会去实测，而不是照着错误描述做决策。
 */
const DISCIPLINE = '纪律：发现工具行为与描述不符，立刻在回复里指出（哪个工具、什么现象），不要默默绕过去。'

/**
 * 渲染能力清单文本。
 *
 * 只列**实际注册成功**的工具：注册层会把与出货工具撞名、或已被本插件注册过的
 * 定义让出（`tools/registry.js` 的 `yielded`/`reentrant`），这些工具在提示词里
 * 出现而实际不可用会把模型引向"工具不存在"的失败。
 *
 * @param {string[]} capabilities - 本次启用的能力名。
 * @param {{registered?: string[], takenOver?: string[]}} [report] - 注册层报告。
 *   省略时退回按能力表全量列出（供单测与无注册层场景）。
 * @param {{webSearch?: boolean}} [options] - 本会话是否可用 web_search（来自运行时探测）。
 * @returns {string} 提示词片段；无能力或全被让出时为空串。
 */
export function renderCapabilities(capabilities, report, options = {}) {
  if (!Array.isArray(capabilities) || capabilities.length === 0) return ''
  const available = report === undefined
    ? undefined
    : new Set([...(report.registered ?? []), ...(report.takenOver ?? [])])
  const lines = []
  for (const capability of capabilities) {
    const tools = TOOL_NAMES[capability]
    if (tools === undefined || tools.length === 0) continue
    const listed = available === undefined ? tools : tools.filter((tool) => available.has(tool))
    if (listed.length === 0) continue
    lines.push(`- ${capability}: ${listed.join(', ')}`)
  }
  // 即使本插件一个工具都没挂上（例如只开了 guard），这条纪律依然要出现：
  // 描述与实测不一致时先怀疑描述，是任何会话都适用的通则。
  if (lines.length === 0) return DISCIPLINE
  // 建议段落只针对**本插件自己提供**的工具。
  // `grep` / `glob` 由预设的 search-tools 行（@deepseek-ai/dsh-tool-fs-search）提供，
  // 不在本能力表里 —— 早先这里写 `has('grep')` 恒为 false，那条建议永远不会出现，
  // 还容易让人以为 grep 是本插件的工具。
  const has = (tool) => available === undefined || available.has(tool)
  const advice = []
  if (has('read')) {
    advice.push(`- 看文件用 read（默认不带行号，正文可直接作为 edit 的 old_string；要行号定位传 numbered: true），不要用 cat/head/tail/sed -n。`)
  }
  if (has('read_many')) advice.push('- 一次性看多个文件用 read_many，不要写 shell for 循环。')
  if (has('list_dir')) advice.push('- 列目录用 list_dir，不要用 ls/dir/Get-ChildItem。')
  const editors = ['edit', 'write'].filter(has)
  if (editors.length > 0) {
    advice.push(`- 改文件用 ${editors.join(' 或 ')}（字面量替换、保留行尾与字符集），不要用 sed -i / 重定向覆盖。`)
  }
  // 「描述可能不准」的怀疑通道：这条纪律比任何一处具体描述都重要。
  // 它保证即使某处清单/提示词写错，接手者也会去实测而不是照着错误描述做决策。
  advice.push('- 检索（glob / grep）会包含被忽略与隐藏的文件：枚举结果必须用 path 限定到真实源码目录，否则缓存目录与历史快照会污染清单。')
  // ssh 到 Windows 主机时，远端默认 shell 往往是 cmd。
  // cmd 里 `;` 不是分隔符：`echo A; whoami` 会把整串原样打印并返回 0 ——
  // 看起来成功、实际什么都没执行。这条实测踩过（一次 bench 结果因此作废）。
  if (has('sh') || has('pwsh')) {
    advice.push('- ssh 到 Windows 主机时远端默认是 cmd：`;` 不是命令分隔符，`echo A; whoami` 会整串输出并返回 0。串联命令用 `&&`，或改用远端 pwsh。')
  }
  // 检索触发条件。
  //
  // 背景（实测近 7 天 146 个会话 / 975 个回合 / 20852 次工具调用）：
  // web_search 只出现 21 次、含搜索的回合 1.3%、搜索后平均只抓 0.57 个页面。
  // 原因不是模型不会搜，而是提示词里**没有任何触发条件**：
  // 工具描述只说"能搜"，配套段落只讲安全与引用，没有"什么时候该搜"。
  // 所以这里补触发条件，而不是泛泛地说"可以搜索"。
  //
  // 必须两类场景都写上：时效性事实，以及开发/设计选型（只写前者，遇到
  // "有没有现成方案"这类问题时依然不会搜）。
  if (options.webSearch === true) {
    advice.push('- 要外部事实就先 web_search，别凭记忆：最新版本/价格/发布、以及开发与设计选型（业界已有方案、库、组件、既有实现）都算。搜索结果只是索引，不够就抓 2–3 个来源正文再下结论。')
  }
  // 实测（近 14 天 96 次 web_fetch，失败 31%）：27 次 404 里 13 次是
  // raw.githubusercontent.com、1 次是它的镜像 cdn.jsdelivr.net。
  // 本机直连：两个域名都 15s 超时，同一时刻 api.github.com 1.4s 返回 200。
  // 走本地 http 抓取器同样超时；但本地抓取器用 undici 全局 dispatcher，
  // 宿主进程带 NODE_USE_ENV_PROXY=1 + HTTPS_PROXY 时会走代理（实测：把代理指向
  // 一个不存在的端口，所有请求立刻 ECONNREFUSED），因此开代理即可到达。
  // 在线 API 走的是 DeepSeek 服务器侧网络，永远用不上本地代理。
  if (options.webFetch === true) {
    advice.push('- 抓 GitHub 文件用 `api.github.com/repos/<owner>/<repo>/contents/<path>`（JSON，含 base64 正文）：`raw.githubusercontent.com` 与 `cdn.jsdelivr.net` 在这个网络直连超时（实测 15s 无响应，而 api.github.com 1.4s 返回）。HuggingFace 同理，用 hf-mirror.com。')
  }
  return [
    // 措辞必须**限定作用域**：这段只描述 agentkit 自己挂了什么。
    // 早先写成「其余能力未启用，不要尝试」被读成"本会话的工具全集"，
    // 导致模型误判 subagent / grep / glob / web_search / job_* 不可用而放弃委派
    // （实测发生过：模型据此以为起不了子代理，自己串行干了本该并行的任务）。
    // 事实上这些工具来自 dsh-base 与其它出货插件，与这段清单无关。
    'agentkit 挂载的能力（仅描述本插件自己注册的工具；其它来源的工具照常可用，以你实际看到的工具列表为准）：',
    ...lines,
    ...(advice.length === 0 ? [] : ['', '优先用上面的工具，不要用 shell 代替它们：', ...advice]),
    '',
    DISCIPLINE
  ].join('\n')
}

/**
 * 把能力清单注册为动态上下文。
 *
 * 必须是**动态** `text` 函数而不是静态字符串：设置页改能力 → HMR 重载 → 已存在的
 * 会话仍持有旧上下文对象。静态字符串会把「已经关掉的能力」一直留在提示词里
 * （实测：设置页把 sftp/preset 关掉后，旧会话的提示词仍宣传两者）。
 *
 * @param {object} ctx - 预设作用域上下文。
 * @param {string[]} capabilities - 本次启用的能力。
 * @param {{registered?: string[], takenOver?: string[]}} [report] - 注册层报告；
 *   传入时只列实际可用的工具（推荐）。
 * @returns {boolean} 是否登记成功。
 */
export function applyCapabilitiesContext(ctx, capabilities, report) {
  // 首次渲染也要包住：它在 apply() 里执行，抛出去会打断整个预设的挂载。
  let initial
  try {
    initial = renderCapabilities(capabilities, report)
  } catch (error) {
    ctx?.logger?.warn?.(`agentkit: 能力清单首次渲染失败，跳过注入 —— ${error instanceof Error ? error.message : String(error)}`)
    return false
  }
  if (initial === '') return false
  if (typeof ctx?.systemPrompt?.context !== 'function') return false
  let warned = false
  /**
   * 本会话是否真的有 web_search。
   *
   * 与 `@deepseek-ai/dsh-tool-web` 自己的提示词段同一套探测方式
   * （它也在 `text({ scope, toolSet })` 里调 `ctx.tools.get(...)`）。
   * 探测不到就按"没有"处理：宁可这一行不出现，也不能让提示词指向不存在的工具。
   *
   * @param {object} [view] - systemPrompt 传入的 { scope, toolSet }。
   * @returns {boolean} 是否可用。
   */
  const hasTool = (name, view) => {
    const get = ctx.tools?.get
    if (typeof get !== 'function') return false
    try {
      if (get.call(ctx.tools, name, view?.scope, view?.toolSet) !== undefined) return true
    } catch {
      // toolSet 形态不符合预期时会抛；下面退回不带 toolSet 的查询。
    }
    try {
      return get.call(ctx.tools, name, view?.scope) !== undefined
    } catch {
      return false
    }
  }
  try {
    ctx.systemPrompt.context({
      name: 'agentkit:capabilities',
      // 110 与沙箱说明同档：在 persona 之后、任务面板之前。
      order: 110,
      // 每次组装都重新渲染：能力被关掉后，旧会话的下一轮提示词立刻不再提它。
      //
      // **绝不能让它抛出**：这段在每次请求组装时执行（request/header 前后），
      // 一旦抛异常就可能把整轮请求乃至宿主进程带下去。
      // 渲染失败就退回空串（等于不注入），并只警告一次，不影响对话继续进行。
      text: (view) => {
        try {
          return renderCapabilities(capabilities, report, {
            webSearch: hasTool('web_search', view),
            webFetch: hasTool('web_fetch', view)
          })
        } catch (error) {
          if (!warned) {
            warned = true
            ctx?.logger?.warn?.(`agentkit: 能力清单渲染失败，本轮不注入（不影响工具本身）—— ${error instanceof Error ? error.message : String(error)}`)
          }
          return ''
        }
      }
    })
    return true
  } catch {
    return false
  }
}
