// 从已安装的依赖里收集每个组件的许可证原文，供「关于 → 开放源代码许可」查看。
// 依赖 pnpm sbom 生成的 sbom.json（组件清单），输出 licenses.json。
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const root = process.cwd()
const pnpmDir = join(root, 'node_modules', '.pnpm')
const LICENSE_FILES = [
  'LICENSE',
  'LICENSE.md',
  'LICENSE.txt',
  'LICENCE',
  'LICENCE.md',
  'LICENSE-MIT',
  'LICENSE-APACHE',
  'license',
  'license.md',
  'COPYING',
  'COPYING.md',
  'COPYING.txt',
]

const sbom = JSON.parse(readFileSync(join(root, 'sbom.json'), 'utf8'))
const components = Array.isArray(sbom.components) ? sbom.components : []
const pnpmEntries = existsSync(pnpmDir) ? readdirSync(pnpmDir) : []
const componentsOut = {}

const findPackageDir = (name, version) => {
  const encoded = name.replace('/', '+')
  const prefix = `${encoded}@${version}`
  const entry = pnpmEntries.find((item) => item === prefix || item.startsWith(`${prefix}_`))
  if (entry !== undefined) {
    const dir = join(pnpmDir, entry, 'node_modules', name)
    if (existsSync(dir)) {
      return dir
    }
  }
  const top = join(root, 'node_modules', name)
  return existsSync(top) ? top : null
}

const readLicenseText = (dir) => {
  for (const file of LICENSE_FILES) {
    const path = join(dir, file)
    if (!existsSync(path)) {
      continue
    }
    const text = readFileSync(path, 'utf8').trim()
    if (text) {
      return text
    }
  }
  return ''
}

let withText = 0
for (const component of components) {
  const shortName = typeof component.name === 'string' ? component.name : ''
  const group = typeof component.group === 'string' ? component.group : ''
  const name = shortName ? (group ? `${group}/${shortName}` : shortName) : ''
  if (!name) {
    continue
  }
  const version = typeof component.version === 'string' ? component.version : ''
  const licenses = Array.isArray(component.licenses) ? component.licenses : []
  const ids = licenses
    .map((item) => item?.license?.id ?? item?.license?.name ?? item?.expression)
    .filter((id) => typeof id === 'string')
  const dir = findPackageDir(name, version)
  const text = dir ? readLicenseText(dir) : ''
  componentsOut[`${name}@${version}`] = {
    license: ids.join(', ') || 'UNKNOWN',
    ...(text ? { text } : {}),
  }
  if (text) {
    withText += 1
  }
}

writeFileSync(join(root, 'licenses.json'), JSON.stringify({ components: componentsOut }))
console.log(
  `licenses.json: ${Object.keys(componentsOut).length} components, ${withText} with license text`
)
