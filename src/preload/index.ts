import { contextBridge, ipcRenderer } from 'electron'
import {
  IPC_CHANNELS,
  CLOUD_DELETED_CHANNEL,
  CLOUD_DELETE_PROGRESS_CHANNEL,
  LIBRARY_CHANGED_CHANNEL,
  OPEN_SETTINGS_CHANNEL,
  PLAYBACK_REMOTE_COMMAND_CHANNEL,
  SONG_INFO_TASKS_CHANGED_CHANNEL,
  SYNC_PROGRESS_CHANNEL,
  UPDATE_STATUS_CHANNEL,
  type AiConfig,
  type AiModelInfo,
  type AiTestResult,
  type BaiduAuthStatus,
  type BaiduImportResult,
  type CloudDownloadRequest,
  type CloudDeleteFile,
  type CloudDeleteProgress,
  type CloudEntryContextMenuAction,
  type CloudEntry,
  type IPCApi,
  type LibraryImportResult,
  type RemoteCommand,
  type SongInfoMeta,
  type SongInfoTask,
  type MusicBrainzLookupResult,
  type TrackDownloadResult,
  type LibraryRootInfo,
  type LibrarySource,
  type PlaybackQueueState,
  type PlaybackState,
  type PlaylistMetadataInput,
  type PlaylistSummary,
  type PlaylistUpdateInput,
  type SyncProgress,
  type Track,
  type TrackContextMenuAction,
  type TrackContextMenuRequest,
  type TrackDetail,
  type TrackKindFilter,
  type TrackIdentification,
  type TrackIdentificationMethod,
  type TracksPage,
  type UpdateSnapshot,
  type WebDAVConfig,
  type WebDAVStatus
} from '../shared/ipc'

