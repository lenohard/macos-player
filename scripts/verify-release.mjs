// Run after electron-builder and before uploading any release assets.
import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import { createReadStream, lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { load } from 'js-yaml'

const [platform, dir = 'dist'] = process.argv.slice(2)
const { version } = JSON.parse(readFileSync('package.json', 'utf8'))
const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'))
assert.match(version, /^\d+\.\d+\.\d+$/)
assert.equal(lock.version, version)
assert.equal(lock.packages[''].version, version)
if (process.env.GITHUB_REF_TYPE === 'tag') assert.equal(process.env.GITHUB_REF_NAME, 'v' + version)

const base = 'corner-' + version + '-'
const targets = {
  darwin: ['latest-mac.yml', ['mac-arm64.zip'], ['mac-arm64.dmg', 'mac-arm64.zip.blockmap']],
  linux: ['latest-linux.yml', ['linux-x86_64.AppImage', 'linux-amd64.deb'], []],
  win32: ['latest.yml', ['win-x64.exe'], ['win-x64.exe.blockmap']]
}
function checkFile(name) {
  const entry = lstatSync(join(dir, name))
  assert(entry.isFile() && entry.size > 0, 'Invalid file ' + name)
  return entry.size
}
// Check the Windows resources before NSIS build output is discarded on CI.
// macOS and Linux additionally inspect the actual packaged distributions.
if (!platform && process.platform === 'win32') {
  for (const name of ['worker.cjs', 'node_modules/@audio/decode-wma/src/wma.wasm.js']) {
    checkFile(join('win-unpacked', 'resources', 'wma', name))
  }
}
for (const os of platform === 'all' ? Object.keys(targets) : [platform || process.platform]) {
  assert(Object.hasOwn(targets, os), 'Unknown release target')
  const [config, installers, extras] = targets[os]
  checkFile(config)
  const update = load(readFileSync(join(dir, config), 'utf8'))
  assert.equal(update.version, version)
  assert.deepEqual(update.files.map(item => item.url).sort(), installers.map(name => base + name).sort())
  assert.equal(update.path, base + installers[0])
  for (const file of update.files) {
    const size = checkFile(file.url)
    assert.equal(file.size, size, file.url)
    const hash = createHash('sha512')
    for await (const chunk of createReadStream(join(dir, file.url))) hash.update(chunk)
    assert.equal(hash.digest('base64'), file.sha512, file.url)
    if (file.url === update.path) assert.equal(file.sha512, update.sha512)
    console.log(config, file.url, size, 'SHA-512 verified')
  }
  for (const suffix of extras) checkFile(base + suffix)
}
