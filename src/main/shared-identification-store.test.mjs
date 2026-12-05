import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// 真实 SQLite 文件 + 真实事务的共享识别登记表单测：不触网、不依赖 Electron。
// 参照 local-library-scan.test.mjs 用 resolve hook 给无扩展名的相对导入补 .ts。
// 运行：node --experimental-transform-types --test src/main/shared-identification-store.test.mjs

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && !/\.[cm]?[jt]s$/.test(specifier) &&
        context.parentURL?.endsWith('.ts')) {
      const candidate = new URL(`${specifier}.ts`, context.parentURL)
      if (existsSync(fileURLToPath(candidate))) return { url: candidate.href, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  }
})

const { SharedIdentificationStore, isDigest, parseCloudVersion, parseSharedIdentification } =
  await import('./shared-identification-store.ts')

const workDir = mkdtempSync(join(tmpdir(), 'corner-shared-identification-'))
const ACCOUNT = sha256('baidu-uk:test-account')
const FS_ID = '1234567890123456789'
const MTIME = 1_700_000_000_000 // 毫秒

let sequence = 0
const openStores = new Set()

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

function openStore(path = join(workDir, `store-${++sequence}.sqlite`)) {
  const store = new SharedIdentificationStore(path)
  openStores.add(store)
  return { store, path }
}

function identification(overrides = {}) {
  return {
    recordingId: '11111111-1111-4111-8111-111111111111',
    releaseId: '22222222-2222-4222-8222-222222222222',
    artistId: '33333333-3333-4333-8333-333333333333',
    album: 'Album',
    coverUrl: 'https://coverartarchive.org/release/22222222-2222-4222-8222-222222222222/front-500',
    score: 95,
    title: 'Song',
    artist: 'Artist',
    ...overrides
  }
}

function cloud(overrides = {}) {
  return { account: ACCOUNT, fsId: FS_ID, size: 1_000_000, mtime: MTIME, ...overrides }
}

test.after(() => {
  for (const store of openStores) store.close()
  rmSync(workDir, { recursive: true, force: true })
})

test('校验函数：摘要、云端版本、识别结果都严格拒绝非法输入', () => {
  assert.equal(isDigest(sha256('a')), true)
  assert.equal(isDigest('A'.repeat(64)), true)
  assert.equal(isDigest('abc'), false)
  assert.equal(isDigest(null), false)
  assert.equal(isDigest(64), false)

  assert.deepEqual(parseCloudVersion(cloud({ fsId: '42' })), {
    account: ACCOUNT, fsId: '42', size: 1_000_000, mtime: MTIME
  })
  assert.equal(parseCloudVersion(cloud({ account: 'user@example.com' })), null)
  assert.equal(parseCloudVersion(cloud({ account: ACCOUNT.toUpperCase() }))?.account, ACCOUNT)
  assert.equal(parseCloudVersion(cloud({ fsId: '/music/album/song.flac' })), null)
  assert.equal(parseCloudVersion(cloud({ fsId: '' })), null)
  assert.equal(parseCloudVersion(cloud({ size: 1.5 })), null)
  assert.equal(parseCloudVersion(cloud({ size: -1 })), null)
  assert.equal(parseCloudVersion(cloud({ mtime: 0 })), null)
  assert.equal(parseCloudVersion(cloud({ mtime: 1_700_000_000_000.5 })), null)
  assert.equal(parseCloudVersion({ ...cloud(), path: '/music/song.flac' }), null)
  const { size: _omitted, ...withoutSize } = cloud()
  assert.equal(parseCloudVersion(withoutSize), null)
  assert.equal(parseCloudVersion(null), null)

  assert.deepEqual(parseSharedIdentification(identification({ title: '  Song  ' })), identification())
  assert.equal(parseSharedIdentification(identification({ coverUrl: 'file:///etc/passwd' })), null)
  assert.equal(parseSharedIdentification(identification({ coverUrl: 'javascript:alert(1)' })), null)
  assert.equal(parseSharedIdentification(identification({ score: 101 })), null)
  assert.equal(parseSharedIdentification(identification({ recordingId: '' })), null)
  assert.equal(parseSharedIdentification(identification({ title: '   ' })), null)
  assert.equal(parseSharedIdentification({ ...identification(), token: 'secret' }), null)
  assert.equal(parseSharedIdentification({ ...identification(), path: '/music/song.flac' }), null)
  assert.equal(parseSharedIdentification(identification({ releaseId: undefined })), null)
  assert.equal(parseSharedIdentification(null), null)
  assert.equal(parseSharedIdentification([]), null)
})

test('未知摘要或非法摘要一律 miss', () => {
  const { store } = openStore()
  assert.deepEqual(store.lookup(sha256('unknown')), { status: 'miss' })
  assert.deepEqual(store.lookup('not-a-digest'), { status: 'miss' })
  assert.deepEqual(store.lookup(''), { status: 'miss' })
})

