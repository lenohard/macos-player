import { useEffect, useState } from 'react'
import type {
  IPCApi,
  SongInfoMeta,
  SongInfoTask,
  Track,
  TrackDetail as TrackDetailData,
  TrackEditInput
} from '@shared/ipc'
import ActionNotice, { problemHint } from './ActionNotice'
import CoverImage from './CoverImage'
import AppDialog from './AppDialog'
import MusicBrainzIdentify from './MusicBrainzIdentify'
import SongInfoResult from './SongInfoResult'
import { trackSourceLabel } from './sourceLabels'

type TrackDetailApi = Pick<IPCApi, 'trackGetDetail' | 'trackEdit' | 'songInfoGet' | 'songInfoLookup' |
  'musicBrainzLookup' | 'trackApplyIdentification' | 'acoustidKeyStatus' | 'acoustidKeySet'> &
  Partial<Pick<IPCApi, 'trackDownload'>>

interface TrackDetailProps {
  track: Track
  api?: TrackDetailApi
  tasks: SongInfoTask[]
  onOpenTasks(history?: boolean): void
  onRefreshTasks(): void
  onBack(): void
  onPlay(): void
  playing?: boolean
  coverFallbackClassName?: string
  onReviewPending?(): void
  /** 曲库信息变更（识别写入、编辑、重扫）时通知外层，携带更新后的曲目供列表/队列即时合并。 */
  onLibraryChanged?(updated?: Track): void
}

type EditDraft = {
  title: string
  artist: string
  album: string
  coverUrl: string
  lyrics: string
  initialTitle: string
  initialArtist: string
  initialAlbum: string
  initialCoverUrl: string
  initialLyrics: string
}

type EditableField = 'title' | 'artist' | 'album' | 'coverUrl' | 'lyrics'

function formatDuration(seconds: number | null): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return '未知'
  const minutes = Math.floor(seconds / 60)
  const remaining = Math.floor(seconds % 60)
  return `${minutes}:${remaining.toString().padStart(2, '0')}`
}

