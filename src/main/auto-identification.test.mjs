import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

// 隔离单测：不触网、不依赖 electron。库用最小 mock（duck-typed），SQLite 落临时目录。
// 运行：node --experimental-transform-types --test src/main/auto-identification.test.mjs
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && !/\.[cm]?[jt]s$/.test(specifier) && context.parentURL?.endsWith('.ts')) {
      const candidate = new URL(`${specifier}.ts`, context.parentURL)
      if (existsSync(fileURLToPath(candidate))) return { url: candidate.href, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  }
})

const { AutoIdentificationError, AutoIdentificationService } = await import('./auto-identification.ts')

/** 极简曲目行：只包含 AutoIdentificationService 实际读取的字段。 */
function makeRow(overrides = {}) {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    source_id: 'local',
    path: '/music/track.flac',
    title: 'track',
    artist: null,
    duration_sec: null,
    size: 1,
    mb_recording_id: null,
    ...overrides
  }
}

function makeLibrary(rows) {
  const tracks = new Map(rows.map(row => [row.id, row]))
  return {
    tracks,
    getTrackRow(id) { return tracks.get(id) ?? null },
    getTrackDetail(id) {
      const row = tracks.get(id)
      if (!row) return null
      return {
        id: row.id, title: row.title, artist: row.artist, path: row.path, size: row.size,
        durationSec: row.duration_sec, sourceId: row.source_id, playbackUrl: `app-media://${row.id}/audio`,
        modifiedAt: 0, md5: null, remoteId: null, album: null, coverUrl: null,
        mbRecordingId: row.mb_recording_id, mbReleaseId: null, mbArtistId: null, mbScore: null,
        identifiedAt: null, identified: Boolean(row.mb_recording_id)
      }
    },
    applyIdentification(id, input) {
      const row = tracks.get(id)
      if (!row) throw new Error('曲目不存在或已被删除。')
      row.title = input.title ?? row.title
      row.artist = input.artist ?? row.artist
      row.mb_recording_id = input.recordingId
    }
  }
}

function candidate(overrides = {}) {
  return {
    id: '22222222-2222-4222-8222-222222222222',
    title: 'Song', artist: 'Artist', artistId: null, durationSec: 200,
    firstReleaseDate: null, score: 95, album: null, releaseId: null, coverUrl: null,
    ...overrides
  }
}

function result(candidates, overrides = {}) {
  return { localDurationSec: 200, candidates, matchedBy: 'fingerprint', ...overrides }
}

function makeService(library, opts = {}) {
  const dir = opts.dataDir ?? mkdtempSync(join(tmpdir(), 'auto-id-test-'))
  const clock = { now: 1_000_000 }
  const calls = []
  let respond = () => result([candidate()])
  const service = new AutoIdentificationService(library, {
    identify: async track => { calls.push(track.id); return respond(track) },
      dataDir: dir,
      allowCloudTracks: opts.allowCloudTracks,
      now: () => clock.now
  })
  return {
    service, dir, clock, calls,
    respond: fn => { respond = fn },
    cleanup: () => { service.close(); rmSync(dir, { recursive: true, force: true }) }
  }
}

const TRACK_ID = '11111111-1111-4111-8111-111111111111'

test('默认关闭：play 不识别，GET 返回空 pending', async () => {
  const harness = makeService(makeLibrary([makeRow()]))
  try {
    const mutation = await harness.service.identifyPlaying(TRACK_ID)
    assert.equal(harness.calls.length, 0)
    assert.deepEqual(mutation, { state: { enabled: false, pending: [], noMatch: [] } })
    assert.equal(mutation.track, undefined)
  } finally { harness.cleanup() }
})

test('桌面可识别网盘曲目并返回受信任封面；Web 默认仍只接受本地曲目', async () => {
  const row = makeRow({ source_id: 'baidu', cover_url: 'https://coverartarchive.org/release/abc/front-250' })
  const library = makeLibrary([row])
  const web = makeService(library)
  try {
    await assert.rejects(web.service.identifyPlaying(TRACK_ID), error => error.status === 404)
  } finally { web.cleanup() }
  const desktop = makeService(library, { allowCloudTracks: true })
  try {
    desktop.service.setEnabled(true)
    const mutation = await desktop.service.identifyPlaying(TRACK_ID)
    assert.equal(desktop.calls.length, 1)
    assert.equal(mutation.track.coverUrl, row.cover_url)
    assert.equal(mutation.track.title, 'Song')
  } finally { desktop.cleanup() }
})

