#!/usr/bin/env node
/**
 * corner CLI — controls the corner desktop player by default, and the separate
 * Corner Web library with --web. `corner help` lists commands; --json for JSON output.
 */

import { readFileSync, writeFileSync } from 'fs'
import { execFileSync } from 'child_process'
import { homedir } from 'os'
import { isAbsolute, join } from 'path'

// Mirror Electron's appData path. Desktop and Web publish separate endpoints.
// Relative XDG paths must never allow a working directory to impersonate the player.
const config = process.platform === 'win32' ? process.env.APPDATA : process.env.XDG_CONFIG_HOME
const APP_SUPPORT = join(process.platform === 'darwin' ? join(homedir(), 'Library', 'Application Support')
  : config && isAbsolute(config) ? config
  : process.platform === 'win32' ? join(homedir(), 'AppData', 'Roaming') : join(homedir(), '.config'), 'corner')
const DESKTOP_BUNDLE_ID = 'com.lenohard.corner.desktop'
const DESKTOP_APP_PATH = '/Applications/corner.app'
const TARGET_LABEL = { desktop: 'corner desktop', web: 'Corner Web' }
const HEALTH_TIMEOUT_MS = 1500
const START_TIMEOUT_MS = 20000
const START_POLL_MS = 400

// 目标（默认 desktop / --web 为 web）与解析后的端点。
let cliTarget = 'desktop'
let endpointPromise = null

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * 所选目标的发现目录（精确一个）：桌面版 desktop-cli/，网页版 corner/ 根目录。
 * CORNER_ENDPOINT_DIR 与服务端同一变量，设置后就是该目录本身（两个客户端都不再套子目录）。
 */
function discoveryDir(target) {
  const override = process.env.CORNER_ENDPOINT_DIR?.trim()
  if (override) return override
  return target === 'desktop' ? join(APP_SUPPORT, 'desktop-cli') : APP_SUPPORT
}

function readPortFile(dir) {
  try {
    return parseInt(readFileSync(join(dir, 'cli-port'), 'utf8').trim(), 10) || null
  } catch {
    return null
  }
}

function readTokenFile(dir) {
  try {
    return readFileSync(join(dir, 'cli-token'), 'utf8').trim() || null
  } catch {
    return null
  }
}

/** 无鉴权探活，并取服务声明的 mode（旧版本没有 mode 时为 null）。 */
async function probeHealth(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, {
      redirect: 'error', signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS)
    })
    if (!res.ok) return null
    const data = await res.json().catch(() => null)
    if (data?.ok !== true) return null
    return { mode: typeof data.mode === 'string' ? data.mode : null }
  } catch {
    return null
  }
}

/** 在所选目标的发现目录里找端点；顺手记录指向别的目标/旧版本的情况。 */
async function scanTarget(target, observed) {
  const dir = discoveryDir(target)
  const port = readPortFile(dir)
  if (!port) return null
  const health = await probeHealth(port)
  if (!health) return null
  if (health.mode === target) return { dir, port }
  observed.push({ dir, mode: health.mode })
  return null
}

function wrongTargetError(target, observed) {
  const lines = observed.map(o => `  ${o.dir} → ${o.mode ? `mode=${o.mode}` : '未声明 mode'}`)
  const modeHint = observed.some(o => !o.mode)
    ? '\n服务没有在 /health 声明 mode，无法确认它属于哪个目标；请把对应的 App／服务更新到最新版本后重试。'
    : ''
  const targetHint = target === 'web'
    ? 'corner --web 只连接 Corner Web 的发现文件；要控制桌面版请去掉 --web。'
    : '桌面版只使用 desktop-cli/ 下的发现文件；要操作网页库请加 --web。'
  return new Error(
    '发现文件指向另一个目标，已拒绝使用（不会用它的 token，也不会向它发请求）：\n' +
    `${lines.join('\n')}${modeHint}\n${targetHint}`
  )
}

function launchDesktopApp() {
  for (const args of [['-b', DESKTOP_BUNDLE_ID], ['-a', DESKTOP_APP_PATH]]) {
    try {
      execFileSync('open', args, { stdio: 'ignore', timeout: 5000 })
      return true
    } catch {
      // bundle id 找不到时再试安装路径
    }
  }
  return false
}

/** 桌面版：发现文件缺失/过期时拉起已安装的 App 并有限等待；网页版永不自动启动。 */
async function startDesktop(observed) {
  if (process.env.CORNER_ENDPOINT_DIR?.trim()) {
    throw new Error('已设置 CORNER_ENDPOINT_DIR（隔离测试模式），CLI 不自动启动桌面 App：' +
      '经 LaunchServices 启动的 App 收不到该环境变量，会连到真实曲库。请先手动启动一个使用该目录的桌面实例。')
  }
  if (process.platform !== 'darwin') {
    throw new Error('没有发现正在运行的 Corner 桌面版。请先打开应用后重试。')
  }
  if (!launchDesktopApp()) {
    throw new Error(`无法启动 corner 桌面 App（bundle id ${DESKTOP_BUNDLE_ID} 或 ${DESKTOP_APP_PATH}）。` +
      '请确认已安装 corner.app，或手动启动后重试。')
  }
  console.error('Starting corner desktop app...')
  const deadline = Date.now() + START_TIMEOUT_MS
  while (Date.now() < deadline) {
    await sleep(START_POLL_MS)
    const hit = await scanTarget('desktop', observed)
    if (hit) return hit
  }
  throw new Error(`已尝试启动 corner 桌面 App，但 ${START_TIMEOUT_MS / 1000} 秒内没有在 ` +
    `${discoveryDir('desktop')} 上发现声明 mode=desktop 的服务。` +
    '若 App 已在运行，请完全退出（⌘Q）后重试；若它仍是旧版本（发现文件写在 corner/ 根目录），请升级后再试。')
}

function withToken(target, { dir, port }) {
  const token = readTokenFile(dir)
  if (!token) {
    throw new Error(`发现文件不完整：缺少 ${join(dir, 'cli-token')}。请重启 ${TARGET_LABEL[target]} 以重建发现文件。`)
  }
  return { dir, port, token }
}

/** 解析端点：先确认 /health 的 mode 与所选目标一致，之后才读 token、发请求。 */
async function resolveEndpoint(target) {
  const observed = []
  const hit = await scanTarget(target, observed)
  if (hit) return withToken(target, hit)
  if (observed.length > 0) throw wrongTargetError(target, observed)
  if (target === 'web') {
    throw new Error(`Corner Web 服务未运行：${discoveryDir('web')} 下没有可用的 cli-port。` +
      'CLI 不会自动启动网页版；请先启动后台服务（launchctl kickstart -k gui/$(id -u)/com.user.corner-web）。')
  }
  return withToken(target, await startDesktop(observed))
}

