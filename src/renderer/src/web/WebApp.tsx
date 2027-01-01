import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { LocalLibraryScanSummary, RepeatMode, Track, TrackKindFilter } from '@shared/ipc'
import ActionNotice, { problemHint } from '../ActionNotice'
import AiSearchCenter from '../AiSearchCenter'
import AiTrackPicker from '../AiTrackPicker'
import AppDialog from '../AppDialog'
import { LibraryStatus, filterName, filteredQuery, indexOnly, isReviewList, issueFilter, issueLabel, recognition, unavailable, type LibraryFilter } from '../LibraryStatus'
import CoverImage from '../CoverImage'
import PlayerBar, { type PlayerBarHandle, type PlayerIcon } from '../PlayerBar'
import TrackDetail from '../TrackDetail'
import MusicGlyph from '../MusicGlyph'
import useTrackNavigation from '../useTrackNavigation'
import useSongInfoTasks from '../useSongInfoTasks'
import { createCornerWebApi, type WebPlaylistSummary } from './api'
import MusicOverview, { MusicViews } from '../MusicOverview'
import { useLibraryEnrichment } from './LibraryEnrichment'
import AutoIdentificationReview, { UnmatchedTracks } from './AutoIdentificationReview'
import useAutoIdentification from './useAutoIdentification'
import WebSettings from './WebSettings'
import LocalDeleteDialog from './LocalDeleteDialog'

const PAGE_SIZE = 50
const KIND_OPTIONS = [['all', '全部'], ['song', '歌曲'], ['instrumental', '纯音乐'], ['unknown', '待判断']] as const

function initialKind(): TrackKindFilter {
  const kind = new URLSearchParams(window.location.search).get('kind')
  return KIND_OPTIONS.find(([value]) => value === kind)?.[0] ?? 'all'
}
const FAVORITES_ID = '__favorites__'

type Tab = 'library' | 'queue' | 'playlists' | 'ai' | 'settings'
type Connection = 'connecting' | 'online' | 'offline'
type Selection = { id: string; name: string }
type Notice = { title: string; message?: string; tone: 'success' | 'error' }

function formatDuration(seconds: number | null): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return '—'
  return `${Math.floor(seconds / 60)}:${Math.floor(seconds % 60).toString().padStart(2, '0')}`
}


function readableRequestError(error: unknown): string {
  const hint = problemHint(error)
  const text = error instanceof Error ? error.message.trim() : ''
  if (!text) return hint
  if (/failed to fetch|load failed/i.test(text)) return '请检查网络和服务连接后重试。'
  if (hint !== '请稍后重试。') return hint
  try {
    const body = JSON.parse(text) as { error?: unknown; message?: unknown }
    const serverMessage = typeof body.error === 'string' ? body.error : body.message
    if (typeof serverMessage === 'string' && serverMessage.trim()) return serverMessage.trim()
  } catch {
    // A plain-text server error can be shown directly below.
  }
  return text.length <= 300 && !text.includes('<') ? text : hint
}

function orderedIndexes(length: number, currentIndex: number, shuffled: boolean): number[] {
  const indexes = Array.from({ length }, (_, index) => index)
  if (!shuffled || length < 2) return indexes
  const rest = indexes.filter(index => index !== currentIndex)
  for (let index = rest.length - 1; index > 0; index -= 1) {
    const other = Math.floor(Math.random() * (index + 1))
    ;[rest[index], rest[other]] = [rest[other], rest[index]]
  }
  return currentIndex >= 0 ? [currentIndex, ...rest] : rest
}

// Keep the same sleeve when a track moves between the library and queue.
function sleeveClass(id: string): string {
  let hash = 0
  for (const char of id) hash = Math.imul(31, hash) + char.charCodeAt(0)
  return `web-sleeve sleeve-${(hash >>> 0) % 6}`
}

function TrackList({ tracks, currentTrack, isPlaying, noMatchIds, onPlay, onDetail, queueRows, review }: {
  review?: {
    selected: ReadonlyMap<string, string> | null
    toggle(track: Track): void
    remove(track: Track): void
  }
  tracks: Track[]
  currentTrack?: Track
  queueRows?: { indexes: number[]; currentIndex: number }
  isPlaying: boolean
  noMatchIds: ReadonlySet<string>
  onPlay(index: number): void
  onDetail(track: Track): void
}) {
  return (
    <ol className="web-track-list" data-testid="track-list">
      {tracks.map((track, index) => {
        const queueIndex = queueRows?.indexes[index]
        const active = queueRows ? queueIndex === queueRows.currentIndex : currentTrack?.id === track.id
        return (
          <li key={`${track.id}-${queueIndex ?? index}`} className={active ? 'is-current' : ''} aria-current={active || undefined}
            data-manage={review ? review.selected ? 'select' : 'delete' : undefined}>
            {review?.selected && <label className="web-choose-track">
              <input type="checkbox" aria-label={`选择 ${track.title}`}
                checked={!!track.localDeleteVersion && review.selected.get(track.id) === track.localDeleteVersion}
                onChange={() => review.toggle(track)} />
            </label>}
            <button type="button" className="web-track-play" onClick={() => onPlay(index)}
              disabled={unavailable(track)}
              aria-label={`播放 ${track.title}${track.kind === 'instrumental' ? '，纯音乐' : ''}${track.artist ? '，' + track.artist : ''}`}
              aria-describedby={!track.identified && noMatchIds.has(track.id) ? `no-match-${track.id}-${index}` : undefined}>
              <span className="web-track-symbol" aria-hidden="true">{index + 1}</span>
              <span className="web-artwork">
                <CoverImage src={track.coverUrl} className="web-cover" fallbackClassName={sleeveClass(track.id)} loading="lazy" />
                {active && isPlaying && <WebIcon name="play" />}
              </span>
              <span className="web-track-copy">
                <strong title={track.title}>{track.title}</strong>
                {(track.artist || track.album) && <span title={[track.artist, track.album].filter(Boolean).join(' · ')}>
                  {track.artist}{track.album && <span className="web-album-inline">{track.artist && ' · '}{track.album}</span>}
                </span>}
              </span>
              <span className="web-track-album" title={track.album ?? undefined}>{track.album}</span>
              <span className="web-track-mark">
                {track.audioIssue && <span className="web-audio-issue" data-issue={track.audioIssue}
                  title="查看详情了解检查依据">{issueLabel[track.audioIssue]}</span>}
                {track.kind === 'instrumental' && <span className="web-instrumental">纯音乐</span>}
                {!track.identified && noMatchIds.has(track.id) &&
                  <span className="track-flag web-track-no-match" id={`no-match-${track.id}-${index}`} title="自动识别未找到匹配">未匹配</span>}
                {track.identified && <span className="web-sr-only">已识别</span>}
              </span>
              <time>{formatDuration(track.durationSec)}</time>
            </button>
            <button type="button" className="web-track-detail" data-info-track={track.id} onClick={() => onDetail(track)}
              aria-label={`查看 ${track.title} 详情`} title="查看详情"><WebIcon name="info" /></button>
            {review && !review.selected && <button className="web-row-delete" type="button"
              onClick={() => review.remove(track)} aria-label={indexOnly(track) ? `移除 ${track.title} 的记录` : `删除 ${track.title}`}
              title={indexOnly(track) ? '仅移除记录' : '删除本地曲目'}>
              <MusicGlyph name="trash" size={17} /><span>{indexOnly(track) ? '移除' : '删除'}</span>
            </button>}
          </li>
        )
      })}
    </ol>
  )
}

const NAV_ITEMS = [
  { tab: 'library', label: '音乐库', icon: 'music-note' },
  { tab: 'queue', label: '播放列表', icon: 'list-video' },
  { tab: 'playlists', label: '歌单', icon: 'list-music' },
  { tab: 'ai', label: '资料', icon: 'disc' },
  { tab: 'settings', label: '设置', icon: 'settings' }
] as const satisfies readonly { tab: Tab; label: string; icon: string }[]