test('唯一高分完整候选自动写入并返回 track', async () => {
  const harness = makeService(makeLibrary([makeRow()]))
  try {
    harness.service.setEnabled(true)
    const mutation = await harness.service.identifyPlaying(TRACK_ID)
    assert.equal(harness.calls.length, 1)
    assert.equal(mutation.track.identified, true)
    assert.equal(mutation.track.title, 'Song')
    assert.equal(mutation.track.artist, 'Artist')
    assert.equal(mutation.state.pending.length, 0)
    // 已识别：再次播放不再识别
    await harness.service.identifyPlaying(TRACK_ID)
    assert.equal(harness.calls.length, 1)
  } finally { harness.cleanup() }
})

test('低分/缺字段的唯一候选只进待确认', async () => {
  const library = makeLibrary([makeRow(), makeRow({ id: '33333333-3333-4333-8333-333333333333' })])
  const harness = makeService(library)
  try {
    harness.service.setEnabled(true)
    harness.respond(() => result([candidate({ score: 85 })]))
    const low = await harness.service.identifyPlaying(TRACK_ID)
    assert.equal(low.track, undefined)
    assert.equal(low.state.pending.length, 1)
    assert.equal(library.tracks.get(TRACK_ID).mb_recording_id, null)
    harness.respond(() => result([candidate({ artist: null })]))
    const missing = await harness.service.identifyPlaying('33333333-3333-4333-8333-333333333333')
    assert.equal(missing.state.pending.length, 2)
    assert.equal(library.tracks.get('33333333-3333-4333-8333-333333333333').mb_recording_id, null)
  } finally { harness.cleanup() }
})

test('多候选保留完整结果，绝不自动猜', async () => {
  const harness = makeService(makeLibrary([makeRow()]))
  try {
    harness.service.setEnabled(true)
    harness.respond(() => result([candidate(), candidate({ id: '44444444-4444-4444-8444-444444444444' })]))
    const mutation = await harness.service.identifyPlaying(TRACK_ID)
    assert.equal(mutation.state.pending.length, 1)
    assert.equal(mutation.state.pending[0].result.candidates.length, 2)
    assert.equal(mutation.state.pending[0].title, 'track')
    assert.equal(mutation.track, undefined)
  } finally { harness.cleanup() }
})

