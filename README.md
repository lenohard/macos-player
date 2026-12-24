# corner

macOS 本地音乐播放器，支持本地文件、百度网盘与 WebDAV。桌面版独立运行，不需要 Corner Web，应用 ID 为 `com.lenohard.corner.desktop`。

## 下载安装

从 [Releases](https://github.com/lenohard/macos-player/releases) 页面下载对应平台的安装包：

- **macOS**: `corner-<version>-mac-<arch>.dmg`
- **Windows**: `corner-<version>-win-x64.exe`（NSIS 安装器）
- **Linux**: `corner-<version>-linux-x64.AppImage` 或 `.deb`

> 正式 macOS Release 使用 Developer ID 签名和 Apple 公证。`dist` 里的本地测试包不等同于正式发布包。

## 更新

应用内置自动更新（electron-updater）：有新版时会提示下载，退出后自动安装。

## Share Hub 网页版

在 [Share Hub → 书与媒体 → Corner Web 音乐](https://mathemac-mini.tailb0587a.ts.net/hub/corner/) 打开。网页端由 Mac mini 上独立的后台应用 **Corner Web**（`com.lenohard.corner.web`）提供，不依赖桌面播放器。它在启动时及每小时索引 `/Volumes/Mote/music`；外置盘离线不会清空索引。桌面与网页的歌单、收藏、AI 检索记录和播放队列各自独立，不会自动同步。

网页版「播放列表」显示当前浏览器的播放队列，与命名保存的「歌单」分开。索引后后台用 `ffprobe` 批量补齐本地音频时长；播放时也会优先读取该曲目的时长，不必等整首播完。时长只写入曲库，不修改音频文件。检索歌曲介绍或歌词时，若有时长，会提供给代理参考，用于区分不同录音版本。

WonderTree 的 LaunchAgent `com.user.corner-web` 启动 `~/opt/corner-web/Corner Web.app`。服务继续使用 `~/Library/Application Support/corner/server-library`，桌面继续使用相邻的 `local-library`；升级不搬迁现有数据。Share Hub 只代理白名单接口，服务端令牌不下发浏览器。更换网页应用包后运行 `launchctl kickstart -k gui/$(id -u)/com.user.corner-web`，无需重启桌面。

## 开发

```bash
npm install
npm run dev      # 开发模式
npm run build     # 只构建桌面到 out/main、out/preload、out/renderer
npm run dist      # 只打包桌面（不上传）
npm run build:web # 只构建网页和后台入口到 out/web
npm run dist:web  # 打包独立后台应用到 dist/web（macOS，不上传）
```

发布新版本：更新 `package.json` 的 `version`，然后 push `v*.*.*` tag，GitHub Actions 会自动打包并发布到 Releases。

## 百度网盘登录配置

开发者需要配置百度开放平台 OAuth 凭据（构建时注入 main bundle）：

| 环境变量 | 必填 |
|----------|------|
| `BAIDU_CLIENT_ID` | 是 |
| `BAIDU_CLIENT_SECRET` | 是 |
| `BAIDU_REDIRECT_URI` | 是（须与百度开放平台注册一致） |
| `BAIDU_SCOPE` | 否（默认 `basic,netdisk`） |

本地开发写在仓库根目录 `.env`（已 gitignore）；CI 打包在 GitHub repo 的 **Settings → Secrets and variables → Actions** 中配置同名 Secrets。

## AI 检索

在侧栏「AI 检索」里选择曲目，查看进行中的任务和最近 100 条已结束的记录。切换页面不会打断检索；应用退出后，尚未完成的任务会在下次启动时标为「已中断」。每次检索的结果单独保存，删除记录不会删除曲目或曲目详情里已有的歌曲资料。

在「设置 → 大模型」中配置 pi-web 地址和默认模型。连接测试会检查模型目录；模型和凭据由 pi-web 服务管理。

## Corner Web 音乐库

音乐库按添加到曲库的时间倒序排列，不按文件修改时间排序。点击「更新音乐库」会显示本次新增和恢复入库的曲目；重新扫描到、但没有变化的歌曲不列入结果。

## 曲目识别

Corner Web 的「设置」页可以开启「自动音频识别」（默认关闭），也可以选择歌曲介绍和歌词检索使用的默认模型。未识别曲目实际开始播放后，后台才会同时用 AcoustID 音频指纹和 MusicBrainz 文字检索查找录音。只有一边有候选时采用该来源；两边一致时采用一致结果；不一致时声纹优先，并在日志中保留分歧。系统综合候选分数、文件名、已有标签与时长等线索，可信时自动更新曲库；无法确定时保留原信息，在「音乐库 → 未能确定」查看候选与来源，无需选择。两路均查询成功但没有候选的曲目会标为「未匹配」，之后重新播放会再查询，仍可手动识别。超时与网络错误会显示原因并允许重试；部分结果也不会标成未匹配。开关与识别记录保存在 Web 服务端；关闭开关不会清空列表，识别也不会改写原音频文件。

桌面版在「设置 → 歌曲识别」中另有独立的「播放时自动识别」开关（默认关闭），自动识别开关和查询记录不与 Corner Web 混用。底部播放器显示曲库已保存的歌名、歌手与封面，并提供手动识别按钮；自动识别综合候选信息，可信时直接保存，无法确定时保留原信息并提示。只有实际开始播放才触发自动查询，切歌或关闭开关不会把旧曲目的结果写到另一首曲目。

桌面与 Web 同机运行时，可复用已保存的 MusicBrainz 识别结果。播放库、自动识别开关、待确认、无匹配记录仍各自独立。两端以文件名（不含目录）和字节数唯一匹配时直接复用，无需下载校验。候选不唯一或共享记录冲突时不自动应用，不覆盖已有识别；人工确认优先于自动识别。若文件名或字节数变了，仍可使用原有指纹识别。桌面离线保存会在 Web 恢复后重试；历史回填仅处理少量已识别曲目。

从曲目详情打开「识别歌曲」：默认使用 AcoustID 音频指纹，也可随时切换到 MusicBrainz 文字搜索。桌面的百度网盘与 WebDAV 曲目使用指纹时会临时下载音频（最多 256 MiB，下载等待上限 120 秒）。查询只返回候选，默认选中分数最高的录音；没有分数则沿用 MusicBrainz 的相关性顺序。可改选，点击「确认使用所选结果」才更新当前曲库，不改原文件。指纹对应的是录音，不一定能确定来自哪张专辑。

- 运行识别的主机需有 `ffprobe`（用于读标签）及 [Chromaprint 的 `fpcalc`](https://github.com/acoustid/chromaprint/releases)（用于算指纹；macOS 可 `brew install ffmpeg chromaprint`）。如启动环境找不到 `fpcalc`，为对应进程设置 `CORNER_FPCALC_PATH` 为可执行文件的绝对路径。
- 向 [AcoustID 注册应用](https://acoustid.org/new-application)获取 Application API Key，在「歌曲识别」中填写并保存，即时生效；同一用户的桌面和 Corner Web 共用配置。macOS 配置保存在 `~/Library/Application Support/corner/acoustid-client-key`（文件归当前用户所有，权限 `600`）；文件优先于 `CORNER_ACOUSTID_CLIENT_KEY` 环境变量。不要把 key 放进仓库或 CLI 参数里。AcoustID 只收到音频指纹、时长与应用 key，不收到原音频或文件路径；Corner 再向 MusicBrainz 查询匹配录音的元数据。
- 没有配置指纹依赖时仍可手动做文字搜索。网页和桌面各自维护曲库，不会访问对方曲库。
- 自动识别默认超时：AcoustID 30 秒，MusicBrainz 空闲 30 秒 / 单请求总计 45 秒 / 限速队列 90 秒。可分别用 `CORNER_ACOUSTID_TIMEOUT_MS`、`CORNER_MB_IDLE_TIMEOUT_MS`、`CORNER_MB_DEADLINE_TIMEOUT_MS`、`CORNER_MB_QUEUE_TIMEOUT_MS` 调整（毫秒，允许 1000–300000）。本地 `fpcalc` 提取仍限 45 秒，网盘读取仍限 120 秒。
- 双通道一致性使用 NFKC/大小写/标点规范化后的分词 F1 与编辑相似度；题名和艺术家按 70%/30% 合并，默认下限分别为 85、80、综合 90，时长差最多 10 秒，版本标记必须一致。可用 `CORNER_IDENTIFICATION_TITLE_MIN`、`CORNER_IDENTIFICATION_ARTIST_MIN`、`CORNER_IDENTIFICATION_COMBINED_MIN`、`CORNER_IDENTIFICATION_DURATION_TOLERANCE_SEC` 调整。相同 MusicBrainz recording ID 直接一致；该比较不改变自动落库的综合置信度门槛。

### Corner 命令行（CLI）

在桌面版「设置 → 关于」里安装 `corner`。`corner <命令>` 默认管理桌面曲库，必要时启动桌面播放器；`corner --web <命令>` 只连接已运行的 Corner Web 后台服务。两者不回退到另一套库；自动化请按目标库查出新的曲目或歌单 ID，再用该 ID 操作。

```bash
corner search '泡沫' --json                       # 桌面曲库（含已导入的网盘）
corner libraries --json                            # 查看已导入的网盘目录和上次同步状态
corner library update --all --json                 # Agent 顺序更新全部已导入的桌面网盘目录
corner library update '<已导入的网盘根目录>' --json  # 只更新一个目录
corner --web playlists --json                      # 网页曲库
```

`corner library update --all --json` 等待每个目录更新完成，返回 `ok` 和逐目录 `results`，包含来源、路径及扫描、新增、更新和移除数量。单个目录失败会继续处理其余目录，最终退出码为 1。不同网盘的同名根目录会跳过并报错，避免更新错误的网盘。没有已导入目录时返回空列表。此命令仅更新桌面曲库索引，不下载音频。

Agent 创建与编辑歌单（封面、描述可选；网页曲库全程加 `--web`，与 Corner Web 同一份数据）：

```bash
corner --web playlist create '冬日暖歌' --cover-url 'https://coverartarchive.org/release/<MBID>/front-500.jpg' --description '适合下雪天' --json
corner --web playlist edit '<歌单 ID>' --name '冬日暖歌 2026' --description '更新后的描述' --json
corner --web playlist edit '<歌单 ID>' --clear-cover --clear-description --json
corner --web playlists --json                      # 列表含 coverUrl / description
```

封面只接受受信任站点的 HTTPS 地址（coverartarchive.org、archive.org、*.mzstatic.com、upload.wikimedia.org），名称最多 200 字、描述最多 2000 字；`--clear-cover` / `--clear-description` 清除对应字段。等价 REST：`POST /playlists`、`PATCH /playlists/:id`（`Authorization: Bearer <cli-token>`，端口与 token 见 `~/Library/Application Support/corner/` 下的 `cli-port`、`cli-token`）。

歌单元数据升级会将曲库迁移至 schema v8（仅新增列，保留原歌单与曲目关联）。首次启动新版本前，请用 SQLite 在线备份 API 生成一致快照，只保留最新一份；不要裸复制运行中的数据库和 WAL/SHM。旧版 schema-v7 应用会拒绝 v8 曲库，不能只回滚应用包；恢复升级前快照会丢失升级后的写入。Share Hub 还需允许 `GET/PATCH /playlists/:id`，无需开放 `PUT` 或其它接口。

两边均可管理各自的歌单、收藏和检索任务。播放控制和网盘同步仅支持桌面；网页版在浏览器内播放，本地曲库在后台自动扫描。开发版中可用 CLI 预览和保存识别候选；两条命令的目标曲库必须相同（网页两条都加 `--web`）：

```bash
node scripts/corner-cli.mjs track identify '<曲目 ID>' --json > preview.json
node scripts/corner-cli.mjs track identify '<曲目 ID>' --method fingerprint
node scripts/corner-cli.mjs track apply-identification '<曲目 ID>' '<已确认的候选录音 ID>' --from preview.json
```

AI 检索的 `--model` 接受 `服务商:模型 ID`，省略时使用目标端的默认模型。

```bash
corner song-info --prompt "Cesária Évora - Sodade"
corner song-info --get "Sodade"
corner song-info --tasks
corner song-info --result <任务ID>
corner song-info --retry <任务ID>
corner song-info --cancel <任务ID>
corner song-info --delete <任务ID>
```
