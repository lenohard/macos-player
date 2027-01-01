/** Shared main/preload/renderer contracts. */

export const IPC_CHANNELS = {
  getSources: 'library:getSources',
  queueSave: 'queue:save',
  queueLoad: 'queue:load',
  listTracks: 'library:listTracks',
  listTracksPage: 'library:listTracksPage',
  trackGetDetail: 'track:getDetail',
  trackEdit: 'track:edit',
  openLocalTracks: 'library:openLocalTracks',
  baiduGetStatus: 'baidu:getStatus',
  baiduLogin: 'baidu:login',
  baiduLogout: 'baidu:logout',
  baiduListDirectory: 'baidu:listDirectory',
  cloudEntryContextMenu: 'cloud:entryContextMenu',
  cloudDownload: 'cloud:download',
  cloudFileRows: 'cloud:fileRows',
  cloudDeletePreview: 'cloud:deletePreview',
  cloudDeleteConfirm: 'cloud:deleteConfirm',
  cloudDeleteCancel: 'cloud:deleteCancel',
  baiduCreateTrack: 'baidu:createTrack',
  baiduImportDirectory: 'baidu:importDirectory',
  baiduResyncDirectory: 'baidu:resyncDirectory',
  baiduListRoots: 'baidu:listRoots',
  webdavGetStatus: 'webdav:getStatus',
  webdavDisconnect: 'webdav:disconnect',
  webdavSaveConfig: 'webdav:saveConfig',
  webdavListDirectory: 'webdav:listDirectory',
  webdavCreateTrack: 'webdav:createTrack',
  webdavImportDirectory: 'webdav:importDirectory',
  webdavResyncDirectory: 'webdav:resyncDirectory',
  webdavListRoots: 'webdav:listRoots',
  playlistList: 'playlist:list',
  playlistCreate: 'playlist:create',
  playlistUpdate: 'playlist:update',
  playlistRename: 'playlist:rename',
  playlistDelete: 'playlist:delete',
  playlistListTracks: 'playlist:listTracks',
  playlistAddTrack: 'playlist:addTrack',
  playlistRemoveTrack: 'playlist:removeTrack',
  favoritesList: 'favorites:list',
  favoritesAdd: 'favorites:add',
  favoritesRemove: 'favorites:remove',
  updateGetStatus: 'update:getStatus',
  updateCheck: 'update:check',
  updateDownload: 'update:download',
  updateInstall: 'update:install',
  cliInstall: 'cli:install',
  libraryExport: 'library:export',
  libraryImport: 'library:import',
  playbackPushState: 'playback:pushState',
  playbackAckCommand: 'playback:ackCommand',
  playbackRemoteReady: 'playback:remoteReady',
  trackContextMenu: 'track:contextMenu',
  songInfoGet: 'songInfo:get',
  songInfoLookup: 'songInfo:lookup',
  songInfoListTasks: 'songInfo:listTasks',
  songInfoGetTaskResult: 'songInfo:getTaskResult',
  songInfoCancelTask: 'songInfo:cancelTask',
  songInfoRetryTask: 'songInfo:retryTask',
  songInfoDeleteTask: 'songInfo:deleteTask',
  acoustidKeyStatus: 'acoustid:keyStatus',
  acoustidKeySet: 'acoustid:keySet',
  libraryInsights: 'library:insights',
  desktopAutoIdentificationResolve: 'desktopAutoIdentification:resolve',
  desktopAutoIdentificationGet: 'desktopAutoIdentification:get',
  desktopAutoIdentificationSet: 'desktopAutoIdentification:set',
  desktopAutoIdentifyPlaying: 'desktopAutoIdentification:identifyPlaying',
  musicBrainzLookup: 'musicBrainz:lookup',
  trackApplyIdentification: 'track:applyIdentification',
  syncWebMetadata: 'library:syncWebMetadata',
  setMetadataHost: 'library:setMetadataHost',
  setLocalPlayback: 'library:setLocalPlayback',
  trackDownload: 'track:download',
  aiGetConfig: 'ai:getConfig',

  aiSaveConfig: 'ai:saveConfig',
  aiFetchModels: 'ai:fetchModels',
  aiTestConnection: 'ai:testConnection'
} as const

