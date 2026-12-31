import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react'
import type { PlaylistSummary, Track, TrackDetail } from '@shared/ipc'
import CoverImage from './CoverImage'
import MusicBrainzIdentify from './MusicBrainzIdentify'

export interface PlayerBarHandle {
  /** Start a selected track synchronously in the user's click handler (iOS Safari). */
  play(track: Track, startSec?: number): void
  /** Desktop CLI transport command: toggle play/pause. */
  togglePlay(): void
  /** Desktop CLI transport command: set output volume (0..1). */
  setVolume(value: number): void
  /** Desktop CLI transport command: seek to an absolute position (seconds). */
  seek(positionSec: number): void
}

export type PlayerIcon = 'shuffle' | 'repeat' | 'repeat-1' | 'skip-back' | 'play' | 'pause' | 'skip-forward' | 'heart' | 'plus'

interface PlayerBarProps {
  renderIcon?: (name: PlayerIcon) => React.ReactNode
  coverFallbackClassName?: string
  artistFallback?: string
  tracks: Track[]
  currentIndex: number
  currentTrack?: Track
  playbackRequest: number
  temporaryTrack: boolean
  shuffle: boolean
  repeatMode: 'off' | 'all' | 'one'
  playlists: PlaylistSummary[]
  onPlayingChange(playing: boolean): void
  onTrackPlaying?(track: Track): void
  onTrackDuration?(track: Track, durationSec: number): void
  onVolumeChange(volume: number): void
  onPositionChange(positionSec: number, durationSec: number): void
  onShuffleChange(shuffle: boolean): void
  onRepeatChange(): void
  onTemporaryEnded(): void
  onNext(): void
  onPrevious(): void
  onAddToPlaylist(playlistId: string): void
  isFavorite: boolean
  onToggleFavorite(): void
  onOpenDetail(): void
  /** 当前曲目的自动识别即时反馈；桌面与网页共用。 */
  autoIdentifyFeedback?: string
  /** 仅桌面端传入；网页播放器保留原展示和识别入口。 */
  identification?: {
    detail: TrackDetail | null
    onApplied(detail: TrackDetail): void
    review?(): void
  }
}

// 文本类输入框（搜索、歌单命名等）里不应被空格劫持；range 滑杆等控件除外
function isTextInput(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  const tag = target.tagName
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (tag === 'INPUT') {
    const type = (target as HTMLInputElement).type
    return !['range', 'checkbox', 'radio'].includes(type)
  }
  return false
}

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00'
  const minutes = Math.floor(seconds / 60)
  return `${minutes}:${Math.floor(seconds % 60).toString().padStart(2, '0')}`
}