function endpoint(target) {
  endpointPromise ??= resolveEndpoint(target)
  return endpointPromise
}

async function request(path, method = 'GET', body = null) {
  const { port, token } = await endpoint(cliTarget)
  const headers = { Authorization: `Bearer ${token}` }
  // Share Hub's same-origin proxy requires JSON semantics for DELETE too,
  // even when the endpoint has no request body.
  if (body || method === 'DELETE') headers['Content-Type'] = 'application/json'
  const options = { method, headers, redirect: 'error' }
  if (body) options.body = JSON.stringify(body)

  // 单次请求、不重试：mutating 请求重放会重复写入。
  const res = await fetch(`http://127.0.0.1:${port}${path}`, options)
  const data = await res.json().catch(() => null)
  if (!res.ok) {
    throw new Error(data?.error || `HTTP ${res.status}`)
  }
  if (data === null) throw new Error('服务返回的不是 JSON。')
  return data
}

async function updateAllLibraries() {
  const { libraries } = await request('/libraries')
  const results = []
  // 已安装的桌面版按路径选库。两个网盘同名时不能让它重复更新第一个库。
  const paths = libraries.map(({ rootPath }) => rootPath.replace(/\/+$/, '') || '/')
  for (const [index, { sourceId, rootPath }] of libraries.entries()) {
    const path = paths[index]
    if (paths.indexOf(path) !== paths.lastIndexOf(path)) {
      results.push({ sourceId, rootPath, ok: false, error: '多个网盘使用此路径，请在桌面版分别更新。' })
      continue
    }
    try {
      const changes = await request('/libraries/update', 'POST', { rootPath })
      results.push({ sourceId, ...changes, ok: true })
    } catch (error) {
      results.push({ sourceId, rootPath, ok: false, error: error.message })
    }
  }
  return { ok: results.every(result => result.ok), results }
}

function isJsonFlag(arg) {
  return arg === '--json' || arg === '-j'
}

/**
 * 解析 playlist 子命令的元数据选项：--name / --cover-url / --description，
 * 以及 --clear-cover / --clear-description（发送 null 清除）。其余参数按位置保留。
 * 缺值、未知选项一律报错退出，避免 Agent 误操作写错字段。
 */
function parsePlaylistOptions(args) {
  const positional = []
  const options = {}
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--clear-cover') {
      options.coverUrl = null
      continue
    }
    if (arg === '--clear-description') {
      options.description = null
      continue
    }
    if (arg === '--name' || arg === '--cover-url' || arg === '--description') {
      const value = args[index + 1]
      // 后面跟着另一个选项说明漏了值；不能把它当值吞掉。
      if (value === undefined || value.startsWith('--')) {
        console.error(`Missing value for ${arg}`)
        process.exit(1)
      }
      options[arg === '--cover-url' ? 'coverUrl' : arg.slice(2)] = value
      index += 1
      continue
    }
    if (arg.startsWith('--')) {
      console.error(`Unknown option: ${arg}`)
      process.exit(1)
    }
    positional.push(arg)
  }
  return { positional, options }
}

// Positional args (excludes --json/-j, keeps everything else incl. negative numbers)
function positional(args) {
  return args.filter(a => !isJsonFlag(a))
}

function print(data, useJson) {
  if (useJson) {
    console.log(JSON.stringify(data, null, 2))
  } else {
    console.log(formatHuman(data))
  }
}

function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0:00'
  const minutes = Math.floor(seconds / 60)
  const remaining = Math.floor(seconds % 60)
  return `${minutes}:${remaining.toString().padStart(2, '0')}`
}

