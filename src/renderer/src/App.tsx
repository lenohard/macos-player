import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  BaiduAuthStatus,
  BaiduImportResult,
  CloudEntry,
  CloudSourceId,
  LibraryRootInfo,
  LibrarySource,
  PlaybackQueueState,
  PlaylistSummary,
  RemoteCommand,
  RepeatMode,
  SyncProgress,
  Track,
  TrackDetail as TrackDetailData,
  TrackContextMenuAction,
  UpdateSnapshot,
  WebDAVStatus
} from '@shared/ipc'
import ActionNotice, { ErrorToast, problemHint } from './ActionNotice'
import AiSearchCenter from './AiSearchCenter'
import AiTrackPicker from './AiTrackPicker'
import AppDialog from './AppDialog'
import useSongInfoTasks from './useSongInfoTasks'
import PlayerBar, { type PlayerBarHandle } from './PlayerBar'
import SearchField from './SearchField'
import SettingsPanel from './SettingsPanel'
import SyncResultPanel from './SyncResultPanel'
import { trackSourceLabel } from './sourceLabels'
import TrackDetail from './TrackDetail'

const sourceIcon: Record<LibrarySource['type'], string> = {
  local: '♫',
  baidu: 'B',
  quark: 'W'
}

const PAGE_SIZE = 100

const AUDIO_EXTENSIONS = new Set(['aac', 'flac', 'm4a', 'mp3', 'ogg', 'wav'])

function isAudioFile(name: string): boolean {
  const extension = name.split('.').pop()?.toLowerCase()
  return extension ? AUDIO_EXTENSIONS.has(extension) : false
}

function parentPath(path: string): string {
  if (path === '/') return '/'
  const normalized = path.replace(/\/$/, '')
  const separator = normalized.lastIndexOf('/')
  return separator <= 0 ? '/' : normalized.slice(0, separator)
}