export const PLAYBACK_REMOTE_COMMAND_CHANNEL = 'playback:remoteCommand'
export const OPEN_SETTINGS_CHANNEL = 'app:openSettings'
export const SYNC_PROGRESS_CHANNEL = 'library:syncProgress'
export const SONG_INFO_TASKS_CHANGED_CHANNEL = 'songInfo:tasksChanged'
export const LIBRARY_CHANGED_CHANNEL = 'library:changed'
export const CLOUD_DELETED_CHANNEL = 'cloud:deleted'
export const CLOUD_DELETE_PROGRESS_CHANNEL = 'cloud:deleteProgress'
export const UPDATE_STATUS_CHANNEL = 'update:status'

export type RemoteCommand = (
  | { action: 'play'; tracks: Track[] }
  | { action: 'playSingle'; track: Track }
  | { action: 'appendQueue'; tracks: Track[] }
  | { action: 'next' }
  | { action: 'prev' }
  | { action: 'togglePlay' }
  | { action: 'shuffle' }
  | { action: 'repeat' }
  | { action: 'setVolume'; volume: number }
  | { action: 'seek'; positionSec: number }
) & { id?: string }

export interface PlaybackState {
  isPlaying: boolean
  currentTrack: Track | null
  queueLength: number
  currentIndex: number
  shuffle: boolean
  repeatMode: RepeatMode
  volume: number
  positionSec: number
  durationSec: number
}

export type TrackKind = 'song' | 'instrumental' | 'unknown'

// The desktop and Web libraries use the same search words for unresolved recordings.
export const KIND_CLUES = {
  speech: '说话声为主', nature: '自然声为主', conflict: '分类有分歧', short: '样本过短', unreadable: '无法分析'
} as const
export type KindClue = keyof typeof KIND_CLUES
export type TrackKindFilter = 'all' | TrackKind
export type AudioProblem = 'shortened' | 'preview' | 'damaged' | 'unplayable'
export type AudioIssue = AudioProblem | 'empty' | 'missing' | 'duplicate'
export type AudioReason = 'header' | 'fixed' | 'named' | 'folder' | 'waveform' | 'decode' | 'silent' | 'cloud' | 'catalog' | 'embeddedTag'
export type MetadataSource = 'tags' | 'catalog' | 'fingerprint' | 'luna'
export type KindEvidence = 'audio' | 'audio-web' | 'audio-lyrics' | 'audio-transcript' | 'web' | 'manual'
export interface MetadataSyncStatus {
  /** Bare Tailscale DNS name. Null keeps the existing same-machine link. */
  catalogHost: string | null
  publisherHost: string | null
  connectionError?: string
  preferLocalPlayback: boolean
  running: boolean
  connected: boolean
  total: number
  matched: number
  retained: number
  applied: number
  errors: number
  lastSyncAt: number | null
}

/** Soniox is bound to this file version. Manual lyrics always take priority. */
export interface SonioxLyrics {
  status: 'ready' | 'review' | 'unclear'
  starts: number[]
  language: string
  confidence: number | null
  recordedAt: number
  corrected?: boolean
}

export interface LyricProgress {
  configured: boolean
  automatic: boolean
  queued: number
  running: boolean
  message?: string
}

export type LyricRequest = 'soniox' | 'legacy'
export type LyricResponse = { status: 'queued' | 'running' } | { status: 'legacy'; text: string }

export interface EnrichmentStatus {
  transcription?: LyricProgress
  running: boolean
  processed: number
  total: number
  failed: number
  message?: string
  counts: Record<TrackKind | KindClue, number> & {
    checked: number
    artist: number
    album: number
    cover: number
    lyrics: number
    missingLyrics: number
    soniox: number
    reviewLyrics: number
    unclearLyrics: number
    drafts: number
    empty: number
    missing: number
    aliases: number
    problems: number
    preview: number
    damaged: number
    unplayable: number
    shortened: number
  }
}

