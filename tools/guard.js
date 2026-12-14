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
 * `job_output` 允许的最长等待。
 *
 * 后台作业的设计意图是**不阻塞会话**：作业完成会主动唤醒并送回输出
 * （实测：20 秒作业在无人查询的情况下自动把结果推给会话）。
 * 但模型经常给 `wait: true` 配 600–1800 秒的 `timeout_ms`，把整轮对话钉死，
 * 这是"等待"用法的问题，不是机制的问题（全库 3446 次 wait 调用里 3406 次超过 60 秒）。
 *
 * 因此这里只放行"短确认"（≤60 秒），更长的等待直接拒绝并给出正确做法。
 */
export const JOB_WAIT_LIMIT_MS = 60_000

/**
 * 判断一次 `job_output` 调用是否因为"等太久"应被拒绝（纯函数，便于自测）。
 *
 * 只拦显式 `wait: true`：不带 wait 的调用本来就不阻塞，无需干预。
 *
 * @param {string} name - 工具名。
 * @param {object|undefined} args - 工具参数。
 * @returns {string|undefined} 拒绝理由；undefined 表示放行。
 */
export function jobWaitReason(name, args) {
  if (name !== 'job_output') return undefined
  if (args?.wait !== true) return undefined
  const raw = args?.timeout_ms
  // 未传 timeout_ms 时工具默认 30 秒，短于上限，放行。
  if (raw === undefined || raw === null) return undefined
  const ms = typeof raw === 'number' ? raw : Number(raw)
  if (!Number.isFinite(ms) || ms <= JOB_WAIT_LIMIT_MS) return undefined
  return `job_output 的等待不得超过 ${JOB_WAIT_LIMIT_MS / 1000} 秒（收到 ${ms} 毫秒）。`
    + '后台作业**完成时会自动唤醒会话并送回输出**，不需要站着等：'
    + '先去做别的步骤，完成后通知自然会到；若确实要确认进度，'
    + `用 job_output({ job_id, wait: true, timeout_ms: ${JOB_WAIT_LIMIT_MS} }) 或直接不带 wait 查看当前输出。`
}

/**
 * 允许的"独立 sleep"上限（秒）。
 *
 * 模型常用 `sleep 60` / `Start-Sleep -Seconds 60` 来"等后台任务"，这把整轮会话钉住，
 * 而作业完成本来会主动唤醒。超过这个阈值的**纯等待**命令直接拒绝；
 * 轮询循环（`while …; do sleep 5; done`）与脚本里的短 sleep 不受影响。
 */
export const SHELL_WAIT_LIMIT_S = 15