function folderName(path: string, rootLabel = '百度网盘'): string {
  if (path === '/') return `${rootLabel}根目录`
  const normalized = path.replace(/\/$/, '')
  const separator = normalized.lastIndexOf('/')
  return separator < 0 ? normalized : normalized.slice(separator + 1) || rootLabel
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`
}

function formatDuration(seconds: number | null): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return ''
  const minutes = Math.floor(seconds / 60)
  const remaining = Math.floor(seconds % 60)
  return `${minutes}:${remaining.toString().padStart(2, '0')}`
}

type Problem = { title: string; message?: string }

function messageFrom(error: unknown, title: string): Problem {
  const text = error instanceof Error ? error.message : ''
  const message = text.includes('不能删除') && text.includes('关联歌单')
    ? '这个歌单与已导入的音乐库关联，不能直接删除。'
    : problemHint(error)
  return { title, message }
}

const SETTINGS_TITLES = { connections: '连接', identification: '歌曲识别', backup: '备份与恢复', ai: '大模型', about: '关于 corner' } as const

function pickRandomTracks(source: Track[], count: number): Track[] {
  if (source.length <= count) return [...source]
  const indices = Array.from({ length: source.length }, (_, index) => index)
  for (let index = indices.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(Math.random() * (index + 1))
    ;[indices[index], indices[swap]] = [indices[swap], indices[index]]
  }
  return indices.slice(0, count).map(index => source[index])
}

function shuffleOrder(length: number, currentIndex: number): number[] {
  const order = Array.from({ length }, (_, index) => index)
  for (let index = order.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(Math.random() * (index + 1))
    ;[order[index], order[swap]] = [order[swap], order[index]]
  }
  if (currentIndex >= 0 && length > 1) {
    const position = order.indexOf(currentIndex)
    if (position > 0) {
      order.splice(position, 1)
      order.unshift(currentIndex)
    }
  }
  return order
}

function matchesTrackQuery(track: Track, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  return (
    track.title.toLowerCase().includes(q) ||
    (track.artist?.toLowerCase().includes(q) ?? false)
  )
}

type MainView =
  | { kind: 'source'; sourceId: string }
  | { kind: 'playlist'; playlistId: string }
  | { kind: 'queue' }
  | { kind: 'favorites' }
  | { kind: 'ai'; history?: boolean }
  | { kind: 'settings' }
  | { kind: 'trackDetail'; trackId: string; returnTo: MainView }

type CloudPanel = 'browse' | 'index'

export default function App() {
  const [sources, setSources] = useState<LibrarySource[]>([])
  const [mainView, setMainView] = useState<MainView>({ kind: 'source', sourceId: 'local' })
  const [localTracks, setLocalTracks] = useState<Track[]>([])
  const [libraryTracks, setLibraryTracks] = useState<Track[]>([])
  const [libraryTotal, setLibraryTotal] = useState(0)
  const [libraryOffset, setLibraryOffset] = useState(0)
  const [librarySearch, setLibrarySearch] = useState('')
  const [identifiedFilter, setIdentifiedFilter] = useState<'all' | 'identified' | 'unidentified'>('all')
  const [playlistSearch, setPlaylistSearch] = useState('')
  const [playlistTracks, setPlaylistTracks] = useState<Track[]>([])
  const [favoriteTracks, setFavoriteTracks] = useState<Track[]>([])
  const [tracks, setTracks] = useState<Track[]>([])
  const [currentIndex, setCurrentIndex] = useState(-1)
  const [shuffle, setShuffle] = useState(false)
  const [repeatMode, setRepeatMode] = useState<RepeatMode>('off')
  const [playOrder, setPlayOrder] = useState<number[]>([])
  const [temporaryTrack, setTemporaryTrack] = useState<Track | null>(null)
  const [detailTrack, setDetailTrack] = useState<Track | null>(null)
  const [currentTrackDetail, setCurrentTrackDetail] = useState<TrackDetailData | null>(null)
  const [playingTrack, setPlayingTrack] = useState<Track | null>(null)
  const [playbackRequest, setPlaybackRequest] = useState(0)
  const [queueHydrated, setQueueHydrated] = useState(false)
  const playerBarRef = useRef<PlayerBarHandle>(null)
  const queuePersistenceReady = useRef(false)
  const librarySearchRef = useRef('')
  const identifiedFilterRef = useRef<'all' | 'identified' | 'unidentified'>('all')
  const cloudSourceRef = useRef<'baidu' | 'quark' | 'all' | 'local'>('baidu')
  const libraryRequestSeq = useRef(0)
  const playlistRequestSeq = useRef(0)
  const baiduDirSeq = useRef(0)
  const webdavDirSeq = useRef(0)
  const queueSaveChain = useRef<Promise<void>>(Promise.resolve())
  const [isChoosing, setIsChoosing] = useState(false)
  const [error, setError] = useState<Problem | null>(null)
  const dismissError = useCallback(() => setError(null), [])
  const [baiduDirectoryError, setBaiduDirectoryError] = useState<(Problem & { path: string }) | null>(null)
  const [webdavDirectoryError, setWebdavDirectoryError] = useState<(Problem & { path: string }) | null>(null)
  const [playlistToDelete, setPlaylistToDelete] = useState<Pick<PlaylistSummary, 'id' | 'name'> | null>(null)
  const [playlistDraft, setPlaylistDraft] = useState<{
    id: string | null
    name: string
    coverUrl: string
    description: string
    busy: boolean
    error: Problem | null
  } | null>(null)
  const [showTrackPicker, setShowTrackPicker] = useState(false)
  const [aiRunningView, setAiRunningView] = useState(0)
  const { tasks: aiTasks, loading: aiLoading, loadError: aiLoadError, refresh: refreshAiTasks } = useSongInfoTasks()
  const runningAiTasks = useMemo(() => aiTasks.filter(task => task.status === 'running'), [aiTasks])
  const runningAiIds = useMemo(() => new Set(runningAiTasks.flatMap(task => task.trackId ? [task.trackId] : [])), [runningAiTasks])
  const [baiduStatus, setBaiduStatus] = useState<BaiduAuthStatus | null>(null)
  const [baiduEntries, setBaiduEntries] = useState<CloudEntry[]>([])
  const [baiduPath, setBaiduPath] = useState('/')
  const [baiduRoots, setBaiduRoots] = useState<LibraryRootInfo[]>([])
  const [isBaiduBusy, setIsBaiduBusy] = useState(false)
  const [syncProgress, setSyncProgress] = useState<SyncProgress | null>(null)
  const [lastSyncResult, setLastSyncResult] = useState<BaiduImportResult | null>(null)
  const [showSyncResult, setShowSyncResult] = useState(false)
  const [allTracksTotal, setAllTracksTotal] = useState(0)
  const [playlists, setPlaylists] = useState<PlaylistSummary[]>([])
  const [importPlaylistName, setImportPlaylistName] = useState('')
  const [baiduPanel, setBaiduPanel] = useState<CloudPanel>('browse')
  const [webdavStatus, setWebdavStatus] = useState<WebDAVStatus | null>(null)
  const [webdavEntries, setWebdavEntries] = useState<CloudEntry[]>([])
  const [webdavPath, setWebdavPath] = useState('/')
  const [webdavRoots, setWebdavRoots] = useState<LibraryRootInfo[]>([])
  const [isWebdavBusy, setIsWebdavBusy] = useState(false)
  const [webdavPanel, setWebdavPanel] = useState<CloudPanel>('browse')
  const [settingsSection, setSettingsSection] = useState<'connections' | 'identification' | 'backup' | 'ai' | 'about'>('connections')
  const [autoIdentifyUncertainId, setAutoIdentifyUncertainId] = useState<string | null>(null)
  const [autoIdentifyEnabled, setAutoIdentifyEnabled] = useState<boolean | null>(null)
  const [autoIdentifyBusy, setAutoIdentifyBusy] = useState(false)
  const [autoIdentifyError, setAutoIdentifyError] = useState<string | null>(null)
  const [autoIdentifyFeedback, setAutoIdentifyFeedback] = useState<{ trackId: string; text: string } | null>(null)
  const [webdavConfigForm, setWebdavConfigForm] = useState({ url: '', username: '', password: '' })
  const [webdavImportName, setWebdavImportName] = useState('')
  const queueRowRef = useRef<HTMLButtonElement | null>(null)
  const [isPlaying, setIsPlaying] = useState(false)
  const [volume, setVolume] = useState(0.8)
  const [positionSec, setPositionSec] = useState(0)
  const [durationSec, setDurationSec] = useState(0)
  const [updateSnapshot, setUpdateSnapshot] = useState<UpdateSnapshot>({
    appVersion: '…',
    enabled: false,
    status: 'idle',
    error: null,
    progress: null,
    info: null
  })

  const updateBusy =
    updateSnapshot.status === 'checking' || updateSnapshot.status === 'downloading'

  const mergeLibraryTrack = useCallback((updated: Track): void => {
    const merge = (item: Track): Track => item.id === updated.id ? { ...item, ...updated } : item
    setDetailTrack(current => current ? merge(current) : current)
    setCurrentTrackDetail(current => current?.id === updated.id ? { ...current, ...updated } : current)
    setPlayingTrack(current => current ? merge(current) : current)
    setLocalTracks(items => items.map(merge))
    setLibraryTracks(items => items.map(merge))
    setPlaylistTracks(items => items.map(merge))
    setFavoriteTracks(items => items.map(merge))
    setTracks(items => items.map(merge))
    setTemporaryTrack(current => current ? merge(current) : current)
  }, [])

  const loadAutoIdentification = useCallback(async (): Promise<void> => {
    setAutoIdentifyError(null)
    try {
      const settings = await window.api.desktopAutoIdentificationGet()
      setAutoIdentifyEnabled(settings.enabled)
    } catch {
      setAutoIdentifyError('暂时无法读取自动识别设置。')
    }
  }, [])

  const changeAutoIdentification = useCallback(async (enabled: boolean): Promise<void> => {
    if (autoIdentifyBusy) return
    setAutoIdentifyBusy(true)
    setAutoIdentifyError(null)
    try {
      const settings = await window.api.desktopAutoIdentificationSet(enabled)
      setAutoIdentifyEnabled(settings.enabled)
    } catch {
      setAutoIdentifyError('自动识别设置未能保存，请重试。')
    } finally {
      setAutoIdentifyBusy(false)
    }
  }, [autoIdentifyBusy])

  useEffect(() => { void loadAutoIdentification() }, [loadAutoIdentification])

  const activeSourceId = mainView.kind === 'source' ? mainView.sourceId : 'baidu'
  const activePlaylistId = mainView.kind === 'playlist' ? mainView.playlistId : null

  useEffect(() => {
    librarySearchRef.current = librarySearch
  }, [librarySearch])

  useEffect(() => {
    identifiedFilterRef.current = identifiedFilter
  }, [identifiedFilter])

  const refreshPlaylists = useCallback(async (): Promise<void> => {
    try {
      setPlaylists(await window.api.playlistList())
    } catch {
      setPlaylists([])
    }
  }, [])

  const refreshFavorites = useCallback(async (): Promise<void> => {
    try {
      setFavoriteTracks(await window.api.favoritesList())
    } catch {
      setFavoriteTracks([])
    }
  }, [])

  const refreshAllTracksTotal = useCallback(async (): Promise<void> => {
    try {
      const page = await window.api.listTracksPage('all', 0, 0)
      setAllTracksTotal(page.total)
    } catch {
      setAllTracksTotal(0)
    }
  }, [])

  const loadLibraryPage = useCallback(async (sourceId: string, offset = 0, search?: string): Promise<void> => {
    const seq = ++libraryRequestSeq.current
    const query = (search ?? librarySearchRef.current).trim()
    try {
      const page = await window.api.listTracksPage(sourceId, offset, PAGE_SIZE, query || undefined,
        identifiedFilterRef.current)
      if (seq !== libraryRequestSeq.current) return
      setLibraryTracks(page.tracks)
      setLibraryTotal(page.total)
      setLibraryOffset(page.offset)
    } catch {
      if (seq === libraryRequestSeq.current) setError({ title: '无法载入音乐索引' })
    }
  }, [])

  const changeIdentifiedFilter = useCallback((next: 'all' | 'identified' | 'unidentified'): void => {
    identifiedFilterRef.current = next
    setIdentifiedFilter(next)
    setLibraryOffset(0)
    void loadLibraryPage(cloudSourceRef.current, 0)
  }, [loadLibraryPage])

  const runLibrarySearch = useCallback(
    (query: string): void => {
      setLibraryOffset(0)
      void loadLibraryPage(cloudSourceRef.current, 0, query)
    },
    [loadLibraryPage]
  )

  useEffect(() => {
    if (mainView.kind !== 'source') return
    const next: 'baidu' | 'quark' | 'all' | 'local' =
      mainView.sourceId === 'quark' ? 'quark' : mainView.sourceId === 'all' ? 'all' : 'baidu'
    if (next !== cloudSourceRef.current) {
      cloudSourceRef.current = next
      setLibraryOffset(0)
      setLibrarySearch('')
      void loadLibraryPage(next, 0, '')
    }
  }, [mainView, loadLibraryPage])

  const refreshPlaylistTracks = useCallback(async (playlistId: string): Promise<void> => {
    const seq = ++playlistRequestSeq.current
    try {
      const tracks = await window.api.playlistListTracks(playlistId)
      if (seq === playlistRequestSeq.current) setPlaylistTracks(tracks)
    } catch {
      // 保留上一次内容，避免竞态覆盖
    }
  }, [])

  const completedAiIdsRef = useRef<Set<string> | null>(null)
  useEffect(() => {
    if (aiLoading || aiLoadError) return
    const completed = aiTasks.filter(task => task.status === 'succeeded' && task.trackId)
    const previous = completedAiIdsRef.current
    completedAiIdsRef.current = new Set(completed.map(task => task.id))
    if (!previous) return
    const changedIds = new Set(completed.filter(task => !previous.has(task.id)).map(task => task.trackId!))
    if (!changedIds.size) return
    void loadLibraryPage(cloudSourceRef.current, 0)
    void refreshFavorites()
    if (activePlaylistId) void refreshPlaylistTracks(activePlaylistId)
    void Promise.all([...changedIds].map(id => window.api.trackGetDetail(id).catch(() => null))).then(updates => {
      for (const updated of updates) {
        if (!updated) continue
        mergeLibraryTrack(updated)
      }
    })
  }, [aiTasks, aiLoading, aiLoadError, loadLibraryPage, refreshFavorites, refreshPlaylistTracks, activePlaylistId,
    mergeLibraryTrack])

  useEffect(() => window.api.onLibraryChanged(() => {
    void refreshPlaylists()
    void refreshFavorites()
    void refreshAllTracksTotal()
    void loadLibraryPage(cloudSourceRef.current, libraryOffset)
    if (activePlaylistId) void refreshPlaylistTracks(activePlaylistId)
  }), [activePlaylistId, libraryOffset, loadLibraryPage, refreshPlaylists, refreshFavorites,
    refreshAllTracksTotal, refreshPlaylistTracks])

  function playAllFromPlaylist(): void {
    if (playlistTracks.length === 0) return
    replaceQueueAndPlay(playlistTracks)
  }

  function playRandomTwentyFromPlaylist(): void {
    if (playlistTracks.length === 0) return
    replaceQueueAndPlay(pickRandomTracks(playlistTracks, 20))
  }

  function playAllFromFavorites(): void {
    if (favoriteTracks.length === 0) return
    replaceQueueAndPlay(favoriteTracks)
  }

  function playRandomTwentyFromFavorites(): void {
    if (favoriteTracks.length === 0) return
    replaceQueueAndPlay(pickRandomTracks(favoriteTracks, 20))
  }

  async function playAllFromLibrary(sourceId: string): Promise<void> {
    try {
      const all = await window.api.listTracks(sourceId)
      if (all.length > 0) replaceQueueAndPlay(all)
    } catch (reason) {
      setError(messageFrom(reason, '无法载入全部音乐'))
    }
  }

  async function playRandomTwentyFromLibrary(sourceId: string): Promise<void> {
    try {
      const all = await window.api.listTracks(sourceId)
      if (all.length > 0) replaceQueueAndPlay(pickRandomTracks(all, 20))
    } catch (reason) {
      setError(messageFrom(reason, '无法载入全部音乐'))
    }
  }

  async function removeFavorite(trackId: string): Promise<void> {
    try {
      await window.api.favoritesRemove(trackId)
      setFavoriteTracks(tracks => tracks.filter(track => track.id !== trackId))
    } catch (reason) {
      setError(messageFrom(reason, '取消收藏失败'))
    }
  }

  async function toggleCurrentFavorite(): Promise<void> {
    const track = temporaryTrack ?? tracks[currentIndex]
    if (!track) return
    if (favoriteTracks.some(favorite => favorite.id === track.id)) {
      await removeFavorite(track.id)
      return
    }
    try {
      await window.api.favoritesAdd(track.id)
      setFavoriteTracks(favorites => [track, ...favorites.filter(favorite => favorite.id !== track.id)])
    } catch (reason) {
      setError(messageFrom(reason, '收藏失败'))
    }
  }

  useEffect(() => {
    let active = true
    void refreshPlaylists()
    void refreshFavorites()
    void refreshAllTracksTotal()
    void window.api.getSources()
      .then(availableSources => {
        if (active) setSources(availableSources)
      })
      .catch(() => {
        if (active) setError({ title: '无法读取音乐来源' })
      })

    window.api.baiduGetStatus()
      .then(status => {
        setBaiduStatus(status)
        if (status.connected) {
          void loadBaiduDirectory('/')
          void window.api.baiduListRoots().then(setBaiduRoots)
          void loadLibraryPage('baidu', 0)
        }
      })
      .catch(() => setBaiduStatus({ configured: false, connected: false, expiresAt: null }))

    window.api.webdavGetStatus()
      .then(status => {
        setWebdavStatus(status)
        setWebdavConfigForm(form => ({ ...form, url: status.url, username: status.username }))
        if (status.connected) {
          void loadWebdavDirectory('/')
          void window.api.webdavListRoots().then(setWebdavRoots)
        }
      })
      .catch(() => setWebdavStatus({ configured: false, connected: false, url: '', username: '' }))

    const unsubscribe = window.api.onSyncProgress(progress => setSyncProgress(progress))
    return () => {
      active = false
      unsubscribe()
    }
  }, [loadLibraryPage, refreshPlaylists, refreshFavorites, refreshAllTracksTotal])

  useEffect(() => {
    void window.api.updateGetStatus().then(setUpdateSnapshot).catch(() => {})
    return window.api.onUpdateStatus(setUpdateSnapshot)
  }, [])

  useEffect(() => window.api.onOpenSettings(() => {
    setSettingsSection('connections')
    setMainView({ kind: 'settings' })
  }), [])

  // 远程命令必须调用最新状态，而不是首次渲染的闭包；因此用 ref 间接调用。
  const remoteCommandHandler = useRef<(command: RemoteCommand) => void>(() => {})
  remoteCommandHandler.current = (command) => {
    switch (command.action) {
      case 'play':
        replaceQueueAndPlay(command.tracks)
        break
      case 'playSingle':
        playTemporary(command.track)
        break
      case 'appendQueue':
        // 只往队尾追加，不动当前曲目、播放进度和播放状态。
        if (command.tracks.length > 0) {
          setTracks(queue => [...queue, ...command.tracks])
          // 随机播放时把新曲目接在播放顺序末尾，不重新洗牌、不打乱接下来的曲目。
          setPlayOrder(previous => {
            if (!shuffle || previous.length !== tracks.length) return previous
            return [...previous, ...command.tracks.map((_, index) => tracks.length + index)]
          })
        }
        break
      case 'next':
        playNext()
        break
      case 'prev':
        playPrevious()
        break
      case 'togglePlay':
        playerBarRef.current?.togglePlay()
        break
      case 'shuffle':
        handleShuffleChange(!shuffle)
        break
      case 'repeat':
        cycleRepeatMode()
        break
      case 'setVolume':
        playerBarRef.current?.setVolume(command.volume)
        break
      case 'seek':
        playerBarRef.current?.seek(command.positionSec)
        break
    }
    // 确认接收命令，不代表音频已经开始播放。
    if (command.id) void window.api.ackRemoteCommand(command.id)
  }

  useEffect(() => {
    void window.api.queueLoad()
      .then(state => {
        if (state) {
          setTracks(state.tracks)
          setCurrentIndex(state.currentIndex)
          setShuffle(state.shuffle)
          setRepeatMode(state.repeatMode)
          setPlayOrder(state.playOrder)
        }
      })
      .catch(() => undefined)
      .finally(() => setQueueHydrated(true))
  }, [])

  // 先恢复持久化队列，再订阅远程命令，避免冷启动的播放命令被覆盖。
  useEffect(() => {
    if (!queueHydrated) return
    const unsubscribe = window.api.onRemoteCommand(command => remoteCommandHandler.current(command))
    void window.api.markRemotePlaybackReady().catch(() => undefined)
    return unsubscribe
  }, [queueHydrated])

  useEffect(() => {
    setPlayOrder(previous => {
      if (tracks.length === 0) return []
      if (!shuffle) return Array.from({ length: tracks.length }, (_, index) => index)
      const isValid =
        previous.length === tracks.length &&
        new Set(previous).size === tracks.length &&
        previous.every(value => Number.isInteger(value) && value >= 0 && value < tracks.length)
      if (isValid) return previous
      return shuffleOrder(tracks.length, currentIndex)
    })
  }, [tracks.length, shuffle, currentIndex])

  useEffect(() => {
    if (!queueHydrated || tracks.length === 0) return
    const timer = window.setTimeout(() => {
      const snapshot: PlaybackQueueState = { tracks, currentIndex, shuffle, repeatMode, playOrder }
      queueSaveChain.current = queueSaveChain.current
        .catch(() => undefined)
        .then(() => window.api.queueSave(snapshot))
        .catch(() => undefined)
    }, 400)
    return () => window.clearTimeout(timer)
  }, [tracks, currentIndex, shuffle, repeatMode, playOrder, queueHydrated])

  useEffect(() => {
    if (mainView.kind === 'queue' && !temporaryTrack) {
      queueRowRef.current?.scrollIntoView({ block: 'nearest' })
    }
  }, [mainView.kind, currentIndex, temporaryTrack, tracks.length])

  const activeSource = useMemo(
    () => sources.find(source => source.id === activeSourceId),
    [activeSourceId, sources]
  )
  const activePlaylist = useMemo(
    () => playlists.find(playlist => playlist.id === activePlaylistId) ?? null,
    [activePlaylistId, playlists]
  )
  const visibleBaiduEntries = useMemo(
    () => baiduEntries.filter(entry => entry.isDirectory || isAudioFile(entry.name)),
    [baiduEntries]
  )
  const visibleWebdavEntries = useMemo(
    () => webdavEntries.filter(entry => entry.isDirectory || isAudioFile(entry.name)),
    [webdavEntries]
  )
  const visiblePlaylistRows = useMemo(
    () => playlistTracks.filter(track => matchesTrackQuery(track, playlistSearch)),
    [playlistTracks, playlistSearch]
  )

  useEffect(() => {
    setPlaylistSearch('')
  }, [activePlaylistId])

  useEffect(() => {
    if (!activePlaylistId) {
      setPlaylistTracks([])
      return
    }
    void refreshPlaylistTracks(activePlaylistId)
  }, [activePlaylistId, refreshPlaylistTracks])

  useEffect(() => {
    if (mainView.kind === 'favorites') void refreshFavorites()
  }, [mainView.kind, refreshFavorites])

  function replaceQueueAndPlay(queue: Track[]): void {
    requestPlayback()
    setTemporaryTrack(null)
    setTracks(queue)
    setShuffle(false)
    setCurrentIndex(queue.length > 0 ? 0 : -1)
    setPlayOrder(Array.from({ length: queue.length }, (_, index) => index))
  }

  function playQueueIndex(index: number): void {
    if (index < 0 || index >= tracks.length) return
    requestPlayback()
    setTemporaryTrack(null)
    setCurrentIndex(index)
    if (shuffle) setPlayOrder(shuffleOrder(tracks.length, index))
  }

  function playTemporary(track: Track): void {
    requestPlayback()
    setTemporaryTrack(track)
  }

  function addTrackToQueue(track: Track): void {
    setTracks(queue => [...queue, track])
  }

  function playTrackNext(track: Track): void {
    setTracks(queue => {
      const insertAt = currentIndex >= 0 ? Math.min(currentIndex + 1, queue.length) : 0
      return [...queue.slice(0, insertAt), track, ...queue.slice(insertAt)]
    })
    if (currentIndex < 0) setCurrentIndex(0)
  }

  function removeTrackFromQueue(index: number): void {
    const nextTracks = tracks.filter((_, queueIndex) => queueIndex !== index)
    setTracks(nextTracks)
    setCurrentIndex(activeIndex => {
      if (activeIndex > index) return activeIndex - 1
      if (activeIndex === index) return nextTracks.length === 0 ? -1 : Math.min(index, nextTracks.length - 1)
      return activeIndex
    })
    if (nextTracks.length === 0) {
      queueSaveChain.current = queueSaveChain.current
        .catch(() => undefined)
        .then(() => window.api.queueSave({ tracks: [], currentIndex: -1, shuffle, repeatMode, playOrder: [] }))
        .catch(() => undefined)
    }
  }

  async function showTrackContextMenu(
    track: Track,
    options: { queueIndex?: number; playlistId?: string } = {}
  ): Promise<void> {
    const action = await window.api.trackContextMenu({
      playlists: playlists.map(({ id, name }) => ({ id, name })),
      canRemoveFromQueue: options.queueIndex !== undefined,
      canRemoveFromPlaylist: options.playlistId !== undefined
    })
    if (!action) return
    handleTrackMenuAction(track, action, options)
  }

  function handleTrackMenuAction(
    track: Track,
    action: TrackContextMenuAction,
    options: { queueIndex?: number; playlistId?: string }
  ): void {
    if (action.type === 'play') {
      if (options.queueIndex !== undefined) playQueueIndex(options.queueIndex)
      else playTemporary(track)
    } else if (action.type === 'playNext') {
      playTrackNext(track)
    } else if (action.type === 'addToQueue') {
      addTrackToQueue(track)
    } else if (action.type === 'showDetails') {
      openTrackDetail(track)
    } else if (action.type === 'removeFromQueue' && options.queueIndex !== undefined) {
      removeTrackFromQueue(options.queueIndex)
    } else if (action.type === 'removeFromPlaylist' && options.playlistId) {
      void window.api.playlistRemoveTrack(options.playlistId, track.id)
        .then(async () => {
          await refreshPlaylistTracks(options.playlistId!)
          await refreshPlaylists()
        })
        .catch(reason => setError(messageFrom(reason, '无法从歌单移除曲目')))
    } else if (action.type === 'addToPlaylist') {
      void window.api.playlistAddTrack(action.playlistId, track.id)
        .then(refreshPlaylists)
        .catch(reason => setError(messageFrom(reason, '添加到歌单失败')))
    }
  }

  function openTrackDetail(track: Track): void {
    setDetailTrack(track)
    setMainView(previous => ({
      kind: 'trackDetail',
      trackId: track.id,
      returnTo: previous.kind === 'trackDetail' ? previous.returnTo : previous
    }))
  }

  async function openTrackById(id: string): Promise<void> {
    const track = await window.api.trackGetDetail(id)
    if (!track) throw new Error('曲目不在音乐库中')
    openTrackDetail(track)
  }

  function openAiSettings(): void {
    setSettingsSection('ai')
    setMainView({ kind: 'settings' })
  }

  function requestPlayback(): void {
    setPlaybackRequest(request => request + 1)
  }

  function playNext(): void {
    if (temporaryTrack) setTemporaryTrack(null)
    if (tracks.length === 0 || currentIndex < 0) return
    const order = shuffle ? playOrder : Array.from({ length: tracks.length }, (_, index) => index)
    const position = order.indexOf(currentIndex)
    if (position >= 0 && position < order.length - 1) {
      requestPlayback()
      setCurrentIndex(order[position + 1])
      return
    }
    if (repeatMode === 'all' && order.length > 0) {
      requestPlayback()
      setCurrentIndex(order[0])
    }
  }

  function playPrevious(): void {
    if (temporaryTrack) setTemporaryTrack(null)
    if (tracks.length === 0 || currentIndex < 0) return
    const order = shuffle ? playOrder : Array.from({ length: tracks.length }, (_, index) => index)
    const position = order.indexOf(currentIndex)
    if (position > 0) {
      requestPlayback()
      setCurrentIndex(order[position - 1])
    }
  }

  function handleShuffleChange(enabled: boolean): void {
    setShuffle(enabled)
    if (tracks.length === 0) return
    setPlayOrder(
      enabled
        ? shuffleOrder(tracks.length, currentIndex)
        : Array.from({ length: tracks.length }, (_, index) => index)
    )
  }

  function handleTemporaryEnded(): void {
    setTemporaryTrack(null)
    requestPlayback()
  }

  function cycleRepeatMode(): void {
    setRepeatMode(mode => mode === 'off' ? 'all' : mode === 'all' ? 'one' : 'off')
  }

  function playLibraryTrack(pageLocalIndex: number): void {
    if (pageLocalIndex < 0 || pageLocalIndex >= libraryTracks.length) return
    const track = libraryTracks[pageLocalIndex]
    if (track) playTemporary(track)
  }

  async function chooseLocalTracks(): Promise<void> {
    setIsChoosing(true)
    setError(null)
    try {
      const selected = await window.api.openLocalTracks()
      setLocalTracks(selected)
      if (selected.length > 0) replaceQueueAndPlay(selected)
      void refreshAllTracksTotal()
    } catch (reason) {
      setError(messageFrom(reason, '无法打开所选音乐，请重试'))
    } finally {
      setIsChoosing(false)
    }
  }

  async function loadBaiduDirectory(path: string): Promise<void> {
    const seq = ++baiduDirSeq.current
    setIsBaiduBusy(true)
    setBaiduDirectoryError(null)
    try {
      const entries = await window.api.baiduListDirectory(path)
      if (seq !== baiduDirSeq.current) return
      setBaiduEntries(entries)
      setBaiduPath(path)
      setImportPlaylistName(folderName(path))
    } catch (reason) {
      if (seq === baiduDirSeq.current) setBaiduDirectoryError({ ...messageFrom(reason, '无法读取百度网盘目录'), path })
    } finally {
      if (seq === baiduDirSeq.current) setIsBaiduBusy(false)
    }
  }

  async function loginBaidu(): Promise<void> {
    setIsBaiduBusy(true)
    setError(null)
    try {
      const status = await window.api.baiduLogin()
      setBaiduStatus(status)
      if (status.connected) {
        await loadBaiduDirectory('/')
        setBaiduRoots(await window.api.baiduListRoots())
        await loadLibraryPage('baidu', 0)
      }
    } catch (reason) {
      setError(messageFrom(reason, '百度网盘登录失败'))
    } finally {
      setIsBaiduBusy(false)
    }
  }

  async function logoutBaidu(): Promise<void> {
    setIsBaiduBusy(true)
    setError(null)
    try {
      setBaiduStatus(await window.api.baiduLogout())
      setBaiduEntries([])
      setBaiduPath('/')
      setBaiduRoots([])
      setLibraryTracks([])
      setLibraryTotal(0)
    } catch (reason) {
      setError(messageFrom(reason, '退出百度网盘失败'))
    } finally {
      setIsBaiduBusy(false)
    }
  }

  async function importCurrentDirectory(): Promise<void> {
    setIsBaiduBusy(true)
    setError(null)
    setSyncProgress(null)
    setLastSyncResult(null)
    try {
      const result = await window.api.baiduImportDirectory(baiduPath, importPlaylistName)
      setLastSyncResult(result)
      setBaiduRoots(await window.api.baiduListRoots())
      await refreshPlaylists()
      void refreshAllTracksTotal()
      await loadLibraryPage('baidu', 0)
      setMainView({ kind: 'playlist', playlistId: result.playlistId })
    } catch (reason) {
      setError(messageFrom(reason, '导入百度目录失败'))
    } finally {
      setIsBaiduBusy(false)
      setSyncProgress(null)
    }
  }

  async function resyncRoot(rootPath: string): Promise<void> {
    setIsBaiduBusy(true)
    setError(null)
    setSyncProgress(null)
    setLastSyncResult(null)
    try {
      const result = await window.api.baiduResyncDirectory(rootPath)
      setLastSyncResult(result)
      setBaiduRoots(await window.api.baiduListRoots())
      await refreshPlaylists()
      void refreshAllTracksTotal()
      await loadLibraryPage('baidu', 0)
      if (activePlaylistId) await refreshPlaylistTracks(activePlaylistId)
    } catch (reason) {
      setError(messageFrom(reason, '更新百度目录失败'))
    } finally {
      setIsBaiduBusy(false)
      setSyncProgress(null)
    }
  }

  async function downloadCloudEntry(sourceId: CloudSourceId, entry: CloudEntry): Promise<void> {
    if (entry.isDirectory) return
    const setBusy = sourceId === 'baidu' ? setIsBaiduBusy : setIsWebdavBusy
    setBusy(true)
    setError(null)
    try {
      await window.api.cloudDownload({ sourceId, entry })
    } catch (reason) {
      setError(messageFrom(reason, '下载文件失败'))
    } finally {
      setBusy(false)
    }
  }

  async function showCloudEntryContextMenu(sourceId: CloudSourceId, entry: CloudEntry): Promise<void> {
    if (entry.isDirectory) return
    try {
      const action = await window.api.cloudEntryContextMenu({ sourceId, entry })
      if (action?.type === 'download') await downloadCloudEntry(sourceId, entry)
    } catch (reason) {
      setError(messageFrom(reason, '无法打开文件菜单'))
    }
  }

  async function openBaiduEntry(entry: CloudEntry): Promise<void> {
    if (entry.isDirectory) {
      await loadBaiduDirectory(entry.path)
      return
    }

    setIsBaiduBusy(true)
    setError(null)
    try {
      const track = await window.api.baiduCreateTrack(entry)
      playTemporary(track)
    } catch (reason) {
      setError(messageFrom(reason, '无法播放该百度网盘音频'))
    } finally {
      setIsBaiduBusy(false)
    }
  }

  async function loadWebdavDirectory(path: string): Promise<void> {
    const seq = ++webdavDirSeq.current
    setIsWebdavBusy(true)
    setWebdavDirectoryError(null)
    try {
      const entries = await window.api.webdavListDirectory(path)
      if (seq !== webdavDirSeq.current) return
      setWebdavEntries(entries)
      setWebdavPath(path)
      setWebdavImportName(folderName(path, 'WebDAV'))
    } catch (reason) {
      if (seq === webdavDirSeq.current) setWebdavDirectoryError({ ...messageFrom(reason, '无法读取 WebDAV 目录'), path })
    } finally {
      if (seq === webdavDirSeq.current) setIsWebdavBusy(false)
    }
  }

  async function disconnectWebdav(): Promise<void> {
    setIsWebdavBusy(true)
    setError(null)
    try {
      setWebdavStatus(await window.api.webdavDisconnect())
      setWebdavEntries([])
      setWebdavPath('/')
      setWebdavRoots([])
      setWebdavConfigForm({ url: '', username: '', password: '' })
      setLibraryTracks([])
      setLibraryTotal(0)
    } catch (reason) {
      setError(messageFrom(reason, '断开 WebDAV 失败'))
    } finally {
      setIsWebdavBusy(false)
    }
  }

  async function saveWebdavConfig(): Promise<boolean> {
    setIsWebdavBusy(true)
    setError(null)
    try {
      const status = await window.api.webdavSaveConfig({
        url: webdavConfigForm.url.trim(),
        username: webdavConfigForm.username.trim(),
        password: webdavConfigForm.password
      })
      setWebdavStatus(status)
      if (status.connected) {
        setWebdavConfigForm(form => ({ ...form, password: '' }))
        await loadWebdavDirectory('/')
        setWebdavRoots(await window.api.webdavListRoots())
        await loadLibraryPage('quark', 0)
      }
      return status.connected
    } catch {
      return false
    } finally {
      setIsWebdavBusy(false)
    }
  }

  async function importWebdavDirectory(): Promise<void> {
    setIsWebdavBusy(true)
    setError(null)
    setSyncProgress(null)
    setLastSyncResult(null)
    try {
      const result = await window.api.webdavImportDirectory(webdavPath, webdavImportName)
      setLastSyncResult(result)
      setWebdavRoots(await window.api.webdavListRoots())
      await refreshPlaylists()
      void refreshAllTracksTotal()
      await loadLibraryPage('quark', 0)
      setMainView({ kind: 'playlist', playlistId: result.playlistId })
    } catch (reason) {
      setError(messageFrom(reason, '导入 WebDAV 目录失败'))
    } finally {
      setIsWebdavBusy(false)
      setSyncProgress(null)
    }
  }

  async function resyncWebdavRoot(rootPath: string): Promise<void> {
    setIsWebdavBusy(true)
    setError(null)
    setSyncProgress(null)
    setLastSyncResult(null)
    try {
      const result = await window.api.webdavResyncDirectory(rootPath)
      setLastSyncResult(result)
      setWebdavRoots(await window.api.webdavListRoots())
      await refreshPlaylists()
      void refreshAllTracksTotal()
      await loadLibraryPage('quark', 0)
      if (activePlaylistId) await refreshPlaylistTracks(activePlaylistId)
    } catch (reason) {
      setError(messageFrom(reason, '更新 WebDAV 目录失败'))
    } finally {
      setIsWebdavBusy(false)
      setSyncProgress(null)
    }
  }

  async function openWebdavEntry(entry: CloudEntry): Promise<void> {
    if (entry.isDirectory) {
      await loadWebdavDirectory(entry.path)
      return
    }

    setIsWebdavBusy(true)
    setError(null)
    try {
      const track = await window.api.webdavCreateTrack(entry)
      playTemporary(track)
    } catch (reason) {
      setError(messageFrom(reason, '无法播放该 WebDAV 音频'))
    } finally {
      setIsWebdavBusy(false)
    }
  }

  async function savePlaylistDraft(): Promise<void> {
    const draft = playlistDraft
    const name = draft?.name.trim()
    if (!draft || !name || draft.busy) return
    setPlaylistDraft({ ...draft, busy: true, error: null })
    const metadata = {
      coverUrl: draft.coverUrl.trim() || null,
      description: draft.description.trim() || null
    }
    try {
      const saved = draft.id
        ? await window.api.playlistUpdate(draft.id, { name, ...metadata })
        : await window.api.playlistCreate(name, metadata)
      setPlaylistDraft(null)
      await refreshPlaylists()
      if (!draft.id) setMainView({ kind: 'playlist', playlistId: saved.id })
    } catch (reason) {
      // 去掉 Electron 的 "Error invoking remote method '…':" 前缀，直接显示服务端的校验原因。
      const detail = reason instanceof Error
        ? reason.message.replace(/^Error invoking remote method '[^']*': (?:Error: )?/, '')
        : ''
      setPlaylistDraft({
        ...draft,
        busy: false,
        error: { title: '未能保存歌单', message: detail || problemHint(reason) }
      })
    }
  }

  async function addCurrentTrackToPlaylist(playlistId: string): Promise<void> {
    const track = temporaryTrack ?? tracks[currentIndex]
    if (!track) return
    try {
      await window.api.playlistAddTrack(playlistId, track.id)
      await refreshPlaylists()
    } catch (reason) {
      setError(messageFrom(reason, '添加到歌单失败'))
    }
  }

  async function deletePlaylist(id: string): Promise<void> {
    try {
      await window.api.playlistDelete(id)
      if (activePlaylistId === id) setMainView({ kind: 'queue' })
      await refreshPlaylists()
    } catch (reason) {
      setError(messageFrom(reason, '无法删除歌单'))
    }
  }

  function sourceStatus(source: LibrarySource): string | null {
    if (source.type === 'local') return null
    if (source.type === 'quark') {
      if (!webdavStatus) return '检查中'
      return webdavStatus.connected ? '已连接' : '未连接'
    }
    if (!baiduStatus) return '检查中'
    return baiduStatus.connected ? '已连接' : '未连接'
  }

  const isLocal = mainView.kind === 'source' && activeSourceId === 'local'
  const isBaidu = mainView.kind === 'source' && activeSourceId === 'baidu'
  const isQuark = mainView.kind === 'source' && activeSourceId === 'quark'
  const isAll = mainView.kind === 'source' && activeSourceId === 'all'
  const isPlaylistView = mainView.kind === 'playlist'
  const isFavoritesView = mainView.kind === 'favorites'
  const currentTrack = temporaryTrack ?? tracks[currentIndex]
  const currentTrackId = currentTrack?.id ?? null
  const detailReturnView = mainView.kind === 'trackDetail' ? mainView.returnTo : null

  // 底部封面与手动识别均按当前 id 获取详情；切歌后立即清空，拒绝旧请求回写。
  useEffect(() => {
    let active = true
    setCurrentTrackDetail(null)
    if (!currentTrackId) return () => { active = false }
    void window.api.trackGetDetail(currentTrackId).then(detail => {
      if (active) setCurrentTrackDetail(detail)
    }).catch(() => undefined)
    return () => { active = false }
  }, [currentTrackId])

  // 只有 audio 的实际 playing 事件会更新 playingTrack；服务端负责开关、去重及防覆盖。
  useEffect(() => {
    if (!autoIdentifyEnabled || !playingTrack || playingTrack.identified || currentTrackDetail?.identified) return
    setAutoIdentifyError(null)
    setAutoIdentifyFeedback({ trackId: playingTrack.id, text: '正在自动识别…' })
    let active = true
    void window.api.desktopAutoIdentifyPlaying(playingTrack.id).then(mutation => {
      if (!active) return
      if (mutation.track) mergeLibraryTrack(mutation.track)
      const pending = mutation.state.pending.some(item => item.trackId === playingTrack.id)
      const noMatch = mutation.state.noMatch.some(item => item.trackId === playingTrack.id)
      setAutoIdentifyUncertainId(pending ? playingTrack.id : null)
      setAutoIdentifyFeedback({ trackId: playingTrack.id,
        text: mutation.track ? '自动识别成功' : pending ? '自动识别待确认' : noMatch ? '自动识别无匹配' : '自动识别未完成，可重试' })
    }).catch(error => {
      // 后台识别失败不影响播放，但保留超时/网络原因；重播其他曲目后再回来可重试。
      if (!active) return
      setAutoIdentifyError(error instanceof Error ? error.message : '本次后台识别未完成，请稍后重试。')
      setAutoIdentifyFeedback({ trackId: playingTrack.id, text: '自动识别失败，详见设置' })
    })
    return () => {
      active = false
      setAutoIdentifyFeedback(current => current?.trackId === playingTrack.id && current.text === '正在自动识别…' ? null : current)
    }
  }, [autoIdentifyEnabled, playingTrack, currentTrackDetail?.identified, mergeLibraryTrack])

  // Report playback state so main can record play history.
  useEffect(() => {
    void window.api.pushPlaybackState({
      isPlaying,
      currentTrack: currentTrack ?? null,
      queueLength: tracks.length,
      currentIndex,
      shuffle,
      repeatMode,
      volume,
      positionSec,
      durationSec
    })
  }, [isPlaying, currentTrack, tracks.length, currentIndex, shuffle, repeatMode, volume, positionSec, durationSec])

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="window-drag-region" />
        <div className="brand">
          <img className="brand-mark" src="./corner-logo.png" alt="" aria-hidden="true" />
          <span>corner</span>
        </div>

        <p className="sidebar-label">音乐来源</p>
        <nav className="source-nav" aria-label="音乐来源">
          {sources.map(source => {
            const status = sourceStatus(source)
            return (
              <button
                key={source.id}
                className={`source-button ${mainView.kind === 'source' && source.id === activeSourceId ? 'active' : ''}`}
                onClick={() => setMainView({ kind: 'source', sourceId: source.id })}
              >
                <span className={`source-icon source-${source.type}`} aria-hidden="true">
                  {sourceIcon[source.type]}
                </span>
                <span>{source.name}</span>
                {status && <span className="source-status">{status}</span>}
              </button>
            )
          })}
        </nav>

        <p className="sidebar-label">播放</p>
        <nav className="playlist-nav" aria-label="当前播放列表">
          <button
            className={`source-button ${mainView.kind === 'queue' ? 'active' : ''}`}
            onClick={() => setMainView({ kind: 'queue' })}
          >
            <span className="source-icon source-local" aria-hidden="true">≡</span>
            <span>播放列表</span>
            <span className="source-status">{tracks.length}</span>
          </button>
        </nav>

        <p className="sidebar-label">发现</p>
        <nav className="source-nav" aria-label="发现">
          <button type="button" className={`source-button ${mainView.kind === 'ai' ? 'active' : ''}`}
            aria-current={mainView.kind === 'ai' ? 'page' : undefined} onClick={() => setMainView({ kind: 'ai' })}>
            <span className="source-icon source-local" aria-hidden="true">✦</span>
            <span>AI 检索</span>
            {runningAiTasks.length > 0 && <span className="source-status ai-nav-count" title="进行中的检索">{runningAiTasks.length} 进行中</span>}
          </button>
        </nav>

        <p className="sidebar-label">歌单</p>
        <div className="playlist-create-row">
          <button className="quiet-button" onClick={() => setPlaylistDraft({
            id: null, name: '', coverUrl: '', description: '', busy: false, error: null
          })}>
            ＋ 新建歌单
          </button>
        </div>
        <nav className="playlist-nav playlist-list" aria-label="歌单">
          <button
            className={`source-button native-playlist ${isAll ? 'active' : ''}`}
            onClick={() => setMainView({ kind: 'source', sourceId: 'all' })}
          >
            <span className="source-icon source-local" aria-hidden="true">♬</span>
            <span>所有歌曲</span>
            <span className="native-badge">系统</span>
            <span className="source-status">{allTracksTotal}</span>
          </button>
          <button
            className={`source-button native-playlist ${mainView.kind === 'favorites' ? 'active' : ''}`}
            onClick={() => setMainView({ kind: 'favorites' })}
          >
            <span className="source-icon source-local" aria-hidden="true">❤</span>
            <span>我喜欢</span>
            <span className="native-badge">系统</span>
            <span className="source-status">{favoriteTracks.length}</span>
          </button>
          {playlists.map(playlist => (
            <div
              key={playlist.id}
              className={`playlist-row ${activePlaylistId === playlist.id ? 'active' : ''}`}
            >
              <button
                className="source-button"
                onClick={() => setMainView({ kind: 'playlist', playlistId: playlist.id })}
              >
                <span className="source-icon source-local" aria-hidden="true">♫</span>
                <span>{playlist.name}</span>
                <span className="source-status">{playlist.trackCount}</span>
              </button>
              <button
                className="playlist-delete"
                type="button"
                aria-label={`删除歌单 ${playlist.name}`}
                title="删除歌单"
                onClick={event => {
                  event.stopPropagation()
                  setPlaylistToDelete(playlist)
                }}
              >
                ×
              </button>
            </div>
          ))}
        </nav>

        <button
          type="button"
          className={`source-button sidebar-settings ${mainView.kind === 'settings' ? 'active' : ''}`}
          onClick={() => {
            setSettingsSection('connections')
            setMainView({ kind: 'settings' })
          }}
        >
          <span className="source-icon source-local" aria-hidden="true">⚙</span>
          <span>设置</span>
          <span className="source-status">⌘,</span>
        </button>

        <div className="sidebar-footer">
          <span className="status-dot" />
          本地音乐索引
        </div>
      </aside>

      <main className="main-content">
        <div className="window-drag-region main-window-drag-region" />
        <header className="content-header">
          <div>
            <p className="eyebrow">
              {mainView.kind === 'settings'
                ? '偏好设置'
                : mainView.kind === 'ai' ? '发现'
                : mainView.kind === 'queue'
                  ? '播放列表'
                  : mainView.kind === 'favorites'
                    ? '收藏'
                    : isPlaylistView
                      ? '歌单'
                      : mainView.kind === 'trackDetail'
                        ? '曲目详情'
                        : '音乐库'}
            </p>
            <h1>
              {mainView.kind === 'settings'
                ? SETTINGS_TITLES[settingsSection]
                : mainView.kind === 'ai' ? 'AI 检索'
                : mainView.kind === 'queue'
                  ? '当前播放'
                  : mainView.kind === 'favorites'
                    ? '我喜欢'
                    : isPlaylistView
                      ? activePlaylist?.name ?? '歌单'
                      : mainView.kind === 'trackDetail'
                        ? detailTrack?.title ?? '曲目'
                        : isAll
                          ? '所有音乐'
                          : activeSource?.name ?? '音乐'}
            </h1>
          </div>
          {mainView.kind === 'ai' && (
            <div className="header-actions">
              <button type="button" className="quiet-button" onClick={openAiSettings}>大模型设置</button>
              <button type="button" className="primary-button" onClick={() => setShowTrackPicker(true)}>检索曲目</button>
            </div>
          )}
          {isLocal && (
            <button className="primary-button" onClick={() => void chooseLocalTracks()} disabled={isChoosing}>
              <span aria-hidden="true">＋</span>
              {isChoosing ? '正在选择…' : '选择音乐'}
            </button>
          )}
          {isBaidu && (
            <button className="quiet-button" onClick={() => {
              setSettingsSection('connections')
              setMainView({ kind: 'settings' })
            }}>连接设置</button>
          )}
          {isQuark && (
            <button className="quiet-button" onClick={() => {
              setSettingsSection('connections')
              setMainView({ kind: 'settings' })
            }}>连接设置</button>
          )}
        </header>

        {syncProgress?.phase === 'scanning' && (
          <div className="sync-banner" role="status" title={syncProgress.currentPath}>
            正在扫描 {syncProgress.currentPath} · 已处理 {syncProgress.tracksUpserted} 首
          </div>
        )}
        {lastSyncResult && (
          <div className="sync-result-link" role="status">
            <span>音乐库已更新 · 新增 {lastSyncResult.added} · 更新 {lastSyncResult.updated} · 移除 {lastSyncResult.removed}</span>
            <button type="button" className="quiet-button" onClick={() => setShowSyncResult(true)}>查看详情</button>
            <button type="button" className="notice-close" aria-label="关闭同步结果提示" onClick={() => setLastSyncResult(null)}>×</button>
          </div>
        )}

        <section className="library-content" key={mainView.kind === 'source' ? mainView.sourceId : mainView.kind === 'playlist' ? mainView.playlistId : mainView.kind}>
          {mainView.kind === 'ai' && (
            <AiSearchCenter key={aiRunningView} initialTab={mainView.history ? 'history' : 'running'}
              tasks={aiTasks} loading={aiLoading} loadError={aiLoadError}
              onRefresh={refreshAiTasks} onOpenTrack={openTrackById} onOpenSettings={openAiSettings} />
          )}
          {mainView.kind === 'settings' && (
            <SettingsPanel
              section={settingsSection}
              onSectionChange={setSettingsSection}
              baiduStatus={baiduStatus}
              baiduBusy={isBaiduBusy}
              onBaiduLogin={() => void loginBaidu()}
              onBaiduLogout={() => void logoutBaidu()}
              autoIdentificationEnabled={autoIdentifyEnabled}
              autoIdentificationBusy={autoIdentifyBusy}
              autoIdentificationError={autoIdentifyError}
              onAutoIdentificationChange={enabled => void changeAutoIdentification(enabled)}
              onAutoIdentificationRetry={() => void loadAutoIdentification()}
              webdavStatus={webdavStatus}
              webdavBusy={isWebdavBusy}
              webdavForm={webdavConfigForm}
              onWebdavFormChange={setWebdavConfigForm}
              onWebdavSave={saveWebdavConfig}
              onWebdavDisconnect={() => void disconnectWebdav()}
              updateSnapshot={updateSnapshot}
              updateBusy={updateBusy}
              onUpdateCheck={() => void window.api.updateCheck().then(setUpdateSnapshot)}
              onUpdateDownload={() => void window.api.updateDownload().then(setUpdateSnapshot)}
              onUpdateInstall={() => void window.api.updateInstall()}
            />
          )}

          {detailReturnView && detailTrack && (
            <TrackDetail key={detailTrack.id}
              track={detailTrack}
              tasks={aiTasks}
              onRefreshTasks={refreshAiTasks}
              onOpenTasks={history => setMainView({ kind: 'ai', history })}
              onBack={() => setMainView(detailReturnView)}
              onPlay={() => playTemporary(detailTrack)}
              onLibraryChanged={updated => {
                if (updated) mergeLibraryTrack(updated)
                void loadLibraryPage(cloudSourceRef.current, libraryOffset)
              }}
            />
          )}

          {mainView.kind === 'queue' && (
            <div className="library-panel playlist-panel">
              <div className="panel-header-row">
                <p className="panel-title">{tracks.length} 首 · 当前播放列表</p>
                <div className="queue-controls">
                  <button
                    className={`quiet-button ${shuffle ? 'active-toggle' : ''}`}
                    onClick={() => handleShuffleChange(!shuffle)}
                    disabled={tracks.length < 2}
                  >
                    {shuffle ? '随机播放' : '顺序播放'}
                  </button>
                  <button className="quiet-button" onClick={cycleRepeatMode} disabled={tracks.length === 0}>
                    {repeatMode === 'off' ? '不循环' : repeatMode === 'all' ? '列表循环' : '单曲循环'}
                  </button>
                </div>
              </div>
              <div className="track-table" role="table" aria-label="当前播放列表">
                <div className="track-table-header" role="row">
                  <span>#</span><span>标题</span><span>来源</span>
                </div>
                {tracks.map((track, index) => (
                  <button
                    key={`${track.id}-${index}`}
                    ref={index === currentIndex ? queueRowRef : undefined}
                    className={`track-row ${index === currentIndex ? 'selected' : ''}`}
                    onClick={() => playQueueIndex(index)}
                    onContextMenu={event => {
                      event.preventDefault()
                      void showTrackContextMenu(track, { queueIndex: index })
                    }}
                    aria-label={`${track.title}，${trackSourceLabel(track.sourceId)}`}
                    role="row"
                  >
                    <span className="track-number">{index === currentIndex && !temporaryTrack ? '▶' : index + 1}</span>
                    <span className="track-name-cell">
                      <span className="track-name">{track.title}</span>
                      <span className="track-artist">{track.artist ?? trackSourceLabel(track.sourceId)}</span>
                    </span>
                    <span className="track-source">{trackSourceLabel(track.sourceId)}</span>
                  </button>
                ))}
                {tracks.length === 0 && <div className="directory-empty">播放列表还是空的。</div>}
              </div>
            </div>
          )}

          {isPlaylistView && (
            <div className="library-panel playlist-panel">
              {(activePlaylist?.coverUrl || activePlaylist?.description) && (
                <div className="playlist-meta">
                  {activePlaylist?.coverUrl && (
                    <img className="playlist-meta-cover" src={activePlaylist.coverUrl} alt="" />
                  )}
                  {activePlaylist?.description && (
                    <p className="playlist-meta-description">{activePlaylist.description}</p>
                  )}
                </div>
              )}
              <div className="panel-header-row playlist-panel-header">
                <p className="panel-title">
                  {playlistTracks.length} 首
                  {playlistSearch.trim() && visiblePlaylistRows.length !== playlistTracks.length
                    ? ` · 显示 ${visiblePlaylistRows.length}`
                    : ''}
                </p>
                <div className="playlist-actions">
                  <button
                    className="primary-button"
                    onClick={playAllFromPlaylist}
                    disabled={playlistTracks.length === 0}
                  >
                    全部播放
                  </button>
                  <button
                    className="quiet-button"
                    onClick={playRandomTwentyFromPlaylist}
                    disabled={playlistTracks.length === 0}
                  >
                    随机选择20首
                  </button>
                  <button type="button" className="quiet-button" disabled={!activePlaylist} onClick={() => {
                    if (activePlaylist) {
                      setPlaylistDraft({
                        id: activePlaylist.id,
                        name: activePlaylist.name,
                        coverUrl: activePlaylist.coverUrl ?? '',
                        description: activePlaylist.description ?? '',
                        busy: false,
                        error: null
                      })
                    }
                  }}>编辑歌单</button>
                  <button
                    className="quiet-button danger"
                    disabled={!activePlaylist}
                    onClick={() => activePlaylist && setPlaylistToDelete(activePlaylist)}
                  >
                    删除歌单
                  </button>
                  <SearchField
                    value={playlistSearch}
                    onChange={setPlaylistSearch}
                    placeholder="搜索歌单内曲目…"
                    aria-label="搜索歌单"
                  />
                </div>
              </div>
              <div className="track-table with-actions" role="table" aria-label="歌单曲目">
                <div className="track-table-header" role="row">
                  <span>#</span><span>标题</span><span>来源</span>
                </div>
                {visiblePlaylistRows.map((track, rowIndex) => (
                  <div
                    key={track.id}
                    className={`track-row ${track.id === currentTrackId ? 'selected' : ''}`}
                    role="row"
                    tabIndex={0}
                    onClick={() => openTrackDetail(track)}
                    onContextMenu={event => {
                      event.preventDefault()
                      if (activePlaylistId) void showTrackContextMenu(track, { playlistId: activePlaylistId })
                    }}
                    aria-label={`${track.title}，${trackSourceLabel(track.sourceId)}`}
                    onKeyDown={event => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault()
                        openTrackDetail(track)
                      }
                    }}
                  >
                    <span className="track-number">{track.id === currentTrackId ? '▶' : rowIndex + 1}</span>
                    <span className="track-name-cell">
                      <span className="track-name">{track.title}</span>
                      <span className="track-artist">{trackSourceLabel(track.sourceId)}</span>
                    </span>
                    <span className="track-source">{trackSourceLabel(track.sourceId)}</span>
                    <button
                      className="row-play-button"
                      aria-label={`播放 ${track.title}`}
                      onClick={event => {
                        event.stopPropagation()
                        playTemporary(track)
                      }}
                    >
                      ▶
                    </button>
                  </div>
                ))}
                {playlistTracks.length === 0 && <div className="directory-empty">歌单中还没有曲目。</div>}
                {playlistTracks.length > 0 && visiblePlaylistRows.length === 0 && (
                  <div className="directory-empty">没有匹配的曲目。</div>
                )}
              </div>
            </div>
          )}

          {isFavoritesView && (
            <div className="library-panel playlist-panel">
              <div className="panel-header-row playlist-panel-header">
                <p className="panel-title">{favoriteTracks.length} 首 · 我喜欢的音乐</p>
                <div className="playlist-actions">
                  <button
                    className="primary-button"
                    onClick={playAllFromFavorites}
                    disabled={favoriteTracks.length === 0}
                  >
                    全部播放
                  </button>
                  <button
                    className="quiet-button"
                    onClick={playRandomTwentyFromFavorites}
                    disabled={favoriteTracks.length === 0}
                  >
                    随机选择20首
                  </button>
                </div>
              </div>
              <div className="track-table with-actions favorite-table" role="table" aria-label="我喜欢的音乐">
                <div className="track-table-header" role="row">
                  <span>#</span><span>标题</span><span>来源</span>
                </div>
                {favoriteTracks.map((track, rowIndex) => (
                  <div
                    key={track.id}
                    className={`track-row ${track.id === currentTrackId ? 'selected' : ''}`}
                    role="row"
                    tabIndex={0}
                    onClick={() => openTrackDetail(track)}
                    onKeyDown={event => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault()
                        openTrackDetail(track)
                      }
                    }}
                    aria-label={`${track.title}，${trackSourceLabel(track.sourceId)}`}
                  >
                    <span className="track-number">{track.id === currentTrackId ? '▶' : rowIndex + 1}</span>
                    <span className="track-name-cell">
                      <span className="track-name">{track.title}</span>
                      <span className="track-artist">
                        {track.artist ?? trackSourceLabel(track.sourceId)}
                        {track.durationSec != null ? ` · ${formatDuration(track.durationSec)}` : ''}
                      </span>
                    </span>
                    <span className="track-source">{trackSourceLabel(track.sourceId)}</span>
                    <button
                      className="row-play-button"
                      aria-label={`播放 ${track.title}`}
                      onClick={event => {
                        event.stopPropagation()
                        playTemporary(track)
                      }}
                    >
                      ▶
                    </button>
                    <button
                      className="quiet-button danger row-remove-button"
                      aria-label={`取消收藏 ${track.title}`}
                      onClick={event => {
                        event.stopPropagation()
                        void removeFavorite(track.id)
                      }}
                    >
                      取消收藏
                    </button>
                  </div>
                ))}
                {favoriteTracks.length === 0 && <div className="directory-empty">还没有喜欢的歌曲。</div>}
              </div>
            </div>
          )}

          {isAll && (
            <div className="library-panel playlist-panel">
              <div className="panel-header-row playlist-panel-header">
                <div>
                  <p className="panel-title">全部音乐（{libraryTotal} 首）</p>
                </div>
                <div className="playlist-actions">
                  <button
                    className="primary-button"
                    onClick={() => void playAllFromLibrary('all')}
                    disabled={libraryTotal === 0}
                  >
                    全部播放
                  </button>
                  <button
                    className="quiet-button"
                    onClick={() => void playRandomTwentyFromLibrary('all')}
                    disabled={libraryTotal === 0}
                  >
                    随机选择20首
                  </button>
                  <div className="filter-chips" role="group" aria-label="识别状态筛选">
                    {([['all', '全部'], ['identified', '已识别'], ['unidentified', '未识别']] as const).map(([value, label]) => (
                      <button key={value} type="button" aria-pressed={identifiedFilter === value}
                        onClick={() => changeIdentifiedFilter(value)}>{label}</button>
                    ))}
                  </div>
                  <SearchField
                    value={librarySearch}
                    onChange={setLibrarySearch}
                    placeholder="搜索标题…"
                    aria-label="搜索全部音乐"
                    debounceMs={350}
                    onDebouncedChange={runLibrarySearch}
                  />
                  <div className="pager">
                    <button
                      className="quiet-button"
                      disabled={libraryOffset <= 0}
                      onClick={() => void loadLibraryPage('all', Math.max(0, libraryOffset - PAGE_SIZE))}
                    >
                      上一页
                    </button>
                    <span>
                      {libraryTotal === 0
                        ? '0 首'
                        : `${libraryOffset + 1}-${Math.min(libraryOffset + PAGE_SIZE, libraryTotal)}`}
                    </span>
                    <button
                      className="quiet-button"
                      disabled={libraryOffset + PAGE_SIZE >= libraryTotal}
                      onClick={() => void loadLibraryPage('all', libraryOffset + PAGE_SIZE)}
                    >
                      下一页
                    </button>
                  </div>
                </div>
              </div>
              <div className="track-table" role="table" aria-label="全部音乐">
                <div className="track-table-header" role="row">
                  <span>#</span><span>标题</span><span>来源</span>
                </div>
                {libraryTracks.map((track, index) => (
                  <button
                    key={track.id}
                    className={`track-row ${track.id === currentTrackId ? 'selected' : ''}`}
                    onClick={() => playLibraryTrack(index)}
                    onContextMenu={event => {
                      event.preventDefault()
                      void showTrackContextMenu(track)
                    }}
                    aria-label={`${track.title}，${trackSourceLabel(track.sourceId)}`}
                    role="row"
                  >
                    <span className="track-number">{track.id === currentTrackId ? '▶' : libraryOffset + index + 1}</span>
                    <span className="track-name-cell">
                      <span className="track-title-line">
                        <span className="track-name">{track.title}</span>
                        {track.identified && <span className="track-flag" title="已完成 MusicBrainz 识别">MB</span>}
                      </span>
                      <span className="track-artist">{track.artist ?? trackSourceLabel(track.sourceId)}</span>
                    </span>
                    <span className="track-source">{trackSourceLabel(track.sourceId)}</span>
                  </button>
                ))}
                {libraryTracks.length === 0 && <div className="directory-empty">没有匹配的曲目。</div>}
              </div>
            </div>
          )}

          {isLocal && localTracks.length > 0 && (
            <div className="track-table" role="table" aria-label="本地音乐">
              <div className="track-table-header" role="row">
                <span>#</span><span>标题</span><span>来源</span>
              </div>
              {localTracks.map((track, index) => (
                <button
                  key={track.id}
                  className={`track-row ${track.id === currentTrackId ? 'selected' : ''}`}
                  onClick={() => playTemporary(track)}
                  onContextMenu={event => {
                    event.preventDefault()
                    void showTrackContextMenu(track)
                  }}
                  aria-label={`${track.title}，本地`}
                  role="row"
                >
                  <span className="track-number">{track.id === currentTrackId ? '▶' : index + 1}</span>
                  <span className="track-name-cell">
                    <span className="track-title-line">
                      <span className="track-name">{track.title}</span>
                      {track.identified && <span className="track-flag" title="已完成 MusicBrainz 识别">MB</span>}
                    </span>
                    <span className="track-artist">{track.artist ?? '本地文件'}</span>
                  </span>
                  <span className="track-source">本地</span>
                </button>
              ))}
            </div>
          )}

          {isLocal && localTracks.length === 0 && (
            <div className="empty-state">
              <div className="empty-art" aria-hidden="true"><span>♪</span></div>
              <h2>添加你的第一首音乐</h2>
              <p>选择 Mac 上的音频文件，会写入本地 SQLite 音乐库。</p>
              <button className="secondary-button" onClick={() => void chooseLocalTracks()} disabled={isChoosing}>
                选择音频文件
              </button>
            </div>
          )}

          {isBaidu && !baiduStatus?.connected && (
            <div className="empty-state">
              <div className="empty-art" aria-hidden="true"><span>B</span></div>
              <h2>连接百度网盘</h2>
              <p>
                {baiduStatus?.configured === false
                  ? '请先配置 Client ID、Client Secret 和回调地址。'
                  : '登录后可浏览目录、递归导入并创建歌单。'}
              </p>
              <button
                className="secondary-button"
                onClick={() => {
                  setSettingsSection('connections')
                  setMainView({ kind: 'settings' })
                }}
              >
                打开连接设置
              </button>
            </div>
          )}

          {isBaidu && baiduStatus?.connected && (
            <div className="cloud-browser">
              <div className="content-tabs">
                <button
                  className={`segment-tab ${baiduPanel === 'browse' ? 'active' : ''}`}
                  onClick={() => setBaiduPanel('browse')}
                >
                  浏览
                </button>
                <button
                  className={`segment-tab ${baiduPanel === 'index' ? 'active' : ''}`}
                  onClick={() => setBaiduPanel('index')}
                >
                  音乐库
                </button>
              </div>

              {baiduPanel === 'browse' ? (
                <>
                  <div className="import-panel">
                    <label className="import-label">
                      导入歌单名称
                      <input
                        type="text"
                        value={importPlaylistName}
                        onChange={event => setImportPlaylistName(event.target.value)}
                      />
                    </label>
                    <button
                      className="primary-button"
                      onClick={() => void importCurrentDirectory()}
                      disabled={isBaiduBusy}
                    >
                      {isBaiduBusy ? '同步中…' : '导入当前目录（递归）'}
                    </button>
                  </div>

                  <div className="path-bar">
                    <button
                      className="quiet-button"
                      onClick={() => void loadBaiduDirectory(parentPath(baiduPath))}
                      disabled={isBaiduBusy || baiduPath === '/'}
                    >
                      ‹ 返回
                    </button>
                    <span title={baiduPath}>{baiduPath}</span>
                    <button className="quiet-button" onClick={() => void loadBaiduDirectory(baiduPath)} disabled={isBaiduBusy}>
                      {isBaiduBusy ? '载入中…' : '刷新目录'}
                    </button>
                  </div>
                  {baiduDirectoryError && (
                    <div className="cloud-action-notice">
                      <ActionNotice {...baiduDirectoryError} onDismiss={() => setBaiduDirectoryError(null)}
                        action={{ label: '重试', run: () => void loadBaiduDirectory(baiduDirectoryError.path) }} />
                    </div>
                  )}
                  <div className="track-table" role="table" aria-label="百度网盘浏览">
                    <div className="track-table-header" role="row">
                      <span>类型</span><span>名称</span><span>大小</span>
                    </div>
                    {visibleBaiduEntries.map(entry => (
                      <button
                        key={entry.id}
                        className="track-row"
                        onClick={() => void openBaiduEntry(entry)}
                        onContextMenu={event => {
                          event.preventDefault()
                          void showCloudEntryContextMenu('baidu', entry)
                        }}
                        disabled={isBaiduBusy}
                        role="row"
                      >
                        <span className="track-number">{entry.isDirectory ? '▸' : '♫'}</span>
                        <span className="track-name-cell">
                          <span className="track-name">{entry.name}</span>
                          <span className="track-artist">{entry.isDirectory ? '文件夹' : '百度网盘音频'}</span>
                        </span>
                        <span className="track-source">{entry.isDirectory ? '—' : formatSize(entry.size)}</span>
                      </button>
                    ))}
                  </div>
                </>
              ) : (
                <>
                  {baiduRoots.length > 0 && (
                    <div className="roots-panel">
                      <p className="panel-title">已导入目录</p>
                      {baiduRoots.map(root => (
                        <div key={root.id} className="root-row">
                          <button
                            className="quiet-button"
                            onClick={() => {
                              if (root.playlistId) {
                                setMainView({ kind: 'playlist', playlistId: root.playlistId })
                              }
                            }}
                          >
                            {root.rootPath}
                          </button>
                          <button className="quiet-button" onClick={() => void resyncRoot(root.rootPath)} disabled={isBaiduBusy}>
                            更新
                          </button>
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="library-panel">
                    <div className="panel-header-row">
                      <p className="panel-title">本地索引（{libraryTotal} 首）</p>
                      <SearchField
                        value={librarySearch}
                        onChange={setLibrarySearch}
                        placeholder="搜索标题…"
                        aria-label="搜索本地索引"
                        disabled={isBaiduBusy}
                        debounceMs={350}
                        onDebouncedChange={runLibrarySearch}
                      />
                      <div className="pager">
                        <button
                          className="quiet-button"
                          disabled={libraryOffset <= 0 || isBaiduBusy}
                          onClick={() => void loadLibraryPage('baidu', Math.max(0, libraryOffset - PAGE_SIZE))}
                        >
                          上一页
                        </button>
                        <span>{libraryTotal === 0 ? '0 首' : `${libraryOffset + 1}-${Math.min(libraryOffset + PAGE_SIZE, libraryTotal)}`}</span>
                        <button
                          className="quiet-button"
                          disabled={libraryOffset + PAGE_SIZE >= libraryTotal || isBaiduBusy}
                          onClick={() => void loadLibraryPage('baidu', libraryOffset + PAGE_SIZE)}
                        >
                          下一页
                        </button>
                      </div>
                    </div>
                    <div className="track-table" role="table" aria-label="百度本地索引">
                      <div className="track-table-header" role="row">
                        <span>#</span><span>标题</span><span>来源</span>
                      </div>
                      {libraryTracks.map((track, index) => (
                        <button
                          key={track.id}
                          className={`track-row ${track.id === currentTrackId ? 'selected' : ''}`}
                          onClick={() => void playLibraryTrack(index)}
                          onContextMenu={event => {
                            event.preventDefault()
                            void showTrackContextMenu(track)
                          }}
                          aria-label={`${track.title}，百度网盘`}
                          role="row"
                        >
                          <span className="track-number">{libraryOffset + index + 1}</span>
                          <span className="track-name-cell">
                            <span className="track-name">{track.title}</span>
                            <span className="track-artist">百度网盘</span>
                          </span>
                          <span className="track-source">索引</span>
                        </button>
                      ))}
                    </div>
                  </div>
                </>
              )}
            </div>
          )}

          {isQuark && !webdavStatus?.connected && (
            <div className="empty-state">
              <div className="empty-art" aria-hidden="true"><span>W</span></div>
              <h2>连接 WebDAV 网盘</h2>
              <p>请在设置中填写服务器地址与账号，连接后即可浏览和导入音乐。</p>
              <button className="secondary-button" onClick={() => {
                setSettingsSection('connections')
                setMainView({ kind: 'settings' })
              }}>
                打开连接设置
              </button>
            </div>
          )}

          {isQuark && webdavStatus?.connected && (
            <div className="cloud-browser">
              <div className="content-tabs">
                <button
                  className={`segment-tab ${webdavPanel === 'browse' ? 'active' : ''}`}
                  onClick={() => setWebdavPanel('browse')}
                >
                  浏览
                </button>
                <button
                  className={`segment-tab ${webdavPanel === 'index' ? 'active' : ''}`}
                  onClick={() => setWebdavPanel('index')}
                >
                  音乐库
                </button>
              </div>

              {webdavPanel === 'browse' ? (
                <>
                  <div className="import-panel">
                    <label className="import-label">
                      导入歌单名称
                      <input
                        type="text"
                        value={webdavImportName}
                        onChange={event => setWebdavImportName(event.target.value)}
                      />
                    </label>
                    <button
                      className="primary-button"
                      onClick={() => void importWebdavDirectory()}
                      disabled={isWebdavBusy}
                    >
                      {isWebdavBusy ? '同步中…' : '导入当前目录（递归）'}
                    </button>
                  </div>

                  <div className="path-bar">
                    <button
                      className="quiet-button"
                      onClick={() => void loadWebdavDirectory(parentPath(webdavPath))}
                      disabled={isWebdavBusy || webdavPath === '/'}
                    >
                      ‹ 返回
                    </button>
                    <span title={webdavPath}>{webdavPath}</span>
                    <button className="quiet-button" onClick={() => void loadWebdavDirectory(webdavPath)} disabled={isWebdavBusy}>
                      {isWebdavBusy ? '载入中…' : '刷新目录'}
                    </button>
                  </div>
                  {webdavDirectoryError && (
                    <div className="cloud-action-notice">
                      <ActionNotice {...webdavDirectoryError} onDismiss={() => setWebdavDirectoryError(null)}
                        action={{ label: '重试', run: () => void loadWebdavDirectory(webdavDirectoryError.path) }} />
                    </div>
                  )}
                  <div className="track-table" role="table" aria-label="WebDAV 浏览">
                    <div className="track-table-header" role="row">
                      <span>类型</span><span>名称</span><span>大小</span>
                    </div>
                    {visibleWebdavEntries.map(entry => (
                      <button
                        key={entry.id}
                        className="track-row"
                        onClick={() => void openWebdavEntry(entry)}
                        onContextMenu={event => {
                          event.preventDefault()
                          void showCloudEntryContextMenu('quark', entry)
                        }}
                        disabled={isWebdavBusy}
                        role="row"
                      >
                        <span className="track-number">{entry.isDirectory ? '▸' : '♫'}</span>
                        <span className="track-name-cell">
                          <span className="track-name">{entry.name}</span>
                          <span className="track-artist">{entry.isDirectory ? '文件夹' : 'WebDAV 音频'}</span>
                        </span>
                        <span className="track-source">{entry.isDirectory ? '—' : formatSize(entry.size)}</span>
                      </button>
                    ))}
                  </div>
                </>
              ) : (
                <>
                  {webdavRoots.length > 0 && (
                    <div className="roots-panel">
                      <p className="panel-title">已导入目录</p>
                      {webdavRoots.map(root => (
                        <div key={root.id} className="root-row">
                          <button
                            className="quiet-button"
                            onClick={() => {
                              if (root.playlistId) {
                                setMainView({ kind: 'playlist', playlistId: root.playlistId })
                              }
                            }}
                          >
                            {root.rootPath}
                          </button>
                          <button className="quiet-button" onClick={() => void resyncWebdavRoot(root.rootPath)} disabled={isWebdavBusy}>
                            更新
                          </button>
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="library-panel">
                    <div className="panel-header-row">
                      <p className="panel-title">WebDAV 索引（{libraryTotal} 首）</p>
                      <SearchField
                        value={librarySearch}
                        onChange={setLibrarySearch}
                        placeholder="搜索标题…"
                        aria-label="搜索 WebDAV 索引"
                        disabled={isWebdavBusy}
                        debounceMs={350}
                        onDebouncedChange={runLibrarySearch}
                      />
                      <div className="pager">
                        <button
                          className="quiet-button"
                          disabled={libraryOffset <= 0 || isWebdavBusy}
                          onClick={() => void loadLibraryPage('quark', Math.max(0, libraryOffset - PAGE_SIZE))}
                        >
                          上一页
                        </button>
                        <span>{libraryTotal === 0 ? '0 首' : `${libraryOffset + 1}-${Math.min(libraryOffset + PAGE_SIZE, libraryTotal)}`}</span>
                        <button
                          className="quiet-button"
                          disabled={libraryOffset + PAGE_SIZE >= libraryTotal || isWebdavBusy}
                          onClick={() => void loadLibraryPage('quark', libraryOffset + PAGE_SIZE)}
                        >
                          下一页
                        </button>
                      </div>
                    </div>
                    <div className="track-table" role="table" aria-label="WebDAV 索引">
                      <div className="track-table-header" role="row">
                        <span>#</span><span>标题</span><span>来源</span>
                      </div>
                      {libraryTracks.map((track, index) => (
                        <button
                          key={track.id}
                          className={`track-row ${track.id === currentTrackId ? 'selected' : ''}`}
                          onClick={() => playLibraryTrack(index)}
                          onContextMenu={event => {
                            event.preventDefault()
                            void showTrackContextMenu(track)
                          }}
                          aria-label={`${track.title}，WebDAV`}
                          role="row"
                        >
                          <span className="track-number">{libraryOffset + index + 1}</span>
                          <span className="track-name-cell">
                            <span className="track-name">{track.title}</span>
                            <span className="track-artist">WebDAV</span>
                          </span>
                          <span className="track-source">索引</span>
                        </button>
                      ))}
                    </div>
                  </div>
                </>
              )}
            </div>
          )}
        </section>
      </main>

      {showSyncResult && lastSyncResult && (
        <AppDialog title="音乐库同步详情" onClose={() => setShowSyncResult(false)}>
          <SyncResultPanel result={lastSyncResult} />
        </AppDialog>
      )}
      {error && <ErrorToast notice={error} onDismiss={dismissError} />}
      {showTrackPicker && (
        <AiTrackPicker runningIds={runningAiIds} onClose={() => setShowTrackPicker(false)} onStarted={() => {
          setShowTrackPicker(false)
          setAiRunningView(value => value + 1)
          refreshAiTasks()
        }} />
      )}
      {playlistDraft && (
        <AppDialog title={playlistDraft.id ? '编辑歌单' : '新建歌单'} onClose={() => { if (!playlistDraft.busy) setPlaylistDraft(null) }} footer={
          <>
            <button type="button" className="quiet-button" disabled={playlistDraft.busy} onClick={() => setPlaylistDraft(null)}>取消</button>
            <button type="submit" form="playlist-metadata-form" className="primary-button"
              disabled={playlistDraft.busy || !playlistDraft.name.trim()}>
              {playlistDraft.busy ? '保存中…' : '保存'}
            </button>
          </>
        }>
          <form id="playlist-metadata-form" className="ai-field" onSubmit={event => { event.preventDefault(); void savePlaylistDraft() }}>
            <label className="ai-field-label" htmlFor="playlist-name">歌单名称</label>
            <input id="playlist-name" className="app-text-input" value={playlistDraft.name} autoFocus maxLength={200}
              disabled={playlistDraft.busy}
              onChange={event => setPlaylistDraft({ ...playlistDraft, name: event.target.value })} />
            <label className="ai-field-label" htmlFor="playlist-cover">封面地址</label>
            <input id="playlist-cover" className="app-text-input" value={playlistDraft.coverUrl} maxLength={2000}
              placeholder="受信任站点的 HTTPS 图片地址，留空清除" disabled={playlistDraft.busy}
              onChange={event => setPlaylistDraft({ ...playlistDraft, coverUrl: event.target.value })} />
            <label className="ai-field-label" htmlFor="playlist-description">歌单描述</label>
            <textarea id="playlist-description" className="app-text-input playlist-description-input" rows={5} maxLength={2000}
              value={playlistDraft.description} disabled={playlistDraft.busy}
              onChange={event => setPlaylistDraft({ ...playlistDraft, description: event.target.value })} />
            {playlistDraft.error && (
              <ActionNotice title={playlistDraft.error.title} message={playlistDraft.error.message}
                onDismiss={() => setPlaylistDraft({ ...playlistDraft, error: null })} />
            )}
          </form>
        </AppDialog>
      )}
      {playlistToDelete && (
        <AppDialog title="删除歌单？" compact onClose={() => setPlaylistToDelete(null)} footer={
          <>
            <button type="button" className="quiet-button" autoFocus onClick={() => setPlaylistToDelete(null)}>取消</button>
            <button type="button" className="quiet-button danger" onClick={() => {
              const id = playlistToDelete.id
              setPlaylistToDelete(null)
              void deletePlaylist(id)
            }}>删除歌单</button>
          </>
        }>
          <p>「{playlistToDelete.name}」将从歌单列表中移除。原始音乐文件不会被删除。</p>
        </AppDialog>
      )}
      <PlayerBar
        ref={playerBarRef}
        tracks={tracks}
        currentIndex={currentIndex}
        currentTrack={currentTrack}
        playbackRequest={playbackRequest}
        temporaryTrack={temporaryTrack !== null}
        shuffle={shuffle}
        repeatMode={repeatMode}
        playlists={playlists}
        onShuffleChange={handleShuffleChange}
        onRepeatChange={cycleRepeatMode}
        onTemporaryEnded={handleTemporaryEnded}
        onNext={playNext}
        onPrevious={playPrevious}
        onPlayingChange={setIsPlaying}
        onVolumeChange={setVolume}
        onPositionChange={(position, duration) => {
          setPositionSec(position)
          setDurationSec(duration)
        }}
        onAddToPlaylist={playlistId => void addCurrentTrackToPlaylist(playlistId)}
        onTrackPlaying={setPlayingTrack}
        identification={{ detail: currentTrackDetail, onApplied: mergeLibraryTrack,
          uncertain: autoIdentifyUncertainId === currentTrack?.id }}
        autoIdentifyFeedback={currentTrack && autoIdentifyFeedback?.trackId === currentTrack.id
          ? autoIdentifyFeedback.text : undefined}
        isFavorite={currentTrack !== undefined && favoriteTracks.some(track => track.id === currentTrack.id)}
        onToggleFavorite={() => void toggleCurrentFavorite()}
        onOpenDetail={() => {
          if (currentTrack) openTrackDetail(currentTrack)
        }}
      />
    </div>
  )
}
