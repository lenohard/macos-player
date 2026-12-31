import { useEffect, useMemo, useRef, useState } from 'react'
import {
  CLOUD_DELETE_LIMIT, type CloudDeleteFile, type CloudDeletePreview, type CloudDeleteRef,
  type CloudDeleteResult, type CloudEntry, type CloudFileRow, type CloudSourceId, type Track, type TrackKindFilter
} from '@shared/ipc'
import AppDialog from './AppDialog'
import MusicGlyph from './MusicGlyph'
import { LibrarySong, matchesTrackQuery, songLabel } from './LibrarySong'
import { filterName, filteredQuery, recognition, type LibraryFilter } from './LibraryStatus'
import { trackSourceLabel } from './sourceLabels'
import SearchField from './SearchField'
import './cloud-files.css'

const pageSize = 100
export type CloudScope =
  | { kind: 'library'; source: CloudSourceId | 'cloud'; search: string; offset: number; filter: LibraryFilter; type: TrackKindFilter }
  | { kind: 'tracks'; tracks: Track[]; search: string }
  | { kind: 'directory'; entries: CloudEntry[]; source: CloudSourceId; path: string }

type Item = { key: string; ref: CloudDeleteRef; track?: Track; entry?: CloudEntry; source: string }

export function isCloud(source: string): source is CloudSourceId {
  return source === 'baidu' || source === 'quark'
}

function asItem(track: Track): Item {
  return { key: track.id, ref: { trackId: track.id }, track, source: track.sourceId }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return bytes + ' B'
  if (bytes < 1024 ** 2) return (bytes / 1024).toFixed(1) + ' KB'
  if (bytes < 1024 ** 3) return (bytes / 1024 ** 2).toFixed(1) + ' MB'
  return (bytes / 1024 ** 3).toFixed(2) + ' GB'
}

