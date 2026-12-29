import test from 'node:test'
import assert from 'node:assert/strict'
import { access, readFile, stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('the bundle manifest exposes the Host entry, display resources, files whitelist, and patch', async () => {
  const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
  assert.equal(manifest.name, 'dsh-workspace-preset-memory')
  assert.equal(manifest.version, '1.1.0')
  assert.equal(manifest.private, undefined)
  assert.equal(manifest.type, 'module')
  assert.equal(manifest.repository.url, 'git+https://github.com/ByteRK/dsh-workspace-preset-memory.git')
  assert.equal(manifest.homepage, 'https://github.com/ByteRK/dsh-workspace-preset-memory#readme')
  assert.equal(manifest.bugs.url, 'https://github.com/ByteRK/dsh-workspace-preset-memory/issues')
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(manifest.dsh.client, undefined)
  assert.equal(manifest.exports['.'], './index.js')
  assert.equal(manifest.exports['./icon'], './icon.svg')
  assert.equal(manifest.exports['./locale/*.json'], './locale/*.json')
  assert.equal(manifest.engines.dsh, '^0.4.0-rc.1')
  assert.equal(manifest.engines.node, '^24.22.3 || >=26.13.1')
  assert.ok(Array.isArray(manifest.files))
  for (const entry of [
    'index.js',
    'cordis.patch.yml',
    'locale/*.json',
    'icon.svg',
    'README.md',
    'LICENSE',
  ]) {
    assert.ok(manifest.files.includes(entry), `files should include ${entry}`)
  }
  for (const relative of ['index.js', 'cordis.patch.yml', 'locale/zh.json', 'locale/en.json', 'icon.svg', 'README.md']) {
    await access(path.join(root, relative))
  }
  const patch = await readFile(path.join(root, 'cordis.patch.yml'), 'utf8')
  assert.match(patch, /^\s*-\s*insert:\s*$/m)
  assert.match(patch, /^\s*-\s*id:\s*workspace-preset-memory\s*$/m)
  assert.match(patch, /^\s*name:\s*['"]?dsh-workspace-preset-memory['"]?\s*$/m)
})

test('the Host entry exports only the plugin contract', async () => {
  const module = await import('../index.js')
  assert.deepEqual(Object.keys(module).sort(), ['apply', 'inject'])
  assert.deepEqual(module.inject, ['sessionController', 'agentPresets', 'workspaceRegistry', 'storage'])
  assert.equal(typeof module.apply, 'function')
})

test('locale metadata describes the capability in Chinese and English without extra detail pages', async () => {
  const zh = JSON.parse(await readFile(path.join(root, 'locale/zh.json'), 'utf8'))
  const en = JSON.parse(await readFile(path.join(root, 'locale/en.json'), 'utf8'))
  assert.equal(zh.meta.title, '工作区预设记忆')
  assert.equal(en.meta.title, 'Workspace preset memory')
  assert.deepEqual(Object.keys(zh), ['meta'])
  assert.deepEqual(Object.keys(en), ['meta'])
  assert.deepEqual(Object.keys(zh.meta).sort(), ['description', 'title'])
  assert.deepEqual(Object.keys(en.meta).sort(), ['description', 'title'])
  assert.ok(zh.meta.description.includes('工作区'))
  assert.ok(zh.meta.description.includes('显式'))
  assert.ok(en.meta.description.includes('workspace'))
  assert.ok(en.meta.description.includes('explicit'))
  assert.equal(zh.meta.detail, undefined)
  assert.equal(en.meta.detail, undefined)
})

test('the icon is a small, self-contained SVG that stays inside the package', async () => {
  const iconPath = path.join(root, 'icon.svg')
  const icon = await readFile(iconPath, 'utf8')
  const iconStat = await stat(iconPath)
  assert.ok(iconStat.size > 0 && iconStat.size <= 256 * 1024)
  assert.match(icon, /^<svg width="36" height="36" viewBox="0 0 36 36" /)
  assert.match(icon, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/)
  assert.doesNotMatch(icon, /<(script|style|text|foreignObject|image)\b/i)
  assert.doesNotMatch(icon, /\son[a-z]+\s*=/i)
  assert.doesNotMatch(icon, /\b(?:href|xlink:href)\s*=/i)
  assert.match(icon, /<\/svg>\s*$/)
})

test('the readme stays a short benefit introduction while project guidance lives in AGENTS.md', async () => {
  const readme = await readFile(path.join(root, 'README.md'), 'utf8')
  const agents = await readFile(path.join(root, '.agents/AGENTS.md'), 'utf8')

  for (const phrase of [
    '每个工作区都会记住自己的 Agent 预设',
    '新建对话',
    '空白会话里换个预设',
    '不同工作区各记各的，互相不影响',
    '重启 DSH、重新加载插件，或者禁用再启用，记忆都还在',
    '装好就能用，不新增界面、命令或设置项',
    '记忆只保存在本机',
    '自动回退到 DSH 的全局默认',
  ]) {
    assert.ok(readme.includes(phrase), `README should mention: ${phrase}`)
  }

  assert.ok(readme.trim().split('\n').length <= 16, 'README should stay a short benefit introduction')
  assert.doesNotMatch(readme, /^## /m, 'README should not expand into rule, limit, or engineering sections')

  for (const phrase of [
    '## 安装',
    '添加插件 → 安装第三方插件',
    '包名或地址',
    'npm pack',
    'node --test',
    '## 工程',
    'workspace_preset_memory',
    'sessionController',
    'session.create',
    'session.fork',
    'agentPreset',
    'selectedDefault',
    'workspaceId',
    'ctx.agents.create',
  ]) {
    assert.ok(!readme.includes(phrase), `README should stay a feature introduction and not mention: ${phrase}`)
  }

  for (const phrase of [
    '## 生效范围',
    '## 用户可见语义与限制',
    '## README 写作约定',
    '添加插件 → 安装第三方插件',
    '包名或地址',
    'workspace_preset_memory',
    'sessionController',
    '请求显式 `agentPreset` > 工作区记忆 > 全局默认',
    '不补录插件启用前已打开',
    '删除工作区不会清理记忆',
    'npm pack --dry-run',
  ]) {
    assert.ok(agents.includes(phrase), `AGENTS.md should keep project guidance: ${phrase}`)
  }
})

test('GitHub Actions workflows cover checks and tag-triggered npm publishing', async () => {
  const checks = await readFile(path.join(root, '.github/workflows/checks.yml'), 'utf8')
  assert.match(checks, /^name: Checks$/m)
  assert.match(checks, /^\s*pull_request:\s*$/m)
  assert.match(checks, /npm run check/)
  assert.match(checks, /npm test/)
  assert.match(checks, /npm pack --dry-run/)

  const release = await readFile(path.join(root, '.github/workflows/release.yml'), 'utf8')
  assert.match(release, /^name: Publish to npm$/m)
  assert.match(release, /^\s*-\s*'v\*'\s*$/m)
  assert.match(release, /id-token: write/)
  assert.match(release, /contents: read/)
  assert.match(release, /registry-url: 'https:\/\/registry\.npmjs\.org'/)
  assert.match(release, /package-manager-cache: false/)
  assert.match(release, /Verify version matches the tag/)
  assert.match(release, /npm publish/)
  assert.doesNotMatch(release, /NODE_AUTH_TOKEN|NPM_TOKEN|npm pack --pack-destination|gh release create|contents: write/)
})
