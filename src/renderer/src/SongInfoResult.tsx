import type { SongInfoMeta, SongLyricsLine } from '@shared/ipc'
import { trustedCoverUrl } from '@shared/cover-url'
import CoverImage from './CoverImage'
import './ai-search-center.css'

function lyricLines(meta: SongInfoMeta): SongLyricsLine[] {
  if (meta.lyricsBilingual.length > 0) return meta.lyricsBilingual
  return Array.isArray(meta.lyrics) ? meta.lyrics : []
}

export default function SongInfoResult({ meta, manualLyrics }: {
  meta: SongInfoMeta | null
  manualLyrics?: string | null
}) {
  const hasManualOverride = manualLyrics != null
  if ((!meta || !meta.found) && !hasManualOverride) {
    return (
      <div className="song-info-result song-info-result-missing">
        <span className="song-info-result-missing-icon" aria-hidden="true">♪</span>
        <h3>没有找到可靠的歌曲信息</h3>
        <p>{meta?.reason || '可以稍后重试，或调整检索设置后再次搜索。'}</p>
      </div>
    )
  }

  const lines = meta && !hasManualOverride ? lyricLines(meta) : []
  const plainLyrics = hasManualOverride
    ? manualLyrics
    : typeof meta?.lyrics === 'string' ? meta.lyrics : ''
  const intro = meta?.found ? meta.intro : ''
  const hasContent = Boolean(intro || lines.length > 0 || plainLyrics)
  const coverUrl = trustedCoverUrl(meta?.coverUrl)
  const hasMetadata = Boolean(meta && (meta.title || meta.artist || meta.album || meta.coverUrl))

  return (
    <article className="song-info-result">
      {hasMetadata && meta && (
        <dl className="song-info-result-metadata" aria-label="本次检索结果的歌曲信息">
          {meta.title && <div><dt>结果标题</dt><dd>{meta.title}</dd></div>}
          {meta.artist && <div><dt>结果艺术家</dt><dd>{meta.artist}</dd></div>}
          {meta.album && <div><dt>结果专辑</dt><dd>{meta.album}</dd></div>}
          {meta.coverUrl && (
            <div><dt>结果封面</dt><dd>
              {coverUrl
                ? <CoverImage className="song-info-result-cover" src={coverUrl} alt="专辑封面" />
                : <span className="song-info-result-untrusted">外部地址未受信任，未加载图片</span>}
            </dd></div>
          )}
        </dl>
      )}

      {intro && <p className="song-info-result-intro">{intro}</p>}

      {lines.length > 0 && (
        <section className="song-info-result-section" aria-label="歌词">
          <h3>歌词</h3>
          <div className="song-info-result-lyrics bilingual">
            {lines.map((line, index) => (
              <p className="song-info-result-lyric-line" key={`${index}-${line.original}`}>
                <span>{line.original}</span>
                {line.translated && <span className="translated">{line.translated}</span>}
              </p>
            ))}
          </div>
        </section>
      )}

      {lines.length === 0 && plainLyrics && (
        <section className="song-info-result-section" aria-label="歌词">
          <h3>{hasManualOverride ? '手动歌词' : '歌词'}</h3>
          <pre className="song-info-result-lyrics">{plainLyrics}</pre>
        </section>
      )}

      {!hasContent && (
        <p className="song-info-result-empty">
          {manualLyrics === '' ? '歌词已手动清除，暂无其他歌曲介绍。' : '这次检索已完成，但没有可展示的歌曲介绍或歌词。'}
        </p>
      )}

      {meta?.found && (
        <footer className="song-info-result-footer">
          <span>{meta.model}</span>
          <span aria-hidden="true">·</span>
          <time dateTime={new Date(meta.updatedAt).toISOString()}>
            {new Date(meta.updatedAt).toLocaleString('zh-CN', { hour12: false })}
          </time>
          {meta.source && <span className="song-info-result-source">来源 {meta.source}</span>}
        </footer>
      )}
    </article>
  )
}
