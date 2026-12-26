import { useEffect, useRef, useState } from 'react'
import type {
  IPCApi,
  MusicBrainzCandidate,
  TrackDetail,
  TrackIdentificationMethod,
  TrackIdentificationResult
} from '@shared/ipc'
import ActionNotice, { problemHint } from './ActionNotice'
import AppDialog from './AppDialog'
import IdentificationCandidates from './IdentificationCandidates'

type IdentifyApi = Pick<IPCApi,
  'musicBrainzLookup' | 'trackApplyIdentification' | 'acoustidKeyStatus' | 'acoustidKeySet'
>

interface MusicBrainzIdentifyProps {
  detail: TrackDetail | null
  api?: IdentifyApi
  onApplied(detail: TrackDetail): void
  onReviewPending?(): void
  /** 桌面播放器直接打开识别窗口；详情页仍保留原有按钮入口。 */
  initialOpen?: boolean
  showHeader?: boolean
  onClose?(): void
}

/**
 * MusicBrainz 识别：候选检索不写库，用户点「使用此结果」后才写入
 * 标题/艺术家/专辑/封面/recording id 等字段。
 */
export default function MusicBrainzIdentify({ detail, api = window.api, onApplied, onReviewPending,
  initialOpen = false, showHeader = true, onClose }: MusicBrainzIdentifyProps) {
  const [open, setOpen] = useState(initialOpen)
  const [loading, setLoading] = useState(false)
  const [requestedMethod, setRequestedMethod] = useState<TrackIdentificationMethod>('fingerprint')
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<TrackIdentificationResult | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const selected = result?.candidates.find(candidate => candidate.id === selectedId)
  const [applyingId, setApplyingId] = useState<string | null>(null)
  const [applied, setApplied] = useState<string | null>(null)
  const [acoustidKey, setAcoustidKey] = useState('')
  const [acoustidKeyConfigured, setAcoustidKeyConfigured] = useState<boolean | null>(null)
  const [acoustidKeySaving, setAcoustidKeySaving] = useState(false)
  const [acoustidKeySaved, setAcoustidKeySaved] = useState(false)
  const [acoustidKeyProblem, setAcoustidKeyProblem] = useState<{
    message: string
    operation: 'status' | 'save'
  } | null>(null)
  const requestGenerationRef = useRef(0)
  const acoustidKeyGenerationRef = useRef(0)
  const lookupInFlightRef = useRef(false)
  const applyInFlightRef = useRef(false)
  const detailId = detail?.id
  const identified = Boolean(detail && (detail.identified || detail.identifiedAt))
  const defaultMethod: TrackIdentificationMethod = 'fingerprint'

  useEffect(() => {
    requestGenerationRef.current += 1
    acoustidKeyGenerationRef.current += 1
    lookupInFlightRef.current = false
    applyInFlightRef.current = false
    setOpen(initialOpen)
    setLoading(false)
    setError(null)
    setResult(null)
    setSelectedId(null)
    setApplyingId(null)
    setApplied(null)
    setAcoustidKey('')
    setAcoustidKeyConfigured(null)
    setAcoustidKeySaving(false)
    setAcoustidKeySaved(false)
    setAcoustidKeyProblem(null)
    return () => { requestGenerationRef.current += 1 }
  }, [detailId])

  useEffect(() => {
    if (!open) return
    void loadAcoustidKeyStatus()
    if (!result && !loading) void runLookup(defaultMethod)
    return () => { acoustidKeyGenerationRef.current += 1 }
  }, [open, detailId, api])

  function readableKeyError(problem: unknown): string {
    const message = problem instanceof Error
      ? problem.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
      : ''
    return message || problemHint(problem)
  }

  async function loadAcoustidKeyStatus(): Promise<void> {
    const generation = ++acoustidKeyGenerationRef.current
    setAcoustidKeyConfigured(null)
    setAcoustidKeyProblem(null)
    setAcoustidKeySaved(false)
    try {
      const status = await api.acoustidKeyStatus()
      if (generation === acoustidKeyGenerationRef.current) setAcoustidKeyConfigured(status.configured)
    } catch (problem) {
      if (generation === acoustidKeyGenerationRef.current) {
        setAcoustidKeyProblem({ message: readableKeyError(problem), operation: 'status' })
      }
    }
  }

  async function saveAcoustidKey(): Promise<void> {
    const key = acoustidKey.trim()
    if (!key || acoustidKeySaving || applyInFlightRef.current) return
    const generation = ++acoustidKeyGenerationRef.current
    setAcoustidKeySaving(true)
    setAcoustidKeyProblem(null)
    setAcoustidKeySaved(false)
    try {
      await api.acoustidKeySet(key)
      if (generation !== acoustidKeyGenerationRef.current) return
      setAcoustidKey('')
      setAcoustidKeyConfigured(true)
      setAcoustidKeySaved(true)
    } catch (problem) {
      if (generation === acoustidKeyGenerationRef.current) {
        setAcoustidKeyProblem({
          message: readableKeyError(problem).split(key).join('••••••'),
          operation: 'save'
        })
      }
    } finally {
      if (generation === acoustidKeyGenerationRef.current) setAcoustidKeySaving(false)
    }
  }

  function closeDialog(): void {
    acoustidKeyGenerationRef.current += 1
    setOpen(false)
    onClose?.()
    setAcoustidKey('')
    setAcoustidKeySaving(false)
    setAcoustidKeySaved(false)
    setAcoustidKeyProblem(null)
  }

  async function runLookup(method: TrackIdentificationMethod = defaultMethod): Promise<void> {
    const trackId = detail?.id
    if (!trackId || applyInFlightRef.current || lookupInFlightRef.current) return
    const generation = ++requestGenerationRef.current
    lookupInFlightRef.current = true
    setRequestedMethod(method)
    setLoading(true)
    setSelectedId(null)
    setError(null)
    setApplied(null)
    try {
      const found = await api.musicBrainzLookup(trackId, method)
      if (generation !== requestGenerationRef.current) return
      setResult(found)
      setSelectedId(found.candidates[0]?.id ?? null)
    } catch (problem) {
      if (generation !== requestGenerationRef.current) return
      const message = problem instanceof Error ? problem.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') : ''
      setError(message || problemHint(problem))
      setResult(null)
    } finally {
      if (generation === requestGenerationRef.current) {
        lookupInFlightRef.current = false
        setLoading(false)
      }
    }
  }

  async function applyCandidate(candidate: MusicBrainzCandidate): Promise<void> {
    const trackId = detail?.id
    if (!trackId || applyInFlightRef.current || lookupInFlightRef.current) return
    const generation = requestGenerationRef.current
    applyInFlightRef.current = true
    setApplyingId(candidate.id)
    setError(null)
    try {
      const updated = await api.trackApplyIdentification(trackId, {
        recordingId: candidate.id,
        releaseId: candidate.releaseId,
        artistId: candidate.artistId,
        album: candidate.album,
        coverUrl: candidate.coverUrl,
        score: candidate.score,
        title: candidate.title,
        artist: candidate.artist
      })
      if (generation !== requestGenerationRef.current) return
      onApplied(updated)
      setApplied(candidate.title || '未知曲名')
      closeDialog()
    } catch (problem) {
      if (generation === requestGenerationRef.current) setError(problemHint(problem))
    } finally {
      if (generation === requestGenerationRef.current) {
        applyInFlightRef.current = false
        setApplyingId(null)
      }
    }
  }

  function openDialog(): void {
    setOpen(true)
    if (!result && !loading) void runLookup(defaultMethod)
  }

  if (!detail) return null

  return (
    <>
      {showHeader && <div className="mb-identify-header">
        <div>
          <h3>歌曲识别</h3>
          <p className="ai-field-note">
            {identified
              ? `${detail?.identificationSource === 'ai' ? 'AI' : 'MusicBrainz'} 已识别${detail?.identifiedAt ? ` · ${new Date(detail.identifiedAt).toLocaleString()}` : ''}`
              : onReviewPending ? '自动识别待确认。选择并确认候选后才会更新曲目信息。'
              : '尚未识别。可通过文字或音频查找候选。'}
          </p>
        </div>
        <button type="button" className={identified ? 'quiet-button' : 'primary-button'}
          onClick={identified ? openDialog : onReviewPending ?? openDialog} disabled={loading}>
          {identified ? '重新识别' : onReviewPending ? '查看候选' : '识别歌曲'}
        </button>
      </div>}
      {applied && !open && (
        <ActionNotice title="已保存识别结果" message={applied} tone="success" onDismiss={() => setApplied(null)} />
      )}
      {open && (
        <AppDialog title="歌曲识别" onClose={closeDialog} footer={
          <button type="button" className="primary-button"
            disabled={loading || applyingId !== null || !selected}
            onClick={() => { if (selected) void applyCandidate(selected) }}>
            {applyingId ? '保存中…' : '确认使用所选结果'}
          </button>
        }>
          <div className="mb-identify">
            <section className="mb-acoustid-key" aria-label="AcoustID API Key 设置">
              <div className="mb-acoustid-key-heading">
                <h4>AcoustID Application API Key</h4>
                <span className={`settings-status${acoustidKeyConfigured ? ' connected' : ''}`} role="status">
                  {acoustidKeyConfigured === null ? '检查中…' : acoustidKeyConfigured ? '已配置' : '未配置'}
                </span>
              </div>
              <p className="ai-field-note">
                音频指纹识别需要此 Key。已保存的 Key 不会显示，输入新 Key 可替换；保存后立即生效。
              </p>
              <form className="mb-acoustid-key-form" onSubmit={event => {
                event.preventDefault()
                void saveAcoustidKey()
              }}>
                <label className="ai-field-label" htmlFor="acoustid-application-key">Application API Key</label>
                <div className="mb-acoustid-key-row">
                  <input
                    id="acoustid-application-key"
                    type="password"
                    value={acoustidKey}
                    onChange={event => {
                      setAcoustidKey(event.target.value)
                      setAcoustidKeyProblem(null)
                      setAcoustidKeySaved(false)
                    }}
                    placeholder={acoustidKeyConfigured ? '输入新 Key 以替换（不显示已保存内容）' : '输入 AcoustID Application API Key'}
                    autoComplete="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    disabled={acoustidKeySaving}
                  />
                  <button type="submit" className="primary-button"
                    disabled={!acoustidKey.trim() || acoustidKeySaving || applyingId !== null}>
                    {acoustidKeySaving ? '保存中…' : acoustidKeyConfigured ? '替换 Key' : '保存 Key'}
                  </button>
                </div>
              </form>
              {acoustidKeyProblem && (
                <ActionNotice
                  title={acoustidKeyProblem.operation === 'save' ? 'AcoustID Key 保存失败' : 'AcoustID Key 状态读取失败'}
                  message={acoustidKeyProblem.message}
                  action={{
                    label: '重试',
                    run: () => {
                      if (acoustidKeyProblem.operation === 'save') void saveAcoustidKey()
                      else void loadAcoustidKeyStatus()
                    }
                  }}
                  onDismiss={() => setAcoustidKeyProblem(null)}
                />
              )}
              {acoustidKeySaved && (
                <ActionNotice title="AcoustID Key 已保存"
                  message={loading ? '已生效，当前识别结束后可重试音频指纹。' : '已生效，可立即重试音频指纹识别。'}
                  tone="success"
                  action={loading ? undefined : { label: '重试音频识别', run: () => {
                    setAcoustidKeySaved(false)
                    void runLookup('fingerprint')
                  } }}
                  onDismiss={() => setAcoustidKeySaved(false)} />
              )}
            </section>
            <div className="mb-identify-methods">
              <button type="button" className="quiet-button" onClick={() => void runLookup('text')}
                disabled={acoustidKeySaving || applyingId !== null}>MusicBrainz 文字搜索</button>
              <button type="button" className="quiet-button" onClick={() => void runLookup('fingerprint')}
                disabled={acoustidKeySaving || applyingId !== null}>AcoustID 音频指纹</button>
            </div>
            <p className="ai-field-note">
              默认选中最佳候选，可改选。确认后才写入音乐库，不改动音频文件标签。分数仅供排序参考。
            </p>
            <p className="ai-field-note">
              音频识别会临时读取或下载音频；AcoustID 只接收指纹和时长，不接收原始音频。它识别的是录音，同一录音可能对应多个专辑。
            </p>
            {error && (
              <ActionNotice title="歌曲识别失败" message={error}
                action={{ label: '重试', run: () => void runLookup(requestedMethod) }} onDismiss={() => setError(null)} />
            )}
            {loading && (
              <div className="mb-identify-loading" role="status">
                <span className="notice-spinner" aria-hidden="true" />
                <strong>{requestedMethod === 'fingerprint'
                  ? '正在读取音频并识别指纹…'
                  : requestedMethod === 'text' ? '正在用文字搜索…' : '正在识别歌曲…'}</strong>
              </div>
            )}
            {!loading && result?.matchedBy && (
              <p className="ai-field-note mb-identify-result-note">
                本次方式：{result.matchedBy === 'fingerprint' ? '音频指纹' : '文字搜索'}
              </p>
            )}
            {!loading && result?.notice && (
              <p className="ai-field-note mb-identify-result-note" role="status">{result.notice}</p>
            )}
            {!loading && result?.candidates.length === 0 && (
              <p className="song-info-empty">{result.matchedBy === 'fingerprint'
                ? '音频识别没有找到候选，可改用文字搜索。'
                : '没有找到候选结果，可换一种识别方式重试。'}</p>
            )}
            {!loading && result && result.candidates.length > 0 && (
              <IdentificationCandidates result={result} selectedId={selectedId} onSelect={setSelectedId}
                disabled={applyingId !== null} label="歌曲识别候选" />
            )}
          </div>
        </AppDialog>
      )}
    </>
  )
}