/** 一条命令里的 sleep 语句 → 秒数。支持 sh 与 PowerShell 的常见写法。 */
const SLEEP_STATEMENT = /^\s*(?:sleep|start-sleep|sleep\.exe)\b(?:\s+-s(?:econds)?)?\s+(\d+(?:\.\d+)?)\s*s?\s*$/iu
const SLEEP_MILLIS = /^\s*start-sleep\s+-milliseconds\s+(\d+)\s*$/iu
/** 只有这些语句不算"真正的工作"：它们跟在 sleep 后面只是为了打印一句"还在等"。 */
const TRIVIAL_STATEMENT = /^(?:echo|write-output|write-host|printf|print|true|:|date|get-date)\b/iu
/** 出现这些关键字说明是轮询循环，不是干等。 */
const LOOP_KEYWORD = /\b(?:while|until|for|foreach|do\s*\{)\b/iu

/**
 * 从工具参数里取出"命令行文本"。
 * @param {string} name - 工具名。
 * @param {object|undefined} args - 工具参数。
 * @returns {string|undefined} 命令行文本；取不到返回 undefined。
 */
function commandTextOf(name, args) {
  if (args === undefined || args === null) return undefined
  if (name === 'sh' || name === 'pwsh') return typeof args.command === 'string' ? args.command : undefined
  if (name === 'run') {
    const program = typeof args.program === 'string' ? args.program : ''
    const rest = Array.isArray(args.args) ? args.args.map((x) => String(x)) : []
    const text = [program, ...rest].join(' ').trim()
    return text === '' ? undefined : text
  }
  return undefined
}

/**
 * 判断一条 shell 命令是不是"纯等待"（并且等太久）。
 *
 * 返回秒数（纯函数，便于自测）：0 表示不是纯等待或不值得拦。
 *
 * @param {string|undefined} command - 命令行文本。
 * @returns {number} 纯等待的秒数；0 表示放行。
 */
export function standaloneWaitSeconds(command) {
  if (typeof command !== 'string' || command.trim() === '') return 0
  if (LOOP_KEYWORD.test(command)) return 0
  const segments = command.split(/;|&&|\|\||\n/u).map((s) => s.trim()).filter((s) => s !== '')
  let maxSeconds = 0
  const work = []
  for (const segment of segments) {
    const millis = SLEEP_MILLIS.exec(segment)
    if (millis !== null) {
      maxSeconds = Math.max(maxSeconds, Number(millis[1]) / 1000)
      continue
    }
    const statement = SLEEP_STATEMENT.exec(segment)
    if (statement !== null) {
      maxSeconds = Math.max(maxSeconds, Number(statement[1]))
      continue
    }
    if (!TRIVIAL_STATEMENT.test(segment)) work.push(segment)
  }
  if (maxSeconds < SHELL_WAIT_LIMIT_S) return 0
  // 还有实质工作（scp、ssh、pip…）就不算"纯等待"：那些命令里的 sleep 往往是必要的。
  if (work.length > 0) return 0
  return maxSeconds
}

/**
 * 判断一次 shell 调用是否因为"用 sleep 干等"应被拒绝（纯函数，便于自测）。
 * @param {string} name - 工具名。
 * @param {object|undefined} args - 工具参数。
 * @returns {string|undefined} 拒绝理由；undefined 表示放行。
 */
export function sleepWaitReason(name, args) {
  if (name !== 'sh' && name !== 'pwsh' && name !== 'run') return undefined
  const seconds = standaloneWaitSeconds(commandTextOf(name, args))
  if (seconds === 0) return undefined
  return `不要用 sleep 干等（检测到 ${seconds} 秒的纯等待）。`
    + '后台作业**完成时会自动唤醒会话并送回输出**，不需要 sleep 轮询：'
    + '起完作业就继续做别的步骤，完成通知会自己到；要立刻看进度用 job_output（不带 wait，或 wait 且 timeout_ms ≤ 60000）。'
    + '确实需要轮询时把 sleep 写进循环里（while …; do sleep 5; done），它是脚本的一部分而不是空转等待。'
}

/**
 * 一次命令里所有 sleep 语句的秒数之和（不管它还干了别的事）。
 *
 * `sleep 13; timeout 60 ssh host tail log` 这类"睡一下再 ssh 查进度"的命令，
 * 单看每次都有真实工作、不算纯等待，但一轮对话里连跑十几次，就是把会话钉住了。
 * 这个函数给跨轮次记账用。
 *
 * @param {string|undefined} command - 命令行文本。
 * @returns {number} sleep 秒数总和；0 表示没有 sleep。
 */
export function sleepSecondsIn(command) {
  if (typeof command !== 'string' || command.trim() === '') return 0
  let total = 0
  for (const segment of command.split(/;|&&|\|\||\n/u)) {
    const text = segment.trim()
    if (text === '') continue
    const millis = SLEEP_MILLIS.exec(text)
    if (millis !== null) { total += Number(millis[1]) / 1000; continue }
    const statement = SLEEP_STATEMENT.exec(text)
    if (statement !== null) { total += Number(statement[1]) }
  }
  return total
}

/** 轮询预算：统计窗口、窗口内允许的总秒数与次数。 */
export const SLEEP_BUDGET_WINDOW_MS = 10 * 60_000
export const SLEEP_BUDGET_MAX_SECONDS = 30
export const SLEEP_BUDGET_MAX_CALLS = 3

/**
 * 按会话统计 sleep 轮询是否超预算（纯函数，便于自测）。
 *
 * @param {{at: number, seconds: number}[]} history - 该会话已记录的 sleep 调用。
 * @param {number} [now] - 当前时间。
 * @returns {{exceeded: boolean, count: number, totalSeconds: number}} 统计结果。
 */
export function sleepBudgetExceeded(history, now = Date.now()) {
  const recent = (history ?? []).filter((entry) => now - entry.at <= SLEEP_BUDGET_WINDOW_MS)
  const totalSeconds = recent.reduce((sum, entry) => sum + entry.seconds, 0)
  return {
    exceeded: recent.length > SLEEP_BUDGET_MAX_CALLS || totalSeconds > SLEEP_BUDGET_MAX_SECONDS,
    count: recent.length,
    totalSeconds
  }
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

  // 每个 agent 的 sleep 轮询账本：跨轮次累计。
  // 单次看"睡 13 秒再 ssh 查一次"都有真实工作，但一轮对话连跑十几次就把会话钉住了。
  const sleepLedger = new WeakMap()

  /**
   * 跨轮次 sleep 预算：超了就拒绝，并指向后台作业。
   * @param {object|undefined} agent - 发起调用的 agent。
   * @param {object} exec - 工具执行上下文。
   * @returns {string|undefined} 拒绝理由；undefined 表示放行。
   */
  const sleepBudgetReason = (agent, exec) => {
    if (exec.name !== 'sh' && exec.name !== 'pwsh' && exec.name !== 'run') return undefined
    const seconds = sleepSecondsIn(commandTextOf(exec.name, exec.arguments))
    if (seconds === 0) return undefined
    const key = agent ?? {}
    const now = Date.now()
    const history = (sleepLedger.get(key) ?? []).filter((entry) => now - entry.at <= SLEEP_BUDGET_WINDOW_MS)
    history.push({ at: now, seconds })
    sleepLedger.set(key, history)
    const budget = sleepBudgetExceeded(history, now)
    if (!budget.exceeded) return undefined
    return `最近 ${Math.round(SLEEP_BUDGET_WINDOW_MS / 60_000)} 分钟内你已经用 sleep 轮询 ${budget.count} 次、`
      + `累计 ${budget.totalSeconds} 秒。不要用"睡一会儿再 ssh 查进度"的方式等远程任务：`
      + '把整件事做成**一个后台作业**（run_in_background: true，轮询循环写在命令里），'
      + '作业完成会自动唤醒会话并送回输出；中途要看进度用 job_output 读当前输出。'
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
          denyReasonFor(exec.name)
          ?? jobWaitReason(exec.name, exec.arguments)
          ?? sleepWaitReason(exec.name, exec.arguments)
          ?? sleepBudgetReason(exec.agent ?? agent, exec)
          ?? planModeShellReason(exec.name, inPlanMode(exec.agent ?? agent, exec))
        ),
        'agent-toolkit:ban-shell'
      )
      disposers.set(agent, dispose)
    } catch {
      /* 注册失败时退化为"只靠不挂载这些工具" */
    }
  })
}
