import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AiModelInfo, LyricProgress } from '@shared/ipc'
import ActionNotice from '../ActionNotice'
import type { CornerWebApi } from './api'
import type useAutoIdentification from './useAutoIdentification'

type AutoIdentificationController = ReturnType<typeof useAutoIdentification>
type ModelApi = Pick<CornerWebApi, 'getSongInfoModel' | 'listSongInfoModels' | 'setSongInfoModel' | 'enrichment' | 'setAutoLyrics'>

function fullId(model: AiModelInfo): string {
  const provider = model.provider ?? 'opencode-go'
  return model.id.startsWith(`${provider}:`) ? model.id : `${provider}:${model.id}`
}

function errorMessage(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message.trim() : ''
  return message && message.length <= 300 && !message.includes('<') ? message : fallback
}

export default function WebSettings({ api, auto }: {
  api: ModelApi
  auto: AutoIdentificationController
}) {
  const [currentModel, setCurrentModel] = useState<string | null>(null)
  const [selectedModel, setSelectedModel] = useState('')
  const [currentLoading, setCurrentLoading] = useState(true)
  const [currentError, setCurrentError] = useState<string | null>(null)
  const [models, setModels] = useState<AiModelInfo[]>([])
  const [modelsLoading, setModelsLoading] = useState(true)
  const [modelsError, setModelsError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const mountedRef = useRef(true)
  const [lyrics, setLyrics] = useState<LyricProgress>()
  const [lyricBusy, setLyricBusy] = useState(false)
  const [lyricError, setLyricError] = useState('')

  const updateLyrics = useCallback(async (enabled?: boolean) => {
    setLyricBusy(true)
    setLyricError('')
    try {
      const status = enabled === undefined ? await api.enrichment() : await api.setAutoLyrics(enabled)
      if (mountedRef.current) setLyrics(status.transcription)
    } catch (error) {
      if (mountedRef.current) setLyricError(errorMessage(error, '无法读取或更新转录设置。'))
    } finally { if (mountedRef.current) setLyricBusy(false) }
  }, [api])

  const loadCurrent = useCallback(async () => {
    setCurrentLoading(true)
    setCurrentError(null)
    try {
      const config = await api.getSongInfoModel()
      if (!mountedRef.current) return
      setCurrentModel(config.defaultModel)
      setSelectedModel(config.defaultModel)
    } catch (error) {
      if (mountedRef.current) setCurrentError(errorMessage(error, '暂时无法读取当前模型。'))
    } finally {
      if (mountedRef.current) setCurrentLoading(false)
    }
  }, [api])

  const loadModels = useCallback(async () => {
    setModelsLoading(true)
    setModelsError(null)
    try {
      const next = await api.listSongInfoModels()
      if (mountedRef.current) setModels(next)
    } catch (error) {
      if (mountedRef.current) setModelsError(errorMessage(error, '模型目录暂时不可用，当前模型仍会保留。'))
    } finally {
      if (mountedRef.current) setModelsLoading(false)
    }
  }, [api])

  useEffect(() => {
    mountedRef.current = true
    void loadCurrent()
    void loadModels()
    void updateLyrics()
    return () => { mountedRef.current = false }
  }, [loadCurrent, loadModels, updateLyrics])

  const options = useMemo(() => {
    const byId = new Map<string, { id: string; label: string }>()
    for (const model of models) {
      const id = fullId(model)
      byId.set(id, { id, label: model.name ? `${model.name} · ${id}` : id })
    }
    const choices = [...byId.values()]
    if (currentModel && !choices.some(choice => choice.id === currentModel)) {
      choices.unshift({ id: currentModel, label: `${currentModel}（当前）` })
    }
    return choices
  }, [currentModel, models])

  async function saveModel(): Promise<void> {
    const next = selectedModel.trim()
    if (!next || next === currentModel || saving) return
    setSaving(true)
    setSaveError(null)
    setSaved(false)
    try {
      const updated = await api.setSongInfoModel(next)
      if (!mountedRef.current) return
      setCurrentModel(updated.defaultModel)
      setSelectedModel(updated.defaultModel)
      setSaved(true)
    } catch (error) {
      if (mountedRef.current) setSaveError(errorMessage(error, '模型设置未能保存，请重试。'))
    } finally {
      if (mountedRef.current) setSaving(false)
    }
  }

  return (
    <section className="web-page web-settings-page" aria-labelledby="web-settings-title">
      <div className="web-page-heading">
        <div><p className="web-eyebrow">PREFERENCES</p><h1 id="web-settings-title">设置</h1>
          <p>识别、歌词与资料检索</p></div>
      </div>

      <section className="web-settings-section" aria-labelledby="web-auto-setting-title">
        <div className="web-settings-section-heading">
          <div><h2 id="web-auto-setting-title">新歌识别</h2>
            <p>自动读取标签，匹配音频指纹并判断歌曲或纯音乐。只有一个候选时直接保存。</p></div>
          <button type="button" role="switch" className="web-auto-toggle"
            data-testid="auto-identification-toggle" aria-label="自动音频识别"
            aria-checked={auto.state.enabled} disabled={auto.loading || auto.toggleBusy}
            onClick={() => void auto.setEnabled(!auto.state.enabled)}>
            <span className="web-auto-switch-track" aria-hidden="true"><span /></span>
            <span>{auto.toggleBusy ? '保存中…' : auto.state.enabled ? '已开启' : '已关闭'}</span>
          </button>
        </div>
        <p className="web-settings-note">新文件复制完成约 12 秒后扫描，启动和每小时再检查一次。缺项通过音乐目录和 Luna 联网核对，多个相近版本留在「待确认」。</p>
        {auto.error && <ActionNotice title="自动识别状态未能更新" message={auto.error}
          action={{ label: '重试', run: () => void auto.refresh() }} onDismiss={auto.clearError} />}
        {auto.playbackMessage && <p className="web-auto-playback-message" role="status"
          data-testid="auto-identification-playback-message">{auto.playbackMessage.text}</p>}
      </section>

      <section className="web-settings-section" aria-labelledby="web-lyric-setting-title">
        <div className="web-settings-section-heading">
          <div><h2 id="web-lyric-setting-title">新歌自动转录歌词</h2>
            <p>Soniox 只转录缺歌词、音频正常的新歌。用长版替换同路径的试听或残缺片段后，也会自动检查。</p></div>
          <button type="button" role="switch" className="web-auto-toggle" data-testid="soniox-toggle"
            aria-label="新歌自动转录歌词" aria-checked={!!lyrics?.automatic}
            disabled={lyricBusy || !lyrics?.configured} onClick={() => void updateLyrics(!lyrics?.automatic)}>
            <span className="web-auto-switch-track" aria-hidden="true"><span /></span>
            <span>{lyricBusy ? '更新中…' : lyrics?.automatic ? '已开启' : lyrics?.configured ? '已关闭' : '未配置'}</span>
          </button>
        </div>
        <p className="web-settings-note">自动上传去除文件信息的音频，按时长计费。完成后保存逐行歌词，并从 Soniox 删除本次任务和音频。关闭后不会再自动提交新歌。</p>
        {lyrics?.automatic && !auto.state.enabled && !auto.loading &&
          <p className="music-note music-caution">新歌识别已关闭。手动整理并确认类型后，符合条件的新歌才能自动转录。</p>}
        {lyrics?.message && <p className="music-note" role="status">{lyrics.message}</p>}
        {lyrics && !lyrics.configured && <p className="music-note">请在运行 Corner Web 的 Mac 上配置 Soniox。</p>}
        {lyricError && <ActionNotice title="转录设置不可用" message={lyricError}
          action={{ label: '重新读取', run: () => void updateLyrics() }} />}
      </section>

      <section className="web-settings-section" aria-labelledby="web-model-setting-title">
        <div className="web-settings-section-heading">
          <div><h2 id="web-model-setting-title">联网资料检索模型</h2>
            <p>用于查找发行信息、封面、创作背景和歌词出处。歌词转录由 Soniox 处理。</p></div>
          <button type="button" className="quiet-button" data-testid="song-info-models-retry"
            disabled={modelsLoading} onClick={() => void loadModels()}>
            {modelsLoading ? '加载中…' : '刷新目录'}
          </button>
        </div>
        <div className="web-current-model">当前模型 <code data-testid="song-info-model-current">
          {currentModel ?? (currentLoading ? '读取中…' : '未读取')}
        </code></div>
        {currentError && <ActionNotice title="未能读取当前模型" message={currentError}
          action={{ label: '重试', run: () => void loadCurrent() }} />}
        {modelsError && <ActionNotice title="未能读取模型目录" message={modelsError}
          action={{ label: '重试', run: () => void loadModels() }} />}
        <label className="web-model-label" htmlFor="web-song-info-model">默认模型</label>
        <select id="web-song-info-model" className="web-model-select" data-testid="song-info-model-select"
          value={selectedModel} disabled={modelsLoading || saving || (!currentModel && options.length === 0)}
          onChange={event => { setSelectedModel(event.target.value); setSaved(false); setSaveError(null) }}>
          {!selectedModel && <option value="">{modelsLoading ? '正在读取模型目录…' : '请选择模型'}</option>}
          {options.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
        </select>
        <div className="web-model-actions">
          <button type="button" className="primary-button" data-testid="song-info-model-save"
            disabled={saving || !selectedModel.trim() || selectedModel === currentModel}
            onClick={() => void saveModel()}>{saving ? '保存中…' : '保存模型'}</button>
          {saved && <span className="web-model-saved" role="status">已保存</span>}
        </div>
        {saveError && <ActionNotice title="未能保存模型" message={saveError} />}
        <p className="web-settings-note">更改仅对之后发起的资料检索生效。</p>
      </section>
    </section>
  )
}
