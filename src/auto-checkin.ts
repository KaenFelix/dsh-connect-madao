/**
 * 自动签到。
 *
 * 码道签到是「一天一次、点按钮才领」的接口（`POST /v1/ops/claim`，campaignId=34）。
 * 本模块把它包成一个可选的定时任务，由界面上的「自动签到」开关控制。
 *
 * 四条设计约束，都是刻意的：
 *
 *   1. **默认关闭。** 签到会改变账号状态，不该由插件替用户决定。只有用户在
 *      面板里显式打开才运行。
 *   2. **节流。** 每分钟 tick 一次，但两次**真实请求之间至少间隔 15 分钟**。
 *      签到接口本身有频率限制，网络抖动时更不该连续打。
 *   3. **失败不放大。** 任何异常都吞掉并记录，绝不让调度器把宿主的桥接服务
 *      打挂；没有客户端（凭据没就绪）时安静跳过，等下一轮。
 *   4. **可验证。** 每天至少往 chat.log 写一行结果，并把「上次跑的时间/结果」
 *      落到 `$DSH_HOME/dsh-connect-madao-checkin.json` —— 否则重启一次计数就
 *      归零、日志里又只有「领取成功」才有行，看起来就像从来没跑过。
 *
 * 复用桥接服务那一份已登录的客户端（含 STS 续期），不另建一套 —— 否则
 * 两条链路会各自换 STS，撞上 IAM 的频率限制。
 *
 * @module dsh-connect-madao/auto-checkin
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { claimCheckin } from './checkin.ts'
import { dshHome, readSettings } from './settings.ts'
import { chatLog } from './protocol/log.ts'

/** tick 间隔：每分钟看一次「该不该跑」。 */
const TICK_MS = 60_000

/** 两次真实请求之间的最小间隔（15 分钟）。 */
const CLAIM_INTERVAL_MS = 15 * 60_000

/** 持久化文件名（与设置文件同级，便于一起备份/清理）。 */
const STATE_FILENAME = 'dsh-connect-madao-checkin.json'

/** 一次自动签到的结果。 */
export type AutoCheckinResult = 'claimed' | 'already' | 'skip' | 'error'

/** 自动签到对外可见的运行状态（面板据此显示「上次：…」）。 */
export interface AutoCheckinState {
  enabled: boolean
  /** 上一次**尝试**领取的时间（epoch ms） */
  lastRunAt: number | null
  /** 上一次拿到结果的时间（epoch ms） */
  lastResultAt: number | null
  /** claimed = 领到了；already = 今天已领过；skip = 没条件跑；error = 出错 */
  lastResult: AutoCheckinResult | null
  lastMessage: string | null
  lastAmount: number | null
  /** 累计运行轮数 */
  runs: number
  /** 累计成功领取次数 */
  claims: number
}

/** 落盘的那一份（只存状态，不存设置 —— 开关仍然只认 settings）。 */
export interface PersistedAutoCheckin {
  schemaVersion: 1
  /** 这条记录归属的本地日期（YYYY-MM-DD）。跨天后的记录不再往面板上搬。 */
  day: string | null
  lastRunAt: number | null
  lastResultAt: number | null
  lastResult: AutoCheckinResult | null
  lastMessage: string | null
  lastAmount: number | null
  runs: number
  claims: number
  /** 已写进 chat.log 的「日期|结果」标记，避免同一结果每 15 分钟刷一行。 */
  loggedKey: string | null
}

export function emptyAutoCheckinState(): AutoCheckinState {
  return {
    enabled: false,
    lastRunAt: null,
    lastResultAt: null,
    lastResult: null,
    lastMessage: null,
    lastAmount: null,
    runs: 0,
    claims: 0,
  }
}

/** 持久化文件路径（`$DSH_HOME` 未设时为 `~/.dsh`）。 */
export function autoCheckinStatePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(dshHome(env), STATE_FILENAME)
}

