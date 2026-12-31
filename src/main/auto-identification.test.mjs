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
        modifiedAt: row.modified_at ?? 0, md5: null, remoteId: null, album: null, coverUrl: null,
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
  const methods = []
  let respond = () => result([candidate()])
  const service = new AutoIdentificationService(library, {
    identify: async (track, method) => {
      methods.push(method)
      if (method === 'fingerprint') calls.push(track.id) // 一次自动识别 = 两个通道
      return respond(track, method)
    },
      dataDir: dir,
      applySingle: opts.applySingle,
      allowCloudTracks: opts.allowCloudTracks,
      lookupShared: opts.lookupShared,
      now: () => clock.now
  })
  return {
    service, dir, clock, calls, methods,
    respond: fn => { respond = fn },
    cleanup: () => { service.close(); rmSync(dir, { recursive: true, force: true }) }
  }
}

const TRACK_ID = '11111111-1111-4111-8111-111111111111'

test('同一文件的共享结果可直接复用，不发起新的指纹请求；关掉自动识别仍不查询', async () => {
  let lookups = 0
  const identification = { ...candidate(), recordingId: candidate().id }
  const harness = makeService(makeLibrary([makeRow()]), {
    lookupShared: async () => { lookups += 1; return identification }
  })
  try {
    await harness.service.identifyPlaying(TRACK_ID)
    assert.equal(lookups, 0)
    harness.service.setEnabled(true)
    const mutation = await harness.service.identifyPlaying(TRACK_ID)
    assert.equal(lookups, 1)
    assert.equal(mutation.track.identified, true)
    assert.equal(harness.calls.length, 0)
  } finally { harness.cleanup() }
})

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