test('自动识别可写入、幂等，并在重开后仍然命中', () => {
  const hash = sha256('track-a')
  const value = identification()
  const { store, path } = openStore()
  assert.equal(store.publish(hash, value, false), true)
  assert.equal(store.publish(hash, value, false), true)
  assert.deepEqual(store.lookup(hash), { status: 'hit', identification: value })
  store.close()

  const reopened = new SharedIdentificationStore(path)
  openStores.add(reopened)
  assert.deepEqual(reopened.lookup(hash), { status: 'hit', identification: value })
  assert.equal(reopened.publish(hash, value, false), true)
})

test('多个不同的自动识别保持 conflict，任一都不被覆盖', () => {
  const hash = sha256('track-auto-conflict')
  const first = identification()
  const second = identification({ recordingId: '44444444-4444-4444-8444-444444444444', title: 'Other' })
  const { store } = openStore()
  assert.equal(store.publish(hash, first, false), true)
  assert.equal(store.publish(hash, second, false), false)
  assert.deepEqual(store.lookup(hash), { status: 'conflict' })
  // 冲突状态下重放任一条都是 false，也不覆盖已有条目
  assert.equal(store.publish(hash, first, false), false)
  assert.equal(store.publish(hash, second, false), false)
  assert.deepEqual(store.lookup(hash), { status: 'conflict' })
})

test('人工识别显式覆盖自动识别的冲突，自动识别不能覆盖人工', () => {
  const hash = sha256('track-manual-override')
  const automatic = identification()
  const otherAutomatic = identification({ recordingId: '55555555-5555-4555-8555-555555555555' })
  const manual = identification({ recordingId: '66666666-6666-4666-8666-666666666666', title: 'Manual' })
  const { store } = openStore()
  assert.equal(store.publish(hash, automatic, false), true)
  assert.equal(store.publish(hash, otherAutomatic, false), false)
  assert.deepEqual(store.lookup(hash), { status: 'conflict' })

  assert.equal(store.publish(hash, manual, true), true)
  assert.deepEqual(store.lookup(hash), { status: 'hit', identification: manual })
  // 自动识别既不能覆盖也不能改回冲突
  assert.equal(store.publish(hash, automatic, false), false)
  assert.equal(store.publish(hash, otherAutomatic, false), false)
  assert.deepEqual(store.lookup(hash), { status: 'hit', identification: manual })
  // 与人工条目完全相同的自动重放不算冲突
  assert.equal(store.publish(hash, manual, false), true)
})

test('同优先级的不同人工识别标记 conflict，保留原条目且不覆盖', () => {
  const hash = sha256('track-manual-conflict')
  const first = identification()
  const second = identification({ recordingId: '77777777-7777-4777-8777-777777777777', title: 'Second' })
  const { store } = openStore()
  assert.equal(store.publish(hash, first, true), true)
  assert.equal(store.publish(hash, second, true), false)
  assert.deepEqual(store.lookup(hash), { status: 'conflict' })
  // 两条都在，重放任一条仍是 conflict
  assert.equal(store.publish(hash, first, true), false)
  assert.equal(store.publish(hash, second, true), false)
  assert.equal(store.publish(hash, first, false), false)
  assert.deepEqual(store.lookup(hash), { status: 'conflict' })
})

test('非法 publish 输入不写任何数据', () => {
  const hash = sha256('track-invalid')
  const value = identification()
  const { store } = openStore()
  assert.equal(store.publish('nope', value, false), false)
  assert.equal(store.publish(hash, { ...value, token: 'secret' }, false), false)
  assert.equal(store.publish(hash, value, 'yes'), false)
  assert.equal(store.publish(hash, value, false, cloud({ mtime: 1.5 })), false)
  assert.equal(store.publish(hash, value, false, cloud({ fsId: '/music/song.flac' })), false)
  assert.deepEqual(store.lookup(hash), { status: 'miss' })
})

test('link 只登记映射；cloudHash 只认同完全一致的版本', () => {
  const hash = sha256('cloud-hash')
  const version = cloud()
  const { store } = openStore()
  assert.equal(store.link(version, hash), true)
  assert.equal(store.cloudHash(version), hash)
  assert.equal(store.link(version, hash), true)
  // 版本不符：不返回映射
  assert.equal(store.cloudHash(cloud({ size: 1_000_001 })), null)
  assert.equal(store.cloudHash(cloud({ mtime: MTIME + 1000 })), null)
  assert.equal(store.cloudHash(cloud({ mtime: MTIME - 1000 })), null)
  // 非法输入
  assert.equal(store.link(cloud({ account: 'user@example.com' }), hash), false)
  assert.equal(store.cloudHash({ ...version, path: '/music/song.flac' }), null)
  assert.equal(store.cloudHash(cloud({ mtime: 0 })), null)
})

