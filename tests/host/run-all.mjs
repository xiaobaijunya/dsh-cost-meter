/**
 * Host 自测入口：按顺序 import 各测试文件并执行 run()。
 *
 * 用法（在本机用 run_code 动态 import，或命令行 `node tests/host/run-all.mjs`）：
 *   const { runAll } = await import('file:///.../tests/host/run-all.mjs')
 *   const results = await runAll()
 *
 * 每个测试文件都只用 node:assert 做断言，不依赖任何 npm 包。
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** 测试清单（顺序执行；status/apply 需要独占临时 DSH_HOME）。 */
export const TESTS = [
  { name: 'pricing', path: './pricing.test.mjs' },
  { name: 'projection', path: './projection.test.mjs' },
  { name: 'status', path: './status.test.mjs' },
  { name: 'apply', path: './apply.test.mjs' },
  { name: 'replay', path: './replay.test.mjs' },
  { name: 'subagents', path: './subagents.test.mjs' },
  { name: 'package', path: './package.test.mjs' },
]

/**
 * 依次执行全部 Host 测试。
 * @returns {Promise<Array<{ name: string, ok: boolean, ms: number, info?: unknown, error?: string }>>}
 */
export async function runAll() {
  const results = []
  for (const test of TESTS) {
    const startedAt = Date.now()
    try {
      const module = await import(test.path)
      const info = typeof module.run === 'function' ? await module.run() : undefined
      results.push({ name: test.name, ok: true, ms: Date.now() - startedAt, info })
    } catch (error) {
      results.push({
        name: test.name,
        ok: false,
        ms: Date.now() - startedAt,
        error: error && typeof error === 'object' && 'stack' in error ? String(error.stack) : String(error),
      })
    }
  }
  return results
}

/** 命令行直接运行时：执行并打印摘要，失败时退出码 1。 */
async function main() {
  const results = await runAll()
  for (const result of results) {
    if (result.ok) {
      console.log('PASS ' + result.name + ' (' + String(result.ms) + 'ms)')
      if (result.info !== undefined) console.log(JSON.stringify(result.info, null, 2))
    } else {
      console.log('FAIL ' + result.name + ' (' + String(result.ms) + 'ms)')
      console.log(result.error)
    }
  }
  const failed = results.filter((result) => !result.ok)
  console.log(String(results.length - failed.length) + '/' + String(results.length) + ' host test files passed')
  if (failed.length > 0) process.exitCode = 1
}

const isDirectRun = (() => {
  try {
    if (process.argv[1] === undefined) return false
    const self = path.resolve(fileURLToPath(import.meta.url))
    const invoked = path.resolve(process.argv[1])
    return process.platform === 'win32'
      ? self.toLowerCase() === invoked.toLowerCase()
      : self === invoked
  } catch {
    return false
  }
})()

if (isDirectRun) main()
