/**
 * 子进程执行核心：run / sh / env_setup / ocr_doc / pack 共用。
 *
 * 负责四件容易出错的事，让每个工具不必重复：
 *   1. 一律 argv 直连（不经过任何 shell）；
 *   2. 排空 stdout/stderr 并按上限保留，避免子进程被管道阻塞；
 *   3. 输出自行解码（UTF-8 → GBK/Big5 回退），中文程序不再乱码；
 *   4. 超时 + 取消联动，超时终止进程树。
 *
 * 环境变量里注入编码与 pip 镜像，因此任何 python/pip 调用都自动加速。
 *
 * @module @local/dsh-doc-pipeline/exec
 */
import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute } from 'node:path'
import { decodeText } from './encoding.js'
import { DEFAULT_PIP_INDEX_URL } from './argv.js'
import { runtimeEnvVars } from './settings.js'
import { adoptAsJob } from './job-adopt.js'

/**
 * 一个**保证存在**的工作目录：按顺序取第一个真实存在的目录，最后落到 home。
 *
 * 为什么不能直接用 `process.cwd()`：Desktop 宿主里进程工作目录可能指向一个已被删除的目录，
 * 这时 `process.cwd()` **不会抛错**，只是每次 spawn 都以 ENOENT 失败 —— 探针会**静默失效**：
 * `pythonPathStyle` 探不出 posix 世界（argv 路径不再转换，`can't open file '/c/…/D:\…'` 回归），
 * `resolvePython` 退回 `candidates[0]`（"必须有 asyncssh/PIL"的保证消失）。
 * 所以每个探针的 cwd 都要**验证过存在**再交给 spawn。
 * @param {...(string|undefined)} candidates - 候选目录（调用方负责传目录，不是文件）。
 * @returns {string} 存在的目录路径。
 */
export function usableCwd(...candidates) {
  const isDirectory = (value) => {
    try {
      return existsSync(value) && statSync(value).isDirectory()
    } catch {
      return false
    }
  }
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate !== '' && isDirectory(candidate)) return candidate
  }
  try {
    const cwd = process.cwd()
    if (isDirectory(cwd)) return cwd
  } catch {
    /* 取不到就落到 home */
  }
  return homedir()
}

/** pip 镜像地址，可用环境变量覆盖。 */
export const PIP_INDEX_URL = process.env.DSH_PIP_INDEX_URL ?? DEFAULT_PIP_INDEX_URL

/** 每个流最多缓冲的原始字节（超出后继续排空但丢弃）。 */
const MAX_STREAM_BYTES = 2 * 1024 * 1024

/**
 * 单流缓冲的硬上限。
 *
 * 图片侧车把裁剪结果以 base64 放在 stdout 的一行 JSON 里，2MB 缓冲只够几十 KB 的图；
 * 放大到 32MB 可以覆盖常见的截图裁剪（~24MB 原图）。再大就该用 `out` 落盘而不是回传。
 */
  const MAX_STREAM_BYTES_HARD = 32 * 1024 * 1024

  /**
   * 进程退出后，最多再等多久让残余输出排空（毫秒）。
   *
   * 为什么需要：原来的完成判定是 `Promise.all([进程退出, stdout 读完, stderr 读完])`。
   * 只要命令留下**占着管道的后代进程**（`sleep 100 &`、ssh 会话、后台服务），
   * 主进程即使已经退出，流也不会关闭 —— 于是"12 秒的活"要等几分钟才算完成，
   * 同步调用甚至一路顶到超时上限。
   *
   * 实测（同样的 await-stream 写法）：普通命令流关闭 0.98s；
   * 带一个 `sleep 5 &` 的命令进程 0.26s 退出，但流要 5.66s 才关闭。
   *
   * 现在改成：进程退出后只等这一小段窗口，之后用**已经收到的字节**收尾。
   */
  export const EXIT_DRAIN_GRACE_MS = 750

/** 回给模型的输出上限。 */
const MODEL_HEAD_CHARS = 4000
const MODEL_TAIL_CHARS = 1000

