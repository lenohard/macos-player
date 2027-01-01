import type { ReactNode } from 'react'
import { KIND_CLUES, type EnrichmentStatus, type TrackKindFilter, type KindClue } from '@shared/ipc'
import type { LibraryFilter } from './LibraryStatus'
import MusicGlyph from './MusicGlyph'

const kinds = [['song', '歌曲'], ['instrumental', '纯音乐'], ['unknown', '待判断']] as const
const clues = Object.keys(KIND_CLUES) as KindClue[]
const fields = [['artist', '艺术家'], ['album', '专辑'], ['cover', '封面']] as const
const details = [['preview', '疑似试听'], ['shortened', '音频片段'],
  ['damaged', '解码异常'], ['unplayable', '无法播放']] as const
type Counts = EnrichmentStatus['counts']
type Show = (kind: TrackKindFilter, state?: LibraryFilter, query?: string) => void
type Props = {
  counts: Counts
  status?: EnrichmentStatus
  pending: number
  unmatched: number
  onFilter: Show
  onReview(): void
  onUnmatched(): void
  actions?: ReactNode
}
const n = (value: number) => value.toLocaleString('zh-CN')

export function MusicViews({ overview, setOverview, running }: {
  overview: boolean
  setOverview(value: boolean): void
  running: number
}) {
  return <div className="record-tabs music-views" role="group" aria-label="曲目资料视图">
    <button type="button" aria-pressed={overview} onClick={() => setOverview(true)}>
      <MusicGlyph name="disc" />曲库概览</button>
    <button type="button" aria-pressed={!overview} onClick={() => setOverview(false)}>
      <MusicGlyph name="history" />检索记录{running > 0 && <small>{n(running)} 进行中</small>}</button>
  </div>
}

function Metric({ label, value, onClick, hint }: { label: string; value: number; onClick(): void; hint?: string }) {
  return <button type="button" className="report-metric" disabled={!value} onClick={onClick}>
    <span>{label}{hint && <small>{hint}</small>}</span>
    <strong>{n(value)}</strong><MusicGlyph name="next" size={14} />
  </button>
}

