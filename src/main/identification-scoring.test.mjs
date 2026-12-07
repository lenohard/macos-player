import test from 'node:test'
import assert from 'node:assert/strict'

// 综合置信度评分纯函数单测：不触网、不读盘。运行：
// node --experimental-transform-types --test src/main/identification-scoring.test.mjs
const { compareCandidates, decideAutoApply, scoreCandidates } = await import('./identification-scoring.ts')

const CANDIDATE_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_ID = '44444444-4444-4444-8444-444444444444'

function candidate(overrides = {}) {
  return {
    id: CANDIDATE_ID, title: 'Song', artist: 'Artist', artistId: null, durationSec: 200,
    firstReleaseDate: null, score: 95, album: null, releaseId: null, coverUrl: null,
    ...overrides
  }
}

function track(overrides = {}) {
  return {
    title: 'track', artist: null, path: '/music/track.flac', durationSec: null,
    ...overrides
  }
}

function score(trackInfo, candidates, localDurationSec = 200) {
  return scoreCandidates(trackInfo, { localDurationSec, candidates })
}

function decide(scores, incomplete = false) {
  return decideAutoApply(scores, { incomplete })
}

test('单候选：94 分 + 时长吻合综合分达标可写入；缺第二信号不写入', () => {
  const lift = score(track(), [candidate({ score: 94 })])
  assert.equal(lift[0].confidence >= 95, true)
  assert.equal(decide(lift).action, 'apply')
  // 同样 94 分但无时长/文件名/标签佐证：只有识别服务一家之言，不写入
  const alone = score(track(), [candidate({ score: 94, durationSec: null })], null)
  assert.equal(alone[0].signalsUsed, 1)
  assert.equal(decide(alone).action, 'pending')
  assert.equal(decide(alone).reason, 'insufficient-evidence')
})

test('无 provider 分数或分数不足 90：即使本地证据全吻合也不写入', () => {
  const full = { title: 'Song', artist: 'Artist', path: '/music/Song - Artist.flac', durationSec: 200 }
  const noProvider = score(full, [candidate({ score: 0 })])
  assert.equal(decide(noProvider).reason, 'no-provider-evidence')
  // 88 分 + 文件名/标签/时长全 100：综合分 95.2 达标，仍被 provider 硬门槛拦下
  const below = score(full, [candidate({ score: 88 })])
  assert.equal(below[0].confidence >= 95, true)
  assert.equal(decide(below).reason, 'provider-below-minimum')
})

test('标签与文件名同源只计一次，不重复计票', () => {
  const same = { title: 'Song - Artist', artist: null, path: '/music/Song - Artist.flac', durationSec: 200 }
  const scored = score(same, [candidate({ score: 95 })])
  assert.equal(scored[0].evidence.tags, null)
  assert.equal(scored[0].signalsUsed, 3) // provider + filename + duration
  assert.equal(scored[0].notes.some(note => note.includes('同源')), true)
})

test('无语义文件名不作证据；括号里的 live/remaster 版本差异必须可见', () => {
  const scored = score(track(), [candidate({ score: 95 })]) // track.flac
  assert.equal(scored[0].evidence.filename, null)
  // live 版候选对上无标记本地曲目：版本冲突，绝不写入
  const conflict = score(track(), [candidate({ title: 'Song (Live)', score: 100 })])
  assert.equal(conflict[0].versionConflict, true)
  assert.equal(decide(conflict).reason, 'version-mismatch')
  // 双方同为 live：无冲突
  const matched = score(
    { title: 'Song (Live)', artist: 'Artist', path: '/music/Song (Live).flac', durationSec: 200 },
    [candidate({ title: 'Song (Live)', score: 100 })]
  )
  assert.equal(matched[0].versionConflict, false)
  // 现实写法 “Song (2011 Remaster)” vs 无标记：冲突；双方同写法：无冲突
  const remasterConflict = score(track(), [candidate({ title: 'Song (2011 Remaster)', score: 100 })])
  assert.equal(remasterConflict[0].versionConflict, true)
  const remasterMatched = score(
    { title: 'Song (2011 Remaster)', artist: 'Artist', path: '/music/Song (2011 Remaster).flac', durationSec: 200 },
    [candidate({ title: 'Song (2011 Remaster)', score: 100 })]
  )
  assert.equal(remasterMatched[0].versionConflict, false)
  // 题名正文里的 live 不算版本标记：“Live and Let Die” 录音室版不误判为现场版
  const songTitle = { title: 'Live and Let Die', artist: 'Artist', path: '/music/Live and Let Die.flac', durationSec: 200 }
  assert.equal(score(songTitle, [candidate({ title: 'Live and Let Die', score: 100 })])[0].versionConflict, false)
  // 但同题名的现场版括号标记仍被识破
  assert.equal(score(songTitle, [candidate({ title: 'Live and Let Die (Live)', score: 100 })])[0].versionConflict, true)
})

test('多候选各一次命中：文件名/时长清晰胜出时自动选择最高置信', () => {
  const full = { title: 'Song', artist: 'Artist', path: '/music/Song - Artist.flac', durationSec: 200 }
  const scored = score(full, [
    candidate({ score: 97, durationSec: 200, hitCount: 1 }),
    candidate({ id: OTHER_ID, title: 'Other', artist: 'Nobody', score: 88, durationSec: 300, hitCount: 1 })
  ])
  const decision = decide(scored)
  assert.equal(decision.action, 'apply')
  assert.equal(decision.candidateId, CANDIDATE_ID)
})