test('同对象同版本不同摘要：映射变模糊，两个摘要都不再从缓存复用', () => {
  const version = cloud()
  const firstHash = sha256('cloud-ambiguous-first')
  const secondHash = sha256('cloud-ambiguous-second')
  const first = identification()
  const second = identification({ recordingId: '88888888-8888-4888-8888-888888888888', title: 'Second' })
  const { store, path } = openStore()
  assert.equal(store.publish(firstHash, first, false, version), true)
  assert.deepEqual(store.lookup(firstHash), { status: 'hit', identification: first })

  assert.equal(store.publish(secondHash, second, false, version), false)
  // 原子性：被拒绝的识别结果不落库
  assert.deepEqual(store.lookup(secondHash), { status: 'miss' })
  // 映射作废，但不影响已经按内容寻址保存的识别结果
  assert.equal(store.cloudHash(version), null)
  assert.deepEqual(store.lookup(firstHash), { status: 'hit', identification: first })
  // 重复的同版本冲突观测不会让任一摘要重新变成可用
  assert.equal(store.link(version, firstHash), false)
  assert.equal(store.link(version, secondHash), false)
  assert.equal(store.cloudHash(version), null)

  store.close()
  const reopened = new SharedIdentificationStore(path)
  openStores.add(reopened)
  assert.equal(reopened.cloudHash(version), null)

  // 只有更新的版本才能重建映射
  const newer = cloud({ mtime: MTIME + 60_000, size: 2_000_000 })
  assert.equal(reopened.link(newer, secondHash), true)
  assert.equal(reopened.cloudHash(newer), secondHash)
  assert.equal(reopened.cloudHash(version), null)
})

test('更旧的版本被拒绝且不改动已有映射', () => {
  const latest = cloud({ mtime: MTIME + 60_000 })
  const latestHash = sha256('cloud-latest')
  const older = cloud({ mtime: MTIME })
  const olderHash = sha256('cloud-older')
  const { store } = openStore()
  assert.equal(store.link(latest, latestHash), true)
  assert.equal(store.link(older, olderHash), false)
  assert.equal(store.link(older, latestHash), false)
  assert.equal(store.cloudHash(latest), latestHash)
  assert.equal(store.cloudHash(older), null)

  // publish 也遵守同一规则：过期版本整笔回滚，识别结果不落库
  assert.equal(store.publish(olderHash, identification(), false, older), false)
  assert.deepEqual(store.lookup(olderHash), { status: 'miss' })
  assert.equal(store.cloudHash(latest), latestHash)
})

test('更新版本可替换映射，但仍拒绝同版本不同摘要', () => {
  const first = cloud()
  const second = cloud({ mtime: MTIME + 1000, size: 2_000_000 })
  const firstHash = sha256('cloud-version-1')
  const secondHash = sha256('cloud-version-2')
  const { store } = openStore()
  assert.equal(store.link(first, firstHash), true)
  assert.equal(store.link(second, secondHash), true)
  assert.equal(store.cloudHash(second), secondHash)
  assert.equal(store.cloudHash(first), null)
  assert.equal(store.link(first, firstHash), false)
  assert.equal(store.cloudHash(second), secondHash)
})

test('publish 的映射与识别在同一事务：映射被拒绝时识别不落库', () => {
  const hash = sha256('track-atomic')
  const latest = cloud({ mtime: MTIME + 1000, size: 2_000_000 })
  const latestHash = sha256('track-atomic-latest')
  const { store } = openStore()
  assert.equal(store.link(latest, latestHash), true)
  // 过期版本被拒绝：整笔回滚，识别结果也不能落库
  assert.equal(store.publish(hash, identification(), false, cloud()), false)
  assert.deepEqual(store.lookup(hash), { status: 'miss' })
  assert.equal(store.cloudHash(latest), latestHash)

  // 映射被接受但识别冲突时，映射与冲突证据在同一事务里提交
  const conflictHash = sha256('track-atomic-conflict')
  const first = identification()
  const second = identification({ recordingId: '99999999-9999-4999-8999-999999999999' })
  assert.equal(store.publish(conflictHash, first, false), true)
  assert.equal(store.publish(conflictHash, second, false), false)
  const newer = cloud({ fsId: '777', mtime: MTIME + 2000 })
  assert.equal(store.publish(conflictHash, first, false, newer), false)
  assert.equal(store.cloudHash(newer), conflictHash)
  assert.deepEqual(store.lookup(conflictHash), { status: 'conflict' })
})

test('close 幂等，关闭后不再提供服务', () => {
  const { store } = openStore()
  store.close()
  store.close()
  assert.throws(() => store.lookup(sha256('after-close')), /已关闭/)
  assert.throws(() => store.publish(sha256('after-close'), identification(), false), /已关闭/)
  assert.throws(() => store.cloudHash(cloud()), /已关闭/)
  assert.throws(() => store.link(cloud(), sha256('after-close')), /已关闭/)
})