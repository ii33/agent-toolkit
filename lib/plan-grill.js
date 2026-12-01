/**
 * 计划模式自动注入 grill-me 技能正文。
 *
 * 为什么需要"注入"而不是"让模型自己去加载"：
 *   技能清单里只有一句 description，模型是否调用 `skill` 取决于它当时的判断；
 *   而计划模式的提示词又写着"不要为工具怎么用反复推演，按现有工具直接探索"，
 *   两者方向相反 —— 实测 30 天 367 个会话里 `skill` 工具调用 0 次。
 *   所以计划模式期间直接把正文塞进系统提示，不依赖模型自觉。
 *
 * 正文来源（按顺序取第一个存在的）：
 *   1. `<DSH_HOME>/skills/grill-me/SKILL.md`（默认 `~/.dsh/skills/...`）
 *   2. `C:\a\ai\agent\1\.dsh\skills\grill-me\SKILL.md`（agentkit 预设里配置的自定义目录）
 *
 * 读取带缓存：按 mtime 判断，改了技能文件最多 5 秒后生效，不需要重启。
 *
 * 失败策略：任何异常都退化成"不注入"，绝不影响会话创建或提示词渲染。
 *
 * @module @local/dsh-agent-toolkit/plan-grill
 */

import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { planModeActive } from './plan-mode-state.js'

/** 候选技能路径。 */
export const SKILL_PATHS = [
  () => join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'skills', 'grill-me', 'SKILL.md'),
  () => join('C:\\a\\ai\\agent\\1\\.dsh\\skills', 'grill-me', 'SKILL.md')
]

/** 缓存：路径 → { mtimeMs, text }。 */
const cache = new Map()

/** 重新检查 mtime 的最小间隔（毫秒）。 */
const STAT_INTERVAL_MS = 5000

/** 上次 stat 时间。 */
let lastStatAt = 0

/**
 * 去掉 YAML frontmatter，只留正文。
 * @param {string} raw - 文件原文。
 * @returns {string} 正文。
 */
export function stripFrontmatter(raw) {
  const text = String(raw).replace(/^\uFEFF/u, '')
  if (!text.startsWith('---')) return text.trim()
  const end = text.indexOf('\n---', 3)
  if (end < 0) return text.trim()
  const after = text.indexOf('\n', end + 4)
  return after < 0 ? '' : text.slice(after + 1).trim()
}

/**
 * 读取技能正文（带缓存）。
 * @returns {string} 正文；读不到返回空字符串。
 */
export function readSkillBody() {
  const now = Date.now()
  const refresh = now - lastStatAt >= STAT_INTERVAL_MS
  if (refresh) lastStatAt = now

  for (const resolvePath of SKILL_PATHS) {
    const path = resolvePath()
    const cached = cache.get(path)
    if (!refresh && cached !== undefined) return cached.text
    try {
      const info = statSync(path)
      if (cached !== undefined && cached.mtimeMs === info.mtimeMs) return cached.text
      const text = stripFrontmatter(readFileSync(path, 'utf8'))
      cache.set(path, { mtimeMs: info.mtimeMs, text })
      return text
    } catch {
      /* 换下一个候选 */
    }
  }
  return ''
}

/**
 * 注册计划模式下的技能注入段落。
 *
 * `text(context)` 里用 `context.agent` 读会话日志判定是否在计划模式
 * （见 lib/plan-mode-state.js），不在计划模式时返回空串——空段落不会进请求。
 *
 * @param {object} ctx - preset 作用域的插件上下文。
 */
export function applyPlanGrill(ctx) {
  try {
    if (typeof ctx?.systemPrompt?.section !== 'function') return
    // 放在计划策略同一档之后：先读策略，再读盘问纪律。
    let order
    try {
      const planOrder = ctx.systemPrompt.getSectionOrder?.('PLAN_POLICY')
      order = Number.isFinite(planOrder) ? planOrder + 1 : undefined
    } catch {
      order = undefined
    }
    ctx.effect(() => ctx.systemPrompt.section({
      name: 'agentkit:plan-grill',
      retirement: '计划模式已结束，盘问纪律不再适用于当前请求。',
      ...(order === undefined ? {} : { order }),
      text: (context) => {
        try {
          if (planModeActive(context?.agent) !== true) return ''
          const body = readSkillBody()
          if (body === '') return ''
          return [
            '以下是 grill-me 技能的正文。当前处于计划模式，**必须**按它执行：',
            '先盘问、再探索；一次只问一个问题；每个问题都要同时给出你的推荐答案。',
            '',
            body
          ].join('\n')
        } catch (error) {
          // 排查用逃生口：设了环境变量就把异常抛出去，否则一律退化成不注入。
          if (process.env.AGENTKIT_PLAN_GRILL_DEBUG === '1') throw error
          return ''
        }
      }
    }), 'agentkit:plan-grill')
  } catch {
    /* 注入失败不影响会话 */
  }
}
