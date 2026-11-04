/**
 * Host 自测：子智能体费用聚合（scanSessionIndex / foldSessionCost / collectSubagentCosts）。
 * 构造临时 DSH_HOME/sessions 目录与 zstd 会话日志，不触碰真实用户数据。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { freshTempDir, removeTempDir } from './_harness.mjs'

export const meta = { name: 'subagents', section: 'DESIGN 子智能体费用' }

/** 生成一个 session.v4.jsonl.zstd（单帧 zstd）。 */
function writeSession(dir, header, events) {
  fs.mkdirSync(dir, { recursive: true })
  const lines = [JSON.stringify({ type: 'session', version: 4, ...header }), ...events.map((event) => JSON.stringify(event))]
  const text = lines.join('\n') + '\n'
  const compressed = zlib.zstdCompressSync(Buffer.from(text, 'utf8'))
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), compressed)
}

/** 构造一次 assistant/message 用量事件（谷价时段：2026-11-04 22:00 北京时间）。 */
function messageEvent(seq, turn, step, usage) {
  return {
    type: 'assistant/message',
    seq,
    time: Date.UTC(2026, 10, 4, 14, 0, 0),
    data: {
      turn,
      step,
      message: { role: 'assistant', content: [], source: { kind: 'model', provider: 'deepseek-account', model: 'deepseek-flash' } },
      usage,
    },
  }
}

const USAGE = { inputTokens: 1000, outputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0 }
// 谷价 flash：1000*1/1e6 + 1000*4/1e6 = 0.001 + 0.004 = 0.005
const EXPECTED_COST = 0.005

export async function run() {
  const home = freshTempDir('subagents-home')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const sessionsRoot = path.join(home, 'sessions', '--workspace--')
    writeSession(path.join(sessionsRoot, 'main-session'), { id: 'main-session', createdAt: 1000, cwd: 'C:/ws', isSeeded: false, delegationDepth: 0 }, [
      messageEvent(1, 1, 1, USAGE),
    ])
    writeSession(path.join(sessionsRoot, 'child-a'), { id: 'child-a', parentSession: 'main-session', origin: 'subagent', createdAt: 2000, cwd: 'C:/ws', isSeeded: false, delegationDepth: 1 }, [
      { type: 'subagent/descriptor', seq: 0, time: 2000, data: { version: 3, mode: 'continuable', provider: 'spawn', label: 'Child A label' } },
      messageEvent(1, 1, 1, USAGE),
      messageEvent(2, 1, 2, USAGE),
    ])
    writeSession(path.join(sessionsRoot, 'child-b'), { id: 'child-b', parentSession: 'child-a', origin: 'subagent', createdAt: 3000, cwd: 'C:/ws', isSeeded: false, delegationDepth: 2 }, [
      { type: 'subagent/descriptor', seq: 0, time: 3000, data: { version: 3, mode: 'one-shot', provider: 'spawn', label: 'Grandchild' } },
      messageEvent(1, 1, 1, USAGE),
    ])
    writeSession(path.join(sessionsRoot, 'unrelated'), { id: 'unrelated', createdAt: 4000, cwd: 'C:/ws', isSeeded: false, delegationDepth: 0 }, [
      messageEvent(1, 1, 1, USAGE),
    ])

    const { collectSubagentCosts, foldSessionCost, scanSessionIndex, sessionsRoot: rootOf } = await import('../../lib/subagents.js')
    assert.equal(rootOf(), path.join(home, 'sessions'))

    const index = scanSessionIndex()
    assert.equal(index.size, 4, '四个会话都进入索引')
    assert.equal(index.get('child-a').parentSession, 'main-session')
    assert.equal(index.get('main-session').parentSession, undefined)

    const cost = foldSessionCost(path.join(sessionsRoot, 'child-a', 'session.v4.jsonl.zstd'))
    assert.equal(cost.cost, 2 * EXPECTED_COST, '子会话两次 assistant/message 的费用')
    assert.equal(cost.tokens, 4 * USAGE.inputTokens)

    const result = collectSubagentCosts('main-session')
    assert.equal(result.sessionId, 'main-session')
    assert.equal(result.children.length, 2, '直接子级 + 孙级')
    const byId = Object.fromEntries(result.children.map((child) => [child.id, child]))
    assert.equal(byId['child-a'].depth, 1)
    assert.equal(byId['child-a'].label, 'Child A label')
    assert.equal(byId['child-a'].cost, 2 * EXPECTED_COST)
    assert.equal(byId['child-b'].depth, 2)
    assert.equal(byId['child-b'].label, 'Grandchild')
    assert.equal(byId['child-b'].cost, EXPECTED_COST)
    assert.equal(result.subtotal.cost, 3 * EXPECTED_COST)

    const unrelated = collectSubagentCosts('unrelated')
    assert.equal(unrelated.children.length, 0)
    assert.equal(unrelated.subtotal.cost, 0)
    return { children: result.children.length, subtotalCost: result.subtotal.cost }
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    removeTempDir(home)
  }
}