const api: IPCApi = {
  platform: process.platform,
  queueSave: (state: PlaybackQueueState): Promise<void> =>
    ipcRenderer.invoke(IPC_CHANNELS.queueSave, state),
  queueLoad: (): Promise<PlaybackQueueState | null> => ipcRenderer.invoke(IPC_CHANNELS.queueLoad),
  getSources: (): Promise<LibrarySource[]> => ipcRenderer.invoke(IPC_CHANNELS.getSources),
  listTracks: (sourceId: string): Promise<Track[]> =>
    ipcRenderer.invoke(IPC_CHANNELS.listTracks, sourceId),
  listTracksPage: (sourceId: string, offset: number, limit: number, search?: string,
    identified?: 'all' | 'identified' | 'unidentified', kind?: TrackKindFilter): Promise<TracksPage> =>
    ipcRenderer.invoke(IPC_CHANNELS.listTracksPage, sourceId, offset, limit, search, identified, kind),
  syncWebMetadata: (start = false) => ipcRenderer.invoke(IPC_CHANNELS.syncWebMetadata, start),
  setMetadataHost: host => ipcRenderer.invoke(IPC_CHANNELS.setMetadataHost, host),
  setLocalPlayback: preferLocal => ipcRenderer.invoke(IPC_CHANNELS.setLocalPlayback, preferLocal),
  trackGetDetail: (id: string): Promise<TrackDetail | null> =>
    ipcRenderer.invoke(IPC_CHANNELS.trackGetDetail, id),
  trackEdit: (id, input) => ipcRenderer.invoke(IPC_CHANNELS.trackEdit, id, input),
  openLocalTracks: (): Promise<Track[]> => ipcRenderer.invoke(IPC_CHANNELS.openLocalTracks),
  baiduGetStatus: (): Promise<BaiduAuthStatus> => ipcRenderer.invoke(IPC_CHANNELS.baiduGetStatus),
  baiduLogin: (): Promise<BaiduAuthStatus> => ipcRenderer.invoke(IPC_CHANNELS.baiduLogin),
  baiduLogout: (): Promise<BaiduAuthStatus> => ipcRenderer.invoke(IPC_CHANNELS.baiduLogout),
  baiduListDirectory: (path: string): Promise<CloudEntry[]> =>
    ipcRenderer.invoke(IPC_CHANNELS.baiduListDirectory, path),
  cloudEntryContextMenu: (request: CloudDownloadRequest): Promise<CloudEntryContextMenuAction | null> =>
    ipcRenderer.invoke(IPC_CHANNELS.cloudEntryContextMenu, request),
  cloudDownload: (request: CloudDownloadRequest): Promise<string | null> =>
    ipcRenderer.invoke(IPC_CHANNELS.cloudDownload, request),
  cloudFileRows: ids => ipcRenderer.invoke(IPC_CHANNELS.cloudFileRows, ids),
  cloudDeletePreview: refs => ipcRenderer.invoke(IPC_CHANNELS.cloudDeletePreview, refs),
  cloudDeleteConfirm: ticket => ipcRenderer.invoke(IPC_CHANNELS.cloudDeleteConfirm, ticket),
  cloudDeleteCancel: ticket => ipcRenderer.invoke(IPC_CHANNELS.cloudDeleteCancel, ticket),
  onCloudDeleted: listener => {
    const handler = (_event: Electron.IpcRendererEvent, files: CloudDeleteFile[]) => listener(files)
    ipcRenderer.on(CLOUD_DELETED_CHANNEL, handler)
    return () => ipcRenderer.removeListener(CLOUD_DELETED_CHANNEL, handler)
  },
  onCloudDeleteProgress: listener => {
    const handler = (_event: Electron.IpcRendererEvent, progress: CloudDeleteProgress) => listener(progress)
    ipcRenderer.on(CLOUD_DELETE_PROGRESS_CHANNEL, handler)
    return () => ipcRenderer.removeListener(CLOUD_DELETE_PROGRESS_CHANNEL, handler)
  },
  baiduCreateTrack: (entry: CloudEntry): Promise<Track> =>
    ipcRenderer.invoke(IPC_CHANNELS.baiduCreateTrack, entry),
  baiduImportDirectory: (rootPath: string, playlistName: string): Promise<BaiduImportResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.baiduImportDirectory, rootPath, playlistName),
  baiduResyncDirectory: (rootPath: string): Promise<BaiduImportResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.baiduResyncDirectory, rootPath),
  baiduListRoots: (): Promise<LibraryRootInfo[]> => ipcRenderer.invoke(IPC_CHANNELS.baiduListRoots),
  webdavGetStatus: (): Promise<WebDAVStatus> => ipcRenderer.invoke(IPC_CHANNELS.webdavGetStatus),
  webdavDisconnect: (): Promise<WebDAVStatus> => ipcRenderer.invoke(IPC_CHANNELS.webdavDisconnect),
  webdavSaveConfig: (config: WebDAVConfig): Promise<WebDAVStatus> => ipcRenderer.invoke(IPC_CHANNELS.webdavSaveConfig, config),
  webdavListDirectory: (path: string): Promise<CloudEntry[]> => ipcRenderer.invoke(IPC_CHANNELS.webdavListDirectory, path),
  webdavCreateTrack: (entry: CloudEntry): Promise<Track> => ipcRenderer.invoke(IPC_CHANNELS.webdavCreateTrack, entry),
  webdavImportDirectory: (root: string, name: string): Promise<BaiduImportResult> => ipcRenderer.invoke(IPC_CHANNELS.webdavImportDirectory, root, name),
  webdavResyncDirectory: (root: string): Promise<BaiduImportResult> => ipcRenderer.invoke(IPC_CHANNELS.webdavResyncDirectory, root),
  webdavListRoots: (): Promise<LibraryRootInfo[]> => ipcRenderer.invoke(IPC_CHANNELS.webdavListRoots),
  onSyncProgress: (listener: (progress: SyncProgress) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, progress: SyncProgress) => listener(progress)
    ipcRenderer.on(SYNC_PROGRESS_CHANNEL, handler)
    return () => ipcRenderer.removeListener(SYNC_PROGRESS_CHANNEL, handler)
  },
  onLibraryChanged: (listener: () => void) => {
    const handler = () => listener()
    ipcRenderer.on(LIBRARY_CHANGED_CHANNEL, handler)
    return () => ipcRenderer.removeListener(LIBRARY_CHANGED_CHANNEL, handler)
  },
  playlistList: (): Promise<PlaylistSummary[]> => ipcRenderer.invoke(IPC_CHANNELS.playlistList),
  playlistCreate: (name: string, metadata?: PlaylistMetadataInput): Promise<PlaylistSummary> =>
    ipcRenderer.invoke(IPC_CHANNELS.playlistCreate, name, metadata),
  playlistUpdate: (id: string, input: PlaylistUpdateInput): Promise<PlaylistSummary> =>
    ipcRenderer.invoke(IPC_CHANNELS.playlistUpdate, id, input),
  playlistRename: (id: string, name: string): Promise<PlaylistSummary> =>
    ipcRenderer.invoke(IPC_CHANNELS.playlistRename, id, name),
  playlistDelete: (id: string): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.playlistDelete, id),
  playlistListTracks: (playlistId: string): Promise<Track[]> =>
    ipcRenderer.invoke(IPC_CHANNELS.playlistListTracks, playlistId),
  playlistAddTrack: (playlistId: string, trackId: string): Promise<void> =>
    ipcRenderer.invoke(IPC_CHANNELS.playlistAddTrack, playlistId, trackId),
  playlistRemoveTrack: (playlistId: string, trackId: string): Promise<void> =>
    ipcRenderer.invoke(IPC_CHANNELS.playlistRemoveTrack, playlistId, trackId),
  favoritesList: (): Promise<Track[]> => ipcRenderer.invoke(IPC_CHANNELS.favoritesList),
  favoritesAdd: (track: string | Track): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.favoritesAdd, track),
  favoritesRemove: (trackId: string): Promise<void> =>
    ipcRenderer.invoke(IPC_CHANNELS.favoritesRemove, trackId),
  updateGetStatus: (): Promise<UpdateSnapshot> => ipcRenderer.invoke(IPC_CHANNELS.updateGetStatus),
  updateCheck: (): Promise<UpdateSnapshot> => ipcRenderer.invoke(IPC_CHANNELS.updateCheck),
  updateDownload: (): Promise<UpdateSnapshot> => ipcRenderer.invoke(IPC_CHANNELS.updateDownload),
  updateInstall: (): Promise<boolean> => ipcRenderer.invoke(IPC_CHANNELS.updateInstall),
  cliInstall: (): Promise<string> => ipcRenderer.invoke(IPC_CHANNELS.cliInstall),
  libraryExport: (): Promise<string | null> => ipcRenderer.invoke(IPC_CHANNELS.libraryExport),
  libraryImport: (): Promise<LibraryImportResult | null> => ipcRenderer.invoke(IPC_CHANNELS.libraryImport),
  pushPlaybackState: (state: PlaybackState): Promise<void> =>
    ipcRenderer.invoke(IPC_CHANNELS.playbackPushState, state),
  ackRemoteCommand: (commandId: string): Promise<void> =>
    ipcRenderer.invoke(IPC_CHANNELS.playbackAckCommand, commandId),
  markRemotePlaybackReady: (): Promise<void> =>
    ipcRenderer.invoke(IPC_CHANNELS.playbackRemoteReady),
  trackContextMenu: (request: TrackContextMenuRequest): Promise<TrackContextMenuAction | null> =>
    ipcRenderer.invoke(IPC_CHANNELS.trackContextMenu, request),
  onOpenSettings: (listener: () => void) => {
    const handler = () => listener()
    ipcRenderer.on(OPEN_SETTINGS_CHANNEL, handler)
    return () => ipcRenderer.removeListener(OPEN_SETTINGS_CHANNEL, handler)
  },
  onUpdateStatus: (listener: (snapshot: UpdateSnapshot) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, snapshot: UpdateSnapshot) => listener(snapshot)
    ipcRenderer.on(UPDATE_STATUS_CHANNEL, handler)
    return () => ipcRenderer.removeListener(UPDATE_STATUS_CHANNEL, handler)
  },
  songInfoGet: (identifier: string): Promise<SongInfoMeta | null> =>
    ipcRenderer.invoke(IPC_CHANNELS.songInfoGet, identifier),
  songInfoLookup: (trackId: string): Promise<{ requestId: string }> =>
    ipcRenderer.invoke(IPC_CHANNELS.songInfoLookup, trackId),
  songInfoListTasks: (): Promise<SongInfoTask[]> =>
    ipcRenderer.invoke(IPC_CHANNELS.songInfoListTasks),
  songInfoGetTaskResult: (id: string): Promise<SongInfoMeta | null> =>
    ipcRenderer.invoke(IPC_CHANNELS.songInfoGetTaskResult, id),
  songInfoCancelTask: (id: string): Promise<void> =>
    ipcRenderer.invoke(IPC_CHANNELS.songInfoCancelTask, id),
  songInfoRetryTask: (id: string): Promise<{ requestId: string }> =>
    ipcRenderer.invoke(IPC_CHANNELS.songInfoRetryTask, id),
  songInfoDeleteTask: (id: string): Promise<void> =>
    ipcRenderer.invoke(IPC_CHANNELS.songInfoDeleteTask, id),
  onSongInfoTasksChanged: (listener: () => void) => {
    const handler = (): void => listener()
    ipcRenderer.on(SONG_INFO_TASKS_CHANGED_CHANNEL, handler)
    return () => ipcRenderer.removeListener(SONG_INFO_TASKS_CHANGED_CHANNEL, handler)
  },
  trackDownload: (trackId: string, dest?: string): Promise<TrackDownloadResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.trackDownload, trackId, dest),
  acoustidKeyStatus: () => ipcRenderer.invoke(IPC_CHANNELS.acoustidKeyStatus),
  acoustidKeySet: (key: string) => ipcRenderer.invoke(IPC_CHANNELS.acoustidKeySet, key),
  libraryInsights: () => ipcRenderer.invoke(IPC_CHANNELS.libraryInsights),
  desktopAutoIdentificationResolve: (trackId: string, recordingId: string | null) =>
    ipcRenderer.invoke(IPC_CHANNELS.desktopAutoIdentificationResolve, trackId, recordingId),
  desktopAutoIdentificationGet: () => ipcRenderer.invoke(IPC_CHANNELS.desktopAutoIdentificationGet),
  desktopAutoIdentificationSet: (enabled: boolean) => ipcRenderer.invoke(IPC_CHANNELS.desktopAutoIdentificationSet, enabled),
  desktopAutoIdentifyPlaying: (trackId: string) => ipcRenderer.invoke(IPC_CHANNELS.desktopAutoIdentifyPlaying, trackId),
  musicBrainzLookup: (trackId: string, method: TrackIdentificationMethod = 'auto'): Promise<MusicBrainzLookupResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.musicBrainzLookup, trackId, method),
  trackApplyIdentification: (trackId: string, identification: TrackIdentification): Promise<TrackDetail> =>
    ipcRenderer.invoke(IPC_CHANNELS.trackApplyIdentification, trackId, identification),
  aiGetConfig: (): Promise<AiConfig> => ipcRenderer.invoke(IPC_CHANNELS.aiGetConfig),

  aiSaveConfig: (config: AiConfig): Promise<AiConfig> =>
    ipcRenderer.invoke(IPC_CHANNELS.aiSaveConfig, config),
  aiFetchModels: (piWebUrl?: string): Promise<AiModelInfo[]> =>
    ipcRenderer.invoke(IPC_CHANNELS.aiFetchModels, piWebUrl),
  aiTestConnection: (): Promise<AiTestResult> => ipcRenderer.invoke(IPC_CHANNELS.aiTestConnection),
  onRemoteCommand: (listener: (command: RemoteCommand) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, command: RemoteCommand) => listener(command)
    ipcRenderer.on(PLAYBACK_REMOTE_COMMAND_CHANNEL, handler)
    return () => ipcRenderer.removeListener(PLAYBACK_REMOTE_COMMAND_CHANNEL, handler)
  }
}

contextBridge.exposeInMainWorld('api', api)