export interface Track {
  id: string
  title: string
  artist: string | null
  durationSec: number | null
  sourceId: string
  playbackUrl: string
  album?: string | null
  kind?: TrackKind
  audioIssue?: AudioIssue
  /** Snapshot of a local recording and its deletion mode, never a cloud path. */
  localDeleteVersion?: string
  /** 与 Corner Web 本机录音匹配，由桌面音乐库保存。 */
  fromWeb?: boolean
  viaTailscale?: boolean
  /** 已通过录音、曲库目录或联网检索确认。 */
  identified?: boolean
  /** 曲库中已保存的受信任封面地址。 */
  coverUrl?: string | null
}

export interface TrackDetail extends Track {
  path: string
  size: number
  modifiedAt: number
  md5: string | null
  remoteId: string | null
  album: string | null
  /** 受信任的封面链接或本机生成的缩略图地址。 */
  coverUrl: string | null
  identificationSource?: 'ai' | 'musicbrainz' | 'confirmed' | MetadataSource | null
  /** Present only when the current track and artist can be confirmed as displayed. */
  nameReviewVersion?: string
  kindSource?: KindEvidence | null
  detectedKind?: TrackKind
  kindNote?: KindClue | null
  headerDurationSec?: number | null
  audioReason?: AudioReason | null
  longerDurationSec?: number | null
  decodeErrors?: number | null
  firstErrorSec?: number | null
  sampleCount?: number
  metadataUrl?: string | null
  localLyrics?: string | null
  /** 旧版草稿仅在主动对照时读取，跟随当前音频版本。 */
  hasLyricDraft?: boolean
  soniox?: SonioxLyrics
  /** Opaque revision for the currently displayed, unreviewed transcript only. */
  lyricReviewVersion?: string
  canTranscribe?: boolean
  transcribing?: boolean
  transcriptionError?: string
  /** 同名且可用的另一条本地记录，仅供查看，不合并或替换。 */
  alternateTrackId?: string
  /** null 使用已有歌词或转录结果，空字符串表示手动清除。 */
  manualLyrics?: string | null
  mbRecordingId: string | null
  mbReleaseId: string | null
  mbArtistId: string | null
  mbScore: number | null
  /** 识别完成时间（epoch ms）；null = 未识别。 */
  identifiedAt: number | null
}

export interface TrackEditInput {
  title: string
  artist: string | null
  /** null 恢复自动判断，unknown 表示明确标为待判断。 */
  kind?: TrackKind | null
  album?: string | null
  coverUrl?: string | null
  lyrics?: string | null
  keepLyricTiming?: boolean
  /** Confirm this version, optionally supplying corrections. Omit lyrics to keep every line and timestamp. */
  confirmLyricReview?: string
  confirmNames?: string
}

/** MusicBrainz 单曲候选（由主进程 musicbrainz.ts 生成）。 */
export interface MusicBrainzCandidate {
  id: string
  title: string
  artist: string | null
  artistId: string | null
  durationSec: number | null
  firstReleaseDate: string | null
  score: number
  album: string | null
  releaseId: string | null
  coverUrl: string | null
}

export type TrackIdentificationMethod = 'auto' | 'text' | 'fingerprint'

export interface TrackIdentificationResult {
  /** 本地文件时长（秒）；探测失败时为 null。 */
  localDurationSec: number | null
  candidates: MusicBrainzCandidate[]
  /** 实际采用的主通道；双通道一致时以 fingerprint 为主。 */
  matchedBy?: 'text' | 'fingerprint'
  /** 本次实际采用的来源；双通道一致时为两项，单边命中/冲突时仅含采用项。 */
  sources?: Array<'text' | 'fingerprint'>
  /** 部分指纹匹配无法解析，不能视为唯一候选。 */
  incomplete?: boolean
  /** 自动降级等需要用户知晓的说明。 */
  notice?: string
}

export interface AutoIdentificationTrack {
  trackId: string
  title: string
  artist: string | null
}

export interface AutoIdentificationPending extends AutoIdentificationTrack {
  result: TrackIdentificationResult
}

export interface AutoIdentificationState {
  enabled: boolean
  pending: AutoIdentificationPending[]
  noMatch: AutoIdentificationTrack[]
}

export interface AutoIdentificationMutation {
  state: AutoIdentificationState
  track?: Track
}

/** @deprecated 新代码使用 TrackIdentificationResult。 */
export type MusicBrainzLookupResult = TrackIdentificationResult

