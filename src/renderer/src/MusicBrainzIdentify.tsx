import { useEffect, useRef, useState } from 'react'
import type {
  IPCApi,
  MusicBrainzCandidate,
  TrackDetail,
  TrackIdentificationMethod,
  TrackIdentificationResult
} from '@shared/ipc'
import ActionNotice, { problemHint } from './ActionNotice'
import MusicGlyph from './MusicGlyph'
import CoverImage from './CoverImage'
import { formatDuration } from './IdentificationCandidates'
import AppDialog from './AppDialog'
import IdentificationCandidates from './IdentificationCandidates'

type IdentifyApi = Pick<IPCApi,
  'musicBrainzLookup' | 'trackApplyIdentification' | 'acoustidKeyStatus' | 'acoustidKeySet'
>

interface MusicBrainzIdentifyProps {
  detail: TrackDetail | null
  applySingle?: boolean
  api?: IdentifyApi
  onApplied(detail: TrackDetail): void
  onReviewPending?(): void
  /** 桌面播放器直接打开识别窗口；详情页仍保留原有按钮入口。 */
  initialOpen?: boolean
  showHeader?: boolean
  onClose?(): void
}

/** Both clients can apply a single result. A closed or superseded lookup must never write. */
export default function MusicBrainzIdentify({ detail, applySingle = false, api = window.api, onApplied, onReviewPending,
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
    if (lookupInFlightRef.current) {
      requestGenerationRef.current++
      lookupInFlightRef.current = false
      setLoading(false)
    }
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
    setResult(null)
    setError(null)
    setApplied(null)
    try {
      const found = await api.musicBrainzLookup(trackId, method)
      if (generation !== requestGenerationRef.current) return
      setResult(found)
      setSelectedId(found.candidates[0]?.id ?? null)
      const single = found.candidates.length === 1 ? found.candidates[0] : null
      if (applySingle && single?.id && single.title?.trim()) {
        lookupInFlightRef.current = false
        setLoading(false)
        await applyCandidate(single)
      }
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
    setResult(null)
    setSelectedId(null)
    setOpen(true)
    if (!loading) void runLookup(defaultMethod)
  }

  if (!detail) return null
  const names = { ai: '联网检索', musicbrainz: 'MusicBrainz', catalog: '音乐目录', confirmed: '已人工确认曲名和歌手',
    tags: '文件标签', luna: '联网核对', fingerprint: '音频指纹' }
  const source = detail.identificationSource && names[detail.identificationSource]
  const blocked = ['unplayable', 'empty', 'missing', 'duplicate'].includes(detail.audioIssue ?? '')
  const active = loading || applyingId !== null || acoustidKeySaving
  const list = result?.candidates ?? []
  const recording = detail.mbRecordingId
  const recordingUrl = recording && /^[0-9a-f-]{36}$/i.test(recording)
    ? 'https://musicbrainz.org/recording/' + recording : undefined
  const origin = recordingUrl || detail.metadataUrl
  const pending = !identified && onReviewPending
  return (
    <>
      {showHeader && <div className="record-operation record-recognition">
        <span className="record-operation-sign" data-known={identified}><MusicGlyph name={identified ? 'check' : 'audio'} /></span>
        <div>
          <h3>{pending ? '核对识别候选' : identified ? '已匹配录音' : '识别曲目'}</h3>
          <p>{pending ? '有多个可能的版本' : identified ? source || '音乐目录' :
            source === '文件标签' ? '已读取文件标签，可继续核对录音' : '用音频指纹或文字匹配录音'}
            {origin && <a className="music-link" href={origin} target="_blank" rel="noreferrer">
              查看来源<MusicGlyph name="outside" size={13} /></a>}
          </p>
        </div>
        <button type="button" className={identified ? 'quiet-button' : 'primary-button'}
          onClick={pending || openDialog} disabled={loading || (blocked && !pending)}>
          {pending ? '查看候选' : identified ? '重新识别' : '开始识别'}
        </button>
      </div>}
      {applied && !open && (
        <ActionNotice title="已保存识别结果" message={applied} tone="success" onDismiss={() => setApplied(null)} />
      )}
      {open && (
        <AppDialog title="识别曲目" onClose={() => { if (!applyingId) closeDialog() }} footer={
          <>
            <button type="button" className="quiet-button" disabled={!!applyingId} onClick={closeDialog}>取消</button>
            <button type="button" className="primary-button"
              disabled={active || !selected} onClick={() => { if (selected) void applyCandidate(selected) }}>
              {applyingId ? '保存中…' : '采用所选版本'}
            </button>
          </>
        }>
          <section className="recognition-dialog">
            <div className="recognition-original">
              <CoverImage className="recognition-art" src={detail.coverUrl} />
              <div><span>当前曲目</span><strong>{detail.title}</strong>
                <p>{[detail.artist || '未知艺术家', detail.album].filter(Boolean).join(' · ')}</p></div>
              <time>{formatDuration(detail.durationSec)}</time>
            </div>
            <div className="music-segments" role="group" aria-label="识别方式">
              <button type="button" aria-pressed={requestedMethod === 'fingerprint'} disabled={active}
                onClick={() => void runLookup('fingerprint')}><MusicGlyph name="audio" />音频指纹</button>
              <button type="button" aria-pressed={requestedMethod === 'text'} disabled={active}
                onClick={() => void runLookup('text')}><MusicGlyph name="search" />文字搜索</button>
            </div>
            <p className="music-note">{requestedMethod === 'fingerprint'
              ? 'AcoustID 仅接收指纹和时长。' : '用曲名和艺术家搜索 MusicBrainz。'}
              {applySingle ? '唯一候选会自动保存。' : '选择录音后点“采用所选版本”。'}</p>
            {error && <ActionNotice title="这次识别未完成" message={error}
              action={{ label: '重试', run: () => void runLookup(requestedMethod) }} onDismiss={() => setError(null)} />}
            {loading && <div className="recognition-wait" role="status">
              <span className="notice-spinner" />
              {requestedMethod === 'text' ? '正在搜索相符的录音…' : '正在比对音频指纹…'}
            </div>}
            {!loading && result?.notice && <p className="music-note" role="status">{result.notice}</p>}
            {!loading && result && !list.length &&
              <div className="recognition-none">
                <strong>暂时没有匹配的录音</strong>
                <button type="button" className="music-link" disabled={active}
                  onClick={() => void runLookup(requestedMethod === 'text' ? 'fingerprint' : 'text')}>
                  {requestedMethod === 'text' ? '试试音频指纹' : '试试文字搜索'}<MusicGlyph name="next" /></button>
              </div>}
            {!loading && result && list.length > 0 && <>
              <div className="recognition-count">
                <h3>候选录音 <span>{list.length}</span></h3>
                <span>{result.matchedBy === 'fingerprint' ? '按指纹匹配' : '按文字匹配'}</span>
              </div>
              <IdentificationCandidates result={result} selectedId={selectedId} onSelect={setSelectedId}
                disabled={!!applyingId} label="歌曲识别候选" />
            </>}
            <details className="recognition-setup" key={String(acoustidKeyConfigured === false)}
              open={acoustidKeyConfigured === false && requestedMethod === 'fingerprint'}>
              <summary>AcoustID 指纹设置
                <span>{acoustidKeyConfigured === null ? '检查中' : acoustidKeyConfigured ? '已配置' : '尚未配置'}</span>
              </summary>
              <p className="music-note">指纹识别需要应用密钥。密钥只保存在本机，输入新值即可替换。</p>
              <form className="mb-acoustid-key-form" onSubmit={event => {
                event.preventDefault()
                void saveAcoustidKey()
              }}>
                <label className="ai-field-label" htmlFor="acoustid-application-key">应用密钥</label>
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
                    placeholder={acoustidKeyConfigured ? '输入新密钥替换当前密钥' : '输入 AcoustID 应用密钥'}
                    autoComplete="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    disabled={acoustidKeySaving}
                  />
                  <button type="submit" className="primary-button"
                    disabled={!acoustidKey.trim() || acoustidKeySaving || applyingId !== null}>
                    {acoustidKeySaving ? '保存中…' : acoustidKeyConfigured ? '替换' : '保存'}
                  </button>
                </div>
              </form>
              {acoustidKeyProblem && (
                <ActionNotice
                  title={acoustidKeyProblem.operation === 'save' ? '指纹密钥 保存失败' : '指纹密钥 状态读取失败'}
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
                <ActionNotice title="指纹密钥 已保存"
                  message={loading ? '已生效，当前识别结束后可重试音频指纹。' : '已生效，可立即重试音频指纹识别。'}
                  tone="success"
                  action={loading ? undefined : { label: '重试音频识别', run: () => {
                    setAcoustidKeySaved(false)
                    void runLookup('fingerprint')
                  } }}
                  onDismiss={() => setAcoustidKeySaved(false)} />
              )}
            </details>
          </section>
        </AppDialog>
      )}
    </>
  )
}
