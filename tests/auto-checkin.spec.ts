/**
 * 自动签到调度器的回归测试。
 *
 * 这个模块以前一个测试都没有，结果两个问题都拖到线上才发现：
 *
 *   1. 重启后 runs/claims/lastMessage 全丢，面板上只剩一句「还没有运行过」；
 *   2. 日志只在「领取成功」时写一行，之后 15 分钟一次的「今日已领取」完全
 *      静默 —— 用户以为调度器停了。
 *
 * 测试用临时 HOME / DSH_HOME，避免碰真实设置与日志；客户端是伪的，不打网络。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  autoCheckinStatePath,
  createAutoCheckinScheduler,
  emptyAutoCheckinState,
  localDayKey,
  normalizePersistedAutoCheckin,
  type AutoCheckinState,
} from '../src/auto-checkin.ts'

/** 临时 HOME + DSH_HOME：设置文件和日志都落在里面，测试完删掉。 */
async function useTempHome(opts: { autoCheckin?: boolean } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'madao-auto-'))
  const prevHome = process.env.HOME
  const prevDshHome = process.env.DSH_HOME
  process.env.HOME = home
  process.env.DSH_HOME = home
  await writeFile(
    join(home, 'dsh-connect-madao-state.json'),
    JSON.stringify({
      schemaVersion: 1,
      composerChip: true,
      autoCheckin: opts.autoCheckin ?? true,
      hiddenModels: [],
      contextCaps: {},
    }),
    'utf8',
  )
  return {
    home,
    async restore() {
      if (prevHome === undefined) delete process.env.HOME
      else process.env.HOME = prevHome
      if (prevDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHome
      await rm(home, { recursive: true, force: true })
    },
  }
}

/** 伪 client：给一条 campaign=34 的活动；记录 claim / confirm 的调用次数。 */
function fakeClient(status: string, opts: { claimable?: boolean } = {}) {
  const calls = { delivery: 0, claim: 0, confirm: 0 }
  const client = {
    async getJson(path: string) {
      calls.delivery += 1
      if (path.startsWith('/v1/ops/delivery')) {
        return {
          code: 0,
          data: {
            items: [
              {
                campaignId: 34,
                title: '每日签到领100积分',
                type: 'USER_LOGIN',
                extra: { triggerEvent: 'user.login' },
                status,
                claimable: opts.claimable ?? status === 'ELIGIBLE',
                benefitAmount: 100,
              },
            ],
          },
        }
      }
      return {}
    },
    async postJson(path: string) {
      if (path === '/v1/ops/claim') {
        calls.claim += 1
        return { code: 0, message: 'ok', data: { status: 'CLAIMED', totalAmount: 100 } }
      }
      calls.confirm += 1
      return { code: 0, message: 'ok', data: { status: 'CONFIRMED', totalAmount: 100 } }
    },
  } as any
  return { client, calls }
}

async function readSaved(): Promise<any> {
  return JSON.parse(await readFile(autoCheckinStatePath(), 'utf8'))
}

test('命中 ELIGIBLE：领取一次、落盘，并在 15 分钟内不再重复请求', async () => {
  const temp = await useTempHome()
  try {
    const { client, calls } = fakeClient('ELIGIBLE')
    const state = emptyAutoCheckinState()
    const scheduler = createAutoCheckinScheduler({ state, getClient: async () => client })

    const first = await scheduler.tick()
    assert.equal(first.lastResult, 'claimed')
    assert.equal(first.claims, 1)
    assert.equal(first.runs, 1)
    assert.equal(first.lastAmount, 100)
    assert.equal(first.lastMessage, '已自动签到，+100 积分')
    assert.equal(calls.claim, 1)
    assert.equal(calls.confirm, 1)

    // 15 分钟节流：紧接着再 tick 一次，不应该再打上游。
    const second = await scheduler.tick()
    assert.equal(second.runs, 1)
    assert.equal(calls.delivery, 1)
    assert.equal(calls.claim, 1)

    const saved = await readSaved()
    assert.equal(saved.lastResult, 'claimed')
    assert.equal(saved.claims, 1)
    assert.equal(saved.day, localDayKey())
    assert.ok(saved.loggedKey, 'loggedKey 要落盘，否则重启后同一天会重复写日志')
  } finally {
    await temp.restore()
  }
})