export function CloudFileManager({ scope, review }: { scope: CloudScope; review: (refs: CloudDeleteRef[]) => void }) {
  const [query, setQuery] = useState(scope.kind === 'directory' ? '' : scope.search)
  const [offset, setOffset] = useState(scope.kind === 'library' ? scope.offset : 0)
  const [onlySelected, setOnlySelected] = useState(false)
  const [selected, setSelected] = useState(new Map<string, Item>())
  const [page, setPage] = useState<{ rows: Item[]; total: number }>()
  const [details, setDetails] = useState(new Map<string, CloudFileRow>())
  const [failed, setFailed] = useState(false)
  const [overLimit, setOverLimit] = useState(false)
  const anchor = useRef<string>()
  const top = useRef<HTMLDivElement>(null)
  const library = scope.kind === 'library' ? scope : undefined
  const localRows = useMemo(() => {
    if (scope.kind === 'library') return []
    if (scope.kind === 'directory') {
      return scope.entries.filter(entry => entry.deleteKey && entry.name.toLowerCase().includes(query.trim().toLowerCase()))
        .map((entry): Item => ({ entry, key: entry.deleteKey!, ref: { entryKey: entry.deleteKey! }, source: scope.source }))
    }
    const unique = new Map<string, Item>()
    for (const track of scope.tracks) {
      if (isCloud(track.sourceId) && matchesTrackQuery(track, query)) unique.set(track.id, asItem(track))
    }
    return [...unique.values()]
  }, [scope, query])

  useEffect(() => {
    if (!library || onlySelected) return
    let stale = false
    setPage(undefined)
    setFailed(false)
    const timer = window.setTimeout(() => {
      void window.api.listTracksPage(library.source, offset, pageSize,
        filteredQuery(library.filter, query), recognition(library.filter), library.type).then(result => {
        if (stale) return
        if (offset && offset >= result.total) { setOffset(0); return }
        setPage({ rows: result.tracks.filter(t => isCloud(t.sourceId)).map(asItem), total: result.total })
      }).catch(() => { if (!stale) setFailed(true) })
    }, query === library.search ? 0 : 200)
    return () => { stale = true; window.clearTimeout(timer) }
  }, [library, offset, query, onlySelected])

  const list = useMemo(() => onlySelected ? [...selected.values()] : localRows, [onlySelected, selected, localRows])
  const external = library && !onlySelected
  const total = external ? page?.total ?? 0 : list.length
  const rows = useMemo(() => external ? page?.rows ?? [] : list.slice(offset, offset + pageSize),
    [external, page, list, offset])
  useEffect(() => {
    const ids = rows.flatMap(row => row.track ? [row.track.id] : [])
    if (!ids.length) return
    let stale = false
    void window.api.cloudFileRows(ids).then(files => {
      if (!stale) setDetails(new Map(files.map(file => [file.trackId, file])))
    }).catch(() => { if (!stale) setDetails(new Map()) })
    return () => { stale = true }
  }, [rows])
  const all = rows.length > 0 && rows.every(item => selected.has(item.key))
  const some = rows.some(item => selected.has(item.key))
  const limit = selected.size === CLOUD_DELETE_LIMIT
  const toggle = (items: Item[], value: boolean) => {
    const next = new Map(selected)
    for (const row of items) {
      if (!value) next.delete(row.key)
      else next.set(row.key, row)
    }
    // A range or a page is selected in full or left unchanged.
    if (next.size > CLOUD_DELETE_LIMIT) { setOverLimit(true); return }
    setOverLimit(false)
    setSelected(next)
    if (onlySelected && next.size <= offset) {
      if (!next.size) setOnlySelected(false)
      setOffset(Math.max(0, offset - pageSize))
    }
  }
  const turn = (next: number) => {
    anchor.current = undefined
    setOverLimit(false)
    setOffset(next)
    top.current?.scrollIntoView({ block: 'start' })
  }
  const scopeTitle = scope.kind === 'directory' ? scope.path : library
    ? [library.source === 'cloud' ? '全部网盘' : trackSourceLabel(library.source),
      library.type === 'song' ? '歌曲' : library.type === 'instrumental' ? '纯音乐' : library.type === 'unknown' ? '待判断' : '',
      library.filter !== 'all' ? filterName(library.filter) : ''].filter(Boolean).join(' · ')
    : '当前列表的网盘音乐'

  return <div className="cloud-manage" ref={top}>
    <div className="cloud-search">
      <span title={scopeTitle}>{scopeTitle}</span>
      <SearchField value={query} disabled={onlySelected} aria-label="搜索网盘文件"
        placeholder={scope.kind === 'directory' ? '搜索文件名' : '搜索曲名、歌手或专辑'}
        onChange={text => { setQuery(text); turn(0) }} />
    </div>
    <div className="cloud-tools">
      <button type="button" role="checkbox" aria-checked={all || (some ? 'mixed' : false)}
        className="cloud-page-toggle" disabled={!rows.length || (!all && limit)}
        onClick={() => { anchor.current = undefined; toggle(rows, !all) }}>
        <span className="cloud-check">{all ? <MusicGlyph name="check" size={14}/> : some ? '−' : ''}</span>
        全选本页
      </button>
      <button type="button" className="cloud-picked" aria-pressed={onlySelected} disabled={!selected.size}
        onClick={() => { setOnlySelected(!onlySelected); turn(0) }}>
        {onlySelected ? '返回全部' : '已选 ' + selected.size}
      </button>
      {selected.size > 0 && <button type="button" className="cloud-clear" onClick={() => {
        setSelected(new Map()); setOverLimit(false); anchor.current = undefined
        if (onlySelected) { setOnlySelected(false); turn(0) }
      }}>清空选择</button>}
      <button className="cloud-danger" type="button" disabled={!selected.size}
        onClick={() => review([...selected.values()].map(row => row.ref))}>
        <MusicGlyph name="trash" size={15}/> 删除网盘文件{selected.size ? ' (' + selected.size + ')' : ''}
      </button>
    </div>
    <div className="cloud-pages">
      <span role="status">{overLimit ? '未选中这组文件，还能选 ' + (CLOUD_DELETE_LIMIT - selected.size) + ' 个' :
        limit ? '已选满 ' + CLOUD_DELETE_LIMIT + ' 个文件' :
        onlySelected ? '仅显示已选文件' : '仅显示网盘音频 · 按住 Shift 可连选'}</span>
      {total > 0 && <span>{offset + 1}–{offset + rows.length} / {total.toLocaleString()}</span>}
      {total > pageSize && <>
        <button className="quiet-button" disabled={!offset} onClick={() => turn(offset - pageSize)}>上一页</button>
        <button className="quiet-button" disabled={offset + pageSize >= total} onClick={() => turn(offset + pageSize)}>下一页</button>
      </>}
    </div>
    <div role="group" aria-label="选择网盘音乐">
      {rows.map((item, index) => {
        const checked = selected.has(item.key)
        const file = details.get(item.key)
        return <button key={item.key} type="button" className="cloud-pick-row" role="checkbox"
          aria-checked={checked} disabled={limit && !checked}
          aria-label={item.track ? [songLabel(item.track), file?.path].filter(Boolean).join('，') : item.entry?.name}
          onClick={event => {
            const start = event.shiftKey ? rows.findIndex(row => row.key === anchor.current) : -1
            toggle(start < 0 ? [item] : rows.slice(Math.min(start, index), Math.max(start, index) + 1), !checked)
            anchor.current = item.key
          }}>
          <span className="cloud-check">{checked && <MusicGlyph name="check" size={14}/>}</span>
          {item.track ? <LibrarySong track={item.track} filePath={file?.path}/> : <span className="cloud-filename">{item.entry?.name}</span>}
          <span>{item.entry ? formatBytes(item.entry.size) : trackSourceLabel(item.source)}
            {file && <span className="cloud-size">{formatBytes(file.size)}</span>}
          </span>
        </button>
      })}
    </div>
    {!rows.length && <p className="directory-empty">{external && !page ?
      failed ? '无法载入网盘文件，请退出管理后重试。' : '正在载入…' : '没有可选择的网盘音频。'}</p>}
  </div>
}

