import { execFile } from 'node:child_process'
import { closeSync, constants, existsSync, fstatSync, openSync, readSync } from 'node:fs'
import { app } from 'electron'
import { request } from 'node:https'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const MAX_IDS = 4
const MBID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const MAX_RESPONSE = 256 * 1024

export class FingerprintError extends Error {
  constructor(message: string, readonly status = 422) {
    super(message)
  }
}

export interface FingerprintMatch {
  id: string
  score: number
}

function deviceClientKey(): string | undefined {
  // Finder and launchd do not inherit shell exports. Both macOS bundles can read
  // the same per-user key without coupling their profiles or restarting them.
  if (process.platform !== 'darwin') return undefined
  let fd: number
  try {
    fd = openSync(join(app.getPath('appData'), 'corner', 'acoustid-client-key'),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new FingerprintError('无法读取本机 AcoustID 应用 key，请检查钥匙文件是否为本人可读的普通文件。')
  }
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0 || stat.size > 512) {
      throw new FingerprintError('AcoustID 钥匙文件须为本人拥有的普通文件，权限设为 600，并且只包含应用 key。')
    }
    const buffer = Buffer.alloc(513)
    const bytes = readSync(fd, buffer, 0, buffer.length, 0)
    if (bytes > 512) throw new FingerprintError('AcoustID 钥匙文件只能包含应用 key。')
    return buffer.toString('utf8', 0, bytes).trim() || undefined
  } catch (error) {
    if (error instanceof FingerprintError) throw error
    throw new FingerprintError('无法读取本机 AcoustID 应用 key。')
  } finally {
    closeSync(fd)
  }
}

export function fingerprintTool(): { key: string; executable: string } {
  const key = process.env.CORNER_ACOUSTID_CLIENT_KEY?.trim() || deviceClientKey()
  if (!key) throw new FingerprintError('尚未配置 AcoustID 应用 key。请按 Corner README 配置后重试，或先用文字搜索。')
  const override = process.env.CORNER_FPCALC_PATH?.trim()
  if (override && (!isAbsolute(override) || !existsSync(override))) {
    throw new FingerprintError('CORNER_FPCALC_PATH 必须是可执行的 fpcalc 绝对路径。')
  }
  const executable = process.platform === 'win32' ? 'fpcalc.exe' : 'fpcalc'
  const directories = process.platform === 'win32'
    ? [] : ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/snap/bin']
  const fromPath = (process.env.PATH ?? '').split(process.platform === 'win32' ? ';' : ':').filter(isAbsolute)
  const found = override ?? [...directories, ...fromPath].map(dir => join(dir, executable)).find(existsSync)
  if (!found) throw new FingerprintError('找不到 Chromaprint 的 fpcalc。请安装它，或设置 CORNER_FPCALC_PATH。')
  return { key, executable: found }
}

function lookup(key: string, fingerprint: string, duration: number): Promise<unknown> {
  const body = new URLSearchParams({ client: key, fingerprint, duration: String(Math.round(duration)), meta: 'recordings' }).toString()
  return new Promise((resolve, reject) => {
    const req = request('https://api.acoustid.org/v2/lookup', {
      method: 'POST', signal: AbortSignal.timeout(12_000),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) }
    }, response => {
      const chunks: Buffer[] = []
      let bytes = 0
      response.on('error', reject)
      response.on('data', (chunk: Buffer) => {
        bytes += chunk.length
        if (bytes > MAX_RESPONSE) req.destroy(new Error('AcoustID response too large'))
        else chunks.push(chunk)
      })
      response.on('end', () => {
        if (response.statusCode !== 200) return reject(new Error('AcoustID HTTP error'))
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch (error) { reject(error) }
      })
    })
    req.on('error', reject)
    req.end(body)
  })
}

export async function matchFingerprint(
  tool: ReturnType<typeof fingerprintTool>, path: string, format: string
): Promise<{ duration: number; matches: FingerprintMatch[] }> {
  let raw: { duration?: unknown; fingerprint?: unknown } | undefined
  try {
    const { stdout } = await exec(tool.executable, ['-format', format, '-length', '120', '-json', path], {
      timeout: 45_000, maxBuffer: 256 * 1024, windowsHide: true, killSignal: 'SIGKILL'
    })
    raw = JSON.parse(stdout)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'EACCES' || code === 'ENOEXEC') {
      throw new FingerprintError('无法运行 fpcalc，请检查 CORNER_FPCALC_PATH 和程序是否适用于当前系统。')
    }
    throw new FingerprintError('无法从这首曲目提取音频指纹，请确认文件完整且格式受支持。')
  }
  const duration = raw?.duration
  const fingerprint = raw?.fingerprint
  if (typeof duration !== 'number' || !Number.isFinite(duration) || duration < 1 ||
      typeof fingerprint !== 'string' || !/^[A-Za-z0-9_-]+$/.test(fingerprint)) {
    throw new FingerprintError('音频没有可用的时长或指纹。')
  }
  let result: { status?: string; results?: unknown; error?: { code?: number } } | undefined
  try { result = await lookup(tool.key, fingerprint, duration) as typeof result } catch {
    throw new FingerprintError('暂时无法连接 AcoustID，请稍后重试。')
  }
  if (result?.status !== 'ok' || !Array.isArray(result.results)) {
    throw new FingerprintError(result?.error?.code === 4
      ? 'AcoustID 拒绝了应用 key，请检查 CORNER_ACOUSTID_CLIENT_KEY。'
      : 'AcoustID 未能完成识别，请检查配置或稍后重试。')
  }
  const matches = new Map<string, number>()
  for (const hit of result.results) {
    const score = hit?.score
    if (typeof score !== 'number' || !Number.isFinite(score) || score <= 0 || score > 1 ||
        !Array.isArray(hit.recordings)) continue
    for (const recording of hit.recordings) {
      const id = recording?.id
      if (typeof id !== 'string' || !MBID.test(id)) continue
      const normalized = id.toLowerCase()
      matches.set(normalized, Math.max(matches.get(normalized) ?? 0, score))
    }
  }
  return { duration: Math.round(duration), matches: [...matches].sort((a, b) => b[1] - a[1]).slice(0, MAX_IDS)
    .map(([id, score]) => ({ id, score: Math.round(score * 100) })) }
}
