import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { registerHooks } from 'node:module'

// 运行：node --experimental-transform-types --test src/main/updater.test.mjs
const app = { getVersion: () => '1.2.3', isPackaged: true }
const autoUpdater = new EventEmitter()
autoUpdater.checkForUpdates = async () => null
autoUpdater.downloadUpdate = async () => []
autoUpdater.quitAndInstall = () => {}
globalThis[Symbol.for('corner.test.app')] = app
globalThis[Symbol.for('corner.test.autoUpdater')] = autoUpdater

registerHooks({
  resolve(specifier, _context, nextResolve) {
    if (specifier === 'electron') {
      const stub = 'export const app = globalThis[Symbol.for("corner.test.app")]'
      return { url: `data:text/javascript,${encodeURIComponent(stub)}`, shortCircuit: true }
    }
    if (specifier === 'electron-updater') {
      const stub = 'const autoUpdater = globalThis[Symbol.for("corner.test.autoUpdater")]; export default { autoUpdater }'
      return { url: `data:text/javascript,${encodeURIComponent(stub)}`, shortCircuit: true }
    }
    return nextResolve(specifier)
  }
})

const { AppUpdater, formatUpdateError } = await import('./updater.ts')

test('缺少 app-update.yml 时说明可用的 macOS 打包目标', () => {
  const error = new Error("ENOENT: no such file or directory, open '/tmp/corner.app/Contents/Resources/app-update.yml'")
  error.code = 'ENOENT'
  const message = formatUpdateError(error)
  assert.match(message, /缺少自动更新配置/)
  assert.match(message, /dmg 或 zip/)
  assert.match(message, /dir 目标不会生成 app-update\.yml/)
})

test('app-update.yml 权限或解析问题不会被误报为缺少配置', () => {
  const permission = new Error("EACCES: permission denied, open '/tmp/corner.app/Contents/Resources/app-update.yml'")
  permission.code = 'EACCES'
  const permissionMessage = formatUpdateError(permission)
  assert.match(permissionMessage, /无法读取自动更新配置/)
  assert.match(permissionMessage, /文件权限/)
  assert.doesNotMatch(permissionMessage, /缺少自动更新配置/)

  const malformed = new Error('YAMLException while reading app-update.yml: bad indentation')
  const malformedMessage = formatUpdateError(malformed)
  assert.match(malformedMessage, /无法读取或解析/)
  assert.doesNotMatch(malformedMessage, /缺少自动更新配置/)
})

test('网络错误提供网络/代理建议，并隐藏 URL、凭据和令牌', () => {
  const error = new Error(
    'request to https://user:pass@example.com/latest-mac.yml?access_token=url-secret failed; ' +
    'Authorization: Bearer header-secret; token=query-secret; reason: ENOTFOUND'
  )
  error.code = 'ENOTFOUND'
  const message = formatUpdateError(error)
  assert.match(message, /无法连接更新服务器/)
  assert.match(message, /网络或代理/)
  for (const secret of ['user:pass', 'url-secret', 'header-secret', 'query-secret']) {
    assert.equal(message.includes(secret), false, `不应显示 ${secret}`)
  }
  assert.equal(message.includes('https://'), false)
})

test('latest-version 包装错误优先显示内嵌的网络或权限原因', () => {
  const timeout = new Error(
    'Unable to find latest version on GitHub (https://example.com/releases/latest), ' +
    'please ensure a production release exists: Error: ETIMEDOUT'
  )
  timeout.code = 'ERR_UPDATER_LATEST_VERSION_NOT_FOUND'
  const timeoutMessage = formatUpdateError(timeout)
  assert.match(timeoutMessage, /无法连接更新服务器/)
  assert.doesNotMatch(timeoutMessage, /无法获取最新正式 Release|更新元数据/)

  const forbidden = new Error(
    'Unable to find latest version on GitHub (https://example.com/releases/latest), ' +
    'please ensure a production release exists: HttpError: 403 Forbidden'
  )
  forbidden.code = 'ERR_UPDATER_LATEST_VERSION_NOT_FOUND'
  const forbiddenMessage = formatUpdateError(forbidden)
  assert.match(forbiddenMessage, /拒绝访问（401\/403）/)
  assert.doesNotMatch(forbiddenMessage, /无法获取最新正式 Release|更新元数据/)

  const notFound = new Error('Unable to find latest version on GitHub: HttpError: 404 Not Found')
  notFound.code = 'ERR_UPDATER_LATEST_VERSION_NOT_FOUND'
  assert.match(formatUpdateError(notFound), /无法获取最新正式 Release/)
})

test('没有正式 Release 与缺少更新元数据分别给出可操作提示', () => {
  const noRelease = new Error('No published versions on GitHub')
  noRelease.code = 'ERR_UPDATER_NO_PUBLISHED_VERSIONS'
  assert.match(formatUpdateError(noRelease), /尚无已发布的正式 Release/)
  assert.match(formatUpdateError(noRelease), /非草稿/)

  const noMetadata = new Error('Cannot find latest-mac.yml in the latest release artifacts')
  noMetadata.code = 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND'
  const message = formatUpdateError(noMetadata)
  assert.match(message, /最新 Release 缺少更新元数据/)
  assert.match(message, /latest-mac\.yml/)
  assert.match(message, /zip 文件/)
})

test('已是最新版本仍是不含错误的 not-available，较新版本仍可下载', () => {
  const published = []
  const updater = new AppUpdater(snapshot => published.push(snapshot))
  assert.equal(autoUpdater.autoDownload, false)
  assert.equal(autoUpdater.autoInstallOnAppQuit, true)

  autoUpdater.emit('update-not-available', { version: '1.2.3' })
  assert.equal(updater.getSnapshot().status, 'not-available')
  assert.equal(updater.getSnapshot().error, null)

  autoUpdater.emit('update-available', { version: '1.2.2', releaseDate: '', releaseNotes: '' })
  assert.equal(updater.getSnapshot().status, 'not-available')
  assert.equal(updater.getSnapshot().error, null)

  autoUpdater.emit('update-available', { version: '1.3.0', releaseDate: '', releaseNotes: '' })
  assert.equal(updater.getSnapshot().status, 'available')
  assert.equal(updater.getSnapshot().info.version, '1.3.0')
  assert.ok(published.length >= 3)
})
