import type {
  AiModelInfo,
  AutoIdentificationMutation,
  AutoIdentificationState,
  IPCApi,
  EnrichmentStatus,
  LyricRequest,
  LyricResponse,
  TrackKindFilter,
  LocalLibraryScanSummary,
  PlaylistMetadataInput,
  PlaylistSummary,
  PlaylistUpdateInput,
  SongInfoMeta,
  SongInfoTask,
  Track,
  TrackDetail,
  TrackEditInput,
  TrackIdentification,
  TrackIdentificationMethod,
  TrackIdentificationResult,
  TracksPage
} from '@shared/ipc'

export type { TrackIdentificationResult } from '@shared/ipc'

export type WebPlaylistSummary = PlaylistSummary & { builtin?: boolean }

export type CornerWebApi = Pick<IPCApi,
  | 'listTracksPage'
  | 'trackGetDetail'
  | 'trackEdit'
  | 'playlistListTracks'
  | 'playlistAddTrack'
  | 'favoritesList'
  | 'favoritesAdd'
  | 'favoritesRemove'
  | 'songInfoGet'
  | 'songInfoLookup'
  | 'songInfoListTasks'
  | 'songInfoGetTaskResult'
  | 'songInfoCancelTask'
  | 'songInfoRetryTask'
  | 'songInfoDeleteTask'
  | 'acoustidKeyStatus'
  | 'acoustidKeySet'
  | 'musicBrainzLookup'
  | 'trackApplyIdentification'
> & {
  playlistList(): Promise<WebPlaylistSummary[]>
  playlistCreate(name: string, metadata?: PlaylistMetadataInput): Promise<WebPlaylistSummary>
  playlistUpdate(id: string, input: PlaylistUpdateInput): Promise<WebPlaylistSummary>
  listRandomTracks(count: number, search?: string, identified?: 'all' | 'identified' | 'unidentified', kind?: TrackKindFilter): Promise<TracksPage>
  enrichment(action?: 'start' | 'retry' | 'pause'): Promise<EnrichmentStatus>
  setAutoLyrics(enabled: boolean): Promise<EnrichmentStatus>
  trackTranscribe(id: string, provider: LyricRequest, signal: AbortSignal): Promise<LyricResponse>
  trackDelete(id: string, version: string): Promise<{ ok: true; indexOnly: boolean }>
  trackIdentify(id: string, method?: TrackIdentificationMethod): Promise<TrackIdentificationResult>
  rescanLibrary(): Promise<LocalLibraryScanSummary>
  getAutoIdentification(): Promise<AutoIdentificationState>
  setAutoIdentificationEnabled(enabled: boolean): Promise<AutoIdentificationState>
  autoIdentifyPlaying(trackId: string, signal?: AbortSignal): Promise<AutoIdentificationMutation>
  resolveAutoIdentification(trackId: string, recordingId: string | null): Promise<AutoIdentificationMutation>
  getSongInfoModel(): Promise<SongInfoModelConfig>
  listSongInfoModels(): Promise<AiModelInfo[]>
  setSongInfoModel(defaultModel: string): Promise<SongInfoModelConfig>
}

type SongInfoModelConfig = { defaultModel: string }

type ConnectionListener = (reachable: boolean) => void

function audioUrl(id: string): string {
  return `./api/tracks/${encodeURIComponent(id)}/audio`
}

function withAudio<T extends Track>(track: T): T {
  return { ...track, playbackUrl: audioUrl(track.id) }
}