/** 默认与最长执行时间。 */
export const DEFAULT_TIMEOUT_MS = 120_000
export const MAX_TIMEOUT_MS = 600_000

/**
 * 挂了后台作业能力时，shell 的同步等待上限（毫秒）。
 *
 * 目标：**任何任务都不该长时间阻塞会话**。同步只等 20 秒，超过就转成后台作业
 * 立即返回 job id（`adoptAsJob`），作业完成会自动唤醒会话。
 * 没挂 `jobs` 服务时退回 {@link DEFAULT_TIMEOUT_MS}：那种情况转不了后台，
 * 过早超时只会把本来能跑完的命令杀掉。
 */
export const SHELL_SYNC_TIMEOUT_MS = 20_000

/**
 * 当前组合下 shell 该用的同步等待上限。
 * @param {object} ctx - 插件上下文。
 * @returns {number} 毫秒。
 */
export function shellSyncTimeoutMs(ctx) {
  try {
    const jobs = ctx?.get?.('jobs')
    if (jobs !== undefined && jobs !== null && typeof jobs.start === 'function') return SHELL_SYNC_TIMEOUT_MS
  } catch {
    /* 取服务失败按"没有后台作业"处理 */
  }
  return DEFAULT_TIMEOUT_MS
}

/**
 * 子进程环境：编码统一 + 镜像加速（pip/npm）+ 关掉颜色噪声 + 运行期探测出的代理。
 *
 * 运行期环境由 `lib/proxy.js` 的 `ensureRuntimeEnv()` 写入（含 HTTP(S)_PROXY 与镜像），
 * 放在最后合并，因此设置文件里的值优先于这里的默认值。
 * @param {Record<string, string>} [extra] - 额外覆盖项。
 * @returns {Record<string, string|undefined>} 完整环境。
 */
export function subprocessEnv(extra = {}) {
  const host = (() => {
    try {
      return new URL(PIP_INDEX_URL).host
    } catch {
      return undefined
    }
  })()
  return {
    ...process.env,
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
    PYTHONLEGACYWINDOWSSTDIO: '0',
    NO_COLOR: '1',
    TERM: 'dumb',
    PIP_DISABLE_PIP_VERSION_CHECK: '1',
    PIP_INDEX_URL,
    ...(host === undefined ? {} : { PIP_TRUSTED_HOST: host }),
    ...runtimeEnvVars(),
    ...extra
  }
}

/**
 * 每个 python 可执行文件对应的路径风格缓存（可执行文件路径 → 'posix' | 'windows'）。
 *
 * 为什么需要：Windows 上 PATH 里的 `python` 常常是 MSYS2/Cygwin 的
 * `C:\msys64\usr\bin\python.exe`。这种 python **不做 argv 的 Windows 路径转换**，
 * 收到 `D:\x\y.py` 会当成相对路径（拼在当前工作目录后面），于是报
 * `python: can't open file '/c/.../D:\x\y.py'` —— 按原字符集写回（GBK/UTF-16）
 * 和 SFTP 侧车都会因此失效。给它的脚本路径必须是 POSIX 形式 `/d/x/y.py`
 * （实测 MSYS2 python 3.12 接受；原生 Windows python 不接受，只认 Windows 形式），
 * 所以先探测一次 python 属于哪种世界，再决定路径写法。
 */
const pythonPathStyles = new Map()

/**
 * 探测一个 python 可执行文件属于哪种路径风格（成功探测后按可执行文件缓存）。
 * @param {object} ctx - 插件上下文（需要 subprocess 服务）。
 * @param {object} exec - 工具执行上下文（提供 signal）。
 * @param {string} python - 已解析的 python 可执行文件路径。
 * @returns {Promise<'posix'|'windows'>} 路径风格；探测失败按 'windows'（原生 python 的默认）。
 */
export async function pythonPathStyle(ctx, exec, python) {
  const cached = pythonPathStyles.get(python)
  if (cached !== undefined) return cached
  let style = 'windows'
  try {
    const probe = await execCapture(ctx, exec, {
      argv: [python, '-c', 'import sys;print(sys.platform)'],
      // cwd 必须**保证存在**：process.cwd() 指向已删除目录时不会抛错，只会让 spawn ENOENT，
      // 于是这里探不出 posix 世界 → argv 路径不转换 → `can't open file '/c/…/D:\…'` 回归。
      // 解释器自己的目录必然存在（候选都是绝对路径），再兜到经过验证的 process.cwd() / home。
      cwd: usableCwd(typeof python === 'string' && isAbsolute(python) ? dirname(python) : undefined),
      timeoutMs: 20_000
    })
    if (probe.exitCode === 0) {
      style = /cygwin|msys|mingw/iu.test(probe.stdout) ? 'posix' : 'windows'
      pythonPathStyles.set(python, style)
    }
  } catch {
    /* 探测不了就按 Windows 形式走（原生 python 的默认，也是本插件历史的写法） */
  }
  return style
}

/**
 * 把 Windows 绝对路径转成该风格 python 能打开的 argv 形式。
 * 非 Windows 绝对路径（含远程 POSIX 路径）原样返回，因此对 `--root /volume1` 这类值是安全的。
 * @param {string} path - 绝对路径。
 * @param {'posix'|'windows'} style - pythonPathStyle 的结果。
 * @returns {string} 可直接放进 argv 的路径。
 */
export function pythonPathArg(path, style) {
  if (style !== 'posix') return path
  const drive = /^([A-Za-z]):[\\/](.*)$/su.exec(path)
  if (drive !== null) return `/${drive[1].toLowerCase()}/${drive[2].replace(/\\/gu, '/')}`
  if (path.startsWith('\\\\')) return `//${path.slice(2).replace(/\\/gu, '/')}`
  return path
}

/**
 * 边读一个流边累积，**不阻塞**调用方。
 *
 * 与旧的 `drain()` 的区别：它把"读流"和"等读完"拆开 —— `done` 可能永远不 resolve
 * （后代进程占着管道），但 `collected()` 随时可取当前已收到的内容。
 *
 * @param {import('node:stream').Readable|undefined} stream - 子进程流。
 * @param {number} cap - 保留上限。
 * @returns {{done: Promise<void>, collected: () => {bytes: Buffer, overflow: boolean}}} 累积器。
 */
function drainShared(stream, cap) {
  const chunks = []
  let total = 0
  let overflow = false
  const done = (async () => {
    if (stream === undefined) return
    try {
      for await (const chunk of stream) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        if (total >= cap) {
          overflow = true
          continue
        }
        chunks.push(buffer)
        total += buffer.length
      }
    } catch {
      /* 流被中止或管道关闭：用已收到的内容收尾 */
    }
  })()
  return { done, collected: () => ({ bytes: Buffer.concat(chunks), overflow }) }
}

/**
 * 进程退出后，只等一个短暂窗口让残余输出排空。
 *
 * 进程已退出就不会再有"本进程"的输出了；剩下的字节只可能来自仍占着管道的后代。
 * 等满窗口仍未关闭就带着已有字节返回，不再把会话/作业卡在那里。
 *
 * @param {object} spec - 等待参数。
 * @param {Promise<object>} spec.exited - 进程结束信号（`handle.done`）。
 * @param {Promise<unknown>[]} spec.drains - 各流的 `done`。
 * @param {number} [spec.graceMs] - 排空窗口，默认 {@link EXIT_DRAIN_GRACE_MS}。
 * @returns {Promise<{outcome: object, drained: boolean}>} 进程结果与是否在窗口内排空完毕。
 */
export async function settleAfterExit({ exited, drains, graceMs }) {
  const outcome = await exited
  const wait = graceMs ?? EXIT_DRAIN_GRACE_MS
  const all = Promise.all(drains)
  let drained = false
  await Promise.race([
    all.then(() => { drained = true }),
    new Promise((resolve) => { setTimeout(resolve, wait) })
  ])
  // all 可能永远 pending（管道被后代占着）：挂个空 catch 防止以后 settle 时产生未处理拒绝。
  all.catch(() => {})
  return { outcome, drained }
}

