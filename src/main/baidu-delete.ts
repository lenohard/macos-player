import type { CloudDeleteFile } from '../shared/ipc'
import { safeAudioPath, type DeleteOutcome } from './cloud-delete'

const endpoint = 'https://pan.baidu.com/rest/2.0/xpan/'
type Send = (url: string, init: RequestInit) => Promise<Response>
interface Metadata {
  fs_id: string
  path: string
  isdir: number
  size: number
  server_mtime: number
  md5?: string
}

// fs_id can be a JSON integer beyond Number.MAX_SAFE_INTEGER. Electron 43 and Node 22
// expose the original digits through the JSON reviver's context.
export function parseBaiduJson(text: string): unknown {
  return JSON.parse(text, (key: string, value: unknown, context?: { source?: string }) => {
    if (key !== 'fs_id' || typeof value !== 'number') return value
    if (Number.isSafeInteger(value)) return String(value)
    if (context?.source && /^[1-9]\d{0,18}$/.test(context.source)) return context.source
    throw new Error('无法准确读取百度文件编号，请升级客户端。')
  })
}

function failure(code?: unknown): DeleteOutcome {
  if (code === -6 || code === 110 || code === 111) return { status: 'failed', message: '登录已过期，请重新连接百度网盘。' }
  if (code === -9 || code === 31066) return { status: 'failed', message: '文件不存在，请刷新目录。' }
  const detail = Number.isSafeInteger(code) ? '（错误码 ' + code + '）' : ''
  return { status: 'failed', message: '百度网盘未允许删除' + detail + '，请检查文件权限。' }
}

const unknown: DeleteOutcome = { status: 'unknown', message: '百度未确认此文件的删除结果，请刷新目录核对。' }

/** Re-read every file by ID just before the path-only, synchronous filemanager request. */
export async function deleteBaiduFiles(files: CloudDeleteFile[], token: string, send: Send): Promise<DeleteOutcome[]> {
  const fail = (message: string) => files.map((): DeleteOutcome => ({ status: 'failed', message }))
  if (!files.length || files.length > 50 || files.some(file => file.sourceId !== 'baidu' ||
    !safeAudioPath(file.path) || !/^[1-9]\d{0,18}$/.test(file.remoteId))) return fail('无效的百度网盘音频。')
  const query = new URLSearchParams({
    method: 'filemetas', access_token: token, fsids: '[' + files.map(file => file.remoteId).join(',') + ']'
  })
  const options: RequestInit = { redirect: 'error', cache: 'no-store', credentials: 'omit' }
  let metadata: Metadata[]
  try {
    const response = await send(endpoint + 'multimedia?' + query, { ...options, signal: AbortSignal.timeout(20_000) })
    if (!response.ok) return fail('无法核对百度文件（HTTP ' + response.status + '）。')
    const data = parseBaiduJson(await response.text()) as { errno?: number; list?: Metadata[] }
    if (data.errno !== 0 || !Array.isArray(data.list)) return files.map(() => failure(data.errno))
    metadata = data.list
  } catch { return fail('无法核对百度文件，未发出删除请求。') }

  const valid = files.filter(file => {
    const matches = metadata.filter(row => row?.fs_id === file.remoteId)
    const row = matches[0]
    return matches.length === 1 && row.isdir === 0 && row.path === file.path && row.size === file.size &&
      row.server_mtime * 1000 === file.modifiedAt && (!file.md5 || !row.md5 || row.md5.toLowerCase() === file.md5)
  })
  const outcomes = new Map<CloudDeleteFile, DeleteOutcome>()
  if (valid.length) {
    const params = new URLSearchParams({ method: 'filemanager', opera: 'delete', access_token: token })
    const body = new URLSearchParams({ async: '0', filelist: JSON.stringify(valid.map(file => file.path)) })
    try {
      const response = await send(endpoint + 'file?' + params, {
        ...options, method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(), signal: AbortSignal.timeout(45_000)
      })
      if (!response.ok) throw new Error()
      const data = await response.json() as { errno?: number; info?: { path: string; errno: number }[]; taskid?: number }
      for (const file of valid) {
        const rows = Array.isArray(data.info) ? data.info.filter(r => r?.path === file.path) : []
        const code = rows.length === 1 ? rows[0].errno : undefined
        // A batch can partially fail. Never infer per-file success from the top-level code or request order.
        if (!data.taskid && (data.errno === 0 || data.errno === 12) && code === 0) {
          outcomes.set(file, { status: 'deleted' })
        } else if (code !== undefined && code !== 0) outcomes.set(file, failure(code))
        else if (!rows.length && data.errno && data.errno !== 12) outcomes.set(file, failure(data.errno))
        else outcomes.set(file, unknown)
      }
    } catch {
      // A timeout after POST is ambiguous. Do not repeat the write or hide the database row.
      for (const file of valid) outcomes.set(file, unknown)
    }
  }
  return files.map(file => outcomes.get(file) ??
    { status: 'failed', message: '文件已移动、被替换或无法核实，请刷新音乐库。' })
}
