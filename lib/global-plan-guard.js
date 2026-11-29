/**
 * 计划模式禁用 shell —— **全局**版本。
 *
 * 为什么需要这一份：
 *   `tools/guard.js` 里的同名禁令注册在 preset 作用域（agent 的 ctx），
 *   只覆盖挂了 agentkit 的预设。而实际使用中会话预设不固定，所以这一份
 *   注册在 **profile 作用域**，监听全局 `agent/created`，对每个 agent 单独装
 *   guard，覆盖所有预设。
 *
 * 判据（按可靠性排序，任一成立即视为计划模式）：
 *   1. **工具准入**：计划模式从第一步起就准入 `exit_plan_mode`，所以
 *      “当前 step 的 toolSet 里有 exit_plan_mode” ⟺ 处于计划模式。
 *      查看时 `scope` 参数传的就是 agent（dsh-tools: "the viewing scope (the agent)"）。
 *      这是最可靠的判据：它和模型看到的工具列表同源，不依赖服务可见性。
 *   2. **服务状态**：`planMode.get(agent)` 返回 `{ active, pending? }`。
 *      作为兜底；`pending` 是"本轮刚切换、下一步才生效"，也要算进去。
 *   3. 两者都探测不到 → 视为不是计划模式（探测失败不能误伤普通会话）。
 *
 * 边界：**只**拦计划模式下的 shell，不把 agentkit 的 cmd/powershell 全局禁令
 * 带出去——那会改变出厂预设的默认行为。
 */
import { appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { planModeShellReason } from '../tools/guard.js'

/** 哪些工具名算 shell 能力（用于记录诊断，不用于判定）。 */
const SHELL_LIKE = new Set(['sh', 'bash', 'pwsh', 'run', 'shell', 'cmd', 'powershell'])

/** 诊断日志路径：只有排查时才需要，命中 shell 工具才写。 */
const DIAG = join(tmpdir(), 'agentkit-plan-guard.log')

/** 写一条诊断；任何异常都吞掉——日志绝不能影响工具调用。 */
function diag(record) {
  try {
    appendFileSync(DIAG, JSON.stringify({ at: new Date().toISOString(), ...record }) + '\n')
  } catch {
    /* ignore */
  }
}

/**
 * 计划模式判定。
 *
 * @param {object} agentCtx - agent 自己的上下文（提供 tools）。
 * @param {object} agent - 发起调用的 agent。
 * @param {object} exec - 工具调用（含 toolSet）。
 * @returns {{ active: boolean, via: string, detail?: string }} 判定结果与来源。
 */
function detectPlanMode(agentCtx, agent, exec) {
  const scope = exec?.agent ?? agent

  // 1. 工具准入：计划模式下 exit_plan_mode 一定在准入集合里
  if (exec?.toolSet !== undefined) {
    try {
      const admitted = agentCtx?.tools?.get?.('exit_plan_mode', scope, exec.toolSet)
      if (admitted !== undefined) return { active: true, via: 'toolSet' }
    } catch (error) {
      return { active: false, via: 'toolSet-threw', detail: String(error?.message ?? error).slice(0, 80) }
    }
  }

  // 2. 服务状态（预设作用域 → 根作用域）
  for (const [label, resolve] of [
    ['service', () => thisCtx?.get?.('planMode')],
    ['root', () => thisCtx?.root?.get?.('planMode')]
  ]) {
    try {
      const service = resolve()
      if (service === undefined || typeof service.get !== 'function') continue
      const state = service.get(agent)
      if (state?.active === true || state?.pending === true) return { active: true, via: label }
      return { active: false, via: label }
    } catch {
      /* try next */
    }
  }

  return { active: false, via: 'unresolved' }
}

/** 由 apply 注入的插件上下文，供 detectPlanMode 读服务。 */
let thisCtx

/**
 * 挂载全局计划模式 shell 禁令。
 * @param {object} ctx - profile 作用域的插件上下文。
 */
export function apply(ctx) {
  thisCtx = ctx
  const disposers = new Map()

  ctx.effect(() => () => {
    for (const dispose of disposers.values()) dispose()
    disposers.clear()
  }, 'agentkit:global-plan-guard:cleanup')

  ctx.on('agent/created', ({ agent }) => {
    try {
      const agentCtx = agent?.ctx
      if (agentCtx?.tools === undefined) {
        diag({ event: 'skip-no-tools', agent: agent?.id ?? null })
        return
      }
      const dispose = agentCtx.effect(
        () => agentCtx.tools.guard((exec) => {
          const verdict = detectPlanMode(agentCtx, agent, exec)
          const reason = planModeShellReason(exec.name, verdict.active)
          if (SHELL_LIKE.has(exec.name) || verdict.active) {
            diag({
              event: 'decide',
              tool: exec.name,
              preset: agent?.preset ?? null,
              active: verdict.active,
              via: verdict.via,
              detail: verdict.detail ?? null,
              hasToolSet: exec.toolSet !== undefined,
              denied: reason !== undefined
            })
          }
          return reason
        }),
        'agentkit:global-plan-guard'
      )
      disposers.set(agent, dispose)
      diag({ event: 'guard-mounted', agent: agent?.id ?? null, preset: agent?.preset ?? null })
    } catch (error) {
      diag({ event: 'mount-failed', detail: String(error?.message ?? error).slice(0, 120) })
    }
  })
}
