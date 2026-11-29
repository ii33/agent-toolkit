/**
 * 计划模式状态：以**会话日志**为准。
 *
 * 为什么不查服务、也不看工具集合：
 *   - `planMode.get(agent)` 依赖该插件实例在当前作用域可见；一旦可见性不对，
 *     就永远返回 undefined —— 静默放行，计划模式形同虚设（实测踩过）。
 *   - `exit_plan_mode` 在准入集合里是**粘性**的：plan-mode 的注释写明
 *     "admitted from the first step whose selected state is active and stays
 *     admitted for the rest of the Session"，所以"工具集合里有它"表示
 *     "进过计划模式"，不表示"现在还在"。用它当判据会导致退出后仍被禁（实测踩过）。
 *
 * 会话日志里 `plan/mode` 事件的 `active` 是唯一直接、无歧义的状态源：
 * plan-mode 在 `agent/pre-step` 被接受时才追加该事件，UI 与工具准入都以它为据。
 *
 * 复杂度：按会话缓存已扫描到的长度，只扫描新追加的尾部事件；
 * 没进过计划模式的会话于是变成一次 O(1) 判断。
 */

/** session → { seq, length, active }：会话序号、已扫描位置与当时的判定。 */
const cache = new WeakMap()

/**
 * 读取 agent 当前是否处于计划模式。
 *
 * @param {object} agent - 目标 agent（需要 `agent.session`）。
 * @returns {boolean|undefined} true/false 为判定结果；undefined 表示无法判定
 *   （没有 session、或会话对象不支持读取事件），调用方应自行决定回退策略。
 */
export function planModeActive(agent) {
  const session = agent?.session
  if (session === undefined || session === null) return undefined
  if (typeof session.ownEvents !== 'function') return undefined

  const cached = cache.get(session)
  // 会话没追加任何事件时直接命中缓存：同一个 step 里的多次工具调用不会重复扫描。
  const seq = session.seq
  if (cached !== undefined && cached.seq === seq) return cached.active

  try {
    const events = session.ownEvents()
    if (!Array.isArray(events)) return undefined
    const scannedFrom = cached?.length ?? 0

    // 只扫描上次之后新增的事件：从尾部往前找最新的 plan/mode。
    for (let index = events.length - 1; index >= scannedFrom; index -= 1) {
      const event = events[index]
      if (event?.type !== 'plan/mode') continue
      const active = event.data?.active === true
      cache.set(session, { seq, length: events.length, active })
      return active
    }

    // 尾部没有新的 plan/mode：沿用旧判定，只推进扫描位置。
    const active = cached?.active ?? false
    cache.set(session, { seq, length: events.length, active })
    return active
  } catch {
    return undefined
  }
}
