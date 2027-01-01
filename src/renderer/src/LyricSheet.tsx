import { useEffect, useMemo, useRef, useState } from 'react'
import type { SongLyricsLine, SonioxLyrics } from '@shared/ipc'
import MusicGlyph from './MusicGlyph'

interface Props {
  title: string
  artist?: string | null
  text: string
  translation?: SongLyricsLine[]
  timing?: SonioxLyrics
  source: string
  positionSec?: number
  playing?: boolean
  onPlayAt?(sec: number): void
  onEdit(): void
  onConfirm?(): void
  confirming?: boolean
  onLegacy?: () => void
}
function clock(ms: number, precise = false): string {
  const m = String(Math.floor(ms / 60_000)).padStart(2, '0')
  const s = String(Math.floor(ms / 1000) % 60).padStart(2, '0')
  return m + ':' + s + (precise ? '.' + String(Math.floor(ms / 10) % 100).padStart(2, '0') : '')
}
function activeLine(starts: number[] | undefined, time: number | undefined): number {
  if (!starts || time === undefined || !Number.isFinite(time)) return -1
  let low = 0, high = starts.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (starts[mid] <= time * 1000) low = mid + 1
    else high = mid
  }
  return low - 1
}

/** Only the lyric pane follows playback. Scrolling, selecting text or using keys pauses following. */
export default function LyricSheet({ title, artist, text, translation, timing, source, positionSec,
  playing, onPlayAt, onEdit, onConfirm, confirming, onLegacy }: Props) {
  const list = useRef<HTMLDivElement>(null)
  const [following, setFollowing] = useState(true)
  const [showTimes, setShowTimes] = useState(true)
  const lines = useMemo(() => text.split(/\r?\n/), [text])
  const starts = timing?.starts.length === lines.length ? timing.starts : undefined
  const current = activeLine(starts, positionSec)
  const review = timing?.status === 'review'
  const lang = useMemo(() => {
    if (!timing?.language) return ''
    try { return new Intl.DisplayNames(['zh-CN'], { type: 'language' }).of(timing.language) }
    catch { return '' }
  }, [timing?.language])

  useEffect(() => {
    const box = list.current
    if (!box || !following || current < 0) return
    const row = box.children[current] as HTMLElement | undefined
    if (!row) return
    box.scrollTo({ top: Math.max(0, row.offsetTop - box.clientHeight * .35 + row.clientHeight / 2),
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches || !playing ? 'instant' : 'smooth' })
  }, [current, following, playing, showTimes])

  function download(): void {
    const body = starts ? lines.map((line, i) => '[' + clock(starts[i], true) + ']' + line).join('\n') : text
    const url = URL.createObjectURL(new Blob([body + '\n'], { type: 'text/plain;charset=utf-8' }))
    const a = document.createElement('a')
    a.href = url
    a.download = [title, artist].filter(Boolean).join(' - ').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
      .slice(0, 100) + (starts ? '.lrc' : '.txt')
    a.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 10_000)
  }

  function detach(): void { if (starts) setFollowing(false) }
  return <section className="lyric-sheet" aria-label="歌词">
    <div className="lyric-tools">
      <div className="lyric-source">
        <strong>{source}</strong>
        {lang && <span>{lang}</span>}
        {review && <span className="music-caution" title="自动转录可能有错词、漏句或长段空白">待校对</span>}
      </div>
      <div className="record-tools">
        {starts && <button type="button" title={showTimes ? '隐藏时间' : '显示时间'} aria-label="显示时间"
          aria-pressed={showTimes} onClick={() => setShowTimes(!showTimes)}><MusicGlyph name="clock" /></button>}
        <button type="button" aria-label={starts ? '下载 LRC 歌词' : '下载 TXT 歌词'}
          title={starts ? '下载 LRC 歌词' : '下载 TXT 歌词'} onClick={download}><MusicGlyph name="download" /></button>
        {!(review && onConfirm) && <button type="button" onClick={onEdit} aria-label="编辑歌词" title="编辑歌词"><MusicGlyph name="edit" /></button>}
      </div>
    </div>
    {review && <div className="record-review">
      <p>点选歌词逐句试听。直接确认或只改字词、保留行数，都能沿用时间轴。</p>
      {onConfirm && <div>
        <button type="button" className="quiet-button" onClick={onEdit} disabled={confirming}>修改歌词</button>
        <button type="button" className="primary-button" onClick={onConfirm} disabled={confirming}>
          <MusicGlyph name="check" size={16} />{confirming ? '确认中…' : '确认无误'}
        </button>
      </div>}
    </div>}
    <div className="lyric-stage">
      <div ref={list} className="lyric-viewport" data-timed={!!starts} data-show-time={showTimes}
        tabIndex={0} aria-label={starts && onPlayAt ? '歌词，点选一行从该句播放' : '歌词正文'}
        onTouchStart={detach} onWheel={detach} onKeyDown={event => {
          if (['PageDown', 'PageUp', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'Tab'].includes(event.key)) detach()
        }} onPointerDown={event => { if (event.target === list.current) detach() }}>
        {lines.map((line, i) => {
          const value = <>{starts && showTimes && <time>{clock(starts[i])}</time>}
            <span>{line || '\u00a0'}{translation?.[i]?.translated && <small>{translation[i].translated}</small>}</span></>
          return starts && onPlayAt
            ? <button className="lyric-line" type="button" key={i}
                aria-current={current === i ? 'true' : undefined} title={'从 ' + clock(starts[i]) + ' 播放'}
                onClick={() => { setFollowing(true); onPlayAt(starts[i] / 1000) }}>{value}</button>
            : <div className="lyric-line" key={i} aria-current={current === i ? 'true' : undefined}>{value}</div>
        })}
      </div>
      {starts && current !== -1 && !following && <button type="button" className="lyric-return"
        onClick={() => setFollowing(true)}><MusicGlyph name="audio" size={14} /> 回到当前句</button>}
    </div>
    <div className="lyric-foot">
      <span>{starts ? (onPlayAt ? '点选任意一句试听' : '逐行时间轴') + ' · ' + lines.length + ' 行' : source}</span>
      {onLegacy && <button type="button" className="music-link" onClick={onLegacy}>对照旧草稿</button>}
    </div>
  </section>
}
