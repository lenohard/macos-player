import { useState } from 'react'
import type { SongInfoMeta } from '@shared/ipc'
import CoverImage from './CoverImage'
import { ResearchDetails, ResearchLinks } from './SongResearch'
import { isLyricSource, visibleResearch } from '@shared/song-research'
import { trackSourceLabel } from './sourceLabels'
import './ai-search-center.css'

const lyricLabels = {
  manual: '手动编辑', hidden: '已手动隐藏歌词', soniox: 'Soniox 转录', review: 'Soniox 转录 · 待校对', confirmed: '已校对',
  unclear: 'Soniox 未听清足够的歌词', synced: '从曲库同步', local: '本地歌词', saved: '已保存的歌词',
  instrumental: '纯音乐', missing: '曲库中还没有歌词'
}

export default function SongInfoResult({ meta }: { meta: SongInfoMeta }) {
  const [view, setView] = useState<'info' | 'lyrics' | 'sources'>('info')
  const library = meta.libraryLyrics
  const bilingual = meta.lyricsBilingual?.length ? meta.lyricsBilingual
    : Array.isArray(meta.lyrics) ? meta.lyrics : []
  const oldText = typeof meta.lyrics === 'string' ? meta.lyrics : ''
  const state = library?.state ?? (oldText || bilingual.length ? 'saved' : 'missing')
  const text = library ? library.text : oldText
  const lines = state === 'saved' && (!library || bilingual.map(line => line.original).join('\n') === text)
    ? bilingual : []
  const count = lines.length || text?.split(/\r?\n/).filter(line => line.trim()).length || 0
  const hidden = state === 'hidden' || state === 'instrumental'
  const research = visibleResearch(meta.research, state === 'hidden' ? '' : undefined, state)
  const links = research?.sources ?? []
  const hasLyricSource = links.some(isLyricSource)
  const date = new Date(meta.updatedAt)
  const lyricHint = hidden ? null : hasLyricSource ? count ? '可打开下方出处，对照曲库里的版本。' : '可以在下方网页查看歌词或译文。'
    : research?.lyricSearch === 'unconfirmed' ? '这次检索未找到可核实的歌词网页。'
    : !research ? '这次检索没有记录歌词出处。' : '这次检索跳过了歌词。'
  return (
    <article className="song-info-result">
      <header className="song-info-result-header">
        <CoverImage className="song-info-result-cover" src={meta.coverUrl} alt="专辑封面" />
        <div>
          <h3>{meta.title}</h3>
          {meta.artist && <p>{meta.artist}</p>}
          {meta.album && <p className="song-info-result-album">{meta.album}</p>}
        </div>
      </header>
      <div className="song-info-views" role="group" aria-label="检索结果内容">
        <button type="button" aria-pressed={view === 'info'} onClick={() => setView('info')}>曲目介绍</button>
        <button type="button" aria-pressed={view === 'lyrics'} onClick={() => setView('lyrics')}>
          歌词{count > 0 ? <small>{count} 行</small> : hasLyricSource && <small>有出处</small>}
        </button>
        {links.length > 0 && <button type="button" aria-pressed={view === 'sources'} onClick={() => setView('sources')}>
          资料来源<small>{links.length}</small>
        </button>}
      </div>
      {view === 'info' && (meta.found && (meta.intro || research)
        ? <ResearchDetails meta={meta} />
        : <p className="song-info-result-empty">{meta.reason || '这次检索没有找到可核实的曲目介绍。'}</p>)}
      {view === 'info' && meta.found && !research && <p className="song-info-result-legacy">
        这条记录未保存网页出处。重新检索可查找发行信息、创作背景和歌词来源。
      </p>}
      {view === 'sources' && <ResearchLinks research={research} />}
      {view === 'lyrics' && (
        <section className="song-info-result-section" aria-label="歌词">
          <h4>{library && count > 0 ? '当前曲库 · ' : ''}{lyricLabels[state]}
            {!!count && library?.timedLines ? ' · 有时间轴' : ''}</h4>
          {lyricHint && <p>{lyricHint}</p>}
          <ResearchLinks research={research} lyricsOnly />
          {lines.length > 0 ? <div className="song-info-result-lyrics bilingual">
            {lines.map((line, index) => (
              <p className="song-info-result-lyric-line" key={index}>
                <span>{line.original}</span>
                {line.translated && <span className="translated">{line.translated}</span>}
              </p>
            ))}
          </div> : text && <pre className="song-info-result-lyrics">{text}</pre>}
        </section>
      )}
      <footer className="song-info-result-footer">
        <span>{meta.model}</span>
        <time dateTime={date.toISOString()}>{date.toLocaleString('zh-CN', { hour12: false })}</time>
        {meta.source && <span className="song-info-result-source">音源 · {trackSourceLabel(meta.source)}</span>}
      </footer>
    </article>
  )
}
