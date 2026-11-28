import type { AiService } from './ai'

export class SongInfoModelSettingError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SongInfoModelSettingError'
  }
}

/** Narrow Web access to the existing song-info configuration; never expose the URL/prompt. */
export function webSongInfoSettings(ai: AiService) {
  return {
    get() {
      return { defaultModel: ai.getConfig().defaultModel }
    },
    listModels() {
      return ai.fetchModels()
    },
    set(defaultModel: unknown) {
      if (typeof defaultModel !== 'string' || defaultModel.length > 256 ||
          !/^[a-z\d][a-z\d_.-]*:[^\s\u0000-\u001f\u007f]+$/i.test(defaultModel)) {
        throw new SongInfoModelSettingError('请选择有效的模型。')
      }
      const current = ai.getConfig()
      if (current.defaultModel === defaultModel) return { defaultModel }
      // The browser can change only the model, not the service URL or the prompt.
      return { defaultModel: ai.saveConfig({ ...current, defaultModel }).defaultModel }
    }
  }
}

export type WebSongInfoSettings = ReturnType<typeof webSongInfoSettings>