/** Every number opens the corresponding existing (paginated) library query. */
export default function MusicOverview({ counts: c, status, pending, unmatched, onFilter, onReview, onUnmatched, actions }: Props) {
  const total = c.song + c.instrumental + c.unknown
  const reasons = clues.filter(key => c[key] > 0)
  const onlyAliases = !!status && !c.problems && c.aliases > 0
  const lyrics = status?.transcription
  const voice = Math.max(0, c.song - c.missingLyrics)
  const ratio = c.song ? 100 * voice / c.song : 0
  return <section className="library-report" aria-label="曲库概览">
    <section className="report-distribution">
      <div className="report-heading">
        <button type="button" className="report-total" onClick={() => onFilter('all')}>
          <strong>{n(total)}</strong> 首曲目 <MusicGlyph name="next" size={14} /></button>
        <span>{status ? '本地曲库' : '所有音乐'} · 已检查 {n(c.checked)} 首</span>
      </div>
      <div className="report-band" aria-hidden="true">
        {kinds.map(([key]) => <i key={key} data-kind={key} style={{ flexGrow: c[key] }} />)}
      </div>
      <div className="report-kinds web-kind-stats">
        {kinds.map(([key, name]) => <button type="button" key={key} disabled={!c[key]}
          onClick={() => onFilter(key)} title={'查看' + name}>
          <span><i data-kind={key} />{name}</span><strong>{n(c[key])}</strong>
        </button>)}
      </div>
    </section>
    <div className="report-columns">
      <section className="report-block">
        <h3><MusicGlyph name="words" />歌词
          <span>{lyrics?.running ? '后台转录中' : lyrics?.automatic ? '新歌自动转录' : status ? '按需转录' : '随资料同步'}</span></h3>
        <button type="button" className="report-coverage" disabled={!voice} onClick={() => onFilter('song', 'lyrics')}>
          <div><b>{n(voice)}</b> / {n(c.song)} 首歌曲有歌词<span>{ratio.toFixed(1)}%</span></div>
          <meter aria-label="歌曲歌词覆盖率" min="0" max="100" value={ratio} />
        </button>
        <Metric label="Soniox 转录" value={c.soniox} onClick={() => onFilter('all','transcribed')} />
        <Metric label="待校对" value={c.reviewLyrics} onClick={() => onFilter('all','review')} />
        <Metric label="未听清" value={c.unclearLyrics} onClick={() => onFilter('all','unclear')} />
        <Metric label="缺歌词" value={c.missingLyrics} onClick={() => onFilter('song','noLyrics')} />
        {c.drafts > 0 && <Metric label="仅有旧草稿" value={c.drafts} onClick={() => onFilter('all','all','歌词草稿')} />}
        {lyrics?.message && <p className="music-note music-caution" role="status">{lyrics.message}</p>}
        {lyrics?.running && <p className="music-note" role="status">Soniox 正在处理，另有 {n(lyrics.queued)} 首排队。</p>}
        <p className="music-note">缺歌词包含未听清和已跳过的问题音频。纯音乐不计入覆盖率。</p>
      </section>

      <section className="report-block">
        <h3><MusicGlyph name="audio" />识别与资料</h3>
        <Metric label="待确认" value={pending} onClick={onReview} />
        <Metric label="识别未匹配" value={unmatched} onClick={onUnmatched} />
        <div className="report-fields">
          {fields.map(([key, label]) => <button key={key} type="button"
            aria-label={'查看缺' + label + '的曲目'} disabled={c[key] === total}
            onClick={() => onFilter('all',key)}>
            <span>{label}</span>
            <meter min="0" max={Math.max(total, 1)} value={c[key]} aria-label={label + '完整度'} />
            <span>缺 {n(total - c[key])}</span><MusicGlyph name="next" size={14} />
          </button>)}
        </div>
        {actions}
      </section>
    </div>
    <section className="report-problems">
      <h3><MusicGlyph name="shield" />音频检查
        <button type="button" className="music-link" disabled={!c.problems && !onlyAliases}
          onClick={() => onlyAliases ? onFilter('all', 'all', '重复路径') : onFilter('all', 'problems')}>
          {onlyAliases ? '管理重复路径' : status ? '管理与删除' : '全部问题'} {n(onlyAliases ? c.aliases : c.problems)} <MusicGlyph name="next" size={14} />
        </button></h3>
      <div>
        {details.map(([key, label]) => <Metric key={key} label={label} value={c[key]}
          onClick={() => onFilter('all',key)} />)}
        {!!c.empty && <Metric label="空文件" value={c.empty} onClick={() => onFilter('all','all','空文件')} />}
        {!!c.missing && <Metric label="失效路径" value={c.missing} onClick={() => onFilter('all','all','失效路径')} />}
        {!!c.aliases && <Metric label="重复路径" value={c.aliases} onClick={() => onFilter('all','all','重复路径')} />}
      </div>
      {status && <p className="music-note">点选类别可试听、单首或批量删除。移除重复路径只清理记录，保留原件。</p>}
    </section>
    {reasons.length > 0 && <section className="report-problems">
      <h3><MusicGlyph name="info" />待判断的录音
        <button type="button" className="music-link" onClick={() => onFilter('unknown')}>
          {status ? '管理与删除' : '全部待判断'} {n(c.unknown)} <MusicGlyph name="next" size={14} />
        </button></h3>
      <div>
        {reasons.map(key => <Metric key={key} label={KIND_CLUES[key]} value={c[key]}
          onClick={() => onFilter('all', key)} />)}
      </div>
      <p className="music-note">{status ? '点选原因可试听、修改分类或删除。' : '点选原因可逐首试听。'}空文件、失效路径和未检查的录音没有分类线索。</p>
    </section>}
  </section>
}
