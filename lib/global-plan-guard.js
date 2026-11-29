/**
 * 计划模式禁用 shell —— **全局**版本。
 *
 * 为什么需要这一份：`tools/guard.js` 的禁令注册在 preset 作用域，只在挂了
 * agentkit 的预设生效。这一份注册在 **profile 作用域**，监听全局
 * `agent/created`，对每个 agent 单独装 guard，因而覆盖所有预设。
 *
 * 判据以**会话日志**为准（见 lib/plan-mode-state.js）：
 *   `plan/mode` 事件的 `active` 是唯一直接、无歧义的状态源。
 *   曾经用过的两个错误判据（都实测踩过）：
 *     - `planMode.get(agent)`：服务在作用域里取不到时永远返回 undefined，静默放行；
 *     - `exit_plan_mode` 在 toolSet 里：该准入是**粘性**的（进过计划模式就永久
 *       留在集合里），导致退出计划模式后 shell 仍被禁。
 *
 * 边界：只拦计划模式下的 shell，不把 agentkit 的 cmd/powershell 全局禁令带出去。
 */
import { appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { planModeActive } from './plan-mode-state.js'
import { planModeShellReason } from '../tools/guard.js'

/** 哪些工具名算 shell 能力（仅用于诊断记录，不用于判定）。 */
const SHELL_LIKE = new Set(['sh', 'bash', 'pwsh', 'run', 'shell', 'cmd', 'powershell'])

/** 诊断日志：排查用，只有 shell 类工具才写。 */
const DIAG = join(tmpdir(), 'agentkit-plan-guard.log')

/** 写一条诊断；任何异常都吞掉——日志绝不能影响工具调用。 */
function diag(record) {
  try {
    appendFileSync(DIAG, JSON.stringify({ at: new Date().toISOString(), ...record }) + '\n')
  } catch {
    /* ignore */
  }
}

/** 由 apply 注入的插件上下文，供服务兜底读取。 */
let thisCtx

/**
 * 计划模式判定：日志优先，服务兜底。
 *
 * @param {object} agent - 发起调用的 agent。
 * @param {object} exec - 工具调用（未使用，保留签名以便将来扩展）。
 * @returns {{ active: boolean, via: string, detail?: string }} 判定与来源。
 */
function detectPlanMode(agent) {
  const fromLog = planModeActive(agent)
  if (fromLog !== undefined) return { active: fromLog, via: 'session-log' }

  for (const [label, resolve] of [
    ['service', () => thisCtx?.get?.('planMode')],
    ['root', () => thisCtx?.root?.get?.('planMode')]
  ]) {
    try {
      const service = resolve()
      if (service === undefined || typeof service.get !== 'function') continue
      const state = service.get(agent)
      return { active: state?.active === true || state?.pending === true, via: label }
    } catch {
      /* try next */
    }
  }
  return { active: false, via: 'unresolved' }
}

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
          const verdict = detectPlanMode(exec.agent ?? agent)
          const reason = planModeShellReason(exec.name, verdict.active)
          if (SHELL_LIKE.has(exec.name)) {
            diag({
              event: 'decide',
              tool: exec.name,
              preset: agent?.session?.header?.agentPreset ?? null,
              active: verdict.active,
              via: verdict.via,
              hasToolSet: exec.toolSet !== undefined,
              denied: reason !== undefined
            })
          }
          return reason
        }),
        'agentkit:global-plan-guard'
      )
      disposers.set(agent, dispose)
      diag({
        event: 'guard-mounted',
        agent: agent?.id ?? null,
        preset: agent?.session?.header?.agentPreset ?? null
      })
    } catch (error) {
      diag({ event: 'mount-failed', detail: String(error?.message ?? error).slice(0, 120) })
    }
  })
}
