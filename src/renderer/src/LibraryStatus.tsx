import { KIND_CLUES, type AudioIssue, type AudioReason, type Track } from '@shared/ipc'

const audio = {
  problems: '问题音频',
  preview: '疑似试听',
  shortened: '音频片段',
  damaged: '解码异常',
  unplayable: '无法播放'
} as const
const lyrics = { lyrics: '有歌词', noLyrics: '缺歌词', transcribed: '转录歌词', review: '歌词待校对', unclear: '歌词未听清' }
const missing = { artist: '缺歌手', album: '缺专辑', cover: '缺封面' }
const filters = { ...audio, ...lyrics, ...missing, ...KIND_CLUES }
type Recognition = 'all' | 'identified' | 'unidentified'
export type LibraryFilter = Recognition | keyof typeof filters

export function isReviewList(kind: string, filter: LibraryFilter, query: string): boolean {
  return kind === 'unknown' || Object.hasOwn(audio, filter) || Object.hasOwn(KIND_CLUES, filter) ||
    /(?:^|\s)(空文件|重复路径|失效路径)(?:\s|$)/.test(query)
}

export function indexOnly(track: Track): boolean {
  return track.audioIssue === 'missing' || track.audioIssue === 'duplicate'
}

export const issueLabel = {
  empty: '空文件', missing: '路径失效', duplicate: '重复路径',
  shortened: '片段', preview: '疑似试听', damaged: '解码异常', unplayable: '无法播放'
} satisfies Record<AudioIssue, string>

export const issueExplanation = {
  header: '实际音频短于文件记录的时长，可能没有下载完整。',
  fixed: '音频在常见的试听时长处结束，可能是试听版。',
  named: '文件名标有试听或预览，可能是试听版。',
  folder: '这段短音频保存在 short 文件夹，可能只是原曲的一部分。',
  waveform: '两处波形都与较长录音吻合，当前文件只包含其中一段。',
  cloud: '网盘同名文件更长，可能是另一版本。',
  catalog: '同一录音的曲库时长明显更长。',
  decode: '读取音频时出现错误，播放可能跳过一部分。',
  embeddedTag: '音频中间检测到 ID3 标签，可能造成跳音或中断。',
  silent: '全曲几乎静音，请核对音源。'
} satisfies Record<AudioReason, string>

export function unavailable(track: Track): boolean {
  return track.audioIssue === 'empty' || track.audioIssue === 'missing' || track.audioIssue === 'unplayable'
}

export function issueFilter(input: string | null | undefined): keyof typeof filters | undefined {
  return (Object.keys(filters) as Array<keyof typeof filters>).find(k => k === input || filters[k] === input)
}

export function recognition(value: LibraryFilter): Recognition {
  return value === 'identified' || value === 'unidentified' ? value : 'all'
}

export function filteredQuery(value: LibraryFilter, query: string): string {
  const issue = issueFilter(value)
  return issue ? (filters[issue] + ' ' + query).trim() : query.trim()
}

export function filterName(value: LibraryFilter): string {
  const issue = issueFilter(value)
  return issue ? filters[issue] : value === 'identified' ? '已识别' : value === 'unidentified' ? '未识别' : '全部状态'
}

export function LibraryStatus({ value, onChange, web = false }: {
  value: LibraryFilter; onChange(filter: LibraryFilter): void; web?: boolean
}) {
  return <select className={web ? 'web-id-filter' : 'catalog-status'}
    aria-label={web ? '识别状态筛选' : '识别状态'} value={value}
    onChange={event => onChange(event.target.value as LibraryFilter)}>
    <option value="all">全部状态</option>
    <optgroup label="识别状态">
      <option value="identified">已识别</option>
      <option value="unidentified">未识别</option>
    </optgroup>
    {Object.entries({ '歌词': lyrics, '曲目资料': missing, '音频检查': audio, '待判断原因': KIND_CLUES }).map(([label, options]) =>
      <optgroup key={label} label={label}>
        {Object.entries(options).map(([key, title]) => <option key={key} value={key}>{title}</option>)}
      </optgroup> )}
  </select>
}
