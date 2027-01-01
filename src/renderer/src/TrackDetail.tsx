import { useEffect, useRef, useState } from 'react'
import type {
  IPCApi,
  LyricRequest,
  LyricResponse,
  SongInfoMeta,
  SongInfoTask,
  Track,
  TrackDetail as TrackDetailData,
  TrackEditInput,
  TrackKind
} from '@shared/ipc'
import { isLibraryCover } from '@shared/cover-url'
import ActionNotice, { problemHint } from './ActionNotice'
import { issueLabel, issueExplanation } from './LibraryStatus'
import CoverImage from './CoverImage'
import AppDialog from './AppDialog'
import MusicBrainzIdentify from './MusicBrainzIdentify'
import LyricSheet from './LyricSheet'
import { ResearchDetails, ResearchLinks } from './SongResearch'
import { isLyricSource, visibleResearch } from '@shared/song-research'
import MusicGlyph from './MusicGlyph'
import type { RecordSection, TrackNavigation } from './useTrackNavigation'
import { trackSourceLabel } from './sourceLabels'

type TrackDetailApi = Pick<IPCApi, 'trackGetDetail' | 'trackEdit' | 'songInfoGet' | 'songInfoLookup' |
  'musicBrainzLookup' | 'trackApplyIdentification' | 'acoustidKeyStatus' | 'acoustidKeySet'> &
  Partial<Pick<IPCApi, 'trackDownload'>> & {
    trackTranscribe?(id: string, provider: LyricRequest, signal: AbortSignal): Promise<LyricResponse>
  }

interface TrackDetailProps {
  track: Track
  api?: TrackDetailApi
  tasks: SongInfoTask[]
  onOpenTasks(history?: boolean): void
  onRefreshTasks(): void
  onBack(): void
  navigation?: TrackNavigation
  onPlay(): void
  onPlayAt?(seconds: number): void
  playing?: boolean
  positionSec?: number
  onDelete?(): void
  coverFallbackClassName?: string
  onReviewPending?(): void
  onOpenAlternate?(id: string): Promise<void>
  /** 曲库信息变更（识别写入、编辑、重扫）时通知外层，携带更新后的曲目供列表/队列即时合并。 */
  onLibraryChanged?(updated?: Track): void
}

const NOTE_NAMES = { speech: '以说话声为主', nature: '以自然声为主', unreadable: '音频无法完整读取',
  short: '可分析的音频较短', conflict: '人声证据不足' }
