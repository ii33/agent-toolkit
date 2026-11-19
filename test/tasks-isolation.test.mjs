/**
 * 账本按会话隔离自测。
 * 运行：node test/tasks-isolation.test.mjs
 *
 * 背景：默认账本曾是固定 `TASKS.md`，同一工作目录下的所有会话共用同一个文件，
 * 多个会话并行会互相覆盖目标/阶段/任务 —— 表现为"每个会话最后都变成同一个会话"。
 */
import assert from 'node:assert/strict'
import { defaultLedgerPath, coerceTaskId, coerceTaskStatus } from '../tools/tasks.js'

let passed = 0
function check(name, fn) {
  fn()
  passed += 1
  console.log(`  ok  ${name}`)
}

const execOf = (sessionId) => ({
  agent: { session: { id: sessionId, header: { cwd: 'C:/work' } } }
})

console.log('defaultLedgerPath')

check('不同会话得到不同路径', () => {
  const a = defaultLedgerPath(execOf('session-a'))
  const b = defaultLedgerPath(execOf('session-b'))
  assert.notEqual(a, b, '两个会话绝不能共用同一个账本')
  assert.equal(a, '.dsh/tasks/session-a.md')
  assert.equal(b, '.dsh/tasks/session-b.md')
})

check('同一会话始终得到同一路径（跨轮次/跨重启稳定）', () => {
  assert.equal(defaultLedgerPath(execOf('session-a')), defaultLedgerPath(execOf('session-a')))
})

check('路径落在工作区内的 .dsh/tasks 下', () => {
  const p = defaultLedgerPath(execOf('x'))
  assert.ok(p.startsWith('.dsh/tasks/'), '应是工作区内的相对路径，便于人查看')
  assert.ok(p.endsWith('.md'))
})

check('不再使用固定的 TASKS.md', () => {
  assert.notEqual(defaultLedgerPath(execOf('any')), 'TASKS.md')
})

check('拿不到 sessionId 时安全退回 TASKS.md（不抛错）', () => {
  assert.equal(defaultLedgerPath({}), 'TASKS.md')
  assert.equal(defaultLedgerPath(undefined), 'TASKS.md')
  assert.equal(defaultLedgerPath({ agent: {} }), 'TASKS.md')
  assert.equal(defaultLedgerPath({ agent: { session: {} } }), 'TASKS.md')
  assert.equal(defaultLedgerPath({ agent: { session: { id: '' } } }), 'TASKS.md')
})

console.log('id / status 的类型归一（实测 12 次失败全来自 id 传成字符串）')

await check('id 接受数字与数字字符串', async () => {
  // 近 4 天 430 次调用：413 次 number、12 次 "4" 这样的字符串，
  // 而字符串那 12 次里 11 次就是「id 必须是正整数」的全部来源。
  // 表现像 CAS 抖动（同参数重试第三次成功），实际是模型这次写 4、下次写 "4"。
  assert.equal(coerceTaskId(4), 4)
  assert.equal(coerceTaskId("4"), 4)
  assert.equal(coerceTaskId("  7  "), 7)
})

await check('id 非法值报错且说明接受两种写法', async () => {
  for (const bad of [0, -1, 1.5, "abc", "", null, undefined, "1.5"]) {
    assert.throws(() => coerceTaskId(bad), /必须是正整数/u, `应当拒绝 ${JSON.stringify(bad)}`)
  }
})

await check('status 接受常见同义写法', async () => {
  // 实测有模型传 in_progress（下划线）被拒，语义明确没有歧义，报错只是浪费一轮。
  assert.equal(coerceTaskStatus("doing"), "doing")
  assert.equal(coerceTaskStatus("in_progress"), "doing")
  assert.equal(coerceTaskStatus("in-progress"), "doing")
  assert.equal(coerceTaskStatus("completed"), "done")
  assert.equal(coerceTaskStatus("pending"), "todo")
  assert.equal(coerceTaskStatus("DONE"), "done")
})

await check('status 非法值仍报错并列出可用值', async () => {
  assert.throws(() => coerceTaskStatus("whatever"), /todo \/ doing \/ done \/ blocked/u)
  assert.throws(() => coerceTaskStatus(undefined), /todo \/ doing \/ done \/ blocked/u)
})

console.log(`\n${passed} 项通过`)