function formatHuman(data) {
  if (!data) return ''

  if (Array.isArray(data.candidates)) {
    const lines = []
    if (data.matchedBy) lines.push(`识别方式：${data.matchedBy === 'fingerprint' ? '音频指纹' : '文字搜索'}`)
    if (data.notice) lines.push(data.notice)
    if (data.candidates.length === 0) lines.push('未找到候选，曲库未修改。')
    for (const [index, candidate] of data.candidates.entries()) {
      lines.push(`${index + 1}. ${candidate.title} — ${candidate.artist || '未知歌手'}` +
        `${candidate.album ? ` · ${candidate.album}` : ''} · ${candidate.id}`)
    }
    return lines.join('\n')
  }

  // song metadata
  if (typeof data.intro === 'string' && data.lyrics !== undefined && data.found !== undefined) {
    const lines = []
    const origin = { local: '本地音乐', baidu: '百度网盘', quark: 'WebDAV' }[data.source] || data.source
    if (data.title) lines.push(`${data.title}${origin ? ` [音源 · ${origin}]` : ''}`)
    if (data.artist) lines.push(`演唱者：${data.artist}`)
    if (data.album) lines.push(`专辑：${data.album}`)
    if (data.coverUrl) lines.push(`封面：${data.coverUrl}`)
    if (data.path) lines.push(`path: ${data.path}`)
    const research = data.research
    if (research) {
      for (const [key, label] of Object.entries({ released: '发行', label: '厂牌', genre: '流派', language: '语言',
        composer: '作曲', lyricist: '作词', arranger: '编曲' })) {
        if (research[key]) lines.push(label + '  ' + research[key])
      }
    }
    lines.push('', '—— 介绍 ——', data.intro || (data.found ? '暂无介绍。' : `未找到：${data.reason || '未知原因'}`))
    if (research?.version) lines.push('录音版本  ' + research.version)
    if (research?.meaning) lines.push('歌曲含义  ' + research.meaning)
    const current = data.libraryLyrics
    const labels = { manual: '手动编辑', hidden: '已手动隐藏', soniox: 'Soniox 转录', review: 'Soniox 转录 · 待校对',
      unclear: '未听清', synced: '曲库同步', local: '本地', saved: '已保存', instrumental: '纯音乐', missing: '曲库中暂无歌词' }
    lines.push('', current ? '—— 当前歌词 · ' + labels[current.state] + ' ——' : '—— 歌词 ——')
    const lyrics = current && current.state !== 'saved' ? current.text || ''
      : Array.isArray(data.lyricsBilingual) && data.lyricsBilingual.length ? data.lyricsBilingual : current?.text || data.lyrics
    if (Array.isArray(lyrics)) {
      if (lyrics.length === 0) lines.push(data.found ? '暂无歌词。' : '未找到歌词。')
      for (const line of lyrics) {
        if (line.original) lines.push(line.original)
        if (line.translated) lines.push(line.translated)
      }
    } else if (lyrics || !current) {
      lines.push(lyrics || (data.found ? '暂无歌词。' : '未找到歌词。'))
    }
    if (research?.sources?.length) {
      lines.push('', '—— 资料来源 ——')
      for (const item of research.sources) {
        if (['instrumental', 'hidden'].includes(current?.state) && ['lyrics', 'translation'].includes(item.topic)) continue
        const topic = { recording: '录音', background: '背景', lyrics: '歌词', translation: '译文' }[item.topic]
        lines.push('[' + topic + '] ' + item.title + '  ' + item.url)
      }
      if (research.lyricSearch === 'unconfirmed') lines.push('未找到可核实的歌词网页。')
    }
    return lines.join('\n')
  }

  // song info task list
  if (data.tasks && Array.isArray(data.tasks)) {
    if (data.tasks.length === 0) return 'No song info tasks.'
    return data.tasks.map((t, i) => {
      const when = new Date(t.startedAt).toLocaleString()
      const artist = t.artist ? ` — ${t.artist}` : ''
      const tools = t.toolCallCount > 0
        ? ` | tools: ${t.toolCallCount}${t.currentTool ? ` (running: ${t.currentTool})` : ''}`
        : ''
      const msg = t.message ? ` | ${t.message}` : ''
      return `${i + 1}. [${t.status}] ${t.title}${artist} | ${t.model} | ${when}${tools}${msg}\n   id: ${t.id}`
    }).join('\n')
  }

  // playlist list
  if (Array.isArray(data) && data[0]?.name !== undefined && data[0]?.trackCount !== undefined) {
    if (data.length === 0) return 'No playlists.'
    return data.map((p, i) => `${i + 1}. ${p.name} (${p.trackCount} tracks, id: ${p.id})`).join('\n')
  }

  // single playlist summary (create/rename result)
  if (data.name !== undefined && data.trackCount !== undefined && data.id !== undefined) {
    return `${data.name} (${data.trackCount} tracks, id: ${data.id})`
  }

  if (Array.isArray(data.results)) {
    if (data.results.length === 0) return '没有已导入的网盘音乐库。'
    return data.results.map(r => `[${r.sourceId}] ${r.rootPath} ` + (r.ok
      ? `扫描 ${r.scanned} · 新增 ${r.added} · 更新 ${r.updated} · 移除 ${r.removed}`
      : `失败：${r.error}`)).join('\n')
  }

  // source list
  if (Array.isArray(data) && data[0]?.type !== undefined) {
    return data.map((s, i) => `${i + 1}. ${s.name} [${s.type}] (id: ${s.id})`).join('\n')
  }

  if (typeof data.configured === 'boolean' && typeof data.automatic === 'boolean' && typeof data.queued === 'number') {
    return ['Soniox ' + (data.configured ? '已配置' : '未配置'), '新歌自动转录' + (data.automatic ? '已开启' : '已关闭'),
      data.running ? '转录中' : '空闲', '排队 ' + data.queued, data.message].filter(Boolean).join(' · ')
  }

  if (data.counts && typeof data.processed === 'number') {
    const c = data.counts
    return [data.running ? '正在整理' : data.message || '曲库整理', `${data.processed}/${data.total}，失败 ${data.failed}`,
      `歌曲 ${c.song} · 纯音乐 ${c.instrumental} · 待判断 ${c.unknown} · 音频片段 ${c.shortened} · 空文件 ${c.empty} · 失效路径 ${c.missing} · 重复路径 ${c.aliases}`,
      `歌手 ${c.artist} · 专辑 ${c.album} · 封面 ${c.cover} · 歌词 ${c.lyrics} · 仅有草稿 ${c.drafts}`,
      ...(data.transcription ? [`Soniox ${c.soniox} · 待校对 ${c.reviewLyrics} · 未听清 ${c.unclearLyrics} · 缺歌词 ${c.missingLyrics}`] : [])].join('\n')
  }

  // search / favorites results
  if (data.tracks && Array.isArray(data.tracks)) {
    if (data.tracks.length === 0) return 'No tracks found.'
    return data.tracks.map((t, i) =>
      `${i + 1}. ${t.title} — ${t.artist || 'unknown'}${t.album ? ' · ' + t.album : ''} [${t.sourceId}${t.kind ? ', ' + t.kind : ''}${t.audioIssue ? ', ' + t.audioIssue : ''}] (id: ${t.id})`
    ).join('\n')
  }

  // history entries
  if (data.entries && Array.isArray(data.entries)) {
    if (data.entries.length === 0) return 'No history.'
    return data.entries.map((e, i) =>
      `${i + 1}. ${e.track.title} — ${e.track.artist || 'unknown'} (${new Date(e.playedAt).toLocaleString()})`
    ).join('\n')
  }

  // play result
  if (data.track) {
    return `▶ ${data.track.title} — ${data.track.artist || 'unknown'} [${data.track.sourceId}]`
  }
  if (data.trackCount !== undefined && data.ok) {
    return `▶ Playing (${data.trackCount} tracks)`
  }
  if (data.appended !== undefined && data.ok) {
    return `Appended ${data.appended} tracks to the queue`
  }

  // status with playback info
  if (data.ok !== undefined && data.running) {
    const label = TARGET_LABEL[cliTarget]
    const pb = data.playback
    if (!pb) return `${label} is running (no playback info)`

    const playIcon = pb.isPlaying ? '▶' : '⏸'
    const lines = [`${label} is running`]

    if (pb.currentTrack) {
      lines.push(`  ${playIcon} ${pb.currentTrack.title} — ${pb.currentTrack.artist || 'unknown'}`)
      lines.push(`    source: ${pb.currentTrack.sourceId} | id: ${pb.currentTrack.id}`)
      lines.push(`    ${formatTime(pb.positionSec)} / ${formatTime(pb.durationSec)} | volume: ${Math.round((pb.volume ?? 0) * 100)}%`)
    } else {
      lines.push(`  ${playIcon} No track loaded`)
    }

    lines.push('')
    lines.push(`  queue: ${pb.queueLength} tracks | index: ${pb.currentIndex}`)
    lines.push(`  shuffle: ${pb.shuffle ? 'on' : 'off'} | repeat: ${pb.repeatMode}`)

    return lines.join('\n')
  }

  // download result
  if (data.ok && data.path && data.bytes !== undefined) {
    const sizeMB = (data.bytes / (1024 * 1024)).toFixed(1)
    return `Downloaded: ${data.path} (${sizeMB} MB, source: ${data.source})`
  }

  // simple ok response
  if (data.ok !== undefined && data.ok) return 'OK'

  // fallback
  if (data.ok !== undefined && data.error) return `Error: ${data.error}`
  return JSON.stringify(data, null, 2)
}