function WebIcon({ name, className = '' }: {
  name: typeof NAV_ITEMS[number]['icon'] | 'search' | 'refresh-cw' | 'info' | PlayerIcon
  className?: string
}) {
  return <span className={`web-icon web-icon-${name} ${className}`} aria-hidden="true" />
}

export default function WebApp() {
  const [connection, setConnection] = useState<Connection>('connecting')
  const api = useMemo(() => createCornerWebApi(reachable => {
    setConnection(reachable ? 'online' : 'offline')
  }), [])
  const playerRef = useRef<PlayerBarHandle>(null)
  const mainRef = useRef<HTMLElement>(null)

  const [activeTab, setActiveTab] = useState<Tab>('library')
  const [detailTrack, setDetailTrack] = useState<Track | null>(null)
  const [linkedTrack, setLinkedTrack] = useState(() => {
    const id = new URLSearchParams(window.location.search).get('track')
    return id && /^[a-f0-9-]{36}$/.test(id) ? id : null
  })
  const [deleting, setDeleting] = useState<Track[] | null>(null)
  const [selectedForDeletion, setSelectedForDeletion] = useState<Map<string, string> | null>(null)
  const [query, setQuery] = useState('')
  const [identifiedFilter, setIdentifiedFilter] = useState<LibraryFilter>(() =>
    issueFilter(new URLSearchParams(window.location.search).get('issue')) ?? 'all')
  const [kindFilter, setKindFilter] = useState<TrackKindFilter>(initialKind)
  const [loadedQuery, setLoadedQuery] = useState('')
  const [libraryTracks, setLibraryTracks] = useState<Track[]>([])
  const [libraryTotal, setLibraryTotal] = useState(0)
  const [libraryLoading, setLibraryLoading] = useState(true)
  const [libraryLoadingMore, setLibraryLoadingMore] = useState(false)
  const [libraryError, setLibraryError] = useState(false)
  const [libraryReload, setLibraryReload] = useState(0)
  const loadedRange = useRef({ filter: '', length: 0 })
  const libraryGenerationRef = useRef(0)

  const [playlists, setPlaylists] = useState<WebPlaylistSummary[]>([])
  const [playlistDraft, setPlaylistDraft] = useState<{
    id: string | null
    name: string
    coverUrl: string
    description: string
    busy: boolean
    error?: string
  } | null>(null)
  const [favoriteIds, setFavoriteIds] = useState<ReadonlySet<string>>(new Set())
  const [metadataLoading, setMetadataLoading] = useState(true)
  const [metadataError, setMetadataError] = useState(false)
  const metadataLoadedRef = useRef(false)
  const metadataInFlightRef = useRef(false)
  const [selection, setSelection] = useState<Selection | null>(null)
  const [selectionTracks, setSelectionTracks] = useState<Track[]>([])
  const [selectionLoadedId, setSelectionLoadedId] = useState<string | null>(null)
  const [selectionVisibleCount, setSelectionVisibleCount] = useState(PAGE_SIZE)
  const [selectionLoading, setSelectionLoading] = useState(false)
  const [selectionError, setSelectionError] = useState(false)
  const [selectionReload, setSelectionReload] = useState(0)

  const [queue, setQueue] = useState<Track[]>([])
  const [currentIndex, setCurrentIndex] = useState(-1)
  const [playbackRequest, setPlaybackRequest] = useState(0)
  const [isPlaying, setIsPlaying] = useState(false)
  const [detailPosition, setDetailPosition] = useState(0)
  const lastPosition = useRef({ id: '', seconds: 0 })
  const [shuffle, setShuffle] = useState(false)
  const [repeatMode, setRepeatMode] = useState<RepeatMode>('off')
  const [playOrder, setPlayOrder] = useState<number[]>([])
  const [queueVisibleCount, setQueueVisibleCount] = useState(PAGE_SIZE)
  const queueOrder = useMemo(() => shuffle ? playOrder : orderedIndexes(queue.length, -1, false),
    [shuffle, playOrder, queue.length])
  const queueRef = useRef<Track[]>([])
  const currentIndexRef = useRef(-1)
  const playOrderRef = useRef<number[]>([])
  const [showTrackPicker, setShowTrackPicker] = useState(false)
  const [overview, setOverview] = useState(true)
  const [aiInitialTab, setAiInitialTab] = useState<'running' | 'history'>('running')
  const [aiViewKey, setAiViewKey] = useState(0)
  const [notice, setNotice] = useState<Notice | null>(null)
  const [mutationBusy, setMutationBusy] = useState(false)
  useEffect(() => { setSelectedForDeletion(null) }, [query, kindFilter, identifiedFilter, activeTab])
  const [showRandomPicker, setShowRandomPicker] = useState(false)
  const [autoIdentificationDialog, setAutoIdentificationDialog] = useState<'pending' | 'detail' | 'no-match' | null>(null)
  const [randomCount, setRandomCount] = useState('20')
  const [randomError, setRandomError] = useState<string | null>(null)
  const [randomFailed, setRandomFailed] = useState(false)
  const [randomFetching, setRandomFetching] = useState(false)
  const [randomResult, setRandomResult] = useState<{ count: number; tracks: Track[] } | null>(null)
  const [randomReload, setRandomReload] = useState(0)
  const [rescanning, setRescanning] = useState(false)
  const [scanResult, setScanResult] = useState<LocalLibraryScanSummary | null>(null)
  const [scanResultLimit, setScanResultLimit] = useState(PAGE_SIZE)

  const { tasks: aiTasks, loading: aiLoading, loadError: aiLoadError, refresh: refreshAiTasks } = useSongInfoTasks(api)
  const completedAiIdsRef = useRef<Set<string> | null>(null)
  useEffect(() => {
    if (aiLoading || aiLoadError) return
    const completed = aiTasks.filter(task => task.status === 'succeeded' && task.trackId)
    const previous = completedAiIdsRef.current
    completedAiIdsRef.current = new Set(completed.map(task => task.id))
    if (!previous) return
    const changedIds = new Set(completed.filter(task => !previous.has(task.id)).map(task => task.trackId!))
    if (!changedIds.size) return
    setLibraryReload(value => value + 1)
    setSelectionReload(value => value + 1)
    void Promise.all([...changedIds].map(id => api.trackGetDetail(id).catch(() => null))).then(updates => {
      for (const updated of updates) {
        if (!updated) continue
        mergeUpdatedTrack(updated)
      }
    })
  }, [aiTasks, aiLoading, aiLoadError, api])
  const runningAiIds = useMemo(
    () => new Set(aiTasks.filter(task => task.status === 'running' && task.trackId).map(task => task.trackId!)),
    [aiTasks]
  )
  const currentTrack = currentIndex >= 0 ? queue[currentIndex] : undefined
  const actualPlaybackRef = useRef<{ trackId: string | null; isPlaying: boolean }>({ trackId: null, isPlaying: false })
  actualPlaybackRef.current = { trackId: currentTrack?.id ?? null, isPlaying }
  queueRef.current = queue
  currentIndexRef.current = currentIndex
  playOrderRef.current = playOrder
  const parsedRandomCount = Number(randomCount)
  const randomCountValid = Number.isInteger(parsedRandomCount) && parsedRandomCount >= 1 && parsedRandomCount <= 500
  const randomReady = randomCountValid && randomResult !== null && randomResult.count === parsedRandomCount
    && randomResult.tracks.length > 0

  // A diagnostic report can link to a single track. Opening it never starts playback.
  useEffect(() => {
    if (!linkedTrack) return
    if (detailTrack || activeTab !== 'library') { setLinkedTrack(null); return }
    let active = true
    void api.trackGetDetail(linkedTrack).then(track => {
      if (!active) return
      if (!track) throw new Error('曲目不在音乐库中')
      setDetailTrack(track)
    }).catch(error => {
      if (active) setNotice({ title: '未能打开曲目详情', message: readableRequestError(error), tone: 'error' })
    }).finally(() => { if (active) setLinkedTrack(null) })
    return () => { active = false }
  }, [api, activeTab, linkedTrack, detailTrack])

  useEffect(() => {
    const url = new URL(window.location.href)
    if (kindFilter === 'all') url.searchParams.delete('kind')
    else url.searchParams.set('kind', kindFilter)
    const issue = issueFilter(identifiedFilter)
    if (issue) url.searchParams.set('issue', issue)
    else url.searchParams.delete('issue')
    const id = detailTrack?.id ?? linkedTrack
    if (id) url.searchParams.set('track', id)
    else url.searchParams.delete('track')
    if (url.href !== window.location.href) window.history.replaceState(window.history.state, '', url)
  }, [kindFilter, identifiedFilter, detailTrack?.id, linkedTrack])

  useEffect(() => {
    const search = query.trim()
    const generation = ++libraryGenerationRef.current
    let active = true
    setLibraryLoading(true)
    setLibraryError(false)
    const timer = window.setTimeout(() => {
      // An edit or a completed background job can refresh the list while the
      // detail view is open. Keep every loaded page for the same filter.
      const filter = JSON.stringify([search, identifiedFilter, kindFilter])
      const length = Math.max(PAGE_SIZE, loadedRange.current.filter === filter ? loadedRange.current.length : 0)
      const refreshPages = async (): Promise<void> => {
        let total = 0
        const rows: Track[] = []
        do {
          const page = await api.listTracksPage('all', rows.length, Math.min(100, length - rows.length),
            filteredQuery(identifiedFilter, search), recognition(identifiedFilter), kindFilter)
          if (!active || generation !== libraryGenerationRef.current) return
          total = page.total
          rows.push(...page.tracks)
          if (!page.tracks.length) break
        } while (rows.length < Math.min(total, length))
        loadedRange.current = { filter, length: rows.length }
        setLibraryTracks(rows)
        setLibraryTotal(total)
        setLoadedQuery(search)
      }
      void refreshPages().catch(() => {
        if (active) setLibraryError(true)
      }).finally(() => {
        if (active) setLibraryLoading(false)
      })
    }, 220)
    return () => { active = false; window.clearTimeout(timer) }
  }, [api, query, libraryReload, identifiedFilter, kindFilter])

  const refreshMetadata = useCallback(async () => {
    if (metadataInFlightRef.current) return
    metadataInFlightRef.current = true
    if (!metadataLoadedRef.current) setMetadataLoading(true)
    try {
      const [nextPlaylists, favorites] = await Promise.all([api.playlistList(), api.favoritesList()])
      setPlaylists(nextPlaylists)
      setFavoriteIds(new Set(favorites.map(track => track.id)))
      setMetadataError(false)
      metadataLoadedRef.current = true
    } catch {
      setMetadataError(true)
    } finally {
      metadataInFlightRef.current = false
      setMetadataLoading(false)
    }
  }, [api])

  useEffect(() => {
    void refreshMetadata()
    const update = () => {
      if (document.visibilityState === 'visible') void refreshMetadata()
    }
    const timer = window.setInterval(update, 15000)
    window.addEventListener('focus', update)
    document.addEventListener('visibilitychange', update)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', update)
      document.removeEventListener('visibilitychange', update)
    }
  }, [refreshMetadata])

  useEffect(() => {
    if (!selection) {
      setSelectionTracks([])
      setSelectionLoadedId(null)
      return
    }
    let active = true
    setSelectionLoading(true)
    setSelectionError(false)
    const request = selection.id === FAVORITES_ID
      ? api.favoritesList()
      : api.playlistListTracks(selection.id)
    void request.then(tracks => {
      if (active) {
        setSelectionTracks(tracks)
        setSelectionLoadedId(selection.id)
      }
    }).catch(() => {
      if (active) setSelectionError(true)
    }).finally(() => {
      if (active) setSelectionLoading(false)
    })
    return () => { active = false }
  }, [api, selection, selectionReload])

  useEffect(() => {
    setSelectionVisibleCount(PAGE_SIZE)
    if (!selection) return
    const update = () => {
      if (document.visibilityState === 'visible') setSelectionReload(value => value + 1)
    }
    const timer = window.setInterval(update, 15000)
    window.addEventListener('focus', update)
    document.addEventListener('visibilitychange', update)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', update)
      document.removeEventListener('visibilitychange', update)
    }
  }, [selection?.id])

  useLayoutEffect(() => {
    mainRef.current?.scrollTo({ top: 0 })
    setDetailPosition(detailTrack?.id === lastPosition.current.id ? lastPosition.current.seconds : 0)
  }, [activeTab, detailTrack?.id, selection?.id])
  const browse = useTrackNavigation(detailTrack?.id, setDetailTrack, libraryTracks, '.web-main')

  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(null), 5000)
    return () => window.clearTimeout(timer)
  }, [notice])

  useEffect(() => {
    if (!showRandomPicker) return
    const count = Number(randomCount)
    if (!Number.isInteger(count) || count < 1 || count > 500) {
      setRandomError('请输入 1–500 之间的整数。')
      setRandomFailed(false)
      setRandomFetching(false)
      return
    }
    setRandomError(null)
    setRandomFailed(false)
    setRandomResult(null)
    setRandomFetching(true)
    let active = true
    const timer = window.setTimeout(() => {
      if (!active) return
      api.listRandomTracks(count, filteredQuery(identifiedFilter, query), recognition(identifiedFilter), kindFilter).then(page => {
        if (!active) return
        setRandomResult({ count, tracks: page.tracks })
        if (page.tracks.length === 0) setRandomError('当前筛选范围没有可播放的曲目。')
      }).catch(() => {
        if (active) {
          setRandomFailed(true)
          setRandomError('随机选曲失败，请检查连接后重试。')
        }
      }).finally(() => {
        if (active) setRandomFetching(false)
      })
    }, 250)
    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [api, showRandomPicker, randomCount, randomReload, query, identifiedFilter, kindFilter])

  useEffect(() => {
    const offline = () => setConnection('offline')
    const online = () => {
      setLibraryReload(value => value + 1)
      void refreshMetadata()
      refreshAiTasks()
    }
    window.addEventListener('offline', offline)
    window.addEventListener('online', online)
    return () => {
      window.removeEventListener('offline', offline)
      window.removeEventListener('online', online)
    }
  }, [refreshAiTasks, refreshMetadata])

  function startQueue(tracks: Track[], index: number, startSec?: number): void {
    if (tracks.some(unavailable)) {
      const before = tracks.slice(0, index).filter(unavailable).length
      tracks = tracks.filter(item => !unavailable(item))
      index -= before
    }
    const track = tracks[index]
    if (!track) return
    playerRef.current?.play(track, startSec)
    setQueue(tracks)
    setQueueVisibleCount(Math.max(PAGE_SIZE, index + 1))
    setCurrentIndex(index)
    setPlaybackRequest(value => value + 1)
    setPlayOrder(orderedIndexes(tracks.length, index, shuffle))
  }

  function playRandomNow(): void {
    const count = Number(randomCount)
    if (!Number.isInteger(count) || count < 1 || count > 500) {
      setRandomError('请输入 1–500 之间的整数。')
      return
    }
    if (!randomResult || randomResult.count !== count || randomResult.tracks.length === 0) return
    setShowRandomPicker(false)
    startQueue(randomResult.tracks, 0)
  }

  function playQueueIndex(index: number, startSec?: number): void {
    const track = queue[index]
    if (!track) return
    playerRef.current?.play(track, startSec)
    setCurrentIndex(index)
    setPlaybackRequest(value => value + 1)
  }

  function playNext(): void {
    if (queue.length === 0 || currentIndex < 0) return
    const position = queueOrder.indexOf(currentIndex)
    if (position >= 0 && position < queueOrder.length - 1) playQueueIndex(queueOrder[position + 1])
    else if (repeatMode === 'all' && queueOrder.length > 0) playQueueIndex(queueOrder[0])
  }

  function playPrevious(): void {
    if (queue.length === 0 || currentIndex < 0) return
    const position = queueOrder.indexOf(currentIndex)
    if (position > 0) playQueueIndex(queueOrder[position - 1])
  }

  function changeShuffle(enabled: boolean): void {
    setShuffle(enabled)
    setPlayOrder(orderedIndexes(queue.length, currentIndex, enabled))
  }

  function cycleRepeatMode(): void {
    setRepeatMode(mode => mode === 'off' ? 'all' : mode === 'all' ? 'one' : 'off')
  }

  /** 把更新后的曲目合并进详情/列表/选择列表/播放队列（含正在播放项；
   * PlayerBar 的播放 effect 仅依赖 id/playbackUrl，元数据变化不会重载音频）。 */
  function mergeUpdatedTrack(updated: Track): void {
    const mergeTrack = (item: Track): Track => item.id === updated.id ? { ...item, ...updated } : item
    setDetailTrack(current => current?.id === updated.id ? { ...current, ...updated } : current)
    setLibraryTracks(tracks => tracks.map(mergeTrack))
    setSelectionTracks(tracks => tracks.map(mergeTrack))
    setQueue(tracks => tracks.map(mergeTrack))
  }

  const autoIdentification = useAutoIdentification(api, updated => {
    mergeUpdatedTrack(updated)
    setLibraryReload(value => value + 1)
    setSelectionReload(value => value + 1)
  }, trackId => actualPlaybackRef.current.isPlaying && actualPlaybackRef.current.trackId === trackId)

  const enrichment = useLibraryEnrichment(api, activeTab === 'ai' && overview && !detailTrack, () => {
    setLibraryReload(value => value + 1)
    setSelectionReload(value => value + 1)
    void autoIdentification.refresh()
    for (const id of new Set([currentTrack?.id, detailTrack?.id])) {
      if (id) void api.trackGetDetail(id).then(track => { if (track) mergeUpdatedTrack(track) }).catch(() => {})
    }
  })

  const pending = autoIdentification.state.pending
  const detailPending = detailTrack && !detailTrack.identified ? pending.find(item => item.trackId === detailTrack.id) : undefined
  // 另一台设备也可能确认候选。只在待确认记录消失时补读正在查看或播放的曲目。
  const previousPending = useRef(pending)
  useEffect(() => {
    const previous = previousPending.current
    previousPending.current = pending
    if (previous === pending) return
    const visible = new Set([detailTrack, currentTrack].filter(track => track && !track.identified).map(track => track?.id))
    for (const trackId of visible) {
      if (!trackId || !previous.some(item => item.trackId === trackId) || pending.some(item => item.trackId === trackId)) continue
      void api.trackGetDetail(trackId).then(updated => {
        if (updated?.identified) mergeUpdatedTrack(updated)
      }).catch(() => {})
    }
  }, [pending, detailTrack, currentTrack, api])
  const playbackMessage = autoIdentification.playbackMessage
  const currentFeedback = currentTrack && !currentTrack.identified && pending.some(item => item.trackId === currentTrack.id)
    ? '自动识别待确认'
    : playbackMessage && playbackMessage.trackId === currentTrack?.id ? playbackMessage.text : undefined
  const noMatchTracks = autoIdentification.state.noMatch
  const noMatchIds = useMemo(() => new Set(noMatchTracks?.map(track => track.trackId)), [noMatchTracks])

  async function rescanLibrary(): Promise<void> {
    if (rescanning) return
    setRescanning(true)
    try {
      const result = await api.rescanLibrary()
      setLibraryReload(value => value + 1)
      setSelectionReload(value => value + 1)
      setScanResultLimit(PAGE_SIZE)
      setScanResult(result)
    } catch (error) {
      setNotice({ title: '未能更新音乐库', message: readableRequestError(error), tone: 'error' })
    } finally {
      setRescanning(false)
    }
  }

  async function loadMore(): Promise<void> {
    if (libraryLoadingMore || libraryLoading || query.trim() !== loadedQuery) return
    const generation = libraryGenerationRef.current
    const requestQuery = loadedQuery
    const offset = libraryTracks.length
    setLibraryLoadingMore(true)
    try {
      const page = await api.listTracksPage('all', offset, PAGE_SIZE, filteredQuery(identifiedFilter, requestQuery), recognition(identifiedFilter), kindFilter)
      if (generation !== libraryGenerationRef.current || requestQuery !== loadedQuery) return
      loadedRange.current.length = offset + page.tracks.length
      setLibraryTracks(tracks => [...tracks, ...page.tracks])
      setLibraryTotal(page.total)
    } catch {
      setNotice({ title: '未能载入更多音乐', message: '请检查连接后重试。', tone: 'error' })
    } finally {
      setLibraryLoadingMore(false)
    }
  }

  async function toggleFavorite(): Promise<void> {
    if (!currentTrack || mutationBusy) return
    setMutationBusy(true)
    const removing = favoriteIds.has(currentTrack.id)
    try {
      if (removing) await api.favoritesRemove(currentTrack.id)
      else await api.favoritesAdd(currentTrack)
      setFavoriteIds(ids => {
        const next = new Set(ids)
        if (removing) next.delete(currentTrack.id)
        else next.add(currentTrack.id)
        return next
      })
      if (selection?.id === FAVORITES_ID) setSelectionReload(value => value + 1)
      void refreshMetadata()
      setNotice({ title: removing ? '已取消收藏' : '已添加到我喜欢', tone: 'success' })
    } catch {
      setNotice({ title: '收藏操作未完成', message: '请稍后重试。', tone: 'error' })
    } finally {
      setMutationBusy(false)
    }
  }

  async function addToPlaylist(playlistId: string): Promise<void> {
    if (!currentTrack || mutationBusy) return
    setMutationBusy(true)
    try {
      if (playlistId === FAVORITES_ID) await api.favoritesAdd(currentTrack)
      else await api.playlistAddTrack(playlistId, currentTrack.id)
      if (selection?.id === playlistId) setSelectionReload(value => value + 1)
      void refreshMetadata()
      setNotice({ title: '已添加到歌单', tone: 'success' })
    } catch {
      setNotice({ title: '未能添加到歌单', message: '请稍后重试。', tone: 'error' })
    } finally {
      setMutationBusy(false)
    }
  }

  async function removeLocal(track: Track): Promise<void> {
    if (track.sourceId !== 'local' || !track.localDeleteVersion) throw new Error('请刷新后重新选择本地曲目。')
    try {
      await api.trackDelete(track.id, track.localDeleteVersion)
    } catch (error) {
      throw new Error(readableRequestError(error))
    }
  }

  function afterRemoval(removed: Track[], failed: number) {
    const ids = new Set(removed.map(t => t.id))
    const positions = new Map<number, number>()
    const nextQueue = queueRef.current.filter((item, i) => {
      if (ids.has(item.id)) return false
      positions.set(i, positions.size)
      return true
    })
    if (nextQueue.length !== queueRef.current.length) {
      const nextIndex = positions.get(currentIndexRef.current) ?? -1
      const order = playOrderRef.current.filter(i => positions.has(i)).map(i => positions.get(i)!)
      queueRef.current = nextQueue
      currentIndexRef.current = nextIndex
      playOrderRef.current = order
      setQueue(nextQueue)
      setCurrentIndex(nextIndex)
      setPlayOrder(order)
      if (nextIndex < 0) setIsPlaying(false)
    }
    setDetailTrack(current => current && ids.has(current.id) ? null : current)
    setSelectedForDeletion(previous => {
      if (!previous) return null
      const rest = new Map([...previous].filter(([id]) => !ids.has(id)))
      return rest.size ? rest : null
    })
    setLibraryTracks(tracks => tracks.filter(t => !ids.has(t.id)))
    setSelectionTracks(tracks => tracks.filter(t => !ids.has(t.id)))
    setLibraryReload(v => v + 1)
    setSelectionReload(v => v + 1)
    void refreshMetadata()
    void autoIdentification.refresh()
    void enrichment.refresh()
    const records = removed.filter(indexOnly).length
    if (removed.length && !failed) setNotice({ title: [
      records < removed.length && `${removed.length - records} 个文件已移至废纸篓`,
      records > 0 && `已移除 ${records} 条记录，原件保留`
    ].filter(Boolean).join('，'), tone: 'success' })
  }

  async function openTrackById(id: string): Promise<void> {
    const track = await api.trackGetDetail(id)
    if (!track) throw new Error('曲目不在音乐库中')
    setDetailTrack(track)
  }

  function retryConnection(): void {
    setConnection('connecting')
    setLibraryReload(value => value + 1)
    setSelectionReload(value => value + 1)
    void refreshMetadata()
    void autoIdentification.refresh()
    refreshAiTasks()
  }

  function renderLibrary() {
    const playable = libraryTracks.filter(item => !unavailable(item)).length
    const canManage = isReviewList(kindFilter, identifiedFilter, query) && !libraryError &&
      loadedRange.current.filter === JSON.stringify([query.trim(), identifiedFilter, kindFilter])
    const chosen = selectedForDeletion ? libraryTracks.filter(t => t.localDeleteVersion &&
      selectedForDeletion.get(t.id) === t.localDeleteVersion) : []
    const allLoaded = chosen.length === libraryTracks.length
    const toggleTrack = (track: Track) => {
      const next = new Map(selectedForDeletion)
      if (!track.localDeleteVersion) return
      if (next.get(track.id) === track.localDeleteVersion) next.delete(track.id)
      else next.set(track.id, track.localDeleteVersion)
      setSelectedForDeletion(next)
    }
    return (
      <section className="web-page web-library" aria-labelledby="web-library-title">
        <div className="web-page-heading">
          <div><h1 id="web-library-title">音乐库</h1></div>
          <div className="web-heading-actions">
            <button type="button" className="quiet-button" disabled={libraryLoading || libraryTotal === 0}
              onClick={() => { setRandomError(null); setRandomResult(null); setShowRandomPicker(true) }}>
              <WebIcon name="shuffle" />随机播放
            </button>
            <button type="button" className="primary-button" disabled={libraryLoading || playable === 0}
              title="播放已加载的曲目" onClick={() => startQueue(libraryTracks, 0)}>
              <WebIcon name="play" />播放{playable > 0 && ` ${playable} 首`}
            </button>
          </div>
        </div>
        <div className="web-library-tools">
          <div className="web-search-and-state">
          <label className="web-search">
            <WebIcon name="search" />
            <span className="web-sr-only">搜索音乐库</span>
            <input type="search" value={query} placeholder="搜索歌名、歌手或专辑" onChange={event => setQuery(event.target.value)} />
            {query && <button type="button" aria-label="清除搜索" onClick={() => setQuery('')}>×</button>}
          </label>
          <LibraryStatus web value={identifiedFilter} onChange={setIdentifiedFilter} />
          </div>
          <div className="filter-chips web-kind-filter" role="group" aria-label="音乐类型">
            {KIND_OPTIONS.map(([value, label]) => (
              <button key={value} type="button" aria-pressed={kindFilter === value}
                onClick={() => setKindFilter(value)}>{label}</button>
            ))}
          </div>
        </div>
        <div className="web-list-status">
          <span role="status">{libraryLoading ? (query.trim() !== loadedQuery ? '正在搜索…' : '正在载入…')
            : !libraryError && `共 ${libraryTotal.toLocaleString()} 首`}</span>
          <div className="web-library-management" role="group" aria-label="音乐库管理">
            <button type="button" className="quiet-button web-organize" aria-label="整理音乐库"
              onClick={() => { setOverview(true); setActiveTab('ai') }}>
              {enrichment.running && <span className="web-spinner" aria-hidden="true" />}
              {enrichment.running ? '整理中' : '曲库概览'}
            </button>
            <button type="button" className="quiet-button web-auto-review-button"
              data-empty={!autoIdentification.state.pending.length}
              data-testid="auto-identification-review"
              aria-label={`未能确定（${autoIdentification.state.pending.length}）`}
              onClick={() => {
                setAutoIdentificationDialog('pending')
                void autoIdentification.refresh()
              }}>
              待确认 <span data-testid="auto-identification-pending-count">{autoIdentification.state.pending.length}</span>
            </button>
            <button type="button" className="quiet-button web-auto-review-button"
              data-empty={!noMatchTracks?.length}
              data-testid="auto-identification-no-match"
              onClick={() => {
                setAutoIdentificationDialog('no-match')
                void autoIdentification.refresh()
              }}>
              未匹配 <span>{noMatchTracks?.length ?? 0}</span>
            </button>
            <button type="button" className="quiet-button web-rescan" disabled={libraryLoading || rescanning}
              aria-label={rescanning ? '扫描中' : '更新音乐库'} title="更新音乐库" onClick={() => void rescanLibrary()}>
              <WebIcon name="refresh-cw" className={rescanning ? 'is-spinning' : ''} />
              <span>{rescanning ? '扫描中…' : '更新音乐库'}</span>
            </button>
          </div>
        </div>
        {libraryError && <ActionNotice title="暂时无法读取音乐库" message="Corner Web 服务可能未运行，或网络连接中断。"
          action={{ label: '重试', run: retryConnection }} />}
        {libraryTracks.length > 0 ? (
          <>
            {canManage && <div className="web-review-tools" role="group" aria-label="管理本地曲目">
              {selectedForDeletion ? <>
                <button type="button" className="music-link" onClick={() => setSelectedForDeletion(allLoaded ? new Map() :
                  new Map(libraryTracks.filter(t => t.localDeleteVersion).map(t => [t.id, t.localDeleteVersion!])))}>
                  {allLoaded ? '取消全选' : libraryTotal > libraryTracks.length ? `全选已加载 ${libraryTracks.length} 首` : '全选'}
                </button>
                <button type="button" className="quiet-button danger" disabled={!chosen.length || libraryLoading}
                  onClick={() => setDeleting(chosen)}>
                  {chosen.length && chosen.every(indexOnly) ? '移除记录' : '删除所选'} ({chosen.length})
                </button>
                <button type="button" className="quiet-button" onClick={() => setSelectedForDeletion(null)}>取消</button>
              </> : <>
                <span>{libraryTracks.every(indexOnly) ? '仅移除记录，保留音频文件' : '仅管理本地曲库，网盘不变'}</span>
                <button className="quiet-button" type="button" onClick={() => setSelectedForDeletion(new Map())}>
                  <MusicGlyph name="select" size={16} />{libraryTracks.every(indexOnly) ? '批量移除' : '批量删除'}
                </button>
              </>}
            </div>}
            <TrackList tracks={libraryTracks} currentTrack={currentTrack} isPlaying={isPlaying} noMatchIds={noMatchIds}
              review={canManage ? { selected: selectedForDeletion, toggle: toggleTrack, remove: t => setDeleting([t]) } : undefined}
              onPlay={index => startQueue(libraryTracks, index)} onDetail={browse.show} />
            {libraryTracks.length < libraryTotal && (
              <button type="button" className="quiet-button web-load-more" data-testid="load-more"
                disabled={libraryLoadingMore || libraryLoading || query.trim() !== loadedQuery} onClick={() => void loadMore()}>
                {libraryLoadingMore ? '正在载入…' : `再加载 ${Math.min(PAGE_SIZE, libraryTotal - libraryTracks.length)} 首`}
              </button>
            )}
          </>
        ) : libraryLoading ? (
          <div className="web-empty" role="status"><span className="web-spinner" />正在读取音乐库…</div>
        ) : !libraryError ? (
          <div className="web-empty"><span aria-hidden="true">♪</span><h2>{query || identifiedFilter !== 'all' || kindFilter !== 'all' ? '没有匹配的曲目' : '音乐库还是空的'}</h2>
            <p>{query || identifiedFilter !== 'all' || kindFilter !== 'all' ? '试试其他关键词或筛选条件。' : '请检查服务器音乐目录是否挂载并完成扫描。'}</p></div>
        ) : null}
      </section>
    )
  }

  async function savePlaylistDraft(): Promise<void> {
    const draft = playlistDraft
    const name = draft?.name.trim()
    if (!draft || !name || draft.busy) return
    setPlaylistDraft({ ...draft, busy: true, error: undefined })
    const metadata = {
      coverUrl: draft.coverUrl.trim() || null,
      description: draft.description.trim() || null
    }
    try {
      const saved = draft.id
        ? await api.playlistUpdate(draft.id, { name, ...metadata })
        : await api.playlistCreate(name, metadata)
      setPlaylists(items => draft.id
        ? items.map(item => item.id === saved.id ? saved : item)
        : items.some(item => item.id === saved.id) ? items : [...items, saved])
      setPlaylistDraft(null)
      if (!draft.id) setSelection({ id: saved.id, name: saved.name })
      else setSelection(current => current && current.id === saved.id ? { ...current, name: saved.name } : current)
    } catch (reason) {
      // 服务端已返回具体校验原因（封面白名单、描述超长等），直接显示出来。
      setPlaylistDraft({
        ...draft,
        busy: false,
        error: reason instanceof Error && reason.message ? reason.message : '保存失败，请稍后再试。'
      })
    }
  }

  function renderQueue() {
    const position = queueOrder.indexOf(currentIndex)
    const visibleIndexes = queueOrder.slice(0, Math.max(queueVisibleCount, position + 1))
    return (
      <section className="web-page" aria-labelledby="web-queue-title">
        <div className="web-page-heading">
          <div><p className="web-eyebrow">PLAY QUEUE</p><h1 id="web-queue-title">播放列表</h1>
            <p>{queue.length} 首曲目{position >= 0 && ` · 当前第 ${position + 1} 首`}</p></div>
          {queue.length > 0 && <div className="web-heading-actions" role="group" aria-label="播放模式">
            <button type="button" className="quiet-button" aria-pressed={shuffle} disabled={queue.length < 2}
              onClick={() => changeShuffle(!shuffle)}>{shuffle ? '随机顺序' : '顺序播放'}</button>
            <button type="button" className="quiet-button" onClick={cycleRepeatMode}>
              {repeatMode === 'off' ? '不循环' : repeatMode === 'all' ? '列表循环' : '单曲循环'}
            </button>
          </div>}
        </div>
        {queue.length > 0 ? (
          <>
            <TrackList tracks={visibleIndexes.map(index => queue[index])} isPlaying={isPlaying} noMatchIds={noMatchIds}
              queueRows={{ indexes: visibleIndexes, currentIndex }}
              onPlay={index => playQueueIndex(visibleIndexes[index])} onDetail={setDetailTrack} />
            {visibleIndexes.length < queueOrder.length && (
              <button type="button" className="quiet-button web-load-more"
                onClick={() => setQueueVisibleCount(visibleIndexes.length + PAGE_SIZE)}>
                再显示 {Math.min(PAGE_SIZE, queueOrder.length - visibleIndexes.length)} 首
              </button>
            )}
          </>
        ) : (
          <div className="web-empty"><span aria-hidden="true">♪</span><h2>播放列表还是空的</h2>
            <p>从音乐库或歌单开始播放，曲目就会出现在这里。</p>
            <button type="button" className="quiet-button" onClick={() => setActiveTab('library')}>前往音乐库</button></div>
        )}
      </section>
    )
  }

  function renderPlaylists() {
    if (selection) {
      const visibleTracks = selectionLoadedId === selection.id ? selectionTracks : []
      const renderedTracks = visibleTracks.slice(0, selectionVisibleCount)
      const activePlaylist = playlists.find(item => item.id === selection.id)
      return (
        <section className="web-page" aria-labelledby="web-playlist-title">
          <button type="button" className="web-back" onClick={() => setSelection(null)}>‹ 全部歌单</button>
          <div className="web-page-heading">
            <div><p className="web-eyebrow">PLAYLIST</p><h1 id="web-playlist-title">{selection.name}</h1>
              <p>{visibleTracks.length} 首曲目</p></div>
            <div className="web-heading-actions">
              {activePlaylist && !activePlaylist.builtin && (
                <button type="button" className="quiet-button" onClick={() => setPlaylistDraft({
                  id: activePlaylist.id,
                  name: activePlaylist.name,
                  coverUrl: activePlaylist.coverUrl ?? '',
                  description: activePlaylist.description ?? '',
                  busy: false
                })}>编辑歌单</button>
              )}
              <button type="button" className="primary-button" disabled={visibleTracks.length === 0}
                onClick={() => startQueue(visibleTracks, 0)}>播放全部</button>
            </div>
          </div>
          {(activePlaylist?.coverUrl || activePlaylist?.description) && (
            <div className="web-playlist-meta">
              {activePlaylist?.coverUrl && (
                <img className="web-playlist-meta-cover" src={activePlaylist.coverUrl} alt="" />
              )}
              {activePlaylist?.description && (
                <p className="web-playlist-meta-description">{activePlaylist.description}</p>
              )}
            </div>
          )}
          {selectionError && <ActionNotice title="暂时无法读取歌单" action={{ label: '重试', run: () => setSelectionReload(value => value + 1) }} />}
          {visibleTracks.length > 0 ? (
            <>
              <TrackList tracks={renderedTracks} currentTrack={currentTrack} isPlaying={isPlaying} noMatchIds={noMatchIds}
                onPlay={index => startQueue(visibleTracks, index)} onDetail={setDetailTrack} />
              {renderedTracks.length < visibleTracks.length && (
                <button type="button" className="quiet-button web-load-more"
                  onClick={() => setSelectionVisibleCount(count => count + PAGE_SIZE)}>
                  再显示 {Math.min(PAGE_SIZE, visibleTracks.length - renderedTracks.length)} 首
                </button>
              )}
            </>
          ) : selectionLoading ? (
            <div className="web-empty" role="status"><span className="web-spinner" />正在读取歌单…</div>
          ) : !selectionError ? (
            <div className="web-empty"><span aria-hidden="true">♪</span><h2>这个歌单还没有音乐</h2><p>播放歌曲后，可通过底部播放栏添加。</p></div>
          ) : null}
        </section>
      )
    }
    return (
      <section className="web-page" aria-labelledby="web-playlists-title">
        <div className="web-page-heading">
          <div><p className="web-eyebrow">COLLECTIONS</p><h1 id="web-playlists-title">歌单</h1><p>网页曲库中的歌单</p></div>
          <button type="button" className="primary-button"
            onClick={() => setPlaylistDraft({ id: null, name: '', coverUrl: '', description: '', busy: false })}>新建歌单</button>
        </div>
        {metadataError && <ActionNotice title="暂时无法更新歌单" action={{ label: '重试', run: () => void refreshMetadata() }} />}
        {playlists.length > 0 ? (
          <div className="web-playlist-grid">
            {playlists.map(playlist => (
              <button type="button" className="web-playlist-card" key={playlist.id}
                onClick={() => setSelection({ id: playlist.id, name: playlist.name })}>
                {playlist.coverUrl
                  ? <img className="web-playlist-cover" src={playlist.coverUrl} alt="" />
                  : <span className="web-playlist-icon" aria-hidden="true">{playlist.id === FAVORITES_ID ? '♥' : '♪'}</span>}
                <span><strong>{playlist.name}</strong><small>{playlist.trackCount} 首曲目</small>
                  {playlist.description && (
                    <small className="web-playlist-card-description">{playlist.description}</small>
                  )}
                </span>
                <span aria-hidden="true">›</span>
              </button>
            ))}
          </div>
        ) : metadataLoading ? (
          <div className="web-empty" role="status"><span className="web-spinner" />正在读取歌单…</div>
        ) : !metadataError ? (
          <div className="web-empty"><span aria-hidden="true">♪</span><h2>还没有歌单</h2><p>网页版和桌面版的歌单各自保存。</p></div>
        ) : null}
      </section>
    )
  }

  function renderAi() {
    return (
      <section className="web-page" aria-labelledby="web-ai-title">
        <div className="web-page-heading">
          <div><p className="web-eyebrow">MUSIC LIBRARY</p><h1 id="web-ai-title">曲目资料</h1><p>{overview ? '查看歌词、识别进度和音频问题' : '查找发行信息、创作背景和歌词出处'}</p></div>
          <button type="button" className="primary-button web-ai-picker" data-testid="ai-picker"
            onClick={() => setShowTrackPicker(true)}>检索曲目</button>
        </div>
        <MusicViews overview={overview} setOverview={next => {
          setOverview(next)
          if (!next) setAiInitialTab(runningAiIds.size ? 'running' : 'history')
        }} running={runningAiIds.size} />
        {overview ? <>
          {enrichment.notice}
          {enrichment.status ? <MusicOverview counts={enrichment.status.counts} status={enrichment.status}
            pending={pending.length} unmatched={noMatchTracks?.length ?? 0} actions={enrichment.actions}
            onReview={() => { setAutoIdentificationDialog('pending'); void autoIdentification.refresh() }}
            onUnmatched={() => { setAutoIdentificationDialog('no-match'); void autoIdentification.refresh() }}
            onFilter={(kind, state, search) => {
              setKindFilter(kind)
              setIdentifiedFilter(state ?? 'all')
              setQuery(search ?? '')
              setActiveTab('library')
            }} /> : !enrichment.notice && <p className="music-note" role="status">正在读取曲库…</p>}
        </> : <AiSearchCenter key={aiViewKey} initialTab={aiInitialTab} api={api}
          tasks={aiTasks} loading={aiLoading} loadError={aiLoadError}
          onRefresh={refreshAiTasks} onOpenTrack={openTrackById}
          renderIcon={(name, className) => <WebIcon name={name} className={className} />} />}
      </section>
    )
  }

  return (
    <div className="web-shell" data-testid="web-shell" data-has-track={!!currentTrack}>
      <header className="web-header">
        <div className="web-brand"><img src="./logo.svg" alt="" /><strong>Corner <span>Web</span></strong></div>
        {connection === 'offline' ? (
          <button type="button" className="web-connection is-offline" data-testid="connection" onClick={retryConnection}>
            <span />离线 · 重试
          </button>
        ) : (
          <span className={`web-connection ${connection === 'connecting' ? 'is-connecting' : ''}`} data-testid="connection" role="status">
            <span />{connection === 'connecting' ? '连接中' : '已连接'}
          </span>
        )}
      </header>

      <nav className="web-navigation" data-testid="navigation" aria-label="主要导航">
        {NAV_ITEMS.map(({ tab, label, icon }) => (
          <button type="button" key={tab} data-testid={`nav-${tab}`} aria-current={activeTab === tab && !detailTrack ? 'page' : undefined}
            className={activeTab === tab ? 'is-active' : ''} onClick={() => { if (tab === 'ai') setOverview(true); setActiveTab(tab); setDetailTrack(null) }}>
            {tab === 'ai' ? <MusicGlyph name="disc" size={20} /> : <WebIcon name={icon} />}
            <span>{label}</span>
          </button>
        ))}
      </nav>

      <main className="web-main" data-testid="main" ref={mainRef}>
        {detailTrack ? (
          <section className="web-page web-track-detail-page">
            <TrackDetail key={detailTrack.id} api={api} navigation={browse.navigation} track={detailTrack} tasks={aiTasks} onOpenAlternate={openTrackById}
              playing={currentTrack?.id === detailTrack.id && isPlaying}
              onDelete={() => setDeleting([detailTrack])}
              positionSec={currentTrack?.id === detailTrack.id && currentTrack.id === lastPosition.current.id ? detailPosition : undefined}
              onPlayAt={seconds => {
                if (currentTrack?.id === detailTrack.id) {
                  playerRef.current?.seek(seconds)
                  if (!isPlaying) playerRef.current?.togglePlay()
                  return
                }
                const index = queue.findIndex(t => t.id === detailTrack.id)
                if (index >= 0) playQueueIndex(index, seconds)
                else startQueue([detailTrack], 0, seconds)
              }}
              coverFallbackClassName={sleeveClass(detailTrack.id)}
              onReviewPending={detailPending ? () => setAutoIdentificationDialog('detail') : undefined}
              onRefreshTasks={refreshAiTasks}
              onOpenTasks={history => {
                setOverview(false)
                setAiInitialTab(history ? 'history' : 'running')
                setAiViewKey(value => value + 1)
                setActiveTab('ai')
                setDetailTrack(null)
              }}
              onBack={() => setDetailTrack(null)} onPlay={() => {
                if (currentTrack?.id === detailTrack.id) {
                  playerRef.current?.togglePlay()
                  return
                }
                const index = queue.findIndex(track => track.id === detailTrack.id)
                if (index >= 0) playQueueIndex(index)
                else startQueue([detailTrack], 0)
              }}
              onLibraryChanged={updated => {
                setLibraryReload(current => current + 1)
                if (updated) mergeUpdatedTrack(updated)
                void autoIdentification.refresh()
              }} />
          </section>
        ) : activeTab === 'library' ? renderLibrary() : activeTab === 'queue' ? renderQueue()
          : activeTab === 'playlists' ? renderPlaylists() : activeTab === 'ai' ? renderAi()
          : <WebSettings api={api} auto={autoIdentification} />}
      </main>

      <PlayerBar
        ref={playerRef}
        renderIcon={name => <WebIcon name={name} />}
        coverFallbackClassName={currentTrack && sleeveClass(currentTrack.id)}
        artistFallback="未知艺术家"
        tracks={queue}
        currentIndex={currentIndex}
        currentTrack={currentTrack}
        playbackRequest={playbackRequest}
        temporaryTrack={false}
        shuffle={shuffle}
        repeatMode={repeatMode}
        playlists={playlists}
        onPlayingChange={setIsPlaying}
        onTrackPlaying={autoIdentification.identifyPlaying}
        autoIdentifyFeedback={currentFeedback}
        onTrackDuration={(track, durationSec) => {
          if (track.durationSec != null && track.durationSec > 0) return
          const fillDuration = (item: Track): Track => item.id === track.id && !(item.durationSec != null && item.durationSec > 0)
            ? { ...item, durationSec } : item
          setDetailTrack(item => item ? fillDuration(item) : null)
          setLibraryTracks(items => items.map(fillDuration))
          setSelectionTracks(items => items.map(fillDuration))
          setQueue(items => items.map(fillDuration))
        }}
        onVolumeChange={() => {}}
        onPositionChange={seconds => {
          lastPosition.current = { id: currentTrack?.id || '', seconds }
          if (detailTrack && currentTrack?.id === detailTrack.id) setDetailPosition(seconds)
        }}
        onShuffleChange={changeShuffle}
        onRepeatChange={cycleRepeatMode}
        onTemporaryEnded={() => {}}
        onNext={playNext}
        onPrevious={playPrevious}
        onAddToPlaylist={playlistId => void addToPlaylist(playlistId)}
        isFavorite={currentTrack !== undefined && favoriteIds.has(currentTrack.id)}
        onToggleFavorite={() => void toggleFavorite()}
        onOpenDetail={() => { if (currentTrack) setDetailTrack(currentTrack) }}
      />

      {showTrackPicker && (
        <AiTrackPicker api={api} runningIds={runningAiIds} onClose={() => setShowTrackPicker(false)} onStarted={() => {
          setShowTrackPicker(false)
          setActiveTab('ai')
          setOverview(false)
          setAiInitialTab('running')
          setAiViewKey(value => value + 1)
          refreshAiTasks()
        }} />
      )}
      {playlistDraft && (
        <AppDialog title={playlistDraft.id ? '编辑歌单' : '新建歌单'} onClose={() => { if (!playlistDraft.busy) setPlaylistDraft(null) }} footer={
          <>
            <button type="button" className="quiet-button" disabled={playlistDraft.busy} onClick={() => setPlaylistDraft(null)}>取消</button>
            <button type="submit" form="web-playlist-form" className="primary-button"
              disabled={playlistDraft.busy || !playlistDraft.name.trim()}>{playlistDraft.busy ? '保存中…' : '保存'}</button>
          </>
        }>
          <form id="web-playlist-form" className="web-track-form"
            onSubmit={event => { event.preventDefault(); void savePlaylistDraft() }}>
            <label htmlFor="web-playlist-name">歌单名称</label>
            <input id="web-playlist-name" className="app-text-input" value={playlistDraft.name} maxLength={200}
              autoFocus disabled={playlistDraft.busy}
              onChange={event => setPlaylistDraft({ ...playlistDraft, name: event.target.value })} />
            <label htmlFor="web-playlist-cover">封面地址</label>
            <input id="web-playlist-cover" className="app-text-input" value={playlistDraft.coverUrl} maxLength={2000}
              placeholder="受信任站点的 HTTPS 图片地址，留空清除" disabled={playlistDraft.busy}
              onChange={event => setPlaylistDraft({ ...playlistDraft, coverUrl: event.target.value })} />
            <label htmlFor="web-playlist-description">歌单描述</label>
            <textarea id="web-playlist-description" className="app-text-input playlist-description-input" rows={5}
              maxLength={2000} value={playlistDraft.description} disabled={playlistDraft.busy}
              onChange={event => setPlaylistDraft({ ...playlistDraft, description: event.target.value })} />
            {playlistDraft.error && <ActionNotice title={playlistDraft.error} tone="error" />}
          </form>
        </AppDialog>
      )}
      {showRandomPicker && (
        <AppDialog title="随机播放" compact onClose={() => setShowRandomPicker(false)} footer={
          <>
            <button type="button" className="quiet-button" onClick={() => setShowRandomPicker(false)}>取消</button>
            <button type="button" className="primary-button" disabled={!randomReady}
              onClick={playRandomNow}>{randomFetching ? '选曲中…' : '开始播放'}</button>
          </>
        }>
          <div className="web-random-form">
            <label htmlFor="web-random-count">随机播放数量（1–500）</label>
            <input id="web-random-count" className="app-text-input" type="number" inputMode="numeric"
              min={1} max={500} step={1} value={randomCount}
              onChange={event => { setRandomCount(event.target.value); setRandomResult(null); setRandomError(null) }}
              onKeyDown={event => { if (event.key === 'Enter') playRandomNow() }} />
            <p>从{kindFilter === 'all' ? '全部类型' : KIND_OPTIONS.find(([k]) => kindFilter === k)?.[1]}
              {identifiedFilter !== 'all' && (' · ' + filterName(identifiedFilter))}
              {query.trim() && ` · “${query.trim()}”`}的 {libraryTotal.toLocaleString()} 首中随机选取，替换队列并播放。数量不足时播放全部可用曲目。</p>
            {randomError && (
              <ActionNotice title={randomError} tone="error"
                action={randomFailed ? { label: '重试', run: () => setRandomReload(value => value + 1) } : undefined}
                onDismiss={() => setRandomError(null)} />
            )}
          </div>
        </AppDialog>
      )}
      {scanResult && autoIdentificationDialog === null && (
        <AppDialog title="音乐库更新结果" onClose={() => setScanResult(null)} footer={
          <button type="button" className="primary-button" onClick={() => setScanResult(null)}>完成</button>
        }>
          <div className="web-auto-review" data-testid="library-scan-result">
            <p className="web-auto-review-intro">扫描到 {scanResult.audioFilesFound} 首曲目 · 新增 {scanResult.addedTracks?.length ?? 0} 首 · 恢复入库 {scanResult.restoredTracks?.length ?? 0} 首</p>
            {scanResult.issueCount > 0 && <p role="status">{scanResult.issueCount} 个扫描问题，部分曲目可能未处理。</p>}
            {!scanResult.addedTracks || !scanResult.restoredTracks ? <p>当前服务版本不提供曲目变更明细。</p> :
              !scanResult.addedTracks.length && !scanResult.restoredTracks.length ? <p>没有新增或恢复入库的曲目。</p> : (
                <ul className="web-result-track-list">
                  {[
                    ...scanResult.addedTracks.map(track => ({ track, label: '新增' })),
                    ...scanResult.restoredTracks.map(track => ({ track, label: '恢复入库' }))
                  ].slice(0, scanResultLimit).map(({ track, label }) => <li key={track.id}>
                    <strong>{track.title}</strong><span>{track.artist || '未知艺术家'} · {label}</span>
                  </li>)}
                </ul>
              )}
            {(scanResult.addedTracks?.length ?? 0) + (scanResult.restoredTracks?.length ?? 0) > scanResultLimit &&
              <button type="button" className="quiet-button" onClick={() => setScanResultLimit(limit => limit + PAGE_SIZE)}>显示更多</button>}
          </div>
        </AppDialog>
      )}
      {deleting && <LocalDeleteDialog tracks={deleting} favorites={favoriteIds}
        remove={removeLocal} onRemoved={afterRemoval} onClose={() => setDeleting(null)} />}
      {(autoIdentificationDialog === 'pending' || autoIdentificationDialog === 'detail') && (
        <AutoIdentificationReview pending={autoIdentificationDialog === 'detail' ? (detailPending ? [detailPending] : []) : pending}
          resolving={autoIdentification.resolving} error={autoIdentification.error}
          onResolve={async (id, recordingId) => {
            const error = await autoIdentification.resolve(id, recordingId)
            if (!error && autoIdentificationDialog === 'detail') {
              setAutoIdentificationDialog(current => current === 'detail' ? null : current)
            }
            return error
          }}
          onClose={() => setAutoIdentificationDialog(null)} onRefresh={autoIdentification.refresh}
          onDismissError={autoIdentification.clearError} />
      )}
      {autoIdentificationDialog === 'no-match' &&
        <UnmatchedTracks tracks={noMatchTracks ?? []} onOpen={openTrackById} onClose={() => setAutoIdentificationDialog(null)} />}
      {notice && <div className="web-toast"><ActionNotice {...notice} onDismiss={() => setNotice(null)} /></div>}
    </div>
  )
}