test('零结果 = 永久无匹配：同会话/跨时间/重启后都不再自动重查', async () => {
  const library = makeLibrary([makeRow({ title: 'unmatched', artist: 'Someone' })])
  const dataDir = mkdtempSync(join(tmpdir(), 'auto-id-test-'))
  const harness = makeService(library, { dataDir })
  try {
    harness.service.setEnabled(true)
    harness.respond(() => result([]))
    await harness.service.identifyPlaying(TRACK_ID)
    assert.equal(harness.calls.length, 1)
    // noMatch 返回现有曲目的题名/艺术家，形状只有这三个字段
    assert.deepEqual(harness.service.state().noMatch,
      [{ trackId: TRACK_ID, title: 'unmatched', artist: 'Someone' }])
    // 同会话重播：不重查
    await harness.service.identifyPlaying(TRACK_ID)
    assert.equal(harness.calls.length, 1)
    // 时间推进到远超旧版冷却（20 小时）：仍不重查
    harness.clock.now += 100 * 24 * 60 * 60 * 1000
    await harness.service.identifyPlaying(TRACK_ID)
    assert.equal(harness.calls.length, 1)
    // 重启（新实例同 dataDir）后：仍不重查，noMatch 持久化
    harness.service.close()
    const calls = []
    const reborn = new AutoIdentificationService(library, {
      identify: async track => { calls.push(track.id); return result([]) },
      dataDir,
      now: () => harness.clock.now
    })
    await reborn.identifyPlaying(TRACK_ID)
    assert.equal(calls.length, 0)
    assert.deepEqual(reborn.state().noMatch,
      [{ trackId: TRACK_ID, title: 'unmatched', artist: 'Someone' }])
    reborn.close()
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('旧版冷却已过期或为 NULL 的 no-result 行：新版本仍永久跳过', async () => {
  const LEGACY_EXPIRED = TRACK_ID
  const LEGACY_NULL = '66666666-6666-4666-8666-666666666666'
  const library = makeLibrary([
    makeRow({ title: 'legacy-expired', artist: 'Old' }),
    makeRow({ id: LEGACY_NULL, title: 'legacy-null', artist: 'Old' })
  ])
  const dataDir = mkdtempSync(join(tmpdir(), 'auto-id-test-'))
  const harness = makeService(library, { dataDir })
  harness.service.close()
  const db = new DatabaseSync(join(dataDir, 'auto-identification.sqlite'))
  db.prepare(`
    INSERT INTO auto_identification_persist (track_id, state, result_json, next_attempt_at, updated_at)
    VALUES (?, 'no-result', NULL, ?, ?)
  `).run(LEGACY_EXPIRED, harness.clock.now - 1, harness.clock.now - 1)
  db.prepare(`
    INSERT INTO auto_identification_persist (track_id, state, result_json, next_attempt_at, updated_at)
    VALUES (?, 'no-result', NULL, NULL, ?)
  `).run(LEGACY_NULL, harness.clock.now - 1)
  db.close()
  const calls = []
  const reborn = new AutoIdentificationService(library, {
    identify: async track => { calls.push(track.id); return result([]) },
    dataDir,
    now: () => harness.clock.now
  })
  try {
    await reborn.identifyPlaying(LEGACY_EXPIRED)
    await reborn.identifyPlaying(LEGACY_NULL)
    assert.equal(calls.length, 0) // 不看 next_attempt_at，一律跳过
    assert.deepEqual(reborn.state().noMatch.map(item => item.trackId).sort(),
      [LEGACY_EXPIRED, LEGACY_NULL].sort())
  } finally {
    reborn.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('无匹配行被手工识别或曲目删除：noMatch 隐藏该条且不重查', async () => {
  const library = makeLibrary([
    makeRow({ title: 'manual-later' }),
    makeRow({ id: '66666666-6666-4666-8666-666666666666', title: 'deleted-later' })
  ])
  const harness = makeService(library)
  try {
    harness.service.setEnabled(true)
    harness.respond(() => result([]))
    await harness.service.identifyPlaying(TRACK_ID)
    await harness.service.identifyPlaying('66666666-6666-4666-8666-666666666666')
    assert.equal(harness.calls.length, 2)
    assert.equal(harness.service.state().noMatch.length, 2)
    // 手工识别 / 删除：noMatch 不再展示
    library.tracks.get(TRACK_ID).mb_recording_id = 'abcdefab-cdef-4cde-8def-abcdefabcdef'
    library.tracks.delete('66666666-6666-4666-8666-666666666666')
    assert.equal(harness.service.state().noMatch.length, 0)
    // 手工识别过的曲目重播：仍不触发自动识别
    await harness.service.identifyPlaying(TRACK_ID)
    assert.equal(harness.calls.length, 2)
  } finally { harness.cleanup() }
})

test('暂时性错误不落任何持久记录，可立即重试且不计为无匹配', async () => {
  const harness = makeService(makeLibrary([makeRow()]))
  try {
    harness.service.setEnabled(true)
    harness.respond(() => { throw new Error('暂时无法连接 AcoustID，请稍后重试。') })
    await assert.rejects(harness.service.identifyPlaying(TRACK_ID))
    await assert.rejects(harness.service.identifyPlaying(TRACK_ID)) // 未冷却，可再试
    assert.equal(harness.calls.length, 2)
    assert.equal(harness.service.state().noMatch.length, 0) // 不计为无匹配
    // 换成正常结果后成功
    harness.respond(() => result([candidate()]))
    const mutation = await harness.service.identifyPlaying(TRACK_ID)
    assert.equal(mutation.track.identified, true)
  } finally { harness.cleanup() }
})

test('incomplete 绝不自动写入：单候选进待确认，零候选不落地可重试', async () => {
  const library = makeLibrary([makeRow()])
  const harness = makeService(library)
  try {
    harness.service.setEnabled(true)
    // 0 候选 incomplete：不落地、不冷却、不计无匹配，可立即重试
    harness.respond(() => result([], { incomplete: true }))
    await harness.service.identifyPlaying(TRACK_ID)
    assert.equal(harness.calls.length, 1)
    assert.equal(harness.service.state().pending.length, 0)
    assert.equal(harness.service.state().noMatch.length, 0)
    // 单候选 incomplete（高分且时长吻合）也绝不写入，回落待确认
    harness.respond(() => result([candidate({ score: 99 })], { incomplete: true }))
    const mutation = await harness.service.identifyPlaying(TRACK_ID)
    assert.equal(harness.calls.length, 2)
    assert.equal(mutation.track, undefined)
    assert.equal(library.tracks.get(TRACK_ID).mb_recording_id, null)
    assert.equal(mutation.state.pending.length, 1)
  } finally { harness.cleanup() }
})

test('多候选各一次命中：文件名/时长清晰胜出时自动选择最高置信', async () => {
  const library = makeLibrary([makeRow({ title: 'Song', artist: 'Artist', path: '/music/Song - Artist.flac', duration_sec: 200 })])
  const harness = makeService(library)
  try {
    harness.service.setEnabled(true)
    harness.respond(() => result([
      candidate({ title: 'Song', artist: 'Artist', score: 97, durationSec: 200, hitCount: 1 }),
      candidate({ id: '44444444-4444-4444-8444-444444444444', title: 'Other', artist: 'Nobody', score: 88, durationSec: 300, hitCount: 1 })
    ]))
    const mutation = await harness.service.identifyPlaying(TRACK_ID)
    assert.equal(mutation.track.identified, true)
    assert.equal(library.tracks.get(TRACK_ID).mb_recording_id, '22222222-2222-4222-8222-222222222222')
    assert.equal(mutation.state.pending.length, 0)
  } finally { harness.cleanup() }
})

test('版本冲突（live 等标记不一致）不自动写入', async () => {
  const library = makeLibrary([makeRow()]) // 'track.flac' 无版本标记
  const harness = makeService(library)
  try {
    harness.service.setEnabled(true)
    harness.respond(() => result([candidate({ title: 'Song (Live)', score: 100 })]))
    const mutation = await harness.service.identifyPlaying(TRACK_ID)
    assert.equal(mutation.track, undefined)
    assert.equal(library.tracks.get(TRACK_ID).mb_recording_id, null)
    assert.equal(mutation.state.pending.length, 1)
  } finally { harness.cleanup() }
})

test('provider 硬门槛与单信号安全：分数 < 90 或只有识别服务分数不写入', async () => {
  const full = makeRow({ title: 'Song', artist: 'Artist', path: '/music/Song - Artist.flac', duration_sec: 200 })
  const library = makeLibrary([full, makeRow({ id: '33333333-3333-4333-8333-333333333333' })])
  const harness = makeService(library)
  try {
    harness.service.setEnabled(true)
    // 88 分 + 文件名/标签/时长全吻合（综合分 95.2）：仍被 provider ≥ 90 硬门槛拦下
    harness.respond(() => result([candidate({ score: 88 })]))
    const low = await harness.service.identifyPlaying(TRACK_ID)
    assert.equal(low.track, undefined)
    assert.equal(library.tracks.get(TRACK_ID).mb_recording_id, null)
    // 只有识别服务分数（100 分）无任何本地佐证：不写入
    harness.respond(() => result([candidate({ score: 100, durationSec: null })], { localDurationSec: null }))
    const only = await harness.service.identifyPlaying('33333333-3333-4333-8333-333333333333')
    assert.equal(only.track, undefined)
    assert.equal(library.tracks.get('33333333-3333-4333-8333-333333333333').mb_recording_id, null)
    assert.equal(only.state.pending.length, 2)
  } finally { harness.cleanup() }
})

test('综合置信度：94 分 + 时长吻合自动写入；缺第二信号进待确认', async () => {
  const library = makeLibrary([makeRow(), makeRow({ id: '33333333-3333-4333-8333-333333333333' })])
  const harness = makeService(library)
  try {
    harness.service.setEnabled(true)
    harness.respond(() => result([candidate({ score: 94 })])) // 时长 200/200 吻合
    const lift = await harness.service.identifyPlaying(TRACK_ID)
    assert.equal(lift.track.identified, true)
    // 同样 94 分但无时长/文件名/标签佐证：只有 provider 一项，不写入
    harness.respond(() => result([candidate({ score: 94, durationSec: null })], { localDurationSec: null }))
    const alone = await harness.service.identifyPlaying('33333333-3333-4333-8333-333333333333')
    assert.equal(alone.track, undefined)
    assert.equal(alone.state.pending.length, 1)
  } finally { harness.cleanup() }
})

test('并发第二个请求 429', async () => {
  const harness = makeService(makeLibrary([makeRow()]))
  try {
    harness.service.setEnabled(true)
    let release
    harness.respond(() => new Promise(resolve => { release = resolve }))
    const first = harness.service.identifyPlaying(TRACK_ID)
    await assert.rejects(harness.service.identifyPlaying(TRACK_ID),
      error => error instanceof AutoIdentificationError && error.status === 429)
    release(result([candidate()]))
    const mutation = await first
    assert.equal(mutation.track.identified, true)
  } finally { harness.cleanup() }
})

test('识别期间关闭开关：结果不落地；重新开启后也不落地过渡期旧结果', async () => {
  const harness = makeService(makeLibrary([makeRow()]))
  try {
    harness.service.setEnabled(true)
    let release
    harness.respond(() => new Promise(resolve => { release = resolve }))
    const inFlight = harness.service.identifyPlaying(TRACK_ID)
    harness.service.setEnabled(false) // 请求期间关闭
    harness.service.setEnabled(true) // OFF→ON：代数已变，旧结果不应落地
    release(result([candidate()]))
    const mutation = await inFlight
    assert.equal(mutation.track, undefined)
    assert.equal(harness.service.state().enabled, true)
    // 重新触发：这次正常完成并落地
    harness.respond(() => result([candidate()]))
    const fresh = await harness.service.identifyPlaying(TRACK_ID)
    assert.equal(harness.calls.length, 2) // 触发了新的识别
    assert.equal(fresh.track.identified, true)
  } finally { harness.cleanup() }
})

test('识别期间曲目被删除：清理记录不写入', async () => {
  const library = makeLibrary([makeRow()])
  const harness = makeService(library)
  try {
    harness.service.setEnabled(true)
    let release
    harness.respond(track => new Promise(resolve => {
      library.tracks.delete(track.id) // 识别完成前曲目被删除
      resolve(result([candidate()]))
    }))
    const mutation = await harness.service.identifyPlaying(TRACK_ID)
    assert.equal(mutation.track, undefined)
    assert.equal(mutation.state.pending.length, 0)
  } finally { harness.cleanup() }
})

test('resolve null 忽略后不再自动识别；持久化跨实例', async () => {
  const library = makeLibrary([makeRow()])
  const dataDir = mkdtempSync(join(tmpdir(), 'auto-id-test-'))
  const harness = makeService(library, { dataDir })
  try {
    harness.service.setEnabled(true)
    harness.respond(() => result([candidate({ score: 90 })]))
    await harness.service.identifyPlaying(TRACK_ID)
    assert.equal(harness.service.state().pending.length, 1)
    const ignored = harness.service.resolve(TRACK_ID, null)
    assert.equal(ignored.state.pending.length, 0)
    await harness.service.identifyPlaying(TRACK_ID)
    assert.equal(harness.calls.length, 1) // 已忽略，不再识别
    // 跨实例：开关与 ignored 状态持久化（同一 dataDir）
    harness.service.close()
    const reborn = new AutoIdentificationService(library, {
      identify: async () => result([candidate()]),
      dataDir,
      now: () => harness.clock.now
    })
    assert.equal(reborn.state().enabled, true)
    await reborn.identifyPlaying(TRACK_ID)
    assert.equal(library.tracks.get(TRACK_ID).mb_recording_id, null) // ignored 仍然生效
    reborn.close()
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('resolve 提交 pending 外的 recordingId 被拒绝', async () => {
  const harness = makeService(makeLibrary([makeRow()]))
  try {
    harness.service.setEnabled(true)
    harness.respond(() => result([candidate({ score: 90 })]))
    await harness.service.identifyPlaying(TRACK_ID)
    assert.throws(() => harness.service.resolve(TRACK_ID, '99999999-9999-4999-8999-999999999999'),
      error => error instanceof AutoIdentificationError && error.status === 400)
    // pending 仍在
    assert.equal(harness.service.state().pending.length, 1)
  } finally { harness.cleanup() }
})

test('resolve 采用候选写入并清空待确认；返回 track', async () => {
  const library = makeLibrary([makeRow()])
  const harness = makeService(library)
  try {
    harness.service.setEnabled(true)
    harness.respond(() => result([candidate({ score: 90, title: 'Chosen', artist: 'Performer' })]))
    await harness.service.identifyPlaying(TRACK_ID)
    const mutation = harness.service.resolve(TRACK_ID, '22222222-2222-4222-8222-222222222222')
    assert.equal(mutation.track.identified, true)
    assert.equal(mutation.track.title, 'Chosen')
    assert.equal(mutation.state.pending.length, 0)
    assert.equal(library.tracks.get(TRACK_ID).mb_recording_id, '22222222-2222-4222-8222-222222222222')
  } finally { harness.cleanup() }
})

test('pending 出现后手工识别：state 隐藏该条；resolve 不覆盖手工结果', async () => {
  const library = makeLibrary([makeRow()])
  const harness = makeService(library)
  try {
    harness.service.setEnabled(true)
    harness.respond(() => result([candidate({ score: 90 })]))
    await harness.service.identifyPlaying(TRACK_ID)
    assert.equal(harness.service.state().pending.length, 1)
    library.tracks.get(TRACK_ID).mb_recording_id = 'abcdefab-cdef-4cde-8def-abcdefabcdef'
    const state = harness.service.state()
    assert.equal(state.pending.length, 0) // 已手工识别的条目被清理
    const mutation = harness.service.resolve(TRACK_ID, '22222222-2222-4222-8222-222222222222')
    // Track 契约不含 mbRecordingId：断言库行未被覆盖 + track.identified 反映现状
    assert.equal(library.tracks.get(TRACK_ID).mb_recording_id, 'abcdefab-cdef-4cde-8def-abcdefabcdef')
    assert.equal(mutation.track.identified, true)
  } finally { harness.cleanup() }
})

test('resolve 对不存在曲目幂等成功', async () => {
  const harness = makeService(makeLibrary([]))
  try {
    const mutation = harness.service.resolve(TRACK_ID, null)
    assert.equal(mutation.state.pending.length, 0)
    assert.equal(mutation.track, undefined)
  } finally { harness.cleanup() }
})

test('响应不暴露本机 path', async () => {
  const library = makeLibrary([makeRow({ path: '/Volumes/Mote/music/secret-path/Chosen - Performer.flac' })])
  const harness = makeService(library)
  try {
    harness.service.setEnabled(true)
    // 98 分唯一候选 → 自动应用并返回 track（也覆盖 pending 场景外的响应形状）
    harness.respond(() => result([candidate({ score: 98, title: 'Chosen', artist: 'Performer' })]))
    const mutation = await harness.service.identifyPlaying(TRACK_ID)
    const payload = JSON.stringify(mutation)
    assert.equal(payload.includes('secret-path'), false)
    assert.equal(mutation.track.playbackUrl, 'app-media://11111111-1111-4111-8111-111111111111/audio')
    // 不含任何本机路径字段
    assert.equal(mutation.track.path, undefined)
    // pending 条目同样不含路径
    harness.respond(() => result([candidate({ score: 90 })]))
    library.tracks.get(TRACK_ID).mb_recording_id = null
    const pendingMutation = await harness.service.identifyPlaying(TRACK_ID)
    assert.equal(pendingMutation.state.pending.length, 1)
    assert.equal(JSON.stringify(pendingMutation).includes('secret-path'), false)
  } finally { harness.cleanup() }
})