const WEB_UNSUPPORTED = new Map([
  ['cloud', '网盘文件管理只能在桌面版使用'],
  ['toggle', '播放控制由浏览器播放页负责'],
  ['next', '播放控制由浏览器播放页负责'],
  ['prev', '播放控制由浏览器播放页负责'],
  ['shuffle', '播放控制由浏览器播放页负责'],
  ['repeat', '播放控制由浏览器播放页负责'],
  ['volume', '播放控制由浏览器播放页负责'],
  ['seek', '播放控制由浏览器播放页负责'],
  ['play', '播放控制由浏览器播放页负责'],
  ['queue', '播放控制由浏览器播放页负责'],
  ['events', '网页版不提供播放事件流'],
  ['library', '网页版的音乐库更新（/libraries/update）暂未开放']
])

const HELP = `corner CLI — control the corner desktop player, or manage the Corner Web library

Usage:
  corner <command> [--json]               desktop app (default); starts it if needed
  corner --web <command> [--json]         Corner Web library service (never auto-started)
                                          --web only counts as the first argument; elsewhere it is a value
  corner help                             show this help

Both targets (desktop by default; add --web for the Web library):
  corner status                           service status (playback only on desktop)
  corner playlists                        list playlists
  corner playlist create <name> [--cover-url <url>] [--description <text>]
                                          create a playlist (optional cover & description)
  corner playlist edit <id> [--name <name>] [--cover-url <url>|--clear-cover] [--description <text>|--clear-description]
                                          edit a playlist's name, cover, or description
  corner playlist rename <id> <name>      rename a playlist
  corner playlist delete <id>             delete a playlist
  corner playlist tracks <id>             list playlist tracks
  corner playlist add <id> <trackId>      add a track to a playlist
  corner playlist remove <id> <trackId>   remove a track from a playlist
  corner sources                          list sources
  corner search [query] [--kind song|instrumental|unknown|all]  search titles, artists, albums and filenames
  corner library sync [status|start|prefer-local|prefer-cloud]  desktop Baidu metadata and playback preference
  corner library sync connect <host.ts.net>  read metadata from your Tailscale host
  corner library sync disconnect             return to same-machine Corner Web
  corner --web enrich [status|start|retry|pause]  organize local tracks and inspect coverage
  corner favorites                        list favorite tracks
  corner favorite <trackId>               add to favorites
  corner unfavorite <trackId>             remove from favorites
  corner history [limit]                  show recently played tracks
  corner track identify <trackId> [--method auto|text|fingerprint]
                                          preview candidates; fingerprint can read cloud audio
  corner track apply-identification <trackId> <recordingId> --from <preview.json>
                                          save one confirmed candidate from identify --json
  corner --web lyrics configure            read SONIOX_API_KEY from this Mac's environment, preserve auto setting
  corner --web lyrics [status|enable|disable]   inspect or change paid transcription for newly added songs
  corner --web track transcribe <trackId>  queue paid Soniox transcription for an eligible song
  corner track edit <trackId> [--kind song|instrumental|unknown|auto] [--title <title>] [--artist <artist>|--clear-artist] [--album <album>|--clear-album] [--cover-url <url>|--clear-cover] [--lyrics-file <path>|--clear-lyrics]
                                          edit library metadata (does not write file tags)
  corner track confirm-names <trackId>    confirm the existing title and artist (also --web)
  corner track confirm-lyrics <trackId>   approve a pending transcript with its timing (also --web)
  corner track delete <id> [id...] --yes  move local originals to Trash, remove duplicate/missing path records only
  corner download <trackId> [--out <path>] download track audio to local disk
  corner song-info --track <trackId>       start the complete AI lookup for a library track
  corner song-info --prompt <text>        query and save complete song information
  corner song-info --get <id|path|title>  read saved song metadata
  corner song-info --tasks                list search tasks (running + recent history)
  corner song-info --result <id>          read a search snapshot and current library lyrics
  corner song-info --cancel <id>          cancel a running task
  corner song-info --retry <id>           re-run the original request (new task)
  corner song-info --delete <id>          delete a finished task
  corner export [file]                    export playlists & favorites to JSON
  corner import <file>                    import playlists & favorites from backup

Desktop only (rejected when --web is given):
  corner toggle                           toggle play/pause
  corner next | corner prev               next / previous track
  corner shuffle | corner repeat          toggle shuffle / cycle repeat mode
  corner volume <0..1>                    set volume
  corner seek <seconds> | +<s> | -<s>     seek (absolute or relative)
  corner play --playlist-id <id>          play a playlist
  corner play --track-id <id>             play a single track
  corner play --query <query>             search & play first match
  corner play --random [count]            play random tracks (default 20)
  corner queue append --random <count>    append random tracks to the queue (count: 1-10)
  corner events                           stream playback events (SSE)
  corner cloud delete <trackId> [trackId...]  preview up to 500 original cloud files, no deletion
  corner cloud delete --confirm <ticket>     delete exactly the previewed files (ticket expires in 5 min)
  corner libraries                        list imported cloud libraries
  corner library update <rootPath>        rescan one imported library
  corner library update --all [--json]    rescan all imported cloud libraries in order

Each target has its own discovery files, so commands never switch library silently
(CORNER_ENDPOINT_DIR, used for isolated testing, overrides the directory itself for both):
  desktop  ~/Library/Application Support/corner/desktop-cli/{cli-port,cli-token}
  web      ~/Library/Application Support/corner/{cli-port,cli-token}
The desktop app is started on demand; the Web service must already be running.

Add --json or -j to any command for JSON output.`

async function streamEvents() {
  const { port, token } = await endpoint(cliTarget)
  const res = await fetch(`http://127.0.0.1:${port}/events`, {
    headers: { Authorization: `Bearer ${token}` }, redirect: 'error'
  })
  if (!res.ok) {
    console.error(`HTTP ${res.status}`)
    process.exit(1)
  }
  process.stdout.write('Listening for playback events (Ctrl-C to stop)...\n')
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    process.stdout.write(decoder.decode(value, { stream: true }))
  }
}

