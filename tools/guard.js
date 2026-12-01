/**
 * 结构化 shell 禁令。
 *
 * 禁的是 **Windows PowerShell 5.1（`powershell.exe`）、cmd 与终端控制类工具**：
 * 它们的引号解析、编码（GBK 控制台）与错误处理不可控。
 * 放行的是 **`pwsh`（PowerShell 7）** 与 **`sh`（bash）**——这两个是本工具集自己的工具。
 *
 * 关于"接管内置读写"：本工具集的写工具**直接使用内置的工具名** `read` / `write` / `edit`
 * （参数也用 `file_path`），所以接管是**按名字天然完成**的：
 *   - 同一层里再挂出货的 `@deepseek-ai/dsh-tool-fs` → 同名注册直接失败（fail loud，不会出现两条写路径）；
 *   - 若出货的 `read`/`write`/`edit` 挂在更外层的全局层 → 本插件的同名声明显蔽它（scoped shadows global）。
 * 因此这里**不再需要**用 guard 去拒绝 write/edit —— 那反而会把自家的工具拦掉
 * （load 测试里有专门的断言防这个回归）。
 *
 * guard 是单调的：注册之后任何调用都会在 pre-execute 之后被拒绝，别的插件放开不了。
 * 注册在**每个 agent 自己的 `agent.ctx`** 上，因此只作用于本 preset 的会话，
 * 不会把 cordis / standard 等模式一起禁掉。
 *
 * @module @local/dsh-agent-toolkit/guard
 */

import { planModeActive } from '../lib/plan-mode-state.js'
import { applyPlanGrill } from '../lib/plan-grill.js'

/** 只依赖工具注册表。 */
export const inject = ['tools']

/**
 * 一律拒绝的**工具名**。
 * 注意：这里绝不能出现本工具集自己的工具名（`sh` / `pwsh` / `read` / `write` / `edit` / …），
 * 否则 guard 会把自己家的工具也拦掉——load 测试里有专门的断言防这个回归。
 */
export const BANNED_TOOL_NAMES = [
  'powershell',
  'powershell_ise',
  'cmd',
  'cmd.exe',
  'shell',
  'bash'
]

/** 拒绝时给模型的可执行建议。 */
const REASON = '本 agent 禁用 Windows PowerShell 5.1 与 cmd（引号、编码与错误处理不可控）。'
  + '请改用 sh（bash，POSIX）、pwsh（PowerShell 7，UTF-8）或 run（argv 直连，不需要引号转义）。'

/**
 * 计划模式下**一并禁用**的 shell 工具。
 *
 * 计划模式的定义是"只做只读探索，不改文件、不执行会改动状态的命令"，
 * 但 `sh` / `pwsh` 里顺手一句 `> file`、`rm`、`git checkout` 就能改状态，
 * 而且模型在探索阶段很容易为了"看一眼"而执行带副作用的命令。
 * `run` 是 argv 直连，等价于任意进程执行，同样算 shell 能力。
 */
// 含终端类：terminal_open / terminal_send / terminal_signal / terminal_write 都会让
// 已在跑的终端里执行命令，计划模式下与 shell 同等对待；
// terminal_read / terminal_list / terminal_close 只读或收尾，不拦。
export const PLAN_MODE_SHELL_TOOLS = [
  'sh', 'bash', 'pwsh', 'run', 'shell', 'cmd', 'powershell',
  'terminal_open', 'terminal_send', 'terminal_signal', 'terminal_write'
]

/**
 * 计划模式下的 shell 拒绝理由（纯函数，便于自测）。
 *
 * @param {string} name - 工具名。
 * @param {boolean} active - 该 agent 当前是否处于计划模式。
 * @returns {string|undefined} 拒绝理由；undefined 表示放行。
 */
export function planModeShellReason(name, active) {
  if (active !== true) return undefined
  if (!PLAN_MODE_SHELL_TOOLS.includes(name)) return undefined
  return `计划模式下禁用 shell（${PLAN_MODE_SHELL_TOOLS.join(' / ')}）：计划模式只做只读探索，`
    + 'shell 一句重定向就能改动状态。'
    + '请改用 read / grep / glob / list_dir 读代码；需要外部资料用 web_search / web_fetch。'
    + '确认方案、退出计划模式后再执行命令。'
}

/**
 * 判断一个工具名是否应被拒绝（纯函数，便于自测）。
 * @param {string} name - 工具名。
 * @returns {string|undefined} 拒绝理由；undefined 表示放行。
 */
export function denyReasonFor(name) {
  return BANNED_TOOL_NAMES.includes(name) ? REASON : undefined
}

/**
 * 挂载 shell 禁令。
 * @param {object} ctx - preset 作用域的插件上下文。
 */
export function apply(ctx) {
  // 计划模式期间把 grill-me 正文直接注入系统提示：技能清单只有一句描述，
  // 模型是否调用 skill 取决于它自己的判断，而计划模式的提示词又压着不让推演。
  applyPlanGrill(ctx)

  const disposers = new Map()

  /**
   * 该 agent 是否处于计划模式。
   *
   * 读 `@deepseek-ai/dsh-plan-mode` 的 `planMode.get(agent)`，返回
   * `{ active, pending? }`：`active` 是已记录状态，`pending` 是本轮刚切换、
   * 下一步才生效的选择。两者都算"要在计划模式里"，否则用户刚点计划模式、
   * 同轮里 shell 仍会放行。
   *
   * 服务缺失（别的预设没挂计划模式）或任何异常一律按"不是计划模式"处理：
   * 这是加固手段，不能因为探测失败把普通会话的 shell 也禁掉。
   *
   * @param {object} agent - 发起调用的 agent。
   * @returns {boolean} 是否处于计划模式。
   */
  const inPlanMode = (agent, exec) => {
    // 首选：会话日志里的 plan/mode 事件（唯一直接、无歧义的状态源）。
    // 不查工具集合 —— exit_plan_mode 的准入是粘性的，表示"进过"而非"现在在"。
    const fromLog = planModeActive(agent)
    if (fromLog !== undefined) return fromLog
    // 回退：服务状态。作用域取不到服务时返回 undefined，按"不是计划模式"处理。
    try {
      const service = ctx.get('planMode')
      if (service === undefined || typeof service.get !== 'function') return false
      const state = service.get(agent)
      return state?.active === true || state?.pending === true
    } catch {
      return false
    }
  }

  // 插件卸载时清掉所有按 agent 注册的 guard。
  ctx.effect(() => () => {
    for (const dispose of disposers.values()) dispose()
    disposers.clear()
  }, 'agent-toolkit:ban-shell:cleanup')

  ctx.on('agent/created', ({ agent }) => {
    // `agent/created` 监听器抛错会让会话创建失败，所以这里任何意外都必须吞掉：
    // 禁令是加固手段，不是创建会话的前提条件。
    try {
      const agentCtx = agent?.ctx
      if (agentCtx?.tools === undefined) return
      const dispose = agentCtx.effect(
        () => agentCtx.tools.guard((exec) =>
          denyReasonFor(exec.name) ?? planModeShellReason(exec.name, inPlanMode(exec.agent ?? agent, exec))
        ),
        'agent-toolkit:ban-shell'
      )
      disposers.set(agent, dispose)
    } catch {
      /* 注册失败时退化为"只靠不挂载这些工具" */
    }
  })
}
