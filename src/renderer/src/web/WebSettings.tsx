import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AiModelInfo } from '@shared/ipc'
import ActionNotice from '../ActionNotice'
import type { CornerWebApi } from './api'
import type useAutoIdentification from './useAutoIdentification'

type AutoIdentificationController = ReturnType<typeof useAutoIdentification>
type ModelApi = Pick<CornerWebApi, 'getSongInfoModel' | 'listSongInfoModels' | 'setSongInfoModel'>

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
    return () => { mountedRef.current = false }
  }, [loadCurrent, loadModels])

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
          <p>自动识别与歌曲信息检索</p></div>
      </div>

      <section className="web-settings-section" aria-labelledby="web-auto-setting-title">
        <div className="web-settings-section-heading">
          <div><h2 id="web-auto-setting-title">自动音频识别</h2>
            <p>综合候选信息后，可信结果会自动保存；无法确定的曲目保留原始信息并显示为「未能确定」。</p></div>
          <button type="button" role="switch" className="web-auto-toggle"
            data-testid="auto-identification-toggle" aria-label="自动音频识别"
            aria-checked={auto.state.enabled} disabled={auto.loading || auto.toggleBusy}
            onClick={() => void auto.setEnabled(!auto.state.enabled)}>
            <span className="web-auto-switch-track" aria-hidden="true"><span /></span>
            <span>{auto.toggleBusy ? '保存中…' : auto.state.enabled ? '已开启' : '已关闭'}</span>
          </button>
        </div>
        <p className="web-settings-note">默认关闭。可从音乐库顶部的「未能确定」入口查看原曲信息与可选候选，无需选择候选。</p>
        {auto.error && <ActionNotice title="自动识别状态未能更新" message={auto.error}
          action={{ label: '重试', run: () => void auto.refresh() }} onDismiss={auto.clearError} />}
        {auto.playbackMessage && <p className="web-auto-playback-message" role="status"
          data-testid="auto-identification-playback-message">{auto.playbackMessage.text}</p>}
      </section>

      <section className="web-settings-section" aria-labelledby="web-model-setting-title">
        <div className="web-settings-section-heading">
          <div><h2 id="web-model-setting-title">歌曲信息与歌词模型</h2>
            <p>用于新发起的歌曲介绍、歌词与信息检索。</p></div>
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
        <p className="web-settings-note">只修改默认模型，不会改变 pi-web 地址或自定义检索提示词。</p>
      </section>
    </section>
  )
}
