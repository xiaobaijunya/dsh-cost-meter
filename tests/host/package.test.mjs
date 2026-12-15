/**
 * Host 自测：打包元数据。声明的 icon 与 files 必须彼此一致，
 * 否则 npm/GitHub 安装包里会缺少 assets/，DSH 读取插件元信息时报 ENOENT。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const meta = { name: 'package', section: 'packaging' }

export async function run() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))

  assert.ok(Array.isArray(pkg.files), 'package.json must declare files')
  assert.ok(pkg.files.includes('assets'), 'files must include assets so the declared icon is packed')

  const icon = typeof pkg.icon === 'string' ? pkg.icon.replace(/^\.\//, '') : ''
  assert.ok(icon !== '', 'package.json must declare icon')
  assert.ok(fs.existsSync(path.join(root, icon)), 'declared icon must exist in the package')

  for (const entry of pkg.files) {
    assert.ok(fs.existsSync(path.join(root, entry)), 'files entry must exist: ' + entry)
  }

  const client = fs.readFileSync(path.join(root, 'client', 'client.js'), 'utf8')
  const version = client.match(/VERSION\s*=\s*'([^']+)'/)?.[1]
  assert.equal(version, pkg.version, 'client VERSION must match package version')

  return { name: pkg.name, version: pkg.version, icon }
}