async function main() {
  // 目标选择：默认桌面版；--web 只在第一个位置作为全局选项生效。
  // 其他位置的 '--web' 一律当值处理（如 song-info --prompt '--web'、名为 --web 的歌单），
  // 否则会让某些命令被悄悄改到另一个库上执行。
  const argv = process.argv.slice(2)
  const leadingWeb = argv[0] === '--web'
  cliTarget = leadingWeb ? 'web' : 'desktop'
  const args = leadingWeb ? argv.slice(1) : argv
  if (args.length === 0) {
    console.log(HELP)
    process.exit(0)
  }

  const cmd = args[0]
  const rest = args.slice(1)
  const useJson = rest.some(isJsonFlag)
  const flags = positional(rest)

  // 网页库只有读取/整理命令：播放控制、播放事件流、音乐库更新仅桌面版支持。
  if (cliTarget === 'web' && WEB_UNSUPPORTED.has(cmd)) {
    console.error(`corner --web 不支持 ${cmd}：${WEB_UNSUPPORTED.get(cmd)}。`)
    console.error(`去掉 --web 才会作用于桌面版：corner ${args.join(' ')}`)
    process.exit(1)
  }

  try {
    switch (cmd) {
      case 'help':
      case '--help':
      case '-h':
        console.log(HELP)
        break

      case 'playlists': {
        const data = await request('/playlists')
        print(data, useJson)
        break
      }
      case 'sources': {
        const data = await request('/sources')
        print(data, useJson)
        break
      }
      case 'libraries': {
        const data = await request('/libraries')
        print(data, useJson)
        break
      }
      case 'cloud': {
        const [action, ...values] = flags
        const usage = 'Usage: corner cloud delete <trackId> [trackId...] | corner cloud delete --confirm <ticket>'
        const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
        if (action !== 'delete' || !values.length) throw new Error(usage)
        if (values[0] === '--confirm') {
          if (values.length !== 2 || !uuid.test(values[1])) throw new Error(usage)
          const result = await request('/cloud/delete/confirm', 'POST', { ticket: values[1] })
          if (useJson) print(result, true)
          else {
            console.log(`已删除 ${result.deleted.length} 个网盘文件，${result.failed.length} 个未确认删除。`)
            for (const { file, message } of result.failed) console.log(`${file.path} — ${message}`)
          }
          if (result.failed.length) process.exitCode = 1
        } else {
          if (!values.every(id => uuid.test(id))) throw new Error(usage)
          const preview = await request('/cloud/delete/preview', 'POST', { trackIds: values })
          if (useJson) print(preview, true)
          else {
            console.log(`待删除 ${preview.files.length} 个网盘原文件，尚未执行。其他设备也会受到影响，WebDAV 文件可能无法恢复。`)
            for (const file of preview.files) {
              console.log(`[${file.sourceId === 'baidu' ? '百度网盘' : 'WebDAV ' + preview.webdavHost}] ${file.path} (${file.size} B)`)
            }
            console.log(`核对后在 5 分钟内执行 corner cloud delete --confirm ${preview.ticket}`)
          }
        }
        break
      }
      case 'library': {
        const [sub, ...subArgs] = flags
        switch (sub) {
          case 'sync': {
            const action = subArgs[0] ?? 'status'
            if (leadingWeb || (action === 'connect' ? subArgs.length !== 2 : subArgs.length > 1) ||
                !['status', 'start', 'prefer-local', 'prefer-cloud', 'connect', 'disconnect'].includes(action)) {
              throw new Error('Usage: corner library sync [status|start|connect <host.ts.net>|disconnect|prefer-local|prefer-cloud]')
            }
            if (action === 'connect' || action === 'disconnect') {
              print(await request('/library/metadata-sync', 'PATCH', { catalogHost: action === 'connect' ? subArgs[1] : null }), useJson)
              break
            }
            if (subArgs[0]?.startsWith('prefer-')) {
              print(await request('/library/metadata-sync', 'PATCH', { preferLocalPlayback: subArgs[0] === 'prefer-local' }), useJson)
              break
            }
            print(await request('/library/metadata-sync', subArgs[0] === 'start' ? 'POST' : 'GET'), useJson)
            break
          }
          case 'update': {
            if (subArgs.length === 1 && subArgs[0] === '--all') {
              const summary = await updateAllLibraries()
              print(summary, useJson)
              if (!summary.ok) process.exitCode = 1
              break
            }
            if (!subArgs.length || subArgs.some(arg => arg.startsWith('--'))) {
              throw new Error('Usage: corner library update <rootPath> | --all [--json]')
            }
            const data = await request('/libraries/update', 'POST', { rootPath: subArgs.join(' ') })
            print(data, useJson)
            break
          }
          default:
            console.error('Usage: corner library <update> ...')
            process.exit(1)
        }
        break
      }
      case 'lyrics': {
        const action = flags[0] ?? 'status'
        if (!leadingWeb || flags.length > 1 || !['configure', 'status', 'enable', 'disable'].includes(action)) {
          throw new Error('Usage: corner --web lyrics [status|configure|enable|disable]')
        }
        if (action === 'configure') {
          const key = process.env.SONIOX_API_KEY?.trim()
          if (!key) throw new Error('请先在本机环境变量 SONIOX_API_KEY 中配置密钥。')
          // Do not echo a configuration payload or a server error containing it.
          try { await request('/internal/soniox/configure', 'POST', { key }) }
          catch { throw new Error('无法保存密钥，请检查本机 Corner Web 服务和钥匙串。') }
        }
        const data = action === 'enable' || action === 'disable'
          ? await request('/library/enrichment', 'POST', { action: 'lyrics-auto', enabled: action === 'enable' })
          : await request('/library/enrichment')
        if (!data.transcription) throw new Error('当前服务未提供 Soniox 转录。')
        const { configured, automatic, queued, running, message } = data.transcription
        print({ configured, automatic, queued, running, message }, useJson)
        break
      }
      case 'enrich': {
        const action = flags[0] ?? 'status'
        if (!leadingWeb || flags.length > 1 || !['status', 'start', 'retry', 'pause'].includes(action)) {
          throw new Error('Usage: corner --web enrich [status|start|retry|pause]')
        }
        print(action === 'status' ? await request('/library/enrichment')
          : await request('/library/enrichment', 'POST', { action }), useJson)
        break
      }
      case 'search': {
        if (!flags.length) throw new Error('Usage: corner search [query] [--kind song|instrumental|unknown|all]')
        const idx = flags.indexOf('--kind')
        if (idx !== -1) {
          const kind = flags[idx + 1]
          if (!['song', 'instrumental', 'unknown', 'all'].includes(kind)) throw new Error('Invalid --kind')
          flags.splice(idx, 2)
          const params = new URLSearchParams({ q: flags.join(' '), kind, limit: '20' })
          print(await request(`/tracks?${params}`), useJson)
        } else {
          print(await request(`/search?q=${encodeURIComponent(flags.join(' '))}&limit=20`), useJson)
        }
        break
      }
      case 'play': {
        const playlistIdx = args.indexOf('--playlist-id')
        const trackIdx = args.indexOf('--track-id')
        const queryIdx = args.indexOf('--query')
        const randomIdx = args.indexOf('--random')

        if (playlistIdx >= 0 && playlistIdx + 1 < args.length) {
          const data = await request('/play', 'POST', { playlistId: args[playlistIdx + 1] })
          print(data, useJson)
        } else if (trackIdx >= 0 && trackIdx + 1 < args.length) {
          const data = await request('/play', 'POST', { trackId: args[trackIdx + 1] })
          print(data, useJson)
        } else if (queryIdx >= 0 && queryIdx + 1 < args.length) {
          const data = await request('/play', 'POST', { query: args[queryIdx + 1] })
          print(data, useJson)
        } else if (randomIdx >= 0) {
          const next = args[randomIdx + 1]
          const count = next === undefined || next.startsWith('--') ? 20 : (/^\d+$/.test(next) ? Number(next) : NaN)
          if (!Number.isInteger(count) || count < 1 || count > 500) {
            console.error('Usage: corner play --random [count]   (count: 1-500, default 20)')
            process.exit(1)
          }
          const data = await request('/play', 'POST', { random: count })
          print(data, useJson)
        } else {
          console.error('Usage: corner play --playlist-id <id> | --track-id <id> | --query <query> | --random [count]')
          process.exit(1)
        }
        break
      }
      case 'queue': {
        const [sub, ...subArgs] = flags
        const randomIdx = subArgs.indexOf('--random')
        const rawCount = randomIdx >= 0 ? subArgs[randomIdx + 1] : undefined
        const count = rawCount === undefined || rawCount === '' ? NaN : Number(rawCount)
        if (sub !== 'append' || !Number.isInteger(count) || count < 1 || count > 10) {
          console.error('Usage: corner queue append --random <count>   (count: 1-10)')
          process.exit(1)
        }
        const data = await request('/queue/append', 'POST', { random: count })
        print(data, useJson)
        break
      }
      case 'toggle': {
        const data = await request('/toggle-play', 'POST')
        print(data, useJson)
        break
      }
      case 'next': {
        const data = await request('/next', 'POST')
        print(data, useJson)
        break
      }
      case 'prev': {
        const data = await request('/prev', 'POST')
        print(data, useJson)
        break
      }
      case 'shuffle': {
        const data = await request('/shuffle', 'POST')
        print(data, useJson)
        break
      }
      case 'repeat': {
        const data = await request('/repeat', 'POST')
        print(data, useJson)
        break
      }
      case 'volume': {
        if (flags.length === 0) {
          console.error('Usage: corner volume <0..1>')
          process.exit(1)
        }
        const volume = parseFloat(flags[0])
        if (!Number.isFinite(volume)) {
          console.error('Invalid volume (expected 0..1)')
          process.exit(1)
        }
        const data = await request('/volume', 'POST', { volume })
        print(data, useJson)
        break
      }
      case 'seek': {
        if (flags.length === 0) {
          console.error('Usage: corner seek <seconds> | +<seconds> | -<seconds>')
          process.exit(1)
        }
        const arg = flags[0]
        const value = parseFloat(arg)
        if (!Number.isFinite(value)) {
          console.error('Invalid seek position')
          process.exit(1)
        }
        const body = arg.startsWith('+') || arg.startsWith('-')
          ? { offsetSec: value }
          : { positionSec: value }
        const data = await request('/seek', 'POST', body)
        print(data, useJson)
        break
      }
      case 'favorites':
      case 'favs': {
        const data = await request('/favorites')
        print(data, useJson)
        break
      }
      case 'favorite':
      case 'fav': {
        if (flags.length === 0) {
          console.error('Usage: corner favorite <trackId>')
          process.exit(1)
        }
        const data = await request(`/favorites/${encodeURIComponent(flags[0])}`, 'PUT')
        print(data, useJson)
        break
      }
      case 'unfavorite':
      case 'unfav': {
        if (flags.length === 0) {
          console.error('Usage: corner unfavorite <trackId>')
          process.exit(1)
        }
        const data = await request(`/favorites/${encodeURIComponent(flags[0])}`, 'DELETE')
        print(data, useJson)
        break
      }
      case 'history': {
        const limit = flags[0] ? `?limit=${encodeURIComponent(flags[0])}` : ''
        const data = await request(`/history${limit}`)
        print(data, useJson)
        break
      }
      case 'track': {
        const [sub, ...subArgs] = flags
        const trackId = subArgs[0]
        const usage = 'Usage: corner track <identify|apply-identification|transcribe|edit|confirm-names|confirm-lyrics|delete> <trackId> ...'
        if (!trackId || trackId.startsWith('--')) throw new Error(usage)
        const trackUrl = `/tracks/${encodeURIComponent(trackId)}`
        if (sub === 'confirm-lyrics' || sub === 'confirm-names') {
          if (subArgs.length !== 1) throw new Error(usage)
          const current = await request(trackUrl)
          const names = sub === 'confirm-names'
          const token = names ? current.nameReviewVersion : current.lyricReviewVersion
          if (!token) throw new Error(names ? '没有可确认的曲名和歌手。' : '没有待校对的歌词。')
          const data = await request(trackUrl, 'PATCH', { title: current.title, artist: current.artist,
            [names ? 'confirmNames' : 'confirmLyricReview']: token })
          if (names ? data.identificationSource !== 'confirmed' : !data.soniox?.corrected) throw new Error('确认未生效，请刷新后核对。')
          if (useJson) print(data, true)
          else console.log(`${names ? '已确认资料' : '已校对歌词'} · ${data.title} — ${data.artist || '未知歌手'}`)
        } else if (sub === 'transcribe') {
          if (!leadingWeb || subArgs.length !== 1) throw new Error('Usage: corner --web track transcribe <trackId>')
          const job = await request(`${trackUrl}/transcribe`, 'POST', { provider: 'soniox' })
          if (useJson) print(job, true)
          else console.log(job.status)
        } else if (sub === 'identify') {
          const method = subArgs[1] === '--method' ? subArgs[2] : 'auto'
          if ((subArgs.length !== 1 && (subArgs.length !== 3 || subArgs[1] !== '--method')) ||
              !['auto', 'text', 'fingerprint'].includes(method)) {
            throw new Error('Usage: corner track identify <trackId> [--method auto|text|fingerprint]')
          }
          const data = await request(`${trackUrl}/identify?method=${method}`)
          if (method === 'fingerprint' && data.matchedBy !== 'fingerprint') {
            throw new Error('当前目标未执行音频指纹识别，请确认目标运行的是支持指纹识别的开发版。')
          }
          print({ ...data, trackId, mode: cliTarget }, useJson)
        } else if (sub === 'apply-identification') {
          const [, recordingId, fromFlag, previewPath] = subArgs
          if (subArgs.length !== 4 || fromFlag !== '--from' || previewPath.startsWith('--')) {
            throw new Error('Usage: corner track apply-identification <trackId> <recordingId> --from <preview.json>')
          }
          const preview = JSON.parse(readFileSync(previewPath, 'utf8'))
          if (preview?.mode !== cliTarget || preview.trackId !== trackId || !Array.isArray(preview.candidates)) {
            throw new Error('识别预览与目标曲库或曲目不匹配，请用同一目标的 track identify --json 重新生成。')
          }
          const selected = preview.candidates.find(candidate => candidate?.id === recordingId)
          if (!selected) throw new Error('识别预览不含指定的录音 ID，曲库未修改。')
          const data = await request(trackUrl, 'PATCH', { identification: {
            recordingId: selected.id, releaseId: selected.releaseId, artistId: selected.artistId,
            album: selected.album, coverUrl: selected.coverUrl, score: selected.score,
            title: selected.title, artist: selected.artist
          } })
          if (useJson) print(data, true)
          else console.log(`Identified: ${data.title} — ${data.artist || 'unknown'} (id: ${data.id})`)
        } else if (sub === 'edit') {
          const valueAfter = flag => {
            const index = args.indexOf(flag)
            if (index < 0 || index + 1 >= args.length || args[index + 1].startsWith('--')) return undefined
            return args[index + 1]
          }
          const patch = {}
          for (const [key, flag, clear] of [
            ['title', '--title'], ['artist', '--artist', '--clear-artist'],
            ['album', '--album', '--clear-album'], ['coverUrl', '--cover-url', '--clear-cover'],
            ['lyrics', '--lyrics-file', '--clear-lyrics']
          ]) {
            if (args.includes(flag)) {
              const value = valueAfter(flag)
              if (value === undefined) throw new Error(`Missing value for ${flag}`)
              if (clear && args.includes(clear)) throw new Error(`${flag} and ${clear} are mutually exclusive`)
              patch[key] = key === 'lyrics' ? readFileSync(value, 'utf8') : value
            } else if (clear && args.includes(clear)) {
              patch[key] = null
            }
          }
          if (args.includes('--kind')) {
            const kind = valueAfter('--kind')
            if (!['song', 'instrumental', 'unknown', 'auto'].includes(kind)) throw new Error('Invalid --kind')
            patch.kind = kind === 'auto' ? null : kind
          }
          if (!Object.keys(patch).length) throw new Error('Specify at least one song field to edit. See corner help.')
          const current = await request(trackUrl)
          const body = { title: current.title, artist: current.artist, ...patch }
          const data = await request(trackUrl, 'PATCH', body)
          if (useJson) print(data, true)
          else console.log(`Updated: ${data.title} — ${data.artist || 'unknown'} (id: ${data.id})`)
        } else if (sub === 'delete') {
          if (!args.includes('--yes')) {
            console.error('Refusing to delete without explicit confirmation. Re-run with --yes to move the original file to Trash.')
            process.exit(1)
          }
          const ids = [...new Set(subArgs.filter(a => a !== '--yes'))]
          if (!ids.length || ids.some(id => !/^[0-9a-f-]{36}$/i.test(id))) throw new Error(usage)
          const snapshots = []
          for (const id of ids) {
            const path = `/tracks/${encodeURIComponent(id)}`
            const row = await request(path)
            if (row.sourceId !== 'local' || !row.localDeleteVersion) throw new Error('请先更新 Corner，只能删除本机曲库中的曲目。')
            snapshots.push({ id, path, version: row.localDeleteVersion })
          }
          const results = []
          for (const { id, path, version } of snapshots) {
            try {
              const data = await request(`${path}?version=${encodeURIComponent(version)}`, 'DELETE')
              results.push(data)
              if (!useJson) console.log(`${data.indexOnly ? 'Removed index entry' : 'Moved to Trash'}: ${data.track.title}\n${data.track.path}`)
            } catch (error) {
              results.push({ id, ok: false, error: error.message })
              if (!useJson) console.error(id, error.message)
              process.exitCode = 1
            }
          }
          if (useJson) print(results.length === 1 ? results[0] : results, true)
        } else {
          throw new Error(usage)
        }
        break
      }
      case 'download': {
        if (flags.length === 0) {
          console.error('Usage: corner download <trackId> [--out <path>]')
          process.exit(1)
        }
        const trackId = flags[0]
        const outIdx = args.indexOf('--out')
        const body = { trackId }
        if (outIdx >= 0 && outIdx + 1 < args.length) {
          body.dest = args[outIdx + 1]
        }
        const data = await request('/download', 'POST', body)
        print(data, useJson)
        break
      }
      case 'song-info':
      case 'song': {
        const SONG_INFO_USAGE = 'Usage: corner song-info --prompt "<song and path>" [--model <model>] [--json] | --track <trackId> | --get <id|path|title> [--json] | --tasks [--json] | --result <id> [--json] | --cancel <id> | --retry <id> | --delete <id>'
        if (args.includes('--help') || args.includes('-h')) {
          console.log(SONG_INFO_USAGE)
          break
        }
        const tasksIdx = args.indexOf('--tasks')
        const resultIdx = args.indexOf('--result')
        const cancelIdx = args.indexOf('--cancel')
        const retryIdx = args.indexOf('--retry')
        const deleteIdx = args.indexOf('--delete')
        const promptIdx = args.indexOf('--prompt')
        const modelIdx = args.indexOf('--model')
        const getIdx = args.indexOf('--get')
        const trackIdx = args.indexOf('--track')
        if (trackIdx >= 0 && trackIdx + 1 < args.length) {
          print(await request('/api/music/song-info/tasks', 'POST', { trackId: args[trackIdx + 1] }), useJson)
        } else if (tasksIdx >= 0) {
          const data = await request('/api/music/song-info/tasks')
          print(data, useJson)
        } else if (resultIdx >= 0 && resultIdx + 1 < args.length) {
          const id = args[resultIdx + 1]
          const data = await request(`/api/music/song-info/tasks/${encodeURIComponent(id)}/result`)
          print(data, useJson)
        } else if (cancelIdx >= 0 && cancelIdx + 1 < args.length) {
          const id = args[cancelIdx + 1]
          const data = await request(`/api/music/song-info/tasks/${encodeURIComponent(id)}/cancel`, 'POST')
          if (useJson) print(data, true)
          else {
            console.log(`已取消任务 ${id}`)
            if (data.task && data.task.message) console.log(`提示：${data.task.message}`)
          }
        } else if (retryIdx >= 0 && retryIdx + 1 < args.length) {
          const id = args[retryIdx + 1]
          const data = await request(`/api/music/song-info/tasks/${encodeURIComponent(id)}/retry`, 'POST')
          if (useJson) print(data, true)
          else console.log(`已重新发起检索，新任务：${data.requestId}`)
        } else if (deleteIdx >= 0 && deleteIdx + 1 < args.length) {
          const id = args[deleteIdx + 1]
          const data = await request(`/api/music/song-info/tasks/${encodeURIComponent(id)}`, 'DELETE')
          if (useJson) print(data, true)
          else console.log(`已删除任务 ${id}`)
        } else if (getIdx >= 0 && getIdx + 1 < args.length) {
          const identifier = args[getIdx + 1]
          const data = await request(`/api/music/song-info?path=${encodeURIComponent(identifier)}`)
          print(data, useJson)
        } else if (promptIdx >= 0 && promptIdx + 1 < args.length) {
          const prompt = args[promptIdx + 1]
          const modelId = modelIdx >= 0 && modelIdx + 1 < args.length ? args[modelIdx + 1] : undefined
          const data = await request('/api/music/song-info', 'POST', { prompt, model: modelId })
          print(data, useJson)
        } else {
          console.error(SONG_INFO_USAGE)
          process.exit(1)
        }
        break
      }
      case 'export': {
        const data = await request('/export')
        let file = flags[0]
        if (!file && !useJson) {
          file = `corner-backup-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}.json`
        }
        if (file) {
          writeFileSync(file, JSON.stringify(data, null, 2))
          const playlistCount = data.playlists.length
          const favCount = data.favorites.length
          if (useJson) print(data, true)
          else console.log(`Exported ${playlistCount} playlists, ${favCount} favorites → ${file}`)
        } else {
          print(data, useJson)
        }
        break
      }
      case 'import': {
        if (flags.length === 0) {
          console.error('Usage: corner import <backup.json>')
          process.exit(1)
        }
        const data = JSON.parse(readFileSync(flags[0], 'utf8'))
        const result = await request('/import', 'POST', data)
        if (useJson) print(result, true)
        else {
          console.log(`导入完成：新建歌单 ${result.playlistsCreated} 个、合并到已有歌单 ${result.playlistsMatched} 个；` +
            `新增曲目 ${result.tracksAdded} 首、未找到 ${result.tracksMissing} 首；` +
            `收藏新增 ${result.favoritesAdded} 首、已存在 ${result.favoritesExisting} 首。`)
        }
        break
      }
      case 'events': {
        await streamEvents()
        break
      }
      case 'playlist': {
        const [sub, ...subArgs] = flags
        switch (sub) {
          case 'create': {
            const { positional: nameParts, options } = parsePlaylistOptions(subArgs)
            if (nameParts.length === 0) {
              console.error('Usage: corner playlist create <name> [--cover-url <url>] [--description <text>]')
              process.exit(1)
            }
            const data = await request('/playlists', 'POST', { name: nameParts.join(' '), ...options })
            print(data, useJson)
            break
          }
          case 'edit': {
            const { positional: idParts, options } = parsePlaylistOptions(subArgs)
            if (idParts.length !== 1 || Object.keys(options).length === 0) {
              console.error('Usage: corner playlist edit <id> [--name <name>] [--cover-url <url>|--clear-cover] [--description <text>|--clear-description]')
              process.exit(1)
            }
            const data = await request(`/playlists/${encodeURIComponent(idParts[0])}`, 'PATCH', options)
            print(data, useJson)
            break
          }
          case 'rename': {
            if (subArgs.length < 2) {
              console.error('Usage: corner playlist rename <id> <name>')
              process.exit(1)
            }
            const data = await request(`/playlists/${encodeURIComponent(subArgs[0])}`, 'PATCH', { name: subArgs.slice(1).join(' ') })
            print(data, useJson)
            break
          }
          case 'delete': {
            if (subArgs.length === 0) {
              console.error('Usage: corner playlist delete <id>')
              process.exit(1)
            }
            const data = await request(`/playlists/${encodeURIComponent(subArgs[0])}`, 'DELETE')
            print(data, useJson)
            break
          }
          case 'tracks': {
            if (subArgs.length === 0) {
              console.error('Usage: corner playlist tracks <id>')
              process.exit(1)
            }
            const data = await request(`/playlists/${encodeURIComponent(subArgs[0])}/tracks`)
            print(data, useJson)
            break
          }
          case 'add': {
            if (subArgs.length < 2) {
              console.error('Usage: corner playlist add <id> <trackId>')
              process.exit(1)
            }
            const data = await request(`/playlists/${encodeURIComponent(subArgs[0])}/tracks`, 'POST', { trackId: subArgs[1] })
            print(data, useJson)
            break
          }
          case 'remove': {
            if (subArgs.length < 2) {
              console.error('Usage: corner playlist remove <id> <trackId>')
              process.exit(1)
            }
            const data = await request(`/playlists/${encodeURIComponent(subArgs[0])}/tracks/${encodeURIComponent(subArgs[1])}`, 'DELETE')
            print(data, useJson)
            break
          }
          default:
            console.error('Usage: corner playlist <create|edit|rename|delete|tracks|add|remove> ...')
            process.exit(1)
        }
        break
      }
      case 'status': {
        const data = await request('/status')
        print(data, useJson)
        break
      }
      default:
        console.error(`Unknown command: ${cmd}`)
        console.error(HELP)
        process.exit(1)
    }
  } catch (error) {
    console.error(error.message)
    process.exit(1)
  }
}

main()