function formatSize(bytes: number): string {
  if (bytes <= 0) return '未知'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`
}

function extensionOf(path: string): string {
  const last = path.lastIndexOf('.')
  if (last <= 0 || last === path.length - 1) return ''
  return path.slice(last + 1).toUpperCase()
}

function plainLyrics(meta: SongInfoMeta | null): string {
  if (!meta) return ''
  if (typeof meta.lyrics === 'string') return meta.lyrics
  const lines = meta.lyricsBilingual.length > 0 ? meta.lyricsBilingual : meta.lyrics
  return lines.map(line => line.original).join('\n')
}

type CopyField = 'path' | 'remoteId'

export default function TrackDetail({ track, tasks, onOpenTasks, onRefreshTasks, onBack, onPlay,
  playing, coverFallbackClassName, onReviewPending, onLibraryChanged, api = window.api }: TrackDetailProps) {
  const [loadedDetail, setDetail] = useState<TrackDetailData | null>(null)
  // 自动识别先返回摘要。完整资料到达前，不能再展示或编辑识别前的快照。
  const detail = track.identified && !loadedDetail?.identified && !loadedDetail?.identifiedAt ? null : loadedDetail
  const [detailFailed, setDetailFailed] = useState(false)
  const [detailRequest, setDetailRequest] = useState(0)
  const [copiedField, setCopiedField] = useState<CopyField | null>(null)
  const [songMeta, setSongMeta] = useState<SongInfoMeta | null>(null)
  const [readingMeta, setReadingMeta] = useState(true)
  const [metaFailed, setMetaFailed] = useState(false)
  const [metaRequest, setMetaRequest] = useState(0)
  const [downloadBusy, setDownloadBusy] = useState(false)
  const [downloadStatus, setDownloadStatus] = useState<{ ok: boolean; message: string } | null>(null)
  const [startingLookup, setStartingLookup] = useState(false)
  const [lookupError, setLookupError] = useState(false)
  const [dismissedTask, setDismissedTask] = useState<string | null>(null)
  const [detailSection, setDetailSection] = useState<'info' | 'file'>('info')
  const [showResult, setShowResult] = useState(false)
  const [editDraft, setEditDraft] = useState<EditDraft | null>(null)
  const [editBusy, setEditBusy] = useState(false)
  const [editError, setEditError] = useState<string | null>(null)
  const [editSaved, setEditSaved] = useState(false)

  const currentTask = tasks.find(task => task.trackId === track.id && task.status === 'running')
  const lastTask = tasks.find(task => task.trackId === track.id && task.status !== 'running')
  const lastResultTask = tasks.find(task => task.trackId === track.id && (task.status === 'succeeded' || task.status === 'not_found'))?.id
  // 检索可能顺带补全了标题/艺术家：任务进入终态后重读 detail，避免继续展示列表传来的旧 track。
  const lastTaskKey = lastTask ? `${lastTask.id}:${lastTask.status}:${lastTask.finishedAt ?? 0}` : ''

  useEffect(() => {
    let active = true
    void api.trackGetDetail(track.id).then(found => {
      if (!active) return
      setDetail(found)
      setDetailFailed(!found)
    }, () => { if (active) setDetailFailed(true) })
    return () => { active = false }
  }, [api, track.id, track.identified, track.title, track.artist, track.coverUrl, detailRequest, lastTaskKey])

  useEffect(() => {
    let active = true
    setReadingMeta(true)
    setMetaFailed(false)
    void api.songInfoGet(track.id).then(meta => {
      if (active) setSongMeta(meta)
    }, () => { if (active) setMetaFailed(true) }).finally(() => { if (active) setReadingMeta(false) })
    return () => { active = false }
  }, [api, track.id, lastResultTask, metaRequest])

  const duration = track.durationSec ?? detail?.durationSec ?? null
  const size = detail?.size ?? null
  const modifiedAt = detail?.modifiedAt ?? null
  const remoteId = detail?.remoteId ?? null
  const path = detail?.path ?? null
  // detail 比列表里的 track 更新（AI 可能刚补全），展示以 detail 为准。
  const title = detail?.title || track.title
  const artist = detail ? detail.artist : track.artist
  const album = detail?.album ?? null
  const coverUrl = detail ? detail.coverUrl : track.coverUrl
  const manualLyrics = detail?.manualLyrics
  const hasManualOverride = manualLyrics != null
  const cachedLyrics = plainLyrics(songMeta)
  const hasLyrics = hasManualOverride ? manualLyrics.length > 0 : cachedLyrics.length > 0

  async function downloadToLocal(): Promise<void> {
    if (downloadBusy || !api.trackDownload) return
    setDownloadBusy(true)
    setDownloadStatus(null)
    try {
      const result = await api.trackDownload(track.id)
      setDownloadStatus({ ok: true, message: result.path })
    } catch (error) {
      setDownloadStatus({ ok: false, message: problemHint(error) })
    } finally {
      setDownloadBusy(false)
    }
  }

  function openEditor(): void {
    if (!detail || readingMeta) return
    const lyrics = detail.manualLyrics ?? cachedLyrics
    setEditDraft({
      title: detail.title,
      artist: detail.artist ?? '',
      album: detail.album ?? '',
      coverUrl: detail.coverUrl ?? '',
      lyrics,
      initialTitle: detail.title,
      initialArtist: detail.artist ?? '',
      initialAlbum: detail.album ?? '',
      initialCoverUrl: detail.coverUrl ?? '',
      initialLyrics: lyrics
    })
    setEditError(null)
    setEditSaved(false)
  }

  function updateEdit(field: EditableField, value: string): void {
    setEditDraft(current => current ? { ...current, [field]: value } : current)
    setEditError(null)
  }

  async function saveEdit(): Promise<void> {
    if (!detail || !editDraft || editBusy) return
    const titleChanged = editDraft.title !== editDraft.initialTitle
    const title = titleChanged ? editDraft.title.trim() : detail.title
    if (!title) {
      setEditError('歌曲标题不能为空。')
      return
    }
    const input: TrackEditInput = {
      title,
      artist: editDraft.artist === editDraft.initialArtist ? detail.artist : editDraft.artist.trim() || null
    }
    if (editDraft.album !== editDraft.initialAlbum) input.album = editDraft.album.trim() || null
    if (editDraft.coverUrl !== editDraft.initialCoverUrl) input.coverUrl = editDraft.coverUrl.trim() || null
    if (editDraft.lyrics !== editDraft.initialLyrics) {
      input.lyrics = editDraft.lyrics === '' ? null : editDraft.lyrics
    }
    setEditBusy(true)
    setEditError(null)
    try {
      const updated = await api.trackEdit(track.id, input)
      setDetail(updated)
      setEditDraft(null)
      setEditSaved(true)
      onLibraryChanged?.(updated)
    } catch (error) {
      setEditError(problemHint(error))
    } finally {
      setEditBusy(false)
    }
  }

  async function startLookup(): Promise<void> {
    if (startingLookup || currentTask) return
    setLookupError(false)
    setStartingLookup(true)
    try {
      await api.songInfoLookup(track.id)
      onRefreshTasks()
    } catch {
      setLookupError(true)
    } finally {
      setStartingLookup(false)
    }
  }

  async function copyValue(value: string, field: CopyField): Promise<void> {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value)
      } else {
        const textarea = document.createElement('textarea')
        textarea.value = value
        textarea.style.position = 'fixed'
        textarea.style.opacity = '0'
        document.body.appendChild(textarea)
        try {
          textarea.select()
          if (!document.execCommand('copy')) throw new Error('复制失败')
        } finally {
          textarea.remove()
        }
      }
      setCopiedField(field)
    } catch {
      setCopiedField(null)
    }
  }

  return (
    <div className="track-detail">
      <div className="detail-header">
        <button className="quiet-button" onClick={onBack}>‹ 返回</button>
      </div>

      <div className="detail-hero">
        <CoverImage className="detail-cover" src={coverUrl} fallbackClassName={coverFallbackClassName} alt={`${title} 专辑封面`} />
        <div className="detail-info">
          <h2 title={title}>{title}</h2>
          <p title={artist || undefined}>{artist || '未知艺术家'}</p>
          <p className="detail-album" title={album || undefined}>{album || '未知专辑'}</p>
          <div className="detail-actions">
            <button type="button" className="primary-button" onClick={onPlay}>{playing ? '暂停' : '播放'}</button>
            <button type="button" className="quiet-button" onClick={openEditor} disabled={!detail || readingMeta}>编辑</button>
            {api.trackDownload && (
              <button
                type="button"
                className="quiet-button"
                onClick={() => void downloadToLocal()}
                disabled={downloadBusy}
              >
                {downloadBusy ? '下载中…' : '下载'}
              </button>
            )}
          </div>
        </div>
      </div>

      {downloadStatus && (
        <ActionNotice title={downloadStatus.ok ? '下载完成' : '无法下载音频'} message={downloadStatus.message}
          tone={downloadStatus.ok ? 'success' : 'error'} onDismiss={() => setDownloadStatus(null)} />
      )}
      {editSaved && (
        <ActionNotice title="曲目信息已更新" tone="success" onDismiss={() => setEditSaved(false)} />
      )}
      <div className="detail-sections" role="group" aria-label="曲目详情分类">
        <button type="button" aria-pressed={detailSection === 'info'} onClick={() => setDetailSection('info')}>歌曲信息</button>
        <button type="button" aria-pressed={detailSection === 'file'} onClick={() => setDetailSection('file')}>文件资料</button>
      </div>

      {detailSection === 'file' && (detailFailed ? (
        <ActionNotice title="无法读取文件资料" action={{ label: '重试', run: () => { setDetailFailed(false); setDetailRequest(key => key + 1) } }} />
      ) : <dl className="detail-meta">
        {!api.trackDownload && <div className="detail-meta-row">
          <dt>完整曲名</dt>
          <dd>{title}</dd>
        </div>}
        <div className="detail-meta-row">
          <dt>时长</dt>
          <dd>{formatDuration(duration)}</dd>
        </div>
        <div className="detail-meta-row">
          <dt>来源</dt>
          <dd>{trackSourceLabel(track.sourceId)}</dd>
        </div>
        {track.sourceId === 'local' && !remoteId && !api.trackDownload ? <div className="detail-meta-row">
          <dt>识别状态</dt>
          <dd>{detail?.identified || track.identified ? '已识别' : onReviewPending ? (
            <button type="button" className="quiet-button detail-copy-button" onClick={onReviewPending}>待确认 · 查看候选</button>
          ) : '尚未识别'}</dd>
        </div> : <div className="detail-meta-row">
          <dt>文件 ID</dt>
          <dd className="detail-value-with-action">
            <span className="detail-mono">{detail ? remoteId ?? '无（本地文件）' : '载入中…'}</span>
            {remoteId && (
              <button
                type="button"
                className="quiet-button detail-copy-button"
                onClick={() => void copyValue(remoteId, 'remoteId')}
                aria-label="复制文件 ID"
              >
                {copiedField === 'remoteId' ? '已复制' : '复制'}
              </button>
            )}
          </dd>
        </div>}
        <div className="detail-meta-row">
          <dt>格式</dt>
          <dd>{path ? extensionOf(path) || '未知' : '未知'}</dd>
        </div>
        <div className="detail-meta-row">
          <dt>大小</dt>
          <dd>{formatSize(size ?? 0)}</dd>
        </div>
        <div className="detail-meta-row">
          <dt>修改时间</dt>
          <dd>{modifiedAt ? new Date(modifiedAt).toLocaleString() : '未知'}</dd>
        </div>
        <div className="detail-meta-row detail-path-row">
          <dt>路径</dt>
          <dd className="detail-value-with-action">
            <span className="detail-path">{path ?? '未知'}</span>
            {path && (
              <button
                type="button"
                className="quiet-button detail-copy-button"
                onClick={() => void copyValue(path, 'path')}
                aria-label="复制文件路径"
              >
                {copiedField === 'path' ? '已复制' : '复制'}
              </button>
            )}
          </dd>
        </div>
      </dl>)}

      {detailSection === 'info' && (
        <section className="song-info" aria-label="AI 歌曲资料">
          <MusicBrainzIdentify detail={detail} api={api} onReviewPending={onReviewPending} onApplied={updated => {
            setDetail(updated)
            setDetailRequest(key => key + 1)
            onLibraryChanged?.(updated)
          }} />
          <div className="song-info-header">
            <div>
              <h3>AI 歌曲资料</h3>
              <p className="ai-field-note">使用大模型联网检索，可在后台运行。</p>
            </div>
            <button type="button" className={songMeta?.found ? 'quiet-button' : 'primary-button'}
              onClick={() => void startLookup()} disabled={startingLookup || !!currentTask}>
              {startingLookup ? '正在启动…' : currentTask ? '检索中…' : songMeta?.found ? '重新检索' : 'AI 联网检索'}
            </button>
          </div>
          {lookupError && (
            <ActionNotice title="未能启动检索" message="检查曲目是否仍在库中，或稍后重试。"
              onDismiss={() => setLookupError(false)} />
          )}
          {currentTask ? (
            <div className="detail-ai-progress">
              <span className="notice-spinner" aria-hidden="true" />
              <div><strong>正在联网检索</strong><p className="ai-field-note">
                {currentTask.toolCallCount ? `已调用检索工具 ${currentTask.toolCallCount} 次。` : '正在等待模型响应。'}可以离开此页。
              </p></div>
              <button type="button" className="quiet-button" onClick={() => onOpenTasks()}>查看任务</button>
            </div>
          ) : lastTask && ['failed', 'not_found', 'interrupted'].includes(lastTask.status) && lastTask.id !== dismissedTask ? (
            <ActionNotice title={lastTask.status === 'not_found' ? '上次未找到歌曲信息' : '上次检索未完成'}
              message={lastTask.status !== 'not_found' ? lastTask.message ?? undefined : undefined}
              action={{ label: '查看历史', run: () => onOpenTasks(true) }} onDismiss={() => setDismissedTask(lastTask.id)} />
          ) : null}
          {songMeta?.found ? (
            <div className="detail-ai-summary">
              <div><strong>已有歌曲资料</strong><p className="ai-field-note">更新于 {new Date(songMeta.updatedAt).toLocaleString()}</p></div>
              <button type="button" className="quiet-button" onClick={() => setShowResult(true)}>查看 AI 结果</button>
            </div>
          ) : metaFailed ? (
            <ActionNotice title="未能读取已保存的结果" action={{ label: '重试', run: () => setMetaRequest(value => value + 1) }} />
          ) : !hasManualOverride ? (
            <p className="song-info-empty">{readingMeta && !detailFailed ? '正在读取已保存的歌曲资料…' : '暂无已保存的 AI 检索结果。'}</p>
          ) : null}
          {hasLyrics && (
            <div className="detail-lyrics-row">
              <div><strong>歌词</strong><p className="ai-field-note">
                {hasManualOverride
                  ? '手动编辑的纯文本歌词'
                  : songMeta?.lyricsBilingual.length ? '双语歌词' : '纯文本歌词'}
              </p></div>
              <button type="button" className="quiet-button" onClick={() => setShowResult(true)}>查看歌词</button>
            </div>
          )}
        </section>
      )}
      {showResult && (songMeta || hasManualOverride) && (
        <AppDialog title={title} onClose={() => setShowResult(false)}>
          <SongInfoResult meta={songMeta} manualLyrics={manualLyrics} />
        </AppDialog>
      )}
      {editDraft && (
        <AppDialog title="编辑曲目信息" onClose={() => { if (!editBusy) setEditDraft(null) }} footer={
          <>
            <button type="button" className="quiet-button" disabled={editBusy} onClick={() => setEditDraft(null)}>取消</button>
            <button type="submit" form="track-edit-form" className="primary-button"
              disabled={editBusy || !editDraft.title.trim()}>{editBusy ? '保存中…' : '保存'}</button>
          </>
        }>
          <form id="track-edit-form" className="track-edit-form"
            onSubmit={event => { event.preventDefault(); void saveEdit() }}>
            <label htmlFor="track-edit-title">歌曲标题</label>
            <input id="track-edit-title" className="app-text-input" value={editDraft.title} autoFocus maxLength={500}
              disabled={editBusy} onChange={event => updateEdit('title', event.target.value)} />
            <label htmlFor="track-edit-artist">艺术家</label>
            <input id="track-edit-artist" className="app-text-input" value={editDraft.artist} placeholder="未知艺术家" maxLength={500}
              disabled={editBusy} onChange={event => updateEdit('artist', event.target.value)} />
            <label htmlFor="track-edit-album">专辑</label>
            <input id="track-edit-album" className="app-text-input" value={editDraft.album} placeholder="未知专辑" maxLength={500}
              disabled={editBusy} onChange={event => updateEdit('album', event.target.value)} />
            <label htmlFor="track-edit-cover">封面 URL</label>
            <input id="track-edit-cover" className="app-text-input" type="url" value={editDraft.coverUrl} maxLength={2000}
              placeholder="https://…" disabled={editBusy} onChange={event => updateEdit('coverUrl', event.target.value)} />
            <p>支持 Cover Art Archive、Internet Archive（含 archive.org 子域）、Apple Music 图片 CDN（*.mzstatic.com）与 Wikimedia Commons 的 HTTPS 链接。</p>
            <label htmlFor="track-edit-lyrics">歌词</label>
            <textarea id="track-edit-lyrics" className="track-edit-lyrics" value={editDraft.lyrics} rows={10} maxLength={16000}
              placeholder="输入纯文本歌词" disabled={editBusy} onChange={event => updateEdit('lyrics', event.target.value)} />
            <p>只修改音乐库中显示的信息，不会写入音频文件标签。歌词仅在改动时保存；清空后保存会明确清除歌词，未改动则保留现有双语内容。</p>
            {editError && <ActionNotice title="未能保存曲目信息" message={editError} onDismiss={() => setEditError(null)} />}
          </form>
        </AppDialog>
      )}
    </div>
  )
}
