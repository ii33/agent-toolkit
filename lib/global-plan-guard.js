/**
 * 计划模式禁用 shell —— **全局**版本。
 *
 * 为什么需要这一份：
 *   `tools/guard.js` 里的同名禁令注册在 **preset 作用域**（agent 的 ctx），
 *   只有挂了 agentkit 的预设（generic）才生效。而实际进入计划模式的会话
 *   往往是 **standard** 预设——那里的 `pwsh` / `sh` 是出货工具，agentkit 的
 *   guard 根本不在链上，于是计划模式下照样能执行命令。
 *
 * 这一份注册在 **profile 作用域**：监听全局的 `agent/created`，对每个 agent
 * 单独装 guard，因此覆盖所有预设。
 *
 * 边界（刻意只做一件事）：
 *   - 只拦计划模式下的 shell（`sh` / `pwsh` / `run`）；
 *   - **不**全局禁 cmd / powershell_5.1。那是 agentkit 预设内的策略，
 *     放到全局会改变 DSH 出厂预设的默认行为。
 */
import { planModeShellReason } from '../tools/guard.js'

/**
 * 挂载全局计划模式 shell 禁令。
 *
 * 不声明 `inject`：profile 作用域下 tools 服务不一定已就绪，注入会让整个
 * 插件卡在 pending。改为在 `agent/created` 时按 agent 探测。
 *
 * @param {object} ctx - profile 作用域的插件上下文。
 */
export function apply(ctx) {
  const disposers = new Map()

  ctx.effect(() => () => {
    for (const dispose of disposers.values()) dispose()
    disposers.clear()
  }, 'agentkit:global-plan-guard:cleanup')

  /**
   * 该 agent 是否处于计划模式。
   *
   * `planMode.get(agent)` 返回 `{ active, pending? }`；`pending` 是"本轮刚切换、
   * 下一步才生效"，同样要拦，否则用户点了计划模式、同轮里还能执行 shell。
   * 服务缺失或抛错一律按"不是计划模式"处理——探测失败不能误伤普通会话。
   *
   * @param {object} agent - 发起调用的 agent。
   * @returns {boolean} 是否处于计划模式。
   */
  const inPlanMode = (agent) => {
    try {
      const service = ctx.get('planMode')
      if (service === undefined || typeof service.get !== 'function') return false
      const state = service.get(agent)
      return state?.active === true || state?.pending === true
    } catch {
      return false
    }
  }

  ctx.on('agent/created', ({ agent }) => {
    // 监听器抛错会让会话创建失败；这是加固手段，绝不能成为前置条件。
    try {
      const agentCtx = agent?.ctx
      if (agentCtx?.tools === undefined) return
      const dispose = agentCtx.effect(
        () => agentCtx.tools.guard((exec) =>
          planModeShellReason(exec.name, inPlanMode(exec.agent ?? agent))
        ),
        'agentkit:global-plan-guard'
      )
      disposers.set(agent, dispose)
    } catch {
      /* 注册失败时退化为"没有这道闸门"，不影响会话可用性 */
    }
  })
}