test('重启后接回当天的状态：runs/claims/上次结果都还在', async () => {
  const temp = await useTempHome()
  try {
    const firstClient = fakeClient('ELIGIBLE')
    await createAutoCheckinScheduler({
      state: emptyAutoCheckinState(),
      getClient: async () => firstClient.client,
    }).tick()

    // 模拟 DSH 重启：新调度器、空状态，但磁盘上有上一次的记录。
    const secondClient = fakeClient('CONFIRMED')
    const state = emptyAutoCheckinState()
    const restored = await createAutoCheckinScheduler({
      state,
      getClient: async () => secondClient.client,
    }).tick()

    assert.equal(restored.lastResult, 'already')
    assert.equal(restored.claims, 1, 'claims 应该从磁盘接回来')
    assert.equal(restored.runs, 2, '上一轮 1 次 + 本轮 1 次')
    assert.match(restored.lastMessage ?? '', /今日已领取/)
    assert.equal(secondClient.calls.claim, 0)
  } finally {
    await temp.restore()
  }
})

test('跨天后不搬旧结果：昨天的「今日已领取」不该出现在今天的面板上', async () => {
  const temp = await useTempHome()
  try {
    await writeFile(
      autoCheckinStatePath(),
      JSON.stringify({
        schemaVersion: 1,
        day: '2000-01-01',
        lastRunAt: 1,
        lastResultAt: 1,
        lastResult: 'claimed',
        lastMessage: '昨天领的',
        lastAmount: 100,
        runs: 9,
        claims: 9,
        loggedKey: '2000-01-01|claimed',
      }),
      'utf8',
    )

    const state = emptyAutoCheckinState()
    const scheduler = createAutoCheckinScheduler({ state, getClient: async () => null })
    const out = await scheduler.tick()

    assert.equal(out.lastResult, 'skip')
    assert.equal(out.runs, 0, '跨天不接 runs')
    assert.equal(out.claims, 0, '跨天不接 claims')
    assert.notEqual(out.lastMessage, '昨天领的')
  } finally {
    await temp.restore()
  }
})

test('凭据没就绪（client=null）不占 15 分钟节流窗口，下一分钟还能再试', async () => {
  const temp = await useTempHome()
  try {
    let ready = false
    const { client, calls } = fakeClient('ELIGIBLE')
    const scheduler = createAutoCheckinScheduler({
      state: emptyAutoCheckinState(),
      getClient: async () => (ready ? client : null),
    })

    const first = await scheduler.tick()
    assert.equal(first.lastResult, 'skip')
    assert.equal(first.runs, 0)
    assert.equal(calls.delivery, 0)

    ready = true
    const second = await scheduler.tick()
    assert.equal(second.lastResult, 'claimed', '前一次 skip 不该把本轮也挡掉')
    assert.equal(calls.claim, 1)
  } finally {
    await temp.restore()
  }
})

test('开关关闭时安静返回，不请求上游', async () => {
  const temp = await useTempHome({ autoCheckin: false })
  try {
    const { client, calls } = fakeClient('ELIGIBLE')
    const scheduler = createAutoCheckinScheduler({ state: emptyAutoCheckinState(), getClient: async () => client })
    const out = await scheduler.tick()

    assert.equal(out.enabled, false)
    assert.equal(out.lastMessage, '自动签到已关闭')
    assert.equal(calls.delivery, 0)
    assert.equal(calls.claim, 0)
  } finally {
    await temp.restore()
  }
})

test('落盘记录归一化：坏字段逐项丢弃，别整份作废', async () => {
  assert.equal(normalizePersistedAutoCheckin(null), null)
  assert.equal(normalizePersistedAutoCheckin('nope'), null)

  const out = normalizePersistedAutoCheckin({
    day: '2026-12-01',
    lastRunAt: 123,
    lastResult: 'bogus',
    lastMessage: 'x'.repeat(999),
    lastAmount: -5,
    runs: 3.8,
    claims: '7',
    loggedKey: 42,
  })
  assert.ok(out)
  assert.equal(out.lastRunAt, 123)
  assert.equal(out.lastResult, null, '未知结果要丢掉')
  assert.equal(out.lastMessage?.length, 300, '长文本要截断')
  assert.equal(out.lastAmount, null, '负数不合法')
  assert.equal(out.runs, 3)
  assert.equal(out.claims, 0, '非数字按 0')
  assert.equal(out.loggedKey, null)
})

test('emptyAutoCheckinState 的字段与 AutoCheckinState 一致', () => {
  const state = emptyAutoCheckinState() as AutoCheckinState
  assert.deepEqual(Object.keys(state).sort(), [
    'claims',
    'enabled',
    'lastAmount',
    'lastMessage',
    'lastResult',
    'lastResultAt',
    'lastRunAt',
    'runs',
  ])
})