/** 本地日期键（不能用 toISOString：那是 UTC，会把凌晨的签到算到前一天）。 */
export function localDayKey(at: Date = new Date()): string {
  const y = at.getFullYear()
  const m = String(at.getMonth() + 1).padStart(2, '0')
  const d = String(at.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

/**
 * 归一化读到/传进来的落盘记录。
 *
 * 坏字段逐项丢弃而不是整份作废：文件写了一半时，至少还能保住 lastRunAt。
 */
export function normalizePersistedAutoCheckin(raw: unknown): PersistedAutoCheckin | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const result =
    record.lastResult === 'claimed' || record.lastResult === 'already' || record.lastResult === 'skip' || record.lastResult === 'error'
      ? record.lastResult
      : null
  const runs = finiteOrNull(record.runs)
  const claims = finiteOrNull(record.claims)
  return {
    schemaVersion: 1,
    day: typeof record.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(record.day) ? record.day : null,
    lastRunAt: finiteOrNull(record.lastRunAt),
    lastResultAt: finiteOrNull(record.lastResultAt),
    lastResult: result,
    lastMessage: typeof record.lastMessage === 'string' ? record.lastMessage.slice(0, 300) : null,
    lastAmount: finiteOrNull(record.lastAmount),
    runs: Math.floor(runs ?? 0),
    claims: Math.floor(claims ?? 0),
    loggedKey: typeof record.loggedKey === 'string' ? record.loggedKey.slice(0, 200) : null,
  }
}

async function readPersisted(env: NodeJS.ProcessEnv = process.env): Promise<PersistedAutoCheckin | null> {
  try {
    const text = await readFile(autoCheckinStatePath(env), 'utf8')
    return normalizePersistedAutoCheckin(JSON.parse(text))
  } catch {
    return null
  }
}

async function writePersisted(record: PersistedAutoCheckin, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  try {
    const target = autoCheckinStatePath(env)
    await mkdir(join(target, '..'), { recursive: true })
    const tmp = `${target}.${process.pid}.tmp`
    await writeFile(tmp, `${JSON.stringify(record, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    await rename(tmp, target)
  } catch {
    // 落盘失败不该影响签到本身：状态丢了最多是面板少一行「上次」。
  }
}

/** 调度器需要的宿主能力：一个「拿到当前可用 client」的函数。 */
export interface AutoCheckinHost {
  /** 取当前可用客户端；拿不到返回 null（凭据未就绪）。 */
  getClient(): Promise<import('./client.ts').MadaoClient | null>
  /** 状态暴露给设置路由。 */
  state: AutoCheckinState
}

export interface AutoCheckinScheduler {
  /** 跑一轮（幂等，内部自带节流）。返回最新状态。 */
  tick(): Promise<AutoCheckinState>
  state(): AutoCheckinState
  /** 开始定时（重复调用无副作用）。 */
  start(): void
  /** 停止定时并标记已释放。 */
  dispose(): void
}

export function createAutoCheckinScheduler(host: AutoCheckinHost): AutoCheckinScheduler {
  let timer: ReturnType<typeof setInterval> | null = null
  let disposed = false
  let running = false
  let lastAttemptAt = 0
  /** 上一轮看到的开关值：用来识别「刚从关变开」，那种情况要立刻跑一次。 */
  let wasEnabled = false
  /** 本次进程里已经写过日志的标记（跨天/结果变化才再写一行）。 */
  let loggedKey: string | null = null
  /** 落盘状态只补一次；tick 和 start 可能同时触发，用同一个 promise 去重。 */
  let hydrateOnce: Promise<void> | null = null

  const state = (): AutoCheckinState => host.state

  /** 把上一次进程留下的状态接回来（只接当天的，跨天要重新判断）。 */
  async function hydrate(): Promise<void> {
    const saved = await readPersisted()
    if (!saved) return
    loggedKey = saved.loggedKey
    // 昨天/前天的「今日已领取」搬到今天的面板上会自相矛盾；当天记录才恢复。
    if (saved.day !== localDayKey()) return
    host.state.lastRunAt = saved.lastRunAt
    host.state.lastResultAt = saved.lastResultAt
    host.state.lastResult = saved.lastResult
    host.state.lastMessage = saved.lastMessage
    host.state.lastAmount = saved.lastAmount
    host.state.runs = saved.runs
    host.state.claims = saved.claims
  }

  function ensureHydrated(): Promise<void> {
    return (hydrateOnce ??= hydrate().catch(() => {}))
  }

  /** 把当前状态落盘（失败静默）。 */
  async function persist(): Promise<void> {
    await writePersisted({
      schemaVersion: 1,
      day: localDayKey(),
      lastRunAt: host.state.lastRunAt,
      lastResultAt: host.state.lastResultAt,
      lastResult: host.state.lastResult,
      lastMessage: host.state.lastMessage,
      lastAmount: host.state.lastAmount,
      runs: host.state.runs,
      claims: host.state.claims,
      loggedKey,
    })
  }

  /**
   * 记一行日志，但同一「日期+结果」只记一次。
   *
   * 不这么做的后果：15 分钟一次的「今日已领取」会把日志刷满；只记成功又
   * 会让人以为调度器停了。折中是每天每种结果留一行，错误则按 message 去重
   * （同一条错误也只留一行，换了错误仍然会记）。
   */
  function logOnce(key: string, line: string): void {
    if (loggedKey === key) return
    loggedKey = key
    chatLog(line)
  }

  async function tick(): Promise<AutoCheckinState> {
    if (disposed || running) return state()
    running = true
    try {
      await ensureHydrated()

      const settings = await readSettings()
      const enabled = settings.autoCheckin === true
      host.state.enabled = enabled

      if (!enabled) {
        wasEnabled = false
        host.state.lastMessage = '自动签到已关闭'
        return state()
      }

      // 刚被打开：必须立刻跑一轮，不能让用户等到下一个 15 分钟窗口。
      const justEnabled = !wasEnabled
      wasEnabled = true
      const now = Date.now()
      if (!justEnabled && now - lastAttemptAt < CLAIM_INTERVAL_MS) return state()

      const client = await host.getClient()
      if (client === null) {
        // 凭据还没就绪不是错误：桥接服务本身可能正在初始化。安静等下一轮。
        // 注意**不**记 lastAttemptAt —— 否则一次启动期的 null 会把真正的
        // 领取推迟 15 分钟（以前就是这个行为）。
        host.state.lastResult = 'skip'
        host.state.lastMessage = '桥接未就绪（凭据未加载），稍后再试'
        logOnce(`${localDayKey()}|skip-idle`, `auto-checkin skip 桥接未就绪（凭据未加载）`)
        return state()
      }

      lastAttemptAt = now
      host.state.runs += 1

      const r = await claimCheckin(client)
      const at = Date.now()
      host.state.lastRunAt = at
      host.state.lastResultAt = at
      host.state.lastAmount = null

      if (r.available === false) {
        host.state.lastResult = 'skip'
        host.state.lastMessage = '福利列表里没有每日签到活动'
        logOnce(`${localDayKey()}|skip-unavailable`, `auto-checkin skip ${host.state.lastMessage}`)
      } else if (r.claimed === true) {
        host.state.lastResult = 'claimed'
        host.state.lastAmount = typeof r.amount === 'number' ? r.amount : null
        host.state.lastMessage = `已自动签到，+${r.amount ?? 100} 积分`
        host.state.claims += 1
        logOnce(`${localDayKey()}|claimed`, `auto-checkin OK amount=${r.amount ?? '-'}`)
      } else {
        // 今天已经领过（CLAIMED / CONFIRMED / CONSUMED）或当前不可领。
        host.state.lastResult = 'already'
        host.state.lastMessage = r.reason ?? '今日无需签到'
        logOnce(`${localDayKey()}|already`, `auto-checkin already ${host.state.lastMessage}`)
      }

      await persist()
    } catch (e) {
      const at = Date.now()
      host.state.lastRunAt = at
      host.state.lastResultAt = at
      host.state.lastResult = 'error'
      host.state.lastAmount = null
      host.state.lastMessage = String((e as Error)?.message ?? e).slice(0, 200)
      logOnce(`${localDayKey()}|error|${host.state.lastMessage}`, `auto-checkin ERROR ${host.state.lastMessage}`)
      await persist()
    } finally {
      running = false
    }
    return state()
  }

  return {
    tick,
    state,
    start() {
      // 提前把上次的状态接回来，面板第一次 GET /settings 就尽量不是空的。
      void ensureHydrated()
      if (timer !== null) return
      timer = setInterval(() => {
        void tick().catch(() => {})
      }, TICK_MS)
      // 不要为调度器把进程吊住：DSH 退出时它该跟着走。
      if (typeof timer.unref === 'function') timer.unref()
    },
    dispose() {
      disposed = true
      if (timer !== null) clearInterval(timer)
      timer = null
    },
  }
}