import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { registerHooks } from 'node:module'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 运行：node --experimental-transform-types --test src/main/updater.test.mjs
const tempRoot = mkdtempSync(join(tmpdir(), 'corner-updater-test-'))
let userDataDir = tempRoot
const relaunchCalls = []
const spawnStub = { calls: [], result: { status: 0, stdout: '', stderr: '' } }

const app = {
  getVersion: () => '1.2.3',
  isPackaged: true,
  getPath: name => {
    if (name !== 'userData') throw new Error(`未预期的 app.getPath(${name})`)
    return userDataDir
  }
}
const autoUpdater = new EventEmitter()
autoUpdater.checkForUpdates = async () => null
autoUpdater.downloadUpdate = async () => []
autoUpdater.quitAndInstall = () => {}
globalThis[Symbol.for('corner.test.app')] = app
globalThis[Symbol.for('corner.test.autoUpdater')] = autoUpdater
globalThis[Symbol.for('corner.test.relaunchCalls')] = relaunchCalls
globalThis[Symbol.for('corner.test.childProcess')] = spawnStub

registerHooks({
  resolve(specifier, _context, nextResolve) {
    if (specifier === 'electron') {
      const stub = 'export const app = globalThis[Symbol.for("corner.test.app")]'
      return { url: `data:text/javascript,${encodeURIComponent(stub)}`, shortCircuit: true }
    }
    if (specifier === 'electron-updater') {
      // DebUpdater 只提供测试所需的最小契约：EventEmitter + isRunningAsRoot + dispatchError。
      const stub = [
        'import { EventEmitter } from "node:events"',
        'const autoUpdater = globalThis[Symbol.for("corner.test.autoUpdater")]',
        'const relaunchCalls = globalThis[Symbol.for("corner.test.relaunchCalls")]',
        'class DebUpdater extends EventEmitter {',
        '  constructor(..._args) {',
        '    super()',
        '    this.app = { relaunch: (...args) => relaunchCalls.push(args) }',
        '    this.downloadedUpdateHelper = null',
        '    this._logger = { info() {}, warn() {}, error() {}, debug() {} }',
        '  }',
        '  isRunningAsRoot() { return false }',
        '  dispatchError(error) { this.emit("error", error) }',
        '}',
        'export { DebUpdater }',
        'export default { autoUpdater, DebUpdater }'
      ].join('\n')
      return { url: `data:text/javascript,${encodeURIComponent(stub)}`, shortCircuit: true }
    }
    if (specifier === 'node:child_process' || specifier === 'child_process') {
      // 绝不启动真实 pkexec/dpkg/apt：spawnSync 被记录，其它入口直接报错。
      const stub = [
        'const state = globalThis[Symbol.for("corner.test.childProcess")]',
        'const blocked = name => { throw new Error(`更新测试不应调用 child_process.${name}`) }',
        'export function spawnSync(command, args, options) {',
        '  state.calls.push({ command, args, options })',
        '  return { ...state.result }',
        '}',
        'export function execFileSync() { blocked("execFileSync") }',
        'export function execFile() { blocked("execFile") }',
        'export function spawn() { blocked("spawn") }',
        'export function exec() { blocked("exec") }',
        'export default { spawnSync, execFileSync, execFile, spawn, exec }'
      ].join('\n')
      return { url: `data:text/javascript,${encodeURIComponent(stub)}`, shortCircuit: true }
    }
    return nextResolve(specifier)
  }
})

after(() => rmSync(tempRoot, { recursive: true, force: true }))

const { AppUpdater, CornerDebUpdater, formatUpdateError } = await import('./updater.ts')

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

const debPath = join(tempRoot, 'corner_0.0.34_amd64.deb')
const expectedArgv = ['/usr/bin/pkexec', '--disable-internal-agent', '/usr/bin/dpkg', '-i', debPath]
const installOptions = { isSilent: false, isForceRunAfter: true, isAdminRightsRequired: false }

