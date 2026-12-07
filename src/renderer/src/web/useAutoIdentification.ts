import { useCallback, useEffect, useRef, useState } from 'react'
import type { AutoIdentificationState, Track } from '@shared/ipc'
import type { CornerWebApi } from './api'

const REFRESH_INTERVAL_MS = 15_000
const RATE_LIMIT_RETRY_MS = 60_000

type AutoIdentificationApi = Pick<CornerWebApi,
  'getAutoIdentification' | 'setAutoIdentificationEnabled' | 'autoIdentifyPlaying' | 'resolveAutoIdentification'>

export type AutoIdentificationResolution = { trackId: string; recordingId: string | null }

function requestMessage(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message.trim() : ''
  return message && message.length <= 300 && !message.includes('<') ? message : fallback
}

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError'
}

function isRateLimited(error: unknown): boolean {
  return error instanceof Error && (error as Error & { status?: number }).status === 429
}

/** Server-backed auto identification state. Only actual PlayerBar playing events call identifyPlaying. */
export default function useAutoIdentification(
  api: AutoIdentificationApi,
  onTrackUpdated: (track: Track) => void,
  isTrackPlaying: (trackId: string) => boolean
) {
  const [state, setState] = useState<AutoIdentificationState>({ enabled: false, pending: [], noMatch: [] })
  const [loading, setLoading] = useState(true)
  const [toggleBusy, setToggleBusy] = useState(false)
  const [resolving, setResolving] = useState<AutoIdentificationResolution | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [playbackMessage, setPlaybackMessage] = useState<{ trackId: string; text: string } | null>(null)
  const mountedRef = useRef(true)
  const stateRef = useRef(state)
  const onTrackUpdatedRef = useRef(onTrackUpdated)
  const isTrackPlayingRef = useRef(isTrackPlaying)
  const requestSequenceRef = useRef(0)
  const appliedSequenceRef = useRef(0)
  const refreshInFlightRef = useRef(false)
  const refreshAgainRef = useRef(false)
  const refreshRef = useRef<() => Promise<void>>(async () => {})
  const mutationsInFlightRef = useRef(0)
  const autoControllerRef = useRef<AbortController | null>(null)
  const autoTrackIdRef = useRef<string | null>(null)
  const deferredTrackRef = useRef<Track | null>(null)
  const initialPlaybackRef = useRef<Track | null>(null)
  const hasLoadedStateRef = useRef(false)
  const playingTrackIdRef = useRef<string | null>(null)
  const attemptedTrackIdRef = useRef<string | null>(null)
  const rateLimitedUntilRef = useRef<{ trackId: string; time: number } | null>(null)
  const identifyPlayingRef = useRef<(track: Track) => void>(() => {})
  stateRef.current = state
  onTrackUpdatedRef.current = onTrackUpdated
  isTrackPlayingRef.current = isTrackPlaying

  const abortAutoIdentification = useCallback(() => {
    autoControllerRef.current?.abort()
    autoControllerRef.current = null
    autoTrackIdRef.current = null
    deferredTrackRef.current = null
  }, [])

  const applyState = useCallback((next: AutoIdentificationState, sequence: number) => {
    if (!mountedRef.current || sequence < appliedSequenceRef.current) return
    appliedSequenceRef.current = sequence
    stateRef.current = next
    setState(next)
    if (!next.enabled) abortAutoIdentification()
    const initialPlayback = initialPlaybackRef.current
    initialPlaybackRef.current = null
    hasLoadedStateRef.current = true
    if (next.enabled && initialPlayback && isTrackPlayingRef.current(initialPlayback.id)) {
      identifyPlayingRef.current(initialPlayback)
    }
  }, [abortAutoIdentification])

  const applyMutation = useCallback((mutation: { state: AutoIdentificationState; track?: Track }, sequence: number) => {
    if (!mountedRef.current) return
    if (mutation.track) onTrackUpdatedRef.current(mutation.track)
    applyState(mutation.state, sequence)
  }, [applyState])

  const refresh = useCallback(async () => {
    if (!mountedRef.current || mutationsInFlightRef.current > 0) return
    if (refreshInFlightRef.current) {
      refreshAgainRef.current = true
      return
    }
    refreshInFlightRef.current = true
    const sequence = ++requestSequenceRef.current
    try {
      const next = await api.getAutoIdentification()
      applyState(next, sequence)
      if (mountedRef.current && sequence >= appliedSequenceRef.current) setError(null)
    } catch (problem) {
      if (mountedRef.current && sequence >= appliedSequenceRef.current) {
        setError(requestMessage(problem, '暂时无法读取自动识别状态。'))
      }
    } finally {
      refreshInFlightRef.current = false
      if (mountedRef.current) setLoading(false)
      if (refreshAgainRef.current && mutationsInFlightRef.current === 0) {
        refreshAgainRef.current = false
        void refreshRef.current()
      }
    }
  }, [api, applyState])
  refreshRef.current = refresh

  useEffect(() => {
    mountedRef.current = true
    void refresh()
    const update = () => {
      if (document.visibilityState === 'visible') void refresh()
    }
    const timer = window.setInterval(update, REFRESH_INTERVAL_MS)
    window.addEventListener('focus', update)
    document.addEventListener('visibilitychange', update)
    return () => {
      mountedRef.current = false
      window.clearInterval(timer)
      window.removeEventListener('focus', update)
      document.removeEventListener('visibilitychange', update)
      abortAutoIdentification()
    }
  }, [abortAutoIdentification, refresh])

  const setEnabled = useCallback(async (enabled: boolean) => {
    if (toggleBusy || stateRef.current.enabled === enabled) return
    const previous = stateRef.current
    const optimistic = { ...previous, enabled }
    stateRef.current = optimistic
    setState(optimistic)
    setError(null)
    setPlaybackMessage(null)
    if (!enabled) abortAutoIdentification()
    setToggleBusy(true)
    mutationsInFlightRef.current += 1
    const sequence = ++requestSequenceRef.current
    try {
      const next = await api.setAutoIdentificationEnabled(enabled)
      applyState(next, sequence)
    } catch (problem) {
      if (mountedRef.current && sequence >= appliedSequenceRef.current) {
        stateRef.current = previous
        setState(previous)
        setError(requestMessage(problem, '自动识别设置未能保存。'))
      }
    } finally {
      mutationsInFlightRef.current -= 1
      if (mountedRef.current) setToggleBusy(false)
      if (mutationsInFlightRef.current === 0) void refresh()
    }
  }, [abortAutoIdentification, api, applyState, refresh, toggleBusy])

  const identifyPlaying = useCallback((track: Track) => {
    const trackChanged = playingTrackIdRef.current !== track.id
    if (trackChanged) {
      playingTrackIdRef.current = track.id
      attemptedTrackIdRef.current = null
    }
    if (!hasLoadedStateRef.current) {
      initialPlaybackRef.current = track
      return
    }
    if (!stateRef.current.enabled || track.identified) return
    // pending 需要保留原候选；no-match 允许在之后重新播放时复查双通道。
    if (stateRef.current.pending.some(item => item.trackId === track.id)) {
      attemptedTrackIdRef.current = track.id
      setPlaybackMessage({ trackId: track.id, text: '自动识别待确认' })
      return
    }
    if (autoTrackIdRef.current === track.id) return
    if (autoTrackIdRef.current !== null) {
      deferredTrackRef.current = track
      setPlaybackMessage({ trackId: track.id, text: '等待自动识别…' })
      return
    }
    const retry = rateLimitedUntilRef.current
    if (retry?.trackId === track.id && Date.now() < retry.time) return
    if (attemptedTrackIdRef.current === track.id && retry?.trackId !== track.id) return

    attemptedTrackIdRef.current = track.id
    rateLimitedUntilRef.current = null
    setPlaybackMessage({ trackId: track.id, text: '正在自动识别…' })
    const controller = new AbortController()
    autoControllerRef.current = controller
    autoTrackIdRef.current = track.id
    mutationsInFlightRef.current += 1
    const sequence = ++requestSequenceRef.current
    void api.autoIdentifyPlaying(track.id, controller.signal).then(mutation => {
      if (!mountedRef.current || sequence < appliedSequenceRef.current) return
      applyMutation(mutation, sequence)
      const pending = mutation.state.pending.some(item => item.trackId === track.id)
      const noMatch = mutation.state.noMatch.some(item => item.trackId === track.id)
      setPlaybackMessage({ trackId: track.id,
        text: mutation.track ? '自动识别成功' : pending ? '自动识别待确认' : noMatch ? '自动识别无匹配' : '自动识别未完成，可重试' })
    }).catch(problem => {
      if (!mountedRef.current || isAbort(problem) || sequence < appliedSequenceRef.current) return
      if (isRateLimited(problem)) {
        rateLimitedUntilRef.current = { trackId: track.id, time: Date.now() + RATE_LIMIT_RETRY_MS }
        setPlaybackMessage({ trackId: track.id, text: '自动识别繁忙，请稍后暂停再播放以重试。' })
      } else {
        setPlaybackMessage({ trackId: track.id,
          text: `自动识别失败：${requestMessage(problem, '本次后台识别未完成，切换到其他曲目后可再播放本曲重试。')}` })
      }
    }).finally(() => {
      mutationsInFlightRef.current -= 1
      if (autoControllerRef.current === controller) {
        autoControllerRef.current = null
        autoTrackIdRef.current = null
      }
      const deferred = deferredTrackRef.current
      deferredTrackRef.current = null
      if (deferred && isTrackPlayingRef.current(deferred.id)) identifyPlayingRef.current(deferred)
      if (mutationsInFlightRef.current === 0) void refresh()
    })
  }, [api, applyMutation, refresh])
  identifyPlayingRef.current = identifyPlaying

  const resolve = useCallback(async (trackId: string, recordingId: string | null) => {
    if (resolving) return
    setResolving({ trackId, recordingId })
    setError(null)
    mutationsInFlightRef.current += 1
    const sequence = ++requestSequenceRef.current
    try {
      const mutation = await api.resolveAutoIdentification(trackId, recordingId)
      applyMutation(mutation, sequence)
    } catch (problem) {
      if (mountedRef.current && sequence >= appliedSequenceRef.current) {
        setError(requestMessage(problem, recordingId ? '未能保存所选识别结果。' : '未能忽略此曲目。'))
      }
    } finally {
      mutationsInFlightRef.current -= 1
      if (mountedRef.current) setResolving(null)
      if (mutationsInFlightRef.current === 0) void refresh()
    }
  }, [api, applyMutation, refresh, resolving])

  return {
    state,
    loading,
    toggleBusy,
    resolving,
    error,
    playbackMessage,
    refresh,
    setEnabled,
    identifyPlaying,
    resolve,
    clearError: () => setError(null)
  }
}