test('双通道零结果标记无匹配；后续播放及重启后可重查', async () => {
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
    // 同会话重播：重新查两路，纠正旧版仅声纹留下的无匹配记录
    await harness.service.identifyPlaying(TRACK_ID)
    assert.equal(harness.calls.length, 2)
    assert.deepEqual(harness.methods.slice(-2), ['fingerprint', 'text'])
    // 时间推进后仍可重查；无匹配只是上次结果，不是永久缓存
    harness.clock.now += 100 * 24 * 60 * 60 * 1000
    await harness.service.identifyPlaying(TRACK_ID)
    assert.equal(harness.calls.length, 3)
    // 重启（新实例同 dataDir）后仍可重查
    harness.service.close()
    const calls = []
    const reborn = new AutoIdentificationService(library, {
      identify: async (track, method) => { calls.push(method); return result([]) },
      dataDir,
      now: () => harness.clock.now
    })
    await reborn.identifyPlaying(TRACK_ID)
    assert.equal(calls.length, 2)
    assert.deepEqual(reborn.state().noMatch,
      [{ trackId: TRACK_ID, title: 'unmatched', artist: 'Someone' }])
    reborn.close()
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('历史 no-result 行重新播放时会重查，不受旧冷却值影响', async () => {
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
    identify: async (track, method) => { calls.push(method); return result([]) },
    dataDir,
    now: () => harness.clock.now
  })
  try {
    reborn.setEnabled(true)
    await reborn.identifyPlaying(LEGACY_EXPIRED)
    await reborn.identifyPlaying(LEGACY_NULL)
    assert.equal(calls.length, 4) // 每首重新并发查询声纹与文字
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

test('默认桌面策略下 incomplete 绝不自动写入：单候选进待确认，零候选不落地可重试', async () => {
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
    const releases = []
    harness.respond(() => new Promise(resolve => { releases.push(resolve) }))
    const first = harness.service.identifyPlaying(TRACK_ID)
    await assert.rejects(harness.service.identifyPlaying(TRACK_ID),
      error => error instanceof AutoIdentificationError && error.status === 429)
    assert.equal(releases.length, 2)
    releases.forEach(release => release(result([candidate()])))
    const mutation = await first
    assert.equal(mutation.track.identified, true)
  } finally { harness.cleanup() }
})

test('识别期间关闭开关：结果不落地；重新开启后也不落地过渡期旧结果', async () => {
  const harness = makeService(makeLibrary([makeRow()]))
  try {
    harness.service.setEnabled(true)
    const releases = []
    harness.respond(() => new Promise(resolve => { releases.push(resolve) }))
    const inFlight = harness.service.identifyPlaying(TRACK_ID)
    harness.service.setEnabled(false) // 请求期间关闭
    harness.service.setEnabled(true) // OFF→ON：代数已变，旧结果不应落地
    releases.forEach(release => release(result([candidate()])))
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

for (const field of ['size', 'modified_at']) {
  test(`识别期间扫描修正 ${field}：丢弃旧结果，后续可重试`, async () => {
    const row = makeRow({ size: 0 })
    const harness = makeService(makeLibrary([row]))
    try {
      harness.service.setEnabled(true)
      harness.respond(() => {
        row[field] = 123
        return result([candidate()])
      })
      const first = await harness.service.identifyPlaying(TRACK_ID)
      assert.equal(first.track, undefined)
      assert.equal(first.state.pending.length, 0)
      const retry = await harness.service.identifyPlaying(TRACK_ID)
      assert.equal(retry.track.identified, true)
    } finally { harness.cleanup() }
  })
}

test('识别期间曲目被删除：清理记录不写入', async () => {
  const library = makeLibrary([makeRow()])
  const harness = makeService(library)
  try {
    harness.service.setEnabled(true)
    harness.respond(track => {
      library.tracks.delete(track.id) // 识别完成前曲目被删除
      return result([candidate()])
    })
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

test('双通道一致：采用声纹候选并记录两个来源', async () => {
  const harness = makeService(makeLibrary([makeRow()]))
  try {
    harness.service.setEnabled(true)
    harness.respond((track, method) => result([candidate({ score: 90,
      title: method === 'fingerprint' ? 'Song' : 'song!', durationSec: method === 'fingerprint' ? 200 : 199 })], { matchedBy: method }))
    const mutation = await harness.service.identifyPlaying(TRACK_ID)
    assert.deepEqual(harness.methods, ['fingerprint', 'text']) // 两路均实际发起
    const saved = mutation.state.pending[0].result
    assert.deepEqual(saved.sources, ['fingerprint', 'text'])
    assert.equal(saved.candidates[0].title, 'Song')
    assert.match(saved.notice, /结果一致/)
  } finally { harness.cleanup() }
})

test('声纹无候选但文字命中：采用文字备选并标明来源', async () => {
  const harness = makeService(makeLibrary([makeRow()]))
  try {
    harness.service.setEnabled(true)
    harness.respond((track, method) => method === 'fingerprint' ? result([])
      : result([candidate({ score: 90 })], { matchedBy: 'text' }))
    const mutation = await harness.service.identifyPlaying(TRACK_ID)
    const saved = mutation.state.pending[0].result
    assert.equal(saved.matchedBy, 'text')
    assert.deepEqual(saved.sources, ['text'])
    assert.equal(saved.candidates.length, 1)
    assert.match(saved.notice, /仅MusicBrainz 文字检索找到候选/)
    assert.equal(mutation.state.noMatch.length, 0)
  } finally { harness.cleanup() }
})

test('两路冲突：声纹优先，保留提示并记录双方候选与相似度', async () => {
  const harness = makeService(makeLibrary([makeRow()]))
  const otherId = '44444444-4444-4444-8444-444444444444'
  const logs = []
  const originalLog = console.log
  try {
    harness.service.setEnabled(true)
    harness.respond((track, method) => result([method === 'fingerprint'
      ? candidate({ score: 90, title: 'Alone', artist: 'Alan Walker' })
      : candidate({ id: otherId, score: 100, title: 'Alone', artist: 'aphextwinsucks' })], { matchedBy: method }))
    console.log = line => logs.push(String(line))
    const mutation = await harness.service.identifyPlaying(TRACK_ID)
    const saved = mutation.state.pending[0].result
    assert.deepEqual(saved.sources, ['fingerprint'])
    assert.equal(saved.candidates[0].artist, 'Alan Walker')
    assert.match(saved.notice, /不一致.*声纹优先/)
    assert.match(saved.notice, /aphextwinsucks/)
    assert.equal(logs.some(line => line.includes('[Auto identification]') && line.includes('"event":"merge"') && line.includes('"outcome":"conflict"') && line.includes(otherId)), true)
    const auditDb = new DatabaseSync(join(harness.dir, 'auto-identification.sqlite'))
    const persisted = auditDb.prepare("SELECT payload_json FROM auto_identification_events WHERE event = 'merge'").get()
    auditDb.close()
    assert.match(persisted.payload_json, /"outcome":"conflict"/)
    assert.match(persisted.payload_json, new RegExp(otherId))
  } finally {
    console.log = originalLog
    harness.cleanup()
  }
})

test('超时与无匹配严格区分；另一边命中时仍可采用并明确提示超时', async () => {
  const harness = makeService(makeLibrary([makeRow()]))
  try {
    harness.service.setEnabled(true)
    const db = new DatabaseSync(join(harness.dir, 'auto-identification.sqlite'))
    db.prepare("INSERT INTO auto_identification_persist (track_id, state, updated_at) VALUES (?, 'no-result', 1)").run(TRACK_ID)
    db.close()
    assert.equal(harness.service.state().noMatch.length, 1) // 旧版单手纹查询留下的标记
    harness.respond((track, method) => {
      if (method === 'fingerprint') throw Object.assign(new Error('AcoustID 查询超时'), { status: 504, kind: 'timeout' })
      return result([], { matchedBy: 'text' })
    })
    await assert.rejects(harness.service.identifyPlaying(TRACK_ID), error =>
      error.status === 504 && /声纹超时/.test(error.message) && /暂不能判定为无匹配/.test(error.message))
    assert.equal(harness.service.state().noMatch.length, 0)
    // 同一曲目可直接重试；文字有候选时，声纹超时不阻塞备选结果
    harness.respond((track, method) => {
      if (method === 'fingerprint') throw Object.assign(new Error('AcoustID 查询超时'), { status: 504, kind: 'timeout' })
      return result([candidate({ score: 90 })], { matchedBy: 'text' })
    })
    const mutation = await harness.service.identifyPlaying(TRACK_ID)
    assert.deepEqual(mutation.state.pending[0].result.sources, ['text'])
    assert.match(mutation.state.pending[0].result.notice, /声纹超时.*已采用MusicBrainz 文字检索候选/)
    assert.equal(mutation.state.noMatch.length, 0)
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

test('Web applies one genuinely distinct candidate once, even when another channel timed out', async () => {
  const library = makeLibrary([makeRow()])
  const h = makeService(library, { applySingle: true })
  try {
    h.service.setEnabled(true)
    h.respond(() => result([candidate({ score: 19 })], { incomplete: true }))
    const change = await h.service.identifyPlaying(TRACK_ID)
    assert.equal(change.track.identified, true)
    assert.equal(change.track.title, 'Song')
    assert.equal(change.state.pending.length, 0)
    assert.equal(library.tracks.get(TRACK_ID).mb_recording_id, candidate().id)
    await h.service.identifyPlaying(TRACK_ID)
    assert.equal(h.calls.length, 1)
  } finally { h.cleanup() }
})

test('Web still leaves two close candidates to review, and hides a row later matched by a catalog', async () => {
  const library = makeLibrary([makeRow()])
  const h = makeService(library, { applySingle: true })
  try {
    h.service.setEnabled(true)
    h.respond(() => result([candidate(), candidate({ id: '33333333-3333-4333-8333-333333333333', title: 'Other' })]))
    const change = await h.service.identifyPlaying(TRACK_ID)
    assert.equal(change.state.pending.length, 1)
    assert.equal(library.tracks.get(TRACK_ID).mb_recording_id, null)
    library.tracks.get(TRACK_ID).enriched_source = 'catalog'
    assert.equal(h.service.state().pending.length, 0)
  } finally { h.cleanup() }
})

test('Web reuses an existing single pending hit, with no new lookup or loss of manual decision', async () => {
  const library = makeLibrary([makeRow()])
  const old = makeService(library)
  let next
  try {
    old.service.setEnabled(true)
    old.respond(() => result([candidate({ score: 40 })]))
    await old.service.identifyPlaying(TRACK_ID)
    assert.equal(old.service.state().pending.length, 1)
    old.service.close()
    next = makeService(library, { dataDir: old.dir, applySingle: true })
    assert.equal(next.service.state().pending.length, 0)
    assert.equal(library.tracks.get(TRACK_ID).mb_recording_id, candidate().id)
    assert.equal(next.calls.length, 0)
  } finally { next?.service.close(); old.cleanup() }
})