/** 保存识别结果时写入曲目的字段。 */
export interface TrackIdentification {
  recordingId: string
  releaseId: string | null
  artistId: string | null
  album: string | null
  coverUrl: string | null
  score: number | null
  title: string | null
  artist: string | null
}

export type RepeatMode = 'off' | 'all' | 'one'

export interface PlaybackQueueState {
  tracks: Track[]
  currentIndex: number
  shuffle: boolean
  repeatMode: RepeatMode
  playOrder: number[]
}

export interface TracksPage {
  tracks: Track[]
  total: number
  offset: number
  limit: number
}

export interface LibrarySource {
  id: string
  name: string
  type: 'local' | 'quark' | 'baidu'
}

export interface WebDAVConfig {
  url: string
  username: string
  password: string
}

export interface WebDAVStatus {
  configured: boolean
  connected: boolean
  url: string
  username: string
}

export interface BaiduAuthStatus {
  configured: boolean
  connected: boolean
  expiresAt: number | null
}

export interface CloudEntry {
  id: string
  name: string
  path: string
  isDirectory: boolean
  size: number
  modifiedAt: number
  md5?: string
  etag?: string
  /** Only present on audio files from the current Desktop directory listing. */
  deleteKey?: string
}

export type CloudSourceId = 'baidu' | 'quark'

export interface CloudDownloadRequest {
  sourceId: CloudSourceId
  entry: CloudEntry
}

export type CloudEntryContextMenuAction = { type: 'download' | 'deleteCloudFile' }

export const CLOUD_DELETE_LIMIT = 500
export interface CloudFileRow {
  trackId: string
  path: string
  size: number
}
export type CloudDeleteRef = { trackId: string } | { entryKey: string }
export interface CloudDeleteFile {
  sourceId: CloudSourceId
  trackId: string | null
  remoteId: string
  path: string
  title: string
  artist: string | null
  size: number
  modifiedAt: number
  md5?: string
  etag?: string
}
export interface CloudDeletePreview {
  ticket: string
  expiresAt: number
  files: CloudDeleteFile[]
  webdavHost?: string
}
export interface CloudDeleteProgress {
  ticket: string
  completed: number
  total: number
  canStop: boolean
}
export interface CloudDeleteFailure {
  file: CloudDeleteFile
  message: string
  uncertain?: boolean
}
export interface CloudDeleteResult {
  deleted: CloudDeleteFile[]
  failed: CloudDeleteFailure[]
  skipped: CloudDeleteFile[]
}

/** 备份文件中的曲目引用：跨机器稳定身份 = (sourceId, path)。 */
export interface ExportedTrackRef {
  sourceId: string
  path: string
  title: string
  artist: string | null
}

export interface LibraryExportData {
  app: 'corner'
  version: 1
  exportedAt: number
  playlists: Array<{ name: string; tracks: ExportedTrackRef[]; coverUrl?: string | null; description?: string | null }>
  favorites: ExportedTrackRef[]
}

export interface LibraryImportResult {
  playlistsCreated: number
  playlistsMatched: number
  tracksAdded: number
  tracksMissing: number
  favoritesAdded: number
  favoritesExisting: number
}

export interface PlaylistSummary {
  id: string
  name: string
  trackCount: number
  updatedAt: number
  /** 来自受信任封面站点的 HTTPS 地址；未设置为 null。 */
  coverUrl?: string | null
  /** 歌单描述；未设置为 null。 */
  description?: string | null
}

/** 创建/更新歌单时附带的元数据：省略 = 不改动，null/空串 = 清除。 */
export interface PlaylistMetadataInput {
  coverUrl?: string | null
  description?: string | null
}

export interface PlaylistUpdateInput extends PlaylistMetadataInput {
  name?: string
}

export interface LibraryRootInfo {
  id: string
  sourceId: string
  rootPath: string
  playlistId: string | null
  lastSyncAt: number | null
  lastSyncStatus: string | null
}

export interface SyncTrackDetail {
  id: string
  title: string
  artist: string | null
  path: string
  /** 更新时若文件路径发生变化，记录旧路径。 */
  previousPath?: string
}

export interface BaiduImportResult {
  rootPath: string
  playlistId: string
  scanned: number
  added: number
  updated: number
  removed: number
  addedTracks: SyncTrackDetail[]
  updatedTracks: SyncTrackDetail[]
  removedTracks: SyncTrackDetail[]
}