const KIND_NAMES = { song: '歌曲', instrumental: '纯音乐', unknown: '待判断' } satisfies Record<TrackKind, string>
type EditDraft = {
  lyricVersion?: string
  kind: TrackKind | 'auto'
  initialKind: TrackKind | 'auto'
  clearLocalCover: boolean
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

export default function TrackDetail({ track, tasks, onOpenTasks, onRefreshTasks, onBack, onPlay, onPlayAt,
  navigation, playing, positionSec, onDelete, coverFallbackClassName, onReviewPending, onOpenAlternate, onLibraryChanged, api = window.api }: TrackDetailProps) {
  const [loadedDetail, setDetail] = useState<TrackDetailData | null>(null)
  // 自动识别先返回摘要。完整资料到达前，不能再展示或编辑识别前的快照。
  const detail = track.identified && !loadedDetail?.identified && !loadedDetail?.identifiedAt ? null : loadedDetail
  const [detailFailed, setDetailFailed] = useState(false)
  const [alternateError, setAlternateError] = useState('')
  const issue = detail ? detail.audioIssue : track.audioIssue
  const unavailable = issue === 'empty' || issue === 'missing' || issue === 'unplayable'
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
  const [section, setSection] = useState<RecordSection | null>(navigation?.section ?? null)
  const [editLyrics, setEditLyrics] = useState(false)
  const [keepTiming, setKeepTiming] = useState(true)
  const [sending, setSending] = useState(false)
  const [editDraft, setEditDraft] = useState<EditDraft | null>(null)
  const [editBusy, setEditBusy] = useState(false)
  const [draftLyrics, setDraftLyrics] = useState<string | null>(null)
  const [transcriptionError, setTranscriptionError] = useState('')
  const transcription = useRef<AbortController | null>(null)
  useEffect(() => () => { transcription.current?.abort() }, [track.id])
  const [editError, setEditError] = useState<string | null>(null)
  const [editSaved, setEditSaved] = useState('')
  const [confirmError, setConfirmError] = useState('')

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
  }, [api, track, detailRequest, lastTaskKey])

  useEffect(() => {
    let active = true
    setReadingMeta(true)
    setMetaFailed(false)
    void api.songInfoGet(track.id).then(meta => {
      if (active) setSongMeta(meta)
    }, () => { if (active) setMetaFailed(true) }).finally(() => { if (active) setReadingMeta(false) })
    return () => { active = false }
  }, [api, track.id, lastResultTask, metaRequest])

  const duration = detail?.durationSec ?? track.durationSec ?? null
  const size = detail?.size ?? null
  const modifiedAt = detail?.modifiedAt ?? null
  const remoteId = detail?.remoteId ?? null
  const path = detail?.path ?? null
  // detail 比列表里的 track 更新（AI 可能刚补全），展示以 detail 为准。
  const title = detail?.title || track.title
  const artist = detail ? detail.artist : track.artist
  const album = detail ? detail.album : track.album
  const coverUrl = detail ? detail.coverUrl : track.coverUrl
  const manualLyrics = detail?.manualLyrics
  const hasManualOverride = manualLyrics != null
  const savedLyrics = plainLyrics(songMeta)
  const localLyrics = detail?.localLyrics
  const cachedLyrics = localLyrics || savedLyrics || ''
  const words = manualLyrics ?? cachedLyrics
  const kind = detail?.kind ?? track.kind ?? 'unknown'
  const localArt = isLibraryCover(detail?.coverUrl)
  const hasLyrics = !!words.trim()
  const research = visibleResearch(songMeta?.found ? songMeta.research : undefined, manualLyrics, kind)
  const showLyricLinks = research?.sources.some(isLyricSource)
  const hasTab = hasLyrics || kind === 'song' || !!detail?.hasLyricDraft || showLyricLinks
  const canSeeLyrics = hasTab || kind === 'unknown' && section === 'lyrics'
  const preferred = (hasLyrics || detail?.transcribing) && !onReviewPending ? 'lyrics' : 'info'
  const selected = section === 'lyrics' && !canSeeLyrics ? 'info' : section ?? preferred
  const manualTime = !!detail?.soniox?.starts.length && keepTiming
  const timingMatches = !!editDraft && editDraft.lyrics.trim().split('\n').length === detail?.soniox?.starts.length
  const lyricsChanged = editDraft?.lyrics !== editDraft?.initialLyrics
  const approveEdit = !!editDraft?.lyricVersion && !!editDraft.lyrics.trim() && (editLyrics || lyricsChanged)
  const source = detail?.soniox?.corrected ? '已校对' : hasManualOverride ? '手动填写' :
    detail?.soniox?.starts.length ? 'Soniox 转录' : localLyrics ? (detail?.fromWeb ? '来自 Corner Web' : '本地歌词') :
    songMeta?.lyricsBilingual.length ? '双语歌词' : '已保存歌词'
  const unchecked = detail?.soniox?.status === 'unclear'
  const identifying = detail?.identified || track.identified
  const suggested = detail && songMeta?.found && !currentTask && !readingMeta &&
    [songMeta.title && songMeta.title !== title, songMeta.artist && songMeta.artist !== artist,
      songMeta.album && songMeta.album !== album].some(Boolean) ? songMeta : undefined
  const busy = sending || !!detail?.transcribing
  const displayError = transcriptionError || detail?.transcriptionError
  const classification = detail?.kindSource === 'manual' ? '手动标记' :
    detail?.kindNote && kind === 'unknown' ? NOTE_NAMES[detail.kindNote] :
      detail?.sampleCount ? '已分析 ' + detail.sampleCount + ' 段音频' :
        detail?.fromWeb ? '来自 Corner Web' : detail?.size === 0 ? '空文件' : '尚未分析'

  // New arrivals and imports may finish while this page is open. Keep the player and
  // any unsaved form intact, and never infer a new paid request from a poll.
  useEffect(() => {
    if (!detail || hasLyrics || unchecked || (!detail.transcribing && !detail.canTranscribe && !detail.fromWeb)) return
    if (!detail.transcribing && (kind !== 'song' || !!issue)) return
    const refresh = () => { if (!document.hidden) setDetailRequest(value => value + 1) }
    const timer = window.setInterval(refresh, detail.transcribing ? 2600 : 12000)
    document.addEventListener('visibilitychange', refresh)
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', refresh) }
  }, [detail, hasLyrics, unchecked, kind, issue])

  function closeDraft(): void {
    if (editBusy) return
    transcription.current?.abort()
    transcription.current = null
    setDraftLyrics(null)
    setTranscriptionError('')
  }

  async function startTranscription(provider: LyricRequest): Promise<void> {
    if (!detail || !api.trackTranscribe || transcription.current) return
    const controller = new AbortController()
    transcription.current = controller
    if (provider === 'legacy') setDraftLyrics('')
    else setSending(true)
    setTranscriptionError('')
    try {
      const result = await api.trackTranscribe(track.id, provider, controller.signal)
      if (controller.signal.aborted) return
      if (result.status === 'legacy') setDraftLyrics(result.text)
      else {
        setDetail(value => value && { ...value, transcribing: true, transcriptionError: undefined })
        setSection('lyrics')
        setDetailRequest(value => value + 1)
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        setTranscriptionError(error instanceof Error ? error.message : '暂时无法处理歌词。')
      }
    } finally {
      if (transcription.current === controller) { transcription.current = null; setSending(false) }
    }
  }

  async function saveDraft(): Promise<void> {
    if (!detail || editBusy || !draftLyrics?.trim()) return
    setEditBusy(true)
    setTranscriptionError('')
    try {
      const fresh = await api.trackGetDetail(detail.id)
      if (!fresh || fresh.modifiedAt !== detail.modifiedAt || fresh.size !== detail.size ||
          fresh.manualLyrics !== detail.manualLyrics || fresh.localLyrics !== detail.localLyrics) {
        setTranscriptionError('文件或歌词已变动，请先重新打开详情。')
        return
      }
      const updated = await api.trackEdit(track.id, { title: fresh.title, artist: fresh.artist, lyrics: draftLyrics.trim() })
      setDetail(updated)
      setDraftLyrics(null)
      setEditSaved('已采用歌词草稿')
      onLibraryChanged?.(updated)
    } catch (error) {
      setTranscriptionError(error instanceof Error ? error.message : '未能保存歌词。')
    } finally { setEditBusy(false) }
  }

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

  async function confirmExisting(names: boolean): Promise<void> {
    const version = names ? detail?.nameReviewVersion : detail?.lyricReviewVersion
    if (!version || !detail || editBusy) return
    setEditBusy(true)
    setConfirmError('')
    setEditSaved('')
    try {
      const updated = await api.trackEdit(detail.id, {
        title: detail.title, artist: detail.artist,
        ...(names ? { confirmNames: version } : { confirmLyricReview: version })
      })
      if (names ? updated.identificationSource !== 'confirmed' : !updated.soniox?.corrected) {
        throw new Error('确认未生效，请更新 Corner 后重试。')
      }
      setDetail(updated)
      setDetailRequest(key => key + 1)
      setEditSaved(names ? '已确认曲名和歌手' : '歌词已校对，已保留时间轴')
      onLibraryChanged?.(updated)
    } catch (error) {
      setConfirmError(error instanceof Error ? error.message : '请刷新后重新核对。')
    } finally {
      setEditBusy(false)
    }
  }

  function openEditor(lyricsFirst = false, fromLookup = false): void {
    if (!detail || readingMeta || editBusy) return
    const names = fromLookup ? suggested : undefined
    setConfirmError('')
    setEditLyrics(lyricsFirst)
    setKeepTiming(true)
    const lyrics = detail.manualLyrics ?? cachedLyrics
    const selection = detail.kindSource === 'manual' ? detail.kind ?? 'unknown' : 'auto'
    setEditDraft({
      lyricVersion: detail.lyricReviewVersion,
      kind: selection,
      initialKind: selection,
      clearLocalCover: false,
      title: names?.title || detail.title,
      artist: names?.artist || detail.artist || '',
      album: names?.album || detail.album || '',
      coverUrl: localArt ? '' : detail.coverUrl ?? '',
      lyrics,
      initialTitle: detail.title,
      initialArtist: detail.artist ?? '',
      initialAlbum: detail.album ?? '',
      initialCoverUrl: localArt ? '' : detail.coverUrl ?? '',
      initialLyrics: lyrics
    })
    setEditError(null)
    setEditSaved('')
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
    if (editDraft.kind !== editDraft.initialKind) input.kind = editDraft.kind === 'auto' ? null : editDraft.kind
    if (editDraft.clearLocalCover || editDraft.coverUrl !== editDraft.initialCoverUrl) input.coverUrl = editDraft.coverUrl.trim() || null
    if (approveEdit) input.confirmLyricReview = editDraft.lyricVersion
    if (lyricsChanged) {
      input.lyrics = editDraft.lyrics === '' ? null : editDraft.lyrics
      if (manualTime && timingMatches) input.keepLyricTiming = true
    }
    setEditBusy(true)
    setEditError(null)
    try {
      const fresh = await api.trackGetDetail(detail.id)
      if (!fresh || fresh.modifiedAt !== detail.modifiedAt || fresh.size !== detail.size ||
          (approveEdit && fresh.lyricReviewVersion !== editDraft.lyricVersion) ||
          fresh.title !== editDraft.initialTitle || (fresh.artist || '') !== editDraft.initialArtist ||
          (input.album !== undefined && (fresh.album || '') !== editDraft.initialAlbum) ||
          (input.coverUrl !== undefined && fresh.coverUrl !== detail.coverUrl) ||
          (input.kind !== undefined && (fresh.kindSource === 'manual' ? fresh.kind : 'auto') !== editDraft.initialKind) ||
          (input.lyrics !== undefined && (fresh.manualLyrics ?? fresh.localLyrics ?? savedLyrics) !== editDraft.initialLyrics)) {
        setEditError('曲目在编辑期间有更新。请先复制改动，再重新打开编辑。')
        return
      }
      const updated = await api.trackEdit(track.id, input)
      setDetail(updated)
      setDetailRequest(value => value + 1)
      setEditDraft(null)
      setEditSaved(approveEdit ? updated.soniox?.corrected ? '歌词已校对，已保留时间轴' : '歌词已校对，已保存为纯文本' : '曲目信息已更新')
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

  const headline = detail?.fromWeb ? '由 Corner Web 同步' : onReviewPending ? '有候选待确认'
    : identifying ? '已识别' : detail?.identificationSource === 'tags' ? '来自文件标签' : '尚未识别'
  const missing = [!artist && '艺术家', !album && '专辑', !coverUrl && '封面'].filter(Boolean).join('、')
  const allowLegacy = !!api.trackTranscribe && !!detail?.hasLyricDraft && !unavailable
  const canSubmit = !!api.trackTranscribe && !busy && !!detail?.canTranscribe && !hasLyrics && !unchecked
  const hasIntro = !!songMeta?.found && (!!songMeta.intro.trim() || !!research)
  const lyricsState = busy ? '正在转录' : manualLyrics === '' ? '已手动隐藏' : unchecked ? '未听清'
    : !hasLyrics ? showLyricLinks ? '查看歌词出处' : '缺歌词'
    : detail?.soniox?.status === 'review' ? '待校对' : source
  const tabs = [
    ...(canSeeLyrics ? [{ id: 'lyrics', title: '歌词', icon: 'words' } as const] : []),
    { id: 'info', title: '资料与识别', icon: 'disc' },
    { id: 'file', title: '文件', icon: 'file' }
  ] as const
  return (
    <article className="record-page">
      <header className="record-nav">
        <button type="button" className="record-back" onClick={onBack}><MusicGlyph name="back" />返回</button>
        <span className="record-source">{trackSourceLabel(track.sourceId)}</span>
        {navigation && <div className="record-step" role="group" aria-label="在已加载曲目中切换">
          <button type="button" aria-label="查看上一首" title="查看上一首" disabled={!navigation.index}
            onClick={() => navigation.step(-1, section)}><MusicGlyph name="next" /></button>
          <span aria-live="polite" title="当前曲目在已加载列表中的位置">
            {navigation.index + 1} / {navigation.total}
          </span>
          <button type="button" aria-label="查看下一首" title="查看下一首" disabled={navigation.index + 1 >= navigation.total}
            onClick={() => navigation.step(1, section)}><MusicGlyph name="next" /></button>
        </div>}
        <span className="record-nav-state" data-known={!!identifying || !!detail?.fromWeb}>
          {detail && (identifying || detail.fromWeb) && <MusicGlyph name="check" size={14} />}
          {detail ? headline : detailFailed ? '读取失败' : '读取中…'}
        </span>
      </header>
      <div className="record-layout">
        <div className="record-overview">
          <div className="record-sleeve">
            <CoverImage className="record-art" src={coverUrl} fallbackClassName={coverFallbackClassName}
              alt={title + ' 专辑封面'} loading="eager" />
          </div>
          <div className="record-title">
            <div className="record-kicker">
              <span className="record-kind" data-kind={kind}>{KIND_NAMES[kind]}</span>
              {duration != null && <span>{formatDuration(duration)}</span>}
              {path && extensionOf(path) && <span className="record-format">{extensionOf(path)}</span>}
            </div>
            <h1 title={title} aria-live="polite">{title}</h1>
            <p className="record-artist" title={artist || undefined}>{artist || '未知艺术家'}</p>
            {album && <p className="record-album" title={album}>{album}</p>}
          </div>
          <div className="record-actions">
            {(unavailable || issue === 'duplicate') && detail?.alternateTrackId && onOpenAlternate
              ? <button type="button" className="primary-button" onClick={() => {
                  void onOpenAlternate(detail.alternateTrackId!).catch(() => setAlternateError('同名曲目已不可用，请刷新音乐库。'))
                }}>{issue === 'duplicate' ? '查看主记录' : '查看同名曲目'}</button>
              : <button type="button" className="primary-button" disabled={unavailable} onClick={onPlay}>
                  <MusicGlyph name={playing ? 'pause' : 'play'} size={15} />{playing ? '暂停' : '播放'}</button>}
            <button type="button" className="quiet-button" onClick={() => openEditor()} disabled={!detail || readingMeta}>
              <MusicGlyph name="edit" size={15} />编辑</button>
            {api.trackDownload && <button type="button" className="quiet-button" aria-label="下载音频"
              title="下载音频" onClick={() => void downloadToLocal()} disabled={downloadBusy}>
              {downloadBusy ? <span className="notice-spinner" /> : <MusicGlyph name="download" />}</button>}
          </div>
        </div>
        <div className="record-body">
          <div className="record-tabs" role="group" aria-label="曲目详情分类">
            {tabs.map(tab => <button type="button" key={tab.id} aria-pressed={selected === tab.id}
              onClick={() => setSection(tab.id)}>
              <MusicGlyph name={tab.icon} size={16} />{tab.title}
              {tab.id === 'info' && onReviewPending && <i className="record-dot" title="待确认" />}
              {tab.id === 'lyrics' && busy && <span className="notice-spinner" />}
            </button>)}
          </div>
          {detail && issue && !unavailable && issue !== 'duplicate' && (
            <aside className="audio-check-note" role="note">
              <strong>{issueLabel[issue]} · {formatDuration(detail.durationSec)}
                {detail.longerDurationSec && issue !== 'damaged' ? ' / 较长录音 ' + formatDuration(detail.longerDurationSec)
                  : detail.headerDurationSec ? ' / 文件标注 ' + formatDuration(detail.headerDurationSec) : ''}
              </strong>
              <span>{issue === 'damaged' && detail.firstErrorSec != null
                ? `约 ${formatDuration(detail.firstErrorSec)} 首次出现解码错误。${detail.audioReason === 'embeddedTag'
                  ? issueExplanation.embeddedTag : '播放可能会跳音或中断。'}`
                : (detail.audioReason && issueExplanation[detail.audioReason]) || '实际音频可能短于原曲。'}</span>
              {issue === 'damaged' && detail.firstErrorSec != null && onPlayAt && (
                <button type="button" className="quiet-button" onClick={() => onPlayAt(Math.max(0, detail.firstErrorSec! - 5))}>
                  从 {formatDuration(Math.max(0, detail.firstErrorSec - 5))} 试听
                </button>
              )}
              {detail.alternateTrackId && onOpenAlternate && <button type="button" className="quiet-button"
                onClick={() => { void onOpenAlternate(detail.alternateTrackId!).catch(() => setAlternateError('另一份录音已不可用。')) }}>
                {issue === 'damaged' ? '查看同曲正常副本' : '查看较长录音'}
              </button>}
              {alternateError && <span role="alert">{alternateError}</span>}
            </aside>
          )}
          {issue === 'duplicate' && <p className="ai-field-note">这是同一文件的另一条路径。正常浏览音乐库时只显示一次。</p>}
          {unavailable && <p className="ai-field-note">{issue === 'missing'
            ? '上次扫描没有找到这个文件。' : issue === 'unplayable' ? '未能解码出可播放的音频。' : '文件大小为零，无法播放。'}
            {alternateError || (detail?.alternateTrackId ? '库中另有一个同名文件，可打开核对。' : '')}</p>}
          {downloadStatus && (
            <ActionNotice title={downloadStatus.ok ? '下载完成' : '无法下载音频'} message={downloadStatus.message}
              tone={downloadStatus.ok ? 'success' : 'error'} onDismiss={() => setDownloadStatus(null)} />
          )}
          {editSaved && (
            <ActionNotice title={editSaved} tone="success" onDismiss={() => setEditSaved('')} />
          )}
          {confirmError && <ActionNotice title="暂时无法确认" message={confirmError}
            action={{ label: '刷新资料', run: () => { setConfirmError(''); setDetailRequest(key => key + 1) } }} />}
          {detailFailed && <ActionNotice title="无法读取曲目资料" action={{ label: '重试', run: () => { setDetailFailed(false); setDetailRequest(key => key + 1) } }} />}
          {selected === 'file' && detail && <section className="record-file" aria-label="文件资料">
            <dl className="detail-meta">
            <div className="detail-meta-row">
              <dt>完整曲名</dt>
              <dd>{title}</dd>
            </div>
            <div className="detail-meta-row">
              <dt>时长</dt>
              <dd>{formatDuration(duration)}</dd>
            </div>
            <div className="detail-meta-row">
              <dt>来源</dt>
              <dd>{trackSourceLabel(track.sourceId)}</dd>
            </div>
            {remoteId && <div className="detail-meta-row">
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
              <dd>{modifiedAt ? new Date(modifiedAt).toLocaleString('zh-CN', { dateStyle: 'medium', timeStyle: 'short', hour12: false }) : '未知'}</dd>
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
            </dl>
            {onDelete && <button type="button" className="quiet-button danger" onClick={onDelete}>
              {track.sourceId !== 'local' ? '删除网盘文件…' : issue === 'duplicate' || issue === 'missing' ? '仅移除记录' : '删除本地曲目'}
            </button>}
          </section>}

          {selected === 'info' && <section className="record-info" aria-label="曲目资料">
            {!detail && !detailFailed && <p role="status" className="music-note">正在读取资料…</p>}
            <MusicBrainzIdentify detail={detail} applySingle api={api} onReviewPending={onReviewPending} onApplied={updated => {
              setDetail(updated)
              setDetailRequest(key => key + 1)
              onLibraryChanged?.(updated)
            }} />
            {detail?.nameReviewVersion && <div className="record-review">
              <p>曲名和歌手都正确？确认后将标为已识别。</p>
              <button type="button" className="quiet-button" disabled={editBusy}
                onClick={() => void confirmExisting(true)}>确认现有资料</button>
            </div>}
            {detail && <div className="record-operation">
              <span className="record-operation-sign"><MusicGlyph name="search" /></span>
              <div>
                <h3>{currentTask ? '正在联网查找资料' : hasIntro ? '曲目介绍' : '联网补充资料'}</h3>
                <p>{currentTask ? '可以离开此页，完成后自动保存。'
                  : hasIntro ? '更新于 ' + new Date(songMeta!.updatedAt).toLocaleDateString('zh-CN')
                  : missing ? '查找' + missing + '和曲目介绍'
                  : kind === 'instrumental' || manualLyrics === '' ? '查找创作背景与发行信息' : '查找发行信息、创作背景和歌词出处'}</p>
              </div>
              {currentTask
                ? <button type="button" className="quiet-button" onClick={() => onOpenTasks()}>查看任务</button>
                : <button type="button" className="quiet-button" disabled={startingLookup}
                   onClick={() => void startLookup()}>{startingLookup ? '启动中…' : hasIntro ? '更新资料' : '查找资料'}</button>}
            </div>}
            {suggested && <div className="record-review">
              <p><b>检索结果与曲库不同</b><br />{[suggested.title, suggested.artist, suggested.album].filter(Boolean).join(' · ')}</p>
              <button type="button" className="quiet-button" disabled={editBusy}
                onClick={() => openEditor(false, true)}>核对并采用</button>
            </div>}
            {lookupError && <ActionNotice title="未能启动检索" message="检查曲目是否仍在库中，或稍后重试。"
              onDismiss={() => setLookupError(false)} />}
            {!currentTask && lastTask && ['failed', 'not_found', 'interrupted'].includes(lastTask.status) &&
              lastTask.id !== dismissedTask && <ActionNotice title={lastTask.status === 'not_found' ? '上次未找到曲目资料' : '上次检索未完成'}
                message={lastTask.status !== 'not_found' ? lastTask.message ?? undefined : undefined}
                action={{ label: '查看历史', run: () => onOpenTasks(true) }} onDismiss={() => setDismissedTask(lastTask.id)} />}
            {metaFailed && <ActionNotice title="无法读取已保存的资料" action={{ label: '重试', run: () => setMetaRequest(value => value + 1) }} />}
            {hasIntro && <ResearchDetails meta={songMeta!} />}
            {research && <ResearchLinks research={research} />}
            {detail && <dl className="record-facts">
              <div><dt>音乐类型</dt><dd>{KIND_NAMES[kind]}<small>{classification}</small></dd></div>
              {detail.identifiedAt && <div><dt>识别时间</dt><dd>{new Date(detail.identifiedAt).toLocaleString('zh-CN', { dateStyle: 'medium', timeStyle: 'short', hour12: false })}</dd></div>}
              {detail.fromWeb && <div><dt>资料同步</dt><dd>{detail.viaTailscale ? 'Tailscale' : 'Corner Web'} <small>{detail.viaTailscale ? '按网盘文件版本匹配' : '按录音匹配'}</small></dd></div>}
              {canSeeLyrics && <div><dt>歌词</dt><dd>
                <button type="button" className="music-link" onClick={() => setSection('lyrics')}>
                  {lyricsState}<MusicGlyph name="next" size={14} /></button>
              </dd></div>}
            </dl>}
            {(lastTask || songMeta?.found) && <button type="button" className="music-link" onClick={() => onOpenTasks(true)}>
              <MusicGlyph name="history" />查看检索历史</button>}
          </section>}

          {selected === 'lyrics' && showLyricLinks && <ResearchLinks research={research} lyricsOnly />}
          {selected === 'lyrics' && canSeeLyrics && (hasLyrics
            ? <LyricSheet title={title} artist={artist} text={words} source={source} timing={detail?.soniox}
                translation={!hasManualOverride && words === savedLyrics ? songMeta?.lyricsBilingual : undefined}
                positionSec={positionSec} playing={playing} onPlayAt={unavailable ? undefined : onPlayAt}
                onEdit={() => openEditor(true)}
                confirming={editBusy}
                onConfirm={detail?.lyricReviewVersion ? () => void confirmExisting(false) : undefined}
                onLegacy={allowLegacy ? () => void startTranscription('legacy') : undefined} />
            : <section className="record-empty-lyrics" aria-label="歌词">
                <div className="record-empty-icon">{busy ? <span className="notice-spinner" /> : <MusicGlyph name="words" size={24} />}</div>
                <h3 role="status">{busy ? 'Soniox 正在后台转录' : unchecked ? '没有听清足够的歌词'
                  : readingMeta ? '正在读取歌词…' : hasManualOverride ? '已隐藏原歌词' : showLyricLinks ? '曲库中还没有歌词' : '还没有歌词'}</h3>
                {!readingMeta && <p className="music-note">{busy ? '完成后会自动保存，你可以离开这一页。'
                  : unchecked ? '保留为空，避免重复计费。可以手动补充歌词。'
                  : issue ? '问题音频已跳过自动转录。' : canSubmit ? '将向 Soniox 上传去掉文件信息的音频，按时长计费。'
                  : kind === 'unknown' ? '确认是歌曲后才能转录。' : detail?.fromWeb ? '歌词会随曲目资料自动更新。'
                  : '可以在编辑器里添加歌词。'}</p>}
                {displayError && draftLyrics === null && <ActionNotice title="未能完成转录" message={displayError} />}
                <div className="record-actions">
                  {canSubmit && <button type="button" className="primary-button" onClick={() => void startTranscription('soniox')}>
                    <MusicGlyph name="audio" />{displayError ? '继续转录' : 'Soniox 转录'}</button>}
                  {!busy && <button type="button" className="quiet-button" disabled={!detail || readingMeta}
                    onClick={() => openEditor(true)}>手动添加</button>}
                  {allowLegacy && <button className="music-link" type="button" onClick={() => void startTranscription('legacy')}>查看旧草稿</button>}
                </div>
              </section>)}
        </div>
      </div>
      {draftLyrics !== null && <AppDialog title="旧歌词草稿" onClose={closeDraft} footer={
        <>
          <button className="quiet-button" disabled={editBusy} onClick={closeDraft}>关闭</button>
          <button className="primary-button" disabled={!draftLyrics.trim() || editBusy} onClick={() => void saveDraft()}>
            {editBusy ? '保存中…' : hasLyrics ? '改用此稿' : '保存歌词'}
          </button>
        </>
      }>
        {transcriptionError && <ActionNotice title="无法打开或保存草稿" message={transcriptionError} />}
        {draftLyrics || !transcription.current ? <>
          <p className="music-note">这是之前的本地转录。采用后将优先显示这份纯文本，原始转录仍会保留。</p>
          <textarea className="track-edit-lyrics web-lyrics-preview" aria-label="旧歌词草稿" rows={13}
            value={draftLyrics} disabled={editBusy} maxLength={16000} onChange={event => setDraftLyrics(event.target.value)} />
        </> : !transcriptionError ? <p role="status">正在读取旧草稿…</p> : null}
      </AppDialog>}
      {editDraft && (
        <AppDialog title="编辑曲目" onClose={() => { if (!editBusy) setEditDraft(null) }} footer={
          <>
            <button type="button" className="quiet-button" disabled={editBusy} onClick={() => setEditDraft(null)}>取消</button>
            <button type="submit" form="track-edit-form" className="primary-button"
              disabled={editBusy || !editDraft.title.trim()}>{editBusy ? '保存中…' :
                approveEdit ? lyricsChanged ? '保存并确认' : '确认无误' : '保存'}</button>
          </>
        }>
          <div className="music-segments editor-choice" role="group" aria-label="编辑内容">
            <button type="button" aria-pressed={!editLyrics} onClick={() => setEditLyrics(false)}>基本资料</button>
            <button type="button" aria-pressed={editLyrics} onClick={() => setEditLyrics(true)}>歌词</button>
          </div>
          <form id="track-edit-form" className="track-edit-form"
            onSubmit={event => { event.preventDefault(); void saveEdit() }}>
            {!editLyrics ? <>
            <label htmlFor="track-edit-title">曲名</label>
            <input id="track-edit-title" className="app-text-input" value={editDraft.title} autoFocus maxLength={500}
              disabled={editBusy} onChange={event => updateEdit('title', event.target.value)} />
            <label htmlFor="track-edit-artist">艺术家</label>
            <input id="track-edit-artist" className="app-text-input" value={editDraft.artist} placeholder="未知艺术家" maxLength={500}
              disabled={editBusy} onChange={event => updateEdit('artist', event.target.value)} />
            <label htmlFor="track-edit-album">专辑</label>
            <input id="track-edit-album" className="app-text-input" value={editDraft.album} placeholder="未知专辑" maxLength={500}
              disabled={editBusy} onChange={event => updateEdit('album', event.target.value)} />
            <label htmlFor="track-edit-kind">音乐类型</label>
            <select id="track-edit-kind" className="app-text-input" value={editDraft.kind} disabled={editBusy}
              onChange={event => setEditDraft({ ...editDraft, kind: event.target.value as EditDraft['kind'] })}>
              <option value="auto">跟随自动判断（{KIND_NAMES[detail?.detectedKind ?? 'unknown']}）</option>
              <option value="song">歌曲</option>
              <option value="instrumental">纯音乐</option>
              <option value="unknown">待判断</option>
            </select>
            <label htmlFor="track-edit-cover">封面 URL</label>
            <input id="track-edit-cover" className="app-text-input" type="url" value={editDraft.coverUrl} maxLength={2000}
              placeholder={localArt ? '已使用本地封面' : 'https://…'} disabled={editBusy || editDraft.clearLocalCover}
              onChange={event => updateEdit('coverUrl', event.target.value)} />
            {localArt && !editDraft.coverUrl && <label className="web-clear-cover">
              <input type="checkbox" disabled={editBusy} checked={editDraft.clearLocalCover}
                onChange={event => setEditDraft({ ...editDraft, clearLocalCover: event.target.checked })} /> 隐藏本地封面
            </label>}
            <p>支持 Apple Music、网易云音乐、Deezer、Cover Art Archive、Internet Archive 和 Wikimedia Commons 的 HTTPS 图片链接。</p>
            </> : <>
            <label htmlFor="track-edit-lyrics">{detail?.soniox?.starts.length ? '校对歌词' : '编辑歌词'}</label>
            <textarea id="track-edit-lyrics" className="track-edit-lyrics" value={editDraft.lyrics} rows={13} maxLength={16000} autoFocus
              placeholder="输入纯文本歌词" disabled={editBusy} onChange={event => updateEdit('lyrics', event.target.value)} />
            {!!detail?.soniox?.starts.length && <label className="music-switch-line">
              <input type="checkbox" checked={(!lyricsChanged || keepTiming) && timingMatches} disabled={!lyricsChanged || !timingMatches || editBusy}
                onChange={event => setKeepTiming(event.target.checked)} />
              {timingMatches ? '保留逐行时间轴' : '行数有变化，保存后按纯文本显示'}
            </label>}
            <p>清空后会隐藏原有歌词。{editDraft.lyrics.length > 16000 ? '这份歌词较长，单次编辑上限为 16,000 字。' : ''}</p>
            </>}
            <p className="music-note">仅更新音乐库，不改动音频文件。</p>
            {editError && <ActionNotice title="未能保存曲目信息" message={editError} onDismiss={() => setEditError(null)} />}
          </form>
        </AppDialog>
      )}
    </article>
  )
}
