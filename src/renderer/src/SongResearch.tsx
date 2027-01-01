import type { SongInfoMeta, SongResearch } from '@shared/ipc'
import { referenceUrl, isLyricSource } from '@shared/song-research'
import MusicGlyph from './MusicGlyph'
import './song-research.css'

const fields = [
  ['released', '发行'], ['language', '语言'], ['genre', '流派'], ['label', '厂牌'],
  ['composer', '作曲'], ['lyricist', '作词'], ['arranger', '编曲']
] as const
const topics = { recording: '录音与发行', background: '背景', lyrics: '歌词', translation: '译文' }
const methods = { catalog: '音乐目录', search: '网页搜索', page: '已核对页面标题' }

export function ResearchDetails({ meta }: { meta: SongInfoMeta }) {
  const facts = meta.research
  const combinedCredits = facts?.composer && facts.composer === facts.lyricist
  const rows = fields.filter(([key]) => facts?.[key] && !(combinedCredits && key === 'lyricist'))
  return <div className="song-research">
    {rows.length > 0 && <dl className="song-research-facts" aria-label="发行与创作信息">
      {rows.map(([key, label]) => <div key={key}>
        <dt>{combinedCredits && key === 'composer' ? '词曲' : label}</dt>
        <dd>{facts?.[key]?.replace(/[;；] */g, '、')}</dd>
      </div>)}
    </dl>}
    {meta.intro && <p>{meta.intro}</p>}
    {facts?.version && <section><h4>录音版本</h4><p>{facts.version}</p></section>}
    {facts?.meaning && <section><h4>歌曲含义</h4><p>{facts.meaning}</p></section>}
  </div>
}

export function ResearchLinks({ research, lyricsOnly = false }: { research?: SongResearch; lyricsOnly?: boolean }) {
  const links = research?.sources.flatMap(item => {
    const url = referenceUrl(item.url)
    return url && (!lyricsOnly || isLyricSource(item)) ? [{ ...item, url }] : []
  })
  if (!links?.length) return null
  return <ul className="song-research-links" aria-label={lyricsOnly ? '歌词与译文出处' : '资料来源'}>
    {links.map(link => <li key={link.url}>
      <a href={link.url} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">
        <span>
          <small>{topics[link.topic]} · {new URL(link.url).hostname.replace(/^www\./, '')} · {methods[link.via]}</small>
          <strong>{link.title}</strong>
        </span>
        <MusicGlyph name="outside" size={18} />
      </a>
    </li>)}
  </ul>
}