export interface SyncProgress {
  phase: 'scanning' | 'done' | 'error'
  currentPath: string
  directoriesDone: number
  tracksUpserted: number
  message?: string
}

export interface LocalLibraryScanTrack {
  id: string
  title: string
  artist: string | null
}

/** Web 手动扫描结果。曲目明细不含本机路径。 */
export interface LocalLibraryScanSummary {
  directoriesScanned: number
  audioFilesFound: number
  tracksUpserted: number
  skippedSymlinks: number
  issueCount: number
  addedTracks: LocalLibraryScanTrack[]
  restoredTracks: LocalLibraryScanTrack[]
}

export type UpdateStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'not-available'
  | 'downloading'
  | 'downloaded'
  | 'error'

export interface UpdateReleaseInfo {
  version: string
  releaseDate: string
  releaseNotes: string
}

export interface DebInstallState {
  step: 'ready' | 'opening' | 'opened' | 'installed'
  command: string
  message?: string
}

export interface UpdateSnapshot {
  debInstall?: DebInstallState
  appVersion: string
  enabled: boolean
  status: UpdateStatus
  error: string | null
  progress: number | null
  info: UpdateReleaseInfo | null
}

export interface TrackContextMenuRequest {
  playlists: Array<Pick<PlaylistSummary, 'id' | 'name'>>
  canRemoveFromQueue: boolean
  canRemoveFromPlaylist: boolean
  cloudSource?: CloudSourceId
}

export type TrackContextMenuAction =
  | { type: 'deleteCloudFile' }
  | { type: 'play' | 'playNext' | 'addToQueue' | 'showDetails' | 'removeFromQueue' | 'removeFromPlaylist' }
  | { type: 'addToPlaylist'; playlistId: string }

export interface SongLyricsLine {
  original: string
  translated: string
}

export interface SongReference {
  url: string
  title: string
  topic: 'recording' | 'background' | 'lyrics' | 'translation'
  /** Set by Corner, never by a model's self-report. */
  via: 'catalog' | 'search' | 'page'
}

export interface SongResearch {
  released?: string
  label?: string
  genre?: string
  language?: string
  composer?: string
  lyricist?: string
  arranger?: string
  version?: string
  meaning?: string
  sources: SongReference[]
  lyricSearch: 'linked' | 'unconfirmed' | 'instrumental' | 'hidden'
}

export interface SongInfoMeta {
  id: string
  path: string
  title: string
  artist?: string | null
  album?: string | null
  coverUrl?: string | null
  intro: string
  research?: SongResearch
  /** Computed on read, never part of a stored search snapshot or model input. */
  libraryLyrics?: {
    state: 'manual' | 'hidden' | 'soniox' | 'review' | 'confirmed' | 'unclear' | 'synced' | 'local' | 'saved' | 'instrumental' | 'missing'
    text?: string
    timedLines?: number
  }
  lyrics: string | SongLyricsLine[]
  lyricsBilingual: SongLyricsLine[]
  source: string
  model: string
  found: boolean
  reason?: string
  updatedAt: number
}

export interface SongInfoToolCall {
  name: string
  status: 'planning' | 'running' | 'done'
}

/** REST SSE `tools` 事件的负载结构（GUI 进度走任务摘要，不走增量事件）。 */
export interface SongInfoToolStatus {
  toolCallCount: number
  currentTool: string
  toolCalls: SongInfoToolCall[]
}

/** 检索任务状态：running = 进行中；interrupted = 上一进程退出时仍在运行。 */
export type SongInfoTaskStatus =
  | 'running'
  | 'succeeded'
  | 'not_found'
  | 'failed'
  | 'canceled'
  | 'interrupted'

/** 歌曲检索任务摘要：列表只暴露摘要，结果快照经 songInfoGetTaskResult 懒加载。 */
export interface SongInfoTask {
  id: string
  trackId: string | null
  title: string
  artist: string | null
  model: string
  status: SongInfoTaskStatus
  /** epoch ms */
  startedAt: number
  /** epoch ms；运行中为 null */
  finishedAt: number | null
  toolCallCount: number
  currentTool: string | null
  message: string | null
}