test('跨身份贴身不分胜负 → 待确认；同身份有明显高下不受罚，贴身则不猜录音', () => {
  // 不同题名/艺术家、综合分难分高下
  const closeRace = decide(score(track(), [
    candidate({ score: 97 }),
    candidate({ id: OTHER_ID, title: 'Other', artist: 'Nobody', score: 96 })
  ]))
  assert.equal(closeRace.reason, 'not-dominant')
  // 同身份（同题名/艺术家）不同录音：有明显高下取最高者，不受罚
  const full = { title: 'Song', artist: 'Artist', path: '/music/Song - Artist.flac', durationSec: 200 }
  const clearWinner = decide(score(full, [
    candidate({ score: 100 }),
    candidate({ id: OTHER_ID, score: 92 })
  ]))
  assert.equal(clearWinner.action, 'apply')
  // 同身份贴身（难分高下）：绝不猜哪个录音
  const tied = decide(score(full, [
    candidate({ score: 95 }),
    candidate({ id: OTHER_ID, score: 95 })
  ]))
  assert.equal(tied.reason, 'ambiguous-recording')
})

test('候选一致与命中溯源只入审计不计分，并带免责说明', () => {
  const full = { title: 'Song', artist: 'Artist', path: '/music/Song - Artist.flac', durationSec: 200 }
  const withProvenance = score(full, [
    candidate({ score: 97, hitCount: 3 }),
    candidate({ id: OTHER_ID, title: 'Other', artist: 'Nobody', score: 92, hitCount: 1 })
  ])
  const top = withProvenance[0]
  // 计分证据只含 provider/filename/tags/duration
  assert.deepEqual(Object.keys(top.evidence).sort(), ['duration', 'filename', 'provider', 'tags'])
  assert.equal(top.hitCount, 3) // 溯源保留
  assert.equal(top.candidateAgreement.agreeing, 1)
  assert.equal(top.candidateAgreement.total, 2)
  assert.equal(top.candidateAgreement.caveat.includes('不构成独立佐证'), true)
  // 溯源/一致不影响置信度：与不带 hitCount 的同构输入一致
  const without = score(full, [candidate({ score: 97 }), candidate({ id: OTHER_ID, title: 'Other', artist: 'Nobody', score: 92 })])
  assert.equal(top.confidence, without[0].confidence)
})

test('incomplete：绝不写入——有候选进待确认，无候选可重试；零候选完整 = 无匹配', () => {
  const scored = score(track(), [candidate({ score: 100 })])
  assert.equal(decide(scored, true).action, 'pending')
  assert.equal(decide(scored, true).reason, 'incomplete')
  assert.equal(decide([], true).action, 'deferred')
  assert.equal(decide([], false).action, 'no-result')
})

test('跨来源相同 recording id 直接一致，即使两边的文案或时长字段不同', () => {
  const comparison = compareCandidates(candidate(), candidate({ title: 'Other', artist: 'Nobody', durationSec: 900 }))
  assert.equal(comparison.match, true)
  assert.equal(comparison.exactId, true)
})

test('跨来源相似度：规范化 + 编辑距离可接受轻微拼写/标点差异', () => {
  const a = candidate({ title: "You Don't Miss Your Water ('Til the Well Runs Dry)", artist: 'Craig David', durationSec: 321 })
  const b = candidate({ id: OTHER_ID, title: 'You Don’t Miss Your Water (’Til The Well Runs Dry)', artist: 'craig david', durationSec: 320 })
  const comparison = compareCandidates(a, b)
  assert.equal(comparison.match, true)
  assert.equal(comparison.exactId, false)
  assert.equal(comparison.durationDifferenceSec, 1)
  const typo = compareCandidates(candidate({ title: 'The Great Escape' }), candidate({ id: OTHER_ID, title: 'The Great Escpe' }))
  assert.equal(typo.match, true)
  assert.equal(compareCandidates(candidate({ title: 'The Great Escape' }), candidate({ id: OTHER_ID, title: 'The Great Escpe' }), { minTitleScore: 100 }).match, false)
})

test('跨来源误判守卫：同名不同歌手、版本冲突、超时长差均不视为一致', () => {
  assert.equal(compareCandidates(candidate({ title: 'Alone', artist: 'Alan Walker' }),
    candidate({ id: OTHER_ID, title: 'Alone', artist: 'aphextwinsucks' })).match, false)
  assert.equal(compareCandidates(candidate({ title: 'Song (Live)' }),
    candidate({ id: OTHER_ID, title: 'Song' })).versionConflict, true)
  assert.equal(compareCandidates(candidate(), candidate({ id: OTHER_ID, durationSec: 215 })).match, false)
  assert.equal(compareCandidates(candidate(), candidate({ id: OTHER_ID, durationSec: 215 }), { maxDurationDifferenceSec: 20 }).match, true)
  assert.equal(compareCandidates(candidate({ artist: null }), candidate({ id: OTHER_ID, artist: null })).match, false)
})

test('缺题名或艺术家不写入', () => {
  const scored = score(track(), [candidate({ artist: null, score: 100 })])
  assert.equal(decide(scored).reason, 'missing-fields')
})