export function createCornerWebApi(onConnection: ConnectionListener): CornerWebApi {
  async function fetchApi(path: string, init?: RequestInit, reportConnection = true): Promise<Response> {
    let response: Response
    try {
      response = await fetch(path, { ...init, cache: 'no-store' })
    } catch (error) {
      if (reportConnection && !init?.signal?.aborted) onConnection(false)
      throw error
    }
    if (reportConnection) onConnection(![502, 503, 504].includes(response.status))
    return response
  }

  async function decode<T>(response: Response): Promise<T> {
    if (!response.ok) {
      const body = await response.text()
      let message = body
      try {
        const json = JSON.parse(body)
        if (typeof json?.error === 'string') message = json.error
      } catch { /* the proxy can return a plain-text error */ }
      throw Object.assign(new Error(message || `请求失败（${response.status}）`), { status: response.status })
    }
    return await response.json() as T
  }

  async function request<T>(path: string, init?: RequestInit): Promise<T> {
    return decode<T>(await fetchApi(path, init))
  }

  async function optional<T>(path: string): Promise<T | null> {
    const response = await fetchApi(path)
    if (response.status === 404) return null
    return decode<T>(response)
  }

  function mutation(method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', body: object = {}): RequestInit {
    return {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }
  }

  async function identify(id: string, method: TrackIdentificationMethod = 'auto'): Promise<TrackIdentificationResult> {
    return request<TrackIdentificationResult>(
      `./api/tracks/${encodeURIComponent(id)}/identify?method=${method}`
    )
  }

  async function autoIdentificationMutation(path: string, body: object, signal?: AbortSignal): Promise<AutoIdentificationMutation> {
    const response = await fetchApi(path, { ...mutation('POST', body), signal }, path !== './api/auto-identification/play')
    const result = await decode<AutoIdentificationMutation>(response)
    return result.track ? { ...result, track: withAudio(result.track) } : result
  }

  return {
    acoustidKeyStatus: () => request<{ configured: boolean }>('./api/settings/acoustid-key'),
    acoustidKeySet: async key => { await request('./api/settings/acoustid-key', mutation('PUT', { key })) },
    getAutoIdentification: () => request<AutoIdentificationState>('./api/auto-identification'),
    setAutoIdentificationEnabled: enabled => request<AutoIdentificationState>('./api/auto-identification', mutation('PATCH', { enabled })),
    autoIdentifyPlaying: (trackId, signal) => autoIdentificationMutation('./api/auto-identification/play', { trackId }, signal),
    resolveAutoIdentification: (trackId, recordingId) => autoIdentificationMutation('./api/auto-identification/resolve', { trackId, recordingId }),
    getSongInfoModel: () => request<SongInfoModelConfig>('./api/settings/song-info-model'),
    listSongInfoModels: async () => decode<AiModelInfo[]>(await fetchApi('./api/settings/song-info-models', undefined, false)),
    setSongInfoModel: defaultModel => request<SongInfoModelConfig>('./api/settings/song-info-model', mutation('PATCH', { defaultModel })),
    enrichment: action => request<EnrichmentStatus>('./api/library/enrichment',
      action ? mutation('POST', { action }) : undefined),
    async listTracksPage(sourceId, offset, limit, search = '', identified = 'all', kind = 'all') {
      const params = new URLSearchParams({
        sourceId,
        offset: String(offset),
        limit: String(limit),
        q: search,
        kind,
        identified
      })
      const page = await request<TracksPage>(`./api/tracks?${params}`)
      return { ...page, tracks: page.tracks.map(withAudio) }
    },

    async trackGetDetail(id) {
      const track = await optional<TrackDetail>(`./api/tracks/${encodeURIComponent(id)}`)
      return track ? withAudio(track) : null
    },

    setAutoLyrics: enabled => request<EnrichmentStatus>('./api/library/enrichment',
      mutation('POST', { action: 'lyrics-auto', enabled })),
    async trackTranscribe(id, provider, signal) {
      return decode<LyricResponse>(await fetchApi(`./api/tracks/${encodeURIComponent(id)}/transcribe`,
        { ...mutation('POST', { provider }), signal }, false))
    },
    async trackEdit(id, input: TrackEditInput) {
      const track = await request<TrackDetail>(
        `./api/tracks/${encodeURIComponent(id)}`,
        mutation('PATCH', input)
      )
      return withAudio(track)
    },

    async trackDelete(id, version) {
      return request<{ ok: true; indexOnly: boolean }>(
        `./api/tracks/${encodeURIComponent(id)}?version=${encodeURIComponent(version)}`,
        mutation('DELETE')
      )
    },

    trackIdentify: identify,
    musicBrainzLookup: identify,

    async rescanLibrary() {
      return request<LocalLibraryScanSummary>('./api/library/rescan', mutation('POST'))
    },

    async trackApplyIdentification(trackId, identification: TrackIdentification) {
      const track = await request<TrackDetail>(
        `./api/tracks/${encodeURIComponent(trackId)}`,
        mutation('PATCH', { identification })
      )
      return withAudio(track)
    },

    async playlistList() {
      return request<WebPlaylistSummary[]>('./api/playlists')
    },

    async playlistCreate(name, metadata) {
      return request<WebPlaylistSummary>('./api/playlists', mutation('POST', { name, ...metadata }))
    },

    async playlistUpdate(id, input) {
      return request<WebPlaylistSummary>(
        `./api/playlists/${encodeURIComponent(id)}`,
        mutation('PATCH', input)
      )
    },

    async listRandomTracks(count, search = '', identified = 'all', kind = 'all') {
      const params = new URLSearchParams({ sourceId: 'all', random: String(count), q: search, identified, kind })
      const page = await request<TracksPage>(`./api/tracks?${params}`)
      return { ...page, tracks: page.tracks.map(withAudio) }
    },

    async playlistListTracks(playlistId) {
      const result = await request<{ tracks: Track[] }>(
        `./api/playlists/${encodeURIComponent(playlistId)}/tracks`
      )
      return result.tracks.map(withAudio)
    },

    async playlistAddTrack(playlistId, trackId) {
      await request<{ ok: true }>(
        `./api/playlists/${encodeURIComponent(playlistId)}/tracks`,
        mutation('POST', { trackId })
      )
    },

    async favoritesList() {
      const result = await request<{ tracks: Track[] }>('./api/favorites')
      return result.tracks.map(withAudio)
    },

    async favoritesAdd(track) {
      const id = typeof track === 'string' ? track : track.id
      await request<{ ok: true }>(`./api/favorites/${encodeURIComponent(id)}`, mutation('PUT'))
    },

    async favoritesRemove(trackId) {
      await request<{ ok: true }>(`./api/favorites/${encodeURIComponent(trackId)}`, mutation('DELETE'))
    },

    async songInfoGet(identifier) {
      return optional<SongInfoMeta>(`./api/song-info?identifier=${encodeURIComponent(identifier)}`)
    },

    async songInfoLookup(trackId) {
      return request<{ requestId: string }>('./api/song-info/tasks', mutation('POST', { trackId }))
    },

    async songInfoListTasks() {
      const result = await request<{ tasks: SongInfoTask[] }>('./api/song-info/tasks')
      return result.tasks
    },

    async songInfoGetTaskResult(id) {
      return optional<SongInfoMeta>(`./api/song-info/tasks/${encodeURIComponent(id)}/result`)
    },

    async songInfoCancelTask(id) {
      await request<{ ok: true }>(
        `./api/song-info/tasks/${encodeURIComponent(id)}/cancel`, mutation('POST')
      )
    },

    async songInfoRetryTask(id) {
      return request<{ requestId: string }>(
        `./api/song-info/tasks/${encodeURIComponent(id)}/retry`, mutation('POST')
      )
    },

    async songInfoDeleteTask(id) {
      await request<{ ok: true }>(`./api/song-info/tasks/${encodeURIComponent(id)}`, mutation('DELETE'))
    }
  }
}