/**
 * 解码并按 head/tail 截断。
 * @param {{bytes: Buffer, overflow: boolean}} collected - 排空结果。
 * @returns {{text: string, truncated: boolean}} 模型可见文本。
 */
function render(collected) {
  if (collected.bytes.length === 0) return { text: '', truncated: false }
  const decoded = decodeText(new Uint8Array(collected.bytes))
  const text = decoded.text.replace(/\r\n/g, '\n').trimEnd()
  const tooLong = collected.overflow || text.length > MODEL_HEAD_CHARS + MODEL_TAIL_CHARS
  if (!tooLong) return { text, truncated: false }
  const head = text.slice(0, MODEL_HEAD_CHARS)
  const tail = text.slice(-MODEL_TAIL_CHARS)
  const omitted = Math.max(0, text.length - head.length - tail.length)
  return {
    text: `${head}\n\n…[省略 ${omitted} 字符]…\n\n${tail}`,
    truncated: true
  }
}

/**
 * 取完整未截断的文本（给需要 JSON.parse 子进程输出的内部调用方用）。
 *
 * **为什么需要它**：`render()` 的 head/tail 截断是给模型看的展示层。
 * 拿它去 `JSON.parse` 会切在字符串中间——实测报
 * `Unterminated string in JSON at position 4000`（正好是 MODEL_HEAD_CHARS），
 * 图片侧车把裁剪结果以 base64 塞在同一行 JSON 里，稍大一点的图必然触发。
 *
 * @param {{bytes: Buffer, overflow: boolean}} collected - 排空结果。
 * @returns {string} 完整文本。
 */
function renderFull(collected) {
  if (collected.bytes.length === 0) return ''
  return decodeText(new Uint8Array(collected.bytes)).text.replace(/\r\n/g, '\n').trimEnd()
}

/**
 * 把 argv 压成一行作业显示名（`job_list` 里看到的那段）。
 *
 * 只保留可执行文件名与参数摘要：argv[0] 常是长绝对路径（python.exe 的完整路径），
 * 全打出来会把作业列表挤爆，也看不出在跑什么。
 *
 * @param {readonly string[]|undefined} argv - 完整 argv。
 * @returns {string} 显示名，最长 120 字符。
 */
function renderLabel(argv) {
  const parts = Array.isArray(argv) ? argv.map((item) => String(item ?? '')).filter((item) => item !== '') : []
  if (parts.length === 0) return 'process'
  // 保留可执行文件名（去掉目录），其余参数原样保留
  const [first, ...rest] = parts
  const program = first.split(/[\\/]/u).pop() || first
  const line = [program, ...rest].join(' ')
  return line.length > 120 ? `${line.slice(0, 120)}…` : line
}

/**
 * 后台执行一个 argv：启动进程并把输出持续喂给回调。
 *
 * 与 {@link execCapture} 的区别：不等进程结束，返回一个 promise 只是为了让
 * `jobs.start()` 的 `done` 有着落；调用方在启动后立刻返回作业 id。
 *
 * 有意**不施加 MAX_TIMEOUT_MS 超时**：后台作业的意义就是跑得比同步上限更久，
 * 终止交给 `job_kill`。
 *
 * @param {object} ctx - 插件上下文。
 * @param {object} exec - 工具执行上下文。
 * @param {object} spec - 执行参数。
 * @param {readonly string[]} spec.argv - 完整 argv。
 * @param {string} spec.cwd - 工作目录。
 * @param {(text: string) => void} spec.onOutput - 增量输出回调。
 * @param {Record<string, string>} [spec.env] - 额外环境变量。
 * @returns {Promise<{exitCode: number, signal?: string}>} 进程结束后 resolve。
 */
