import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { registerHooks } from 'node:module'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { VerifiedDeb, needsDebInstaller } from './deb-install.ts'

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
    if (specifier === './deb-install') {
      const src = new URL('./deb-install.ts', import.meta.url).href
      const stub = `export * from "${src}"
        const mock = globalThis[Symbol.for("corner.test.app")]
        export const restrictedDebSession = () => !!mock.restricted
        export const isDebInstalled = async version => mock.installed === version`
      return { url: `data:text/javascript,${encodeURIComponent(stub)}`, shortCircuit: true }
    }
    if (specifier === 'electron') {
      const stub = 'export const app = globalThis[Symbol.for("corner.test.app")]; export const shell = app'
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

test('DEB 授权受限、状态不可读及 pkexec 127 提供安装操作', () => {
  assert.equal(needsDebInstaller('NoNewPrivs:\t1\nSeccomp:\t0\n'), true)
  assert.equal(needsDebInstaller('NoNewPrivs:\t0\nSeccomp:\t2\n'), false)
  assert.equal(needsDebInstaller(''), true)
  assert.match(formatUpdateError(new Error('Command pkexec exited with code 127')), /系统安装器/)
  assert.match(formatUpdateError(new Error('pkexec must be setuid root')), /终端/)
})

async function debFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "Corner's update "))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const filename = 'corner-1.3.0-linux-amd64.deb'
  const bytes = Buffer.from('test package bytes')
  const file = join(dir, filename)
  await writeFile(file, bytes)
  const sha512 = createHash('sha512').update(bytes).digest('base64')
  const files = [{ url: 'other.AppImage' }, { url: filename, size: bytes.length, sha512 }]
  return { dir, bytes, info: { version: '1.3.0', files, downloadedFile: file } }
}

test('按发布版本和 SHA-512 验包，不复用链接、篡改文件或不明来源路径', async t => {
  const { dir, bytes, info } = await debFixture(t)
  const deb = VerifiedDeb.from(info)
  assert.equal(deb.command, "sudo apt install '" + info.downloadedFile.replaceAll("'", "'\\''") + "'")
  assert.throws(() => VerifiedDeb.from({ ...info, version: '1.3.1' }))
  assert.throws(() => VerifiedDeb.from({ ...info, files: [...info.files, info.files[1]] }))
  assert.throws(() => VerifiedDeb.from({ ...info, downloadedFile: '../' + info.files[1].url }))
  assert.throws(() => VerifiedDeb.from({ ...info, downloadedFile: join(dir, 'corner.exe') }))
  const copy = await deb.forDesktop(dir)
  assert.equal(await deb.forDesktop(dir), copy)
  assert.deepEqual(await readFile(copy), bytes)
  await writeFile(copy, Buffer.alloc(bytes.length))
  const next = await deb.forDesktop(dir)
  assert.notEqual(next, copy)
  assert.deepEqual(await readFile(copy), Buffer.alloc(bytes.length))
  await writeFile(info.downloadedFile, Buffer.alloc(bytes.length))
  await assert.rejects(deb.forDesktop(dir), /校验失败/)
  if (process.platform !== 'win32') {
    await rm(info.downloadedFile)
    await symlink(next, info.downloadedFile)
    await assert.rejects(deb.verify())
  }
})

test('受限的 DEB 版通过桌面安装器更新，确认安装后才可重启', async t => {
  const { dir, info } = await debFixture(t)
  autoUpdater.removeAllListeners()
  let relaunch = 0, quit = 0, legacy = 0
  let path
  app.restricted = true
  app.installed = '1.2.3'
  app.quit = () => quit++
  app.relaunch = () => relaunch++
  app.getPath = key => { assert.equal(key, 'downloads'); return dir }
  app.openPath = async file => { path = file; return '' }
  autoUpdater.quitAndInstall = () => legacy++
  const updater = new AppUpdater(() => {}, true)
  assert.equal(autoUpdater.autoInstallOnAppQuit, false)
  autoUpdater.emit('update-downloaded', info)
  assert.equal(updater.getSnapshot().debInstall.step, 'ready')
  assert.deepEqual(await Promise.all([updater.quitAndInstall(), updater.quitAndInstall()]), [true, false])
  assert.equal(legacy, 0)
  assert.equal(quit, 0)
  assert.notEqual(path, info.downloadedFile)
  assert.equal(updater.getSnapshot().debInstall.step, 'opened')
  app.openPath = async () => 'No handler'
  assert.equal(await updater.quitAndInstall(), false)
  assert.equal(updater.getSnapshot().debInstall.step, 'ready')
  assert.match(updater.getSnapshot().debInstall.message, /终端/)
  app.installed = '1.3.0'
  assert.equal(await updater.quitAndInstall(), true)
  assert.equal(updater.getSnapshot().debInstall.step, 'installed')
  assert.equal(relaunch, 0)
  await updater.quitAndInstall()
  assert.equal(relaunch, 1)
  assert.equal(quit, 1)
  assert.equal(legacy, 0)
  autoUpdater.emit('checking-for-update')
})

test('普通 DEB 版授权失败可重用已下载文件，损坏则停止，其他平台保持原更新路径', async t => {
  const { info } = await debFixture(t)
  autoUpdater.removeAllListeners()
  let calls = 0
  app.restricted = false
  app.installed = '1.2.3'
  autoUpdater.quitAndInstall = () => { calls++; autoUpdater.emit('error', new Error('Command pkexec exited with code 127')) }
  const deb = new AppUpdater(() => {}, true)
  autoUpdater.emit('update-downloaded', info)
  assert.equal(deb.getSnapshot().debInstall, undefined)
  await deb.quitAndInstall()
  assert.equal(calls, 1)
  assert.equal(deb.getSnapshot().debInstall.step, 'ready')
  await writeFile(info.downloadedFile, 'altered')
  assert.equal(await deb.quitAndInstall(), false)
  assert.equal(deb.getSnapshot().status, 'error')
  assert.equal(deb.getSnapshot().debInstall, undefined)
  assert.equal(calls, 1)
  autoUpdater.emit('checking-for-update')
  autoUpdater.removeAllListeners()
  autoUpdater.quitAndInstall = () => calls++
  const normal = new AppUpdater(() => {}, false)
  autoUpdater.emit('update-downloaded', { version: '1.3.0' })
  assert.equal(normal.getSnapshot().debInstall, undefined)
  assert.equal(autoUpdater.autoInstallOnAppQuit, true)
  await normal.quitAndInstall()
  assert.equal(calls, 2)
})