export interface TrackDownloadResult {
  path: string
  bytes: number
  source: string
}

export interface AiConfig {
  piWebUrl: string
  defaultModel: string
  /** 自定义歌曲信息搜索提示词；空 = 内置默认。支持 {query} 占位符 */
  songInfoPrompt?: string
}

export interface AiModelInfo {
  id: string
  name?: string
  /** 上游 provider，如 anthropic / opencode；网关未返回时从 id 前缀推断 */
  provider?: string
}

export interface AiTestResult {
  ok: boolean
  message: string
}

export interface IPCApi {
  readonly platform: string
  queueSave(state: PlaybackQueueState): Promise<void>
  queueLoad(): Promise<PlaybackQueueState | null>
  getSources(): Promise<LibrarySource[]>
  listTracks(sourceId: string): Promise<Track[]>
  listTracksPage(sourceId: string, offset: number, limit: number, search?: string,
    identified?: 'all' | 'identified' | 'unidentified', kind?: TrackKindFilter): Promise<TracksPage>
  syncWebMetadata(start?: boolean): Promise<MetadataSyncStatus>
  setMetadataHost(host: string | null): Promise<MetadataSyncStatus>
  setLocalPlayback(preferLocal: boolean): Promise<MetadataSyncStatus>
  trackGetDetail(id: string): Promise<TrackDetail | null>
  trackEdit(id: string, input: TrackEditInput): Promise<TrackDetail>
  openLocalTracks(): Promise<Track[]>
  baiduGetStatus(): Promise<BaiduAuthStatus>
  baiduLogin(): Promise<BaiduAuthStatus>
  baiduLogout(): Promise<BaiduAuthStatus>
  baiduListDirectory(path: string): Promise<CloudEntry[]>
  cloudEntryContextMenu(request: CloudDownloadRequest): Promise<CloudEntryContextMenuAction | null>
  cloudDownload(request: CloudDownloadRequest): Promise<string | null>
  cloudFileRows(trackIds: string[]): Promise<CloudFileRow[]>
  cloudDeletePreview(refs: CloudDeleteRef[]): Promise<CloudDeletePreview>
  cloudDeleteConfirm(ticket: string): Promise<CloudDeleteResult>
  cloudDeleteCancel(ticket: string): Promise<void>
  onCloudDeleted(listener: (files: CloudDeleteFile[]) => void): () => void
  onCloudDeleteProgress(listener: (progress: CloudDeleteProgress) => void): () => void
  baiduCreateTrack(entry: CloudEntry): Promise<Track>
  baiduImportDirectory(rootPath: string, playlistName: string): Promise<BaiduImportResult>
  baiduResyncDirectory(rootPath: string): Promise<BaiduImportResult>
  baiduListRoots(): Promise<LibraryRootInfo[]>
  webdavGetStatus(): Promise<WebDAVStatus>
  webdavDisconnect(): Promise<WebDAVStatus>
  webdavSaveConfig(config: WebDAVConfig): Promise<WebDAVStatus>
  webdavListDirectory(path: string): Promise<CloudEntry[]>
  webdavCreateTrack(entry: CloudEntry): Promise<Track>
  webdavImportDirectory(rootPath: string, playlistName: string): Promise<BaiduImportResult>
  webdavResyncDirectory(rootPath: string): Promise<BaiduImportResult>
  webdavListRoots(): Promise<LibraryRootInfo[]>
  onSyncProgress(listener: (progress: SyncProgress) => void): () => void
  onLibraryChanged(listener: () => void): () => void
  playlistList(): Promise<PlaylistSummary[]>
  playlistCreate(name: string, metadata?: PlaylistMetadataInput): Promise<PlaylistSummary>
  /** 部分更新：省略的字段保持不变，null/空串清除封面或描述。 */
  playlistUpdate(id: string, input: PlaylistUpdateInput): Promise<PlaylistSummary>
  playlistRename(id: string, name: string): Promise<PlaylistSummary>
  playlistDelete(id: string): Promise<void>
  playlistListTracks(playlistId: string): Promise<Track[]>
  playlistAddTrack(playlistId: string, trackId: string): Promise<void>
  playlistRemoveTrack(playlistId: string, trackId: string): Promise<void>
  favoritesList(): Promise<Track[]>
  favoritesAdd(track: string | Track): Promise<void>
  favoritesRemove(trackId: string): Promise<void>
  updateGetStatus(): Promise<UpdateSnapshot>
  updateCheck(): Promise<UpdateSnapshot>
  updateDownload(): Promise<UpdateSnapshot>
  updateInstall(): Promise<boolean>
  /** 安装桌面 `corner` 命令行到用户目录，返回安装路径。 */
  cliInstall(): Promise<string>
  libraryExport(): Promise<string | null>
  libraryImport(): Promise<LibraryImportResult | null>
  pushPlaybackState(state: PlaybackState): Promise<void>
  /** 确认已执行远程播放命令；主进程据此把 CLI 请求标记为成功（不代表真的出声）。 */
  ackRemoteCommand(commandId: string): Promise<void>
  /**
   * 渲染层已订阅 `playback:remoteCommand` 且启动队列水合完成，主进程可开始下发命令。
   * 页面重载后会重新调用；主进程在导航/关闭时重置等待状态。
   */
  markRemotePlaybackReady(): Promise<void>
  trackContextMenu(request: TrackContextMenuRequest): Promise<TrackContextMenuAction | null>
  onOpenSettings(listener: () => void): () => void
  onUpdateStatus(listener: (snapshot: UpdateSnapshot) => void): () => void
  songInfoGet(identifier: string): Promise<SongInfoMeta | null>
  songInfoLookup(trackId: string): Promise<{ requestId: string }>
  /** 全部运行中任务 + 最近 100 条已结束任务（按时间倒序）。 */
  songInfoListTasks(): Promise<SongInfoTask[]>
  /** 懒加载任务结果快照（原始检索结果）；无结果返回 null。 */
  songInfoGetTaskResult(id: string): Promise<SongInfoMeta | null>
  songInfoCancelTask(id: string): Promise<void>
  /** 以原请求重新发起检索并新建任务记录；运行中不可重试；同曲目运行中任务去重。 */
  songInfoRetryTask(id: string): Promise<{ requestId: string }>
  /** 仅可删除已结束任务；不影响已缓存的歌曲信息。 */
  songInfoDeleteTask(id: string): Promise<void>
  /** 任务列表稳定变化时触发（进度事件可合并），返回取消订阅函数。 */
  onSongInfoTasksChanged(listener: () => void): () => void
  trackDownload(trackId: string, dest?: string): Promise<TrackDownloadResult>
  acoustidKeyStatus(): Promise<{ configured: boolean }>
  acoustidKeySet(key: string): Promise<void>
  /** 桌面播放时自动识别；配置和查询记录独立于 Corner Web。 */
  libraryInsights(): Promise<EnrichmentStatus['counts']>
  desktopAutoIdentificationResolve(trackId: string, recordingId: string | null): Promise<AutoIdentificationMutation>
  desktopAutoIdentificationGet(): Promise<AutoIdentificationState>
  desktopAutoIdentificationSet(enabled: boolean): Promise<AutoIdentificationState>
  desktopAutoIdentifyPlaying(trackId: string): Promise<AutoIdentificationMutation>
  /** 手动单曲候选识别（只读，不写库）；auto 默认使用音频指纹。 */
  musicBrainzLookup(trackId: string, method?: TrackIdentificationMethod): Promise<TrackIdentificationResult>
  /** 保存识别结果：标题/艺术家/专辑/封面/MB id 写入曲目。 */
  trackApplyIdentification(trackId: string, identification: TrackIdentification): Promise<TrackDetail>
  aiGetConfig(): Promise<AiConfig>
  aiSaveConfig(config: AiConfig): Promise<AiConfig>
  /** piWebUrl 可选：临时覆盖配置的服务地址（设置页连通性校验用）。 */
  aiFetchModels(piWebUrl?: string): Promise<AiModelInfo[]>
  aiTestConnection(): Promise<AiTestResult>
  /** 订阅桌面 CLI 的播放命令（主进程 → 渲染进程）。返回取消订阅函数。 */
  onRemoteCommand(listener: (command: RemoteCommand) => void): () => void
}

declare global {
  interface Window {
    api: IPCApi
  }
}
