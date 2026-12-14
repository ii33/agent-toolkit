/**
 * 完成判定测试：进程退出后不该被"占着管道的后代进程"拖住。
 *
 * 背景（实测）：
 *   - 普通命令：进程退出后流 0.98s 关闭；
 *   - `sleep 5 &` 这类命令：进程 0.26s 就退出了，流却要 5.66s 才关闭。
 * 旧实现用 `Promise.all([进程退出, 流关闭])` 判完成，于是作业/同步调用被拖到流关闭为止。
 *
 * 运行：node test/exec-settle.test.mjs
 */
import assert from 'node:assert/strict'

process.env.DSH_AGENTKIT_STATE_DIR ??= (await import('node:fs')).mkdtempSync(
  (await import('node:path')).join((await import('node:os')).tmpdir(), 'agentkit-settle-')
)

const { EXIT_DRAIN_GRACE_MS, settleAfterExit } = await import('../lib/exec.js')

let passed = 0
const check = async (name, fn) => {
  await fn()
  console.log(`  ok  ${name}`)
  passed += 1
}

const never = () => new Promise(() => {})
const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })

await check('窗口常量在合理范围（0.2–5 秒）', () => {
  assert.equal(typeof EXIT_DRAIN_GRACE_MS, 'number')
  assert.ok(EXIT_DRAIN_GRACE_MS >= 200 && EXIT_DRAIN_GRACE_MS <= 5000, `实际 ${EXIT_DRAIN_GRACE_MS}ms`)
})

await check('进程退出且流已关闭：立即可用，不白等窗口', async () => {
  const started = Date.now()
  const result = await settleAfterExit({
    exited: Promise.resolve({ exitCode: 0 }),
    drains: [Promise.resolve(), Promise.resolve()]
  })
  const elapsed = Date.now() - started
  assert.equal(result.drained, true)
  assert.equal(result.outcome.exitCode, 0)
  assert.ok(elapsed < EXIT_DRAIN_GRACE_MS, `应在窗口内立即返回，实际 ${elapsed}ms`)
})

await check('流永远不关闭（后代占着管道）：到窗口就返回，不挂死', async () => {
  const started = Date.now()
  const result = await settleAfterExit({
    exited: Promise.resolve({ exitCode: 0 }),
    drains: [never(), never()]
  })
  const elapsed = Date.now() - started
  assert.equal(result.drained, false, '没排空应如实报告')
  assert.ok(elapsed >= EXIT_DRAIN_GRACE_MS - 50, `至少等满窗口，实际 ${elapsed}ms`)
  assert.ok(elapsed <= EXIT_DRAIN_GRACE_MS + 1500, `不该超过窗口太多，实际 ${elapsed}ms`)
})

await check('进程还没退出：先等进程，不提前收尾', async () => {
  const started = Date.now()
  const exited = delay(300).then(() => ({ exitCode: 7 }))
  const result = await settleAfterExit({ exited, drains: [Promise.resolve()] })
  const elapsed = Date.now() - started
  assert.equal(result.outcome.exitCode, 7)
  assert.ok(elapsed >= 290, `应等进程退出，实际 ${elapsed}ms`)
})

await check('自定义窗口生效', async () => {
  const started = Date.now()
  const result = await settleAfterExit({
    exited: Promise.resolve({ exitCode: 0 }),
    drains: [never()],
    graceMs: 100
  })
  const elapsed = Date.now() - started
  assert.equal(result.drained, false)
  assert.ok(elapsed >= 90 && elapsed < 1000, `实际 ${elapsed}ms`)
})

console.log(`\n${passed} 项通过`)