export async function execStreaming(ctx, exec, spec) {
  const subprocess = ctx.get('subprocess')
  if (subprocess === undefined) throw new Error('需要 subprocess 服务，但当前组合没有挂载它')
  const controller = new AbortController()
  // **不要跟随 exec.signal**：那是「当前这一步工具调用」的信号，工具一返回就会被 abort，
  // 用来回收这一步的资源。绑上去会导致刚启动的后台任务立刻被连带杀掉 ——
  // 表现为"后台跑不动 / 长任务总在中途消失"。后台作业只由 job_kill 或进程自然结束来收尾。
  // （同步模式 execCapture 仍要跟随 exec.signal：那时调用方还在等，取消就该杀掉。）
  try {
    const handle = subprocess.spawn({
      argv: spec.argv,
      cwd: spec.cwd,
      stdio: {
        stdin: spec.stdin === undefined ? 'ignore' : { data: spec.stdin },
        stdout: 'pipe',
        stderr: 'pipe'
      },
      graceMs: 5000,
      signal: controller.signal,
      env: subprocessEnv(spec.env)
    })
    // 增量转给作业：两个流各自边收边转，顺序以到达为准（stdout/stderr 本就可能交错）
    const forward = async (stream) => {
      if (stream === undefined || stream === null) return
      try {
        for await (const chunk of stream) {
          const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
          if (text !== '') spec.onOutput(text)
        }
      } catch {
        /* 流被中止（job_kill）时安静收尾 */
      }
    }
    // 进程退出后只给残余输出一个短窗口：后代进程占着管道时**不要**无限等下去，
    // 否则作业永远不结算，job_output / 完成通知都会迟到（实测差几分钟）。
    const { outcome } = await settleAfterExit({
      exited: handle.done,
      drains: [forward(handle.stdout), forward(handle.stderr)]
    })
    return {
      exitCode: outcome.exitCode ?? -1,
      ...(outcome.signal === null ? {} : { signal: String(outcome.signal) })
    }
  } finally {
    // 没有监听 exec.signal，也就没有要摘的监听器
  }
}

/**
 * 执行一个 argv 并收集输出。
 * @param {object} ctx - 插件上下文。
 * @param {object} exec - 工具执行上下文（提供 signal）。
 * @param {object} spec - 执行参数。
 * @param {readonly string[]} spec.argv - 完整 argv（含可执行文件）。
 * @param {string} spec.cwd - 工作目录（宿主路径）。
 * @param {number} [spec.timeoutMs] - 超时毫秒。
 * @param {Record<string, string>} [spec.env] - 额外环境变量。
 * @returns {Promise<{exitCode: number, signal?: string, timedOut: boolean, durationMs: number, stdout: string, stderr: string, output: string, truncated: boolean}>} 执行结果。
 */