const PlayerBar = forwardRef<PlayerBarHandle, PlayerBarProps>(function PlayerBar({
  tracks,
  currentIndex,
  currentTrack,
  playbackRequest,
  temporaryTrack,
  shuffle,
  repeatMode,
  playlists,
  onPlayingChange,
  onTrackPlaying,
  onTrackDuration,
  onVolumeChange,
  onPositionChange,
  onShuffleChange,
  onRepeatChange,
  onTemporaryEnded,
  onNext,
  onPrevious,
  onAddToPlaylist,
  isFavorite,
  onToggleFavorite,
  onOpenDetail,
  autoIdentifyFeedback,
  renderIcon,
  coverFallbackClassName,
  artistFallback = '云盘音乐',
  identification
}: PlayerBarProps, ref) {
  const audioRef = useRef<HTMLAudioElement>(null)
  const explicitTrackRef = useRef<string | null>(null)
  const pendingSeek = useRef<{ src: string; seconds: number } | null>(null)
  function positionAudio(audio: HTMLAudioElement, seconds: number): void {
    const target = Math.max(0, seconds)
    // A freshly assigned source may ignore or reset a seek before HAVE_METADATA.
    if (audio.readyState === 0) pendingSeek.current = { src: audio.src, seconds: target }
    else {
      pendingSeek.current = null
      audio.currentTime = Number.isFinite(audio.duration) ? Math.min(target, audio.duration) : target
    }
    setCurrentTime(target)
  }
  const [isPlaying, setIsPlaying] = useState(false)
  const [currentTime, setCurrentTime] = useState(0)
  const [duration, setDuration] = useState(0)
  const [volume, setVolume] = useState(0.8)
  const [playbackError, setPlaybackError] = useState<string | null>(null)
  const [showPlaylistMenu, setShowPlaylistMenu] = useState(false)
  const [identifyOpen, setIdentifyOpen] = useState(false)
  const currentTrackId = currentTrack?.id
  const identifyDetail = identification && identification.detail?.id === currentTrackId ? identification.detail : null
  const displayTrack = identifyDetail ?? currentTrack
  const identificationFeedback = autoIdentifyFeedback ??
    (identification?.review && !displayTrack?.identified ? '自动识别未能确定' : null)

  useEffect(() => {
    setIdentifyOpen(false)
  }, [currentTrackId])

  useImperativeHandle(ref, () => ({
    play(track, startSec) {
      const audio = audioRef.current
      if (!audio) return
      explicitTrackRef.current = track.id
      setPlaybackError(null)
      setCurrentTime(0)
      setDuration(0)
      pendingSeek.current = null
      audio.src = track.playbackUrl
      audio.load()
      if (startSec && Number.isFinite(startSec) && startSec > 0) positionAudio(audio, startSec)
      void audio.play().catch(error => {
        if (error?.name === 'AbortError') return
        setIsPlaying(false)
        setPlaybackError('无法播放此文件')
      })
    },
    // toggleRef 每次渲染指向最新的 togglePlayback；handle 只在 layout 阶段创建一次。
    togglePlay() {
      void toggleRef.current()
    },
    setVolume(value) {
      setVolume(Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0)))
    },
    seek(positionSec) {
      const audio = audioRef.current
      if (!audio || !Number.isFinite(positionSec)) return
      positionAudio(audio, positionSec)
    }
  }), [])

  useEffect(() => {
    const audio = audioRef.current
    if (!audio) return

    if (!currentTrack) {
      pendingSeek.current = null
      setPlaybackError(null)
      audio.pause()
      audio.removeAttribute('src')
      audio.load()
      setIsPlaying(false)
      setCurrentTime(0)
      setDuration(0)
      return
    }

    const explicitlyStarted = explicitTrackRef.current === currentTrack.id
    explicitTrackRef.current = null
    setPlaybackError(null)
    if (!explicitlyStarted) {
      pendingSeek.current = null
      setCurrentTime(0)
      setDuration(0)
      audio.src = currentTrack.playbackUrl
      audio.load()
    }
    if (playbackRequest > 0 && audio.paused) {
      void audio.play().then(() => setIsPlaying(true)).catch(() => setIsPlaying(false))
    }
  }, [
    // 依赖仅限 id/playbackUrl/playbackRequest：元数据（标题/艺术家）更新不应重载音频。
    currentTrack?.id, currentTrack?.playbackUrl, playbackRequest
  ])

  useEffect(() => {
    if (audioRef.current) audioRef.current.volume = volume
    onVolumeChange(volume)
  }, [volume, onVolumeChange])

  const toggleRef = useRef(togglePlayback)
  toggleRef.current = togglePlayback

  // 窗口在前台时，空格键全局切换播放/暂停（输入框内不劫持）
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      if (event.code !== 'Space' || event.repeat) return
      if (event.metaKey || event.ctrlKey || event.altKey) return
      if (isTextInput(event.target) || (event.target instanceof HTMLElement &&
          event.target.closest('dialog, button, a[href], summary, [role="button"], [role="tab"]'))) return
      event.preventDefault()
      event.stopPropagation()
      void toggleRef.current()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [])

  async function togglePlayback(): Promise<void> {
    const audio = audioRef.current
    if (!audio || !currentTrack) return

    if (audio.paused) {
      setPlaybackError(null)
      try {
        await audio.play()
        setIsPlaying(true)
      } catch {
        setPlaybackError('无法播放此文件')
      }
    } else {
      audio.pause()
      setIsPlaying(false)
    }
  }

  function handlePrevious(): void {
    const audio = audioRef.current
    if (!audio || currentIndex < 0) return
    if (audio.currentTime > 3) {
      audio.currentTime = 0
      return
    }
    onPrevious()
  }

  function handleEnded(): void {
    if (!currentTrack) return
    if (repeatMode === 'one') {
      const audio = audioRef.current
      if (audio) {
        audio.currentTime = 0
        void audio.play().then(() => setIsPlaying(true)).catch(() => setIsPlaying(false))
      }
      return
    }
    if (temporaryTrack) {
      setIsPlaying(false)
      onTemporaryEnded()
      return
    }
    if (repeatMode === 'all' || shuffle || currentIndex < tracks.length - 1) {
      if (tracks.length <= 1 && repeatMode === 'all') {
        const audio = audioRef.current
        if (audio) {
          audio.currentTime = 0
          void audio.play().then(() => setIsPlaying(true)).catch(() => setIsPlaying(false))
        }
      } else {
        onNext()
      }
      return
    }
    setIsPlaying(false)
  }

  function seek(value: number): void {
    if (!audioRef.current) return
    audioRef.current.currentTime = value
    setCurrentTime(value)
  }

  const canGoNext = tracks.length > 0 && currentIndex >= 0
  const canGoPrevious = tracks.length > 0 && currentIndex >= 0

  return (
    <footer className="player-bar">
      <audio
        ref={audioRef}
        preload="metadata"
        onLoadedMetadata={event => {
          const audio = event.currentTarget
          const pending = pendingSeek.current
          if (pending && pending.src === audio.currentSrc) positionAudio(audio, pending.seconds)
          setDuration(audio.duration)
          onPositionChange(audio.currentTime, audio.duration)
          if (onTrackDuration && currentTrack && Number.isFinite(audio.duration) && audio.duration > 0 &&
              audio.currentSrc === new URL(currentTrack.playbackUrl, document.baseURI).href) {
            onTrackDuration(currentTrack, audio.duration)
          }
        }}
        onDurationChange={event => {
          setDuration(event.currentTarget.duration)
          onPositionChange(event.currentTarget.currentTime, event.currentTarget.duration)
        }}
        onTimeUpdate={event => {
          setCurrentTime(event.currentTarget.currentTime)
          onPositionChange(event.currentTarget.currentTime, event.currentTarget.duration)
        }}
        onPlay={() => { setIsPlaying(true); onPlayingChange(true) }}
        onPlaying={event => {
          if (!onTrackPlaying || !currentTrack) return
          const audio = event.currentTarget
          if (!audio.paused && audio.currentSrc === new URL(currentTrack.playbackUrl, document.baseURI).href) {
            onTrackPlaying(currentTrack)
          }
        }}
        onPause={() => { setIsPlaying(false); onPlayingChange(false) }}
        onEnded={handleEnded}
        onError={() => { if (currentTrack) setPlaybackError('无法播放此文件') }}
      />

      <div className="now-playing-group">
        <div
          className="now-playing"
          role="button"
          tabIndex={0}
          aria-label="查看详情"
          title="查看详情"
          onClick={onOpenDetail}
          onKeyDown={event => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              onOpenDetail()
            }
          }}
        >
          <CoverImage src={displayTrack?.coverUrl} className="cover-placeholder player-cover"
            fallbackClassName={coverFallbackClassName} alt="" />
          <div className="now-playing-text">
            <strong>{displayTrack?.title ?? '未在播放'}</strong>
            <span>{playbackError ?? displayTrack?.artist ?? (currentTrack ? artistFallback : '选择音乐开始播放')}
              {identificationFeedback && <span role="status" aria-live="polite"> · {identificationFeedback}</span>}
            </span>
          </div>
        </div>
      </div>

      <div className="transport">
        <div className="transport-buttons">
          <button
            className={`icon-button ${shuffle ? 'active-toggle' : ''}`}
            onClick={() => onShuffleChange(!shuffle)}
            disabled={tracks.length < 2}
            aria-label="随机播放"
            title="随机播放"
          >
            {renderIcon?.('shuffle') ?? '⤮'}
          </button>
          <button
            className={`icon-button ${repeatMode !== 'off' ? 'active-toggle' : ''}`}
            onClick={onRepeatChange}
            disabled={!currentTrack}
            aria-label="循环模式"
            title={repeatMode === 'off' ? '不循环' : repeatMode === 'all' ? '列表循环' : '单曲循环'}
          >
            {renderIcon?.(repeatMode === 'one' ? 'repeat-1' : 'repeat') ?? (repeatMode === 'one' ? '1' : '↻')}
          </button>
          <button
            className="icon-button"
            onClick={handlePrevious}
            disabled={!canGoPrevious}
            aria-label="上一首"
            title="上一首"
          >
            {renderIcon?.('skip-back') ?? '‹'}
          </button>
          <button
            className="play-button"
            onClick={() => void togglePlayback()}
            disabled={!currentTrack}
            aria-label={isPlaying ? '暂停' : '播放'}
            title={isPlaying ? '暂停' : '播放'}
          >
            {renderIcon?.(isPlaying ? 'pause' : 'play') ?? (isPlaying ? 'Ⅱ' : '▶')}
          </button>
          <button
            className="icon-button"
            onClick={onNext}
            disabled={!canGoNext}
            aria-label="下一首"
            title="下一首"
          >
            {renderIcon?.('skip-forward') ?? '›'}
          </button>
          <button
            className={`icon-button favorite-button ${isFavorite ? 'active-toggle' : ''}`}
            onClick={onToggleFavorite}
            disabled={!currentTrack}
            aria-label={isFavorite ? '取消收藏' : '收藏'}
            title={isFavorite ? '取消收藏' : '收藏'}
          >
            {renderIcon?.('heart') ?? (isFavorite ? '♥' : '♡')}
          </button>
          <div className="add-to-playlist">
            <button
              className="icon-button"
              disabled={!currentTrack}
              aria-label="添加到歌单"
              title="添加到歌单"
              onClick={() => setShowPlaylistMenu(open => !open)}
            >
              {renderIcon?.('plus') ?? '＋'}
            </button>
            {showPlaylistMenu && currentTrack && (
              <div className="playlist-menu" role="menu">
                {playlists.length === 0 && <span className="menu-empty">暂无歌单</span>}
                {playlists.map(playlist => (
                  <button
                    key={playlist.id}
                    role="menuitem"
                    title={playlist.name}
                    onClick={() => {
                      onAddToPlaylist(playlist.id)
                      setShowPlaylistMenu(false)
                    }}
                  >
                    {playlist.name}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
        <div className="progress-row">
          <span>{formatTime(currentTime)}</span>
          <input
            className="progress-slider"
            type="range"
            min={0}
            max={Math.max(duration, 1)}
            step={0.1}
            value={Math.min(currentTime, Math.max(duration, 1))}
            onChange={event => seek(Number(event.target.value))}
            disabled={!currentTrack || duration === 0}
            aria-label="播放进度"
          />
          <span>{formatTime(duration)}</span>
        </div>
      </div>

      <div className="player-actions">
        {identification && (
          <div
            className="player-identify-control"
            data-tooltip={identifyDetail ? '识别当前歌曲' : '正在读取曲目信息'}
          >
            <button
              type="button"
              className="player-identify-button"
              disabled={!currentTrack || !identifyDetail || identifyOpen}
              aria-label={identification.review ? '查看当前歌曲的候选' : '识别当前歌曲'}
              onClick={identification.review ?? (() => setIdentifyOpen(true))}
            >{identification.review ? '待确认' : '识别'}</button>
          </div>
        )}
        <div className="volume-control">
          <span aria-hidden="true">音量</span>
          <input
            type="range"
            min={0}
            max={1}
            step={0.01}
            value={volume}
            onChange={event => setVolume(Number(event.target.value))}
            aria-label="音量"
          />
        </div>
      </div>
      {identification && identifyOpen && identifyDetail && (
        <MusicBrainzIdentify
          detail={identifyDetail}
          applySingle
          initialOpen
          showHeader={false}
          onApplied={identification.onApplied}
          onClose={() => setIdentifyOpen(false)}
        />
      )}
    </footer>
  )
})

export default PlayerBar