function startDebInstall() {
  userDataDir = mkdtempSync(join(tempRoot, 'userdata-'))
  spawnStub.calls.length = 0
  spawnStub.result = { status: 0, stdout: '', stderr: '' }
  relaunchCalls.length = 0
  const updater = new CornerDebUpdater()
  updater.downloadedUpdateHelper = { file: debPath }
  const errors = []
  updater.on('error', error => errors.push(error))
  return { updater, errors }
}

function readInstallLog(logPath) {
  return JSON.parse(readFileSync(logPath, 'utf8'))
}

function assertSinglePkexecCall() {
  assert.equal(spawnStub.calls.length, 1, '只应执行一条 pkexec 命令')
  const [call] = spawnStub.calls
  assert.equal(call.command, '/usr/bin/pkexec')
  assert.deepEqual(call.args, expectedArgv.slice(1))
  assert.equal(call.options?.shell, undefined)
}

function runDebInstall({ status, stdout = '', stderr = '' }) {
  const { updater, errors } = startDebInstall()
  spawnStub.result = { status, stdout, stderr }

  assert.equal(updater.doInstall(installOptions), false)
  assertSinglePkexecCall()
  assert.equal(relaunchCalls.length, 0, '失败时不得重启应用')
  assert.equal(errors.length, 1)

  const error = errors[0]
  assert.ok(error instanceof Error)
  assert.equal(error.message, `Command pkexec exited with code ${status}`)
  assert.equal(typeof error.pkexecCannotElevate, 'boolean')
  assert.equal(typeof error.logPath, 'string')
  assert.ok(error.logPath.startsWith(userDataDir), `日志应写入 userData：${error.logPath}`)
  assert.equal(typeof error.manualInstallCommand, 'string')
  assert.match(error.manualInstallCommand, /\b(?:dpkg|apt(?:-get)?)\b/)
  assert.ok(error.manualInstallCommand.includes(debPath))

  const log = readInstallLog(error.logPath)
  assert.deepEqual(log.command, expectedArgv)
  assert.equal(log.stdout, stdout)
  assert.equal(log.stderr, stderr)
  assert.equal(log.exitCode, status)
  return error
}

test('pkexec 126（用户取消授权）只执行一次，错误与诊断日志可追溯', () => {
  const error = runDebInstall({
    status: 126,
    stdout: 'dpkg: 正在处理 corner (0.0.34) ...\n',
    stderr: 'Error executing command as another user: Request dismissed\n'
  })

  assert.equal(error.pkexecCannotElevate, false)
  assert.match(formatUpdateError(error), /取消/)
})

test('pkexec 127 且 setuid 缺失时提示当前进程无法提权', () => {
  const error = runDebInstall({ status: 127, stderr: 'pkexec must be setuid root\n' })

  assert.equal(error.pkexecCannotElevate, true)
  const message = formatUpdateError(error)
  assert.match(message, /当前进程无法提权/)
  assert.match(message, /手动安装/)
  assert.ok(message.includes('Command pkexec exited with code 127'))
})

test('普通 pkexec 127 不被误判为 setuid 诊断', () => {
  const error = runDebInstall({
    status: 127,
    stderr: 'Error executing command as another user: Not authorized\n'
  })

  assert.equal(error.pkexecCannotElevate, false)
  const message = formatUpdateError(error)
  assert.match(message, /未能获得管理员授权/)
  assert.doesNotMatch(message, /当前进程无法提权/)
})

test('Deb 安装成功后不自动重启应用', () => {
  const { updater, errors } = startDebInstall()
  spawnStub.result = { status: 0, stdout: '正在设置 corner (0.0.34) ...\n', stderr: '' }

  assert.equal(updater.doInstall(installOptions), true)
  assertSinglePkexecCall()
  assert.equal(errors.length, 0)
  assert.equal(relaunchCalls.length, 0, '安装成功后由用户手动重新打开应用')
})