function FileLine({ file, error }: { file: CloudDeleteFile; error?: string }) {
  return <li>
    <div className="cloud-review-title">
      <strong>{file.title}{file.artist && ' · ' + file.artist}</strong>
      <span>{trackSourceLabel(file.sourceId)} · {formatBytes(file.size)}</span>
    </div>
    <bdi dir="ltr">{file.path}</bdi>
    {error && <p>{error}</p>}
  </li>
}

export function CloudDeleteDialog({ preview, close }: {
  preview: CloudDeletePreview
  close: (count?: number) => void
}) {
  const [completed, setCompleted] = useState<number>()
  const [canStop, setCanStop] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [result, setResult] = useState<CloudDeleteResult>()
  const [error, setError] = useState('')
  const cancelButton = useRef<HTMLButtonElement>(null)
  const submitting = useRef(false)
  const busy = completed !== undefined && !result && !error
  const { ticket, files } = preview
  const size = files.reduce((total, item) => total + item.size, 0)

  useEffect(() => { cancelButton.current?.focus({ preventScroll: true }) }, [])
  useEffect(() => window.api.onCloudDeleteProgress(progress => {
    if (progress.ticket !== ticket) return
    setCompleted(progress.completed)
    setCanStop(progress.canStop)
  }), [ticket])

  function dismiss() {
    if (busy) return
    if (!submitting.current) void window.api.cloudDeleteCancel(ticket).catch(() => {})
    close()
  }

  async function confirm() {
    if (submitting.current) return
    submitting.current = true
    setCompleted(0)
    try {
      const response = await window.api.cloudDeleteConfirm(ticket)
      if (!response.failed.length && !response.skipped.length) close(response.deleted.length)
      else setResult(response)
    } catch {
      setError('删除未完成。清单可能已失效，请刷新网盘目录，核对文件后再操作。')
    }
  }

  const title = result ? ['已删除 ' + result.deleted.length + ' 个',
    result.skipped.length ? result.skipped.length + ' 个未处理' : '',
    result.failed.length ? result.failed.length + ' 个需要核对' : ''].filter(Boolean).join('，')
    : error ? '未能完成删除' : busy ? '正在删除网盘文件' : '删除 ' + files.length + ' 个网盘文件？'

  return <AppDialog title={title} onClose={dismiss} busy={busy} footer={
    result || error ? <button type="button" className="quiet-button" onClick={dismiss}>关闭</button> :
    busy ? <>
      <span className="cloud-count" role="status">已处理 {completed} / {files.length}</span>
      {canStop && <button type="button" className="quiet-button" disabled={stopping} onClick={() => {
        setStopping(true)
        void window.api.cloudDeleteCancel(ticket).catch(() => setStopping(false))
      }}>{stopping ? '等待当前批次完成…' : '停止后续批次'}</button>}
    </> : <>
      <span className="cloud-count">{files.length} 个文件 · {formatBytes(size)}</span>
      <button type="button" className="quiet-button" ref={cancelButton} onClick={dismiss}>取消</button>
      <button type="button" className="cloud-danger" onClick={() => void confirm()}>
        <MusicGlyph name="trash" size={15}/> 确认删除
      </button>
    </>
  }>
    <div className="cloud-review">
      {error ? <p role="alert">{error}</p> : result ? <>
        {!!result.failed.length && <p role="alert">以下文件没有完成处理，请根据提示核对。Corner 不会自动重试。</p>}
        <ul>{result.failed.map(({ file, message }) =>
          <FileLine key={file.sourceId + file.path} file={file} error={message}/>)}</ul>
        {!!result.skipped.length && <>
          <p>已停止后续批次。以下文件没有发送删除请求。</p>
          <ul>{result.skipped.map(file => <FileLine key={file.sourceId + file.path} file={file}/>)}</ul>
        </>}
      </> : <>
        <div className="cloud-warning">
          <MusicGlyph name="trash" size={19}/>
          <div>
            <strong>将删除网盘里的原文件，其他设备也会受影响。</strong>
            <p>本地副本会保留。删除成功的曲目会从本机曲库、歌单、收藏和播放列表中移除。</p>
            {preview.webdavHost && <p>WebDAV · {preview.webdavHost} 上的文件可能无法恢复。</p>}
          </div>
        </div>
        {busy && <progress aria-label="删除进度" value={completed} max={files.length}/>}
        <ul>{files.map(file => <FileLine key={file.sourceId + file.path} file={file}/>)}</ul>
      </>}
    </div>
  </AppDialog>
}