export async function execCapture(ctx, exec, spec) {
  const subprocess = ctx.get('subprocess')
  if (subprocess === undefined) throw new Error('需要 subprocess 服务，但当前组合没有挂载它')
  const timeoutMs = spec.timeoutMs ?? DEFAULT_TIMEOUT_MS
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
    // 用用户/模型看到的**参数名**（timeout_ms）而不是内部变量名，
    // 并给出秒数换算与替代方案：只说"必须在 1..600000 之间"没法自我纠正。
    const given = Number.isFinite(timeoutMs) ? `${timeoutMs} ms` : String(spec.timeoutMs)
    throw new Error(`timeout_ms 超出范围（收到 ${given}）：允许 1..${MAX_TIMEOUT_MS} 毫秒，`
      + `即最长 ${MAX_TIMEOUT_MS / 60000} 分钟。超过这个时长的任务请用后台任务（job_list / job_output 轮询）分批跑。`)
  }

  const controller = new AbortController()
  const onAbort = () => controller.abort()
  exec.signal?.addEventListener('abort', onAbort, { once: true })
  let timedOut = false
  let backgroundJobId
  // 超时不再立刻杀进程：先试着托管成后台作业。
  // 托管成功 → 进程继续跑，调用方拿到 job id 用 job_output 增量读；
  // 托管失败（没挂 ctx.jobs / 超过并发上限）→ 退回原来的 abort 行为。
  let resolveAdopted
  const adopted = new Promise((resolve) => { resolveAdopted = resolve })
  const timer = setTimeout(() => {
    timedOut = true
    resolveAdopted()
  }, timeoutMs)
  const startedAt = Date.now()
  try {
    const handle = subprocess.spawn({
      argv: spec.argv,
      cwd: spec.cwd,
      stdio: {
        stdin: spec.stdin === undefined ? 'ignore' : { data: spec.stdin },
        stdout: 'pipe',
        stderr: 'pipe'
      },
      graceMs: 5000,
      signal: controller.signal,
      env: subprocessEnv(spec.env)
    })
    // 二进制载荷（图片 base64）需要比文本工具更大的上限：2MB 只够几十 KB 的图。
    const streamCap = Number.isFinite(spec.maxStreamBytes) && spec.maxStreamBytes > 0
      ? Math.min(spec.maxStreamBytes, MAX_STREAM_BYTES_HARD)
      : MAX_STREAM_BYTES
    // 超时与正常结束赛跑：先到者决定去向。
    // 正常结束 = 进程退出 + 短暂排空窗口（不是"等到流关闭"，那会被后代进程拖住）。
    const outDrain = drainShared(handle.stdout, streamCap)
    const errDrain = drainShared(handle.stderr, streamCap)
    const finished = settleAfterExit({ exited: handle.done, drains: [outDrain.done, errDrain.done] })
    const raceResult = await Promise.race([finished.then((r) => ({ kind: 'done', r })), adopted.then(() => ({ kind: 'timeout' }))])
    if (raceResult.kind === 'timeout' && timedOut) {
      const job = adoptAsJob(ctx, exec, {
        label: renderLabel(spec.argv),
        cancelProcess: () => controller.abort(),
        done: handle.done.then((o) => ({ exitCode: o.exitCode ?? -1, cancelled: o.signal !== null }))
      })
      if (job !== undefined) {
        backgroundJobId = job.id
        ctx.logger?.info(`agentkit: 命令超过 ${Math.round(timeoutMs / 1000)} 秒，已转后台作业 ${job.id}`)
        // **立刻返回**：作业已经接管这个进程，调用方不该继续等它跑完。
        // 只把超时前已经收到的输出带回去当上下文（drain 仍在后台把后续输出转给作业）。
        return {
          exitCode: -1,
          timedOut: true,
          backgroundJobId: job.id,
          durationMs: Date.now() - startedAt,
          stdout: '',
          stderr: '',
          output: `已在后台继续运行：作业 ${job.id}\n用 job_output 增量读输出，job_kill 终止。`,
          truncated: false
        }
      }
      // 托管不了就按原行为终止，别让调用无限期挂着
      controller.abort()
    }
    const { outcome } = await finished
    const stdout = outDrain.collected()
    const stderr = errDrain.collected()
    const out = render(stdout)
    const err = render(stderr)
    const parts = []
    if (out.text !== '') parts.push(out.text)
    if (err.text !== '') parts.push(`[stderr]\n${err.text}`)
    return {
      exitCode: outcome.exitCode ?? -1,
      ...(outcome.signal === null ? {} : { signal: String(outcome.signal) }),
      timedOut,
      // 超时但成功转后台时，这行提示就是调用方需要的全部信息
      ...(backgroundJobId === undefined ? {} : { backgroundJobId }),
      durationMs: Date.now() - startedAt,
      stdout: out.text,
      stderr: err.text,
      output: backgroundJobId === undefined
        ? parts.join('\n')
        : [`已在后台继续运行：作业 ${backgroundJobId}`, '用 job_output 增量读输出，job_kill 终止。']
          .concat(parts.length === 0 ? [] : ['', '超时前的输出：', ...parts])
          .join('\n'),
      truncated: out.truncated || err.truncated,
      // 需要 JSON.parse 输出的内部调用方（图片侧车）用这个，别用 output。
      ...(spec.rawOutput === true
        ? { rawStdout: renderFull(stdout), rawOverflow: stdout.overflow }
        : {})
    }
  } finally {
    clearTimeout(timer)
    exec.signal?.removeEventListener('abort', onAbort)
  }
}
