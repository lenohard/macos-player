# corner

适用于 macOS、Windows 和 Linux 的音乐播放器，支持本地文件、百度网盘与 WebDAV。桌面版独立运行，不需要 Corner Web，应用 ID 为 `com.lenohard.corner.desktop`。

## 下载安装

从 [Releases](https://github.com/lenohard/macos-player/releases) 页面下载对应平台的安装包：

- **macOS**: `corner-<version>-mac-<arch>.dmg`
- **Windows**: `corner-<version>-win-x64.exe`（NSIS 安装器）
- **Linux x86_64** 可下载 `corner-<version>-linux-x86_64.AppImage`，添加执行权限后打开。Debian 或 Ubuntu 也可安装 `corner-<version>-linux-amd64.deb`。

> 自 0.0.35 起，macOS 应用使用 Developer ID 签名，发布前验证签名。当前版本未经过 Apple 公证，首次安装或更新时可能被系统拦截。

## 更新

0.0.35 首次启动会升级旧版曲库。建议先备份，旧版程序无法打开升级后的数据库。

在「设置 → 关于」检查更新。发现新版后点击下载，完成后可重启安装。Linux 使用 AppImage 时请把应用放在当前用户可写的目录。Deb 安装可能需要系统授权，也可从 Releases 下载新包覆盖安装。

## Share Hub 网页版

在 [Share Hub → 书与媒体 → Corner Web 音乐](https://mathemac-mini.tailb0587a.ts.net/hub/corner/) 打开。网页端由 Mac mini 上独立的后台应用 **Corner Web**（`com.lenohard.corner.web`）提供，不依赖桌面播放器。本地音乐根目录为 `/Volumes/Mote/music`。开启自动音频识别后，目录有变化时会触发扫描，启动时和每小时也会扫描。外置盘离线时保留索引。桌面与网页各自管理歌单、收藏、AI 检索记录和播放队列。两端同机运行时可同步百度网盘对应曲目的资料。

网页版「播放列表」显示当前浏览器的播放队列，与命名保存的「歌单」分开。索引后后台用 `ffprobe` 批量补齐本地音频时长；播放时也会优先读取该曲目的时长，不必等整首播完。时长只写入曲库，不修改音频文件。联网查找资料时会参考已知时长，以便区分录音版本。

WonderTree 的 LaunchAgent `com.user.corner-web` 启动 `~/opt/corner-web/Corner Web.app`。服务继续使用 `~/Library/Application Support/corner/server-library`，桌面继续使用相邻的 `local-library`；升级不搬迁现有数据。Share Hub 只代理白名单接口，服务端令牌不下发浏览器。更换网页应用包后运行 `launchctl kickstart -k gui/$(id -u)/com.user.corner-web`，无需重启桌面。

### 桌面如何使用本地曲目资料

1. 在运行 Corner Web 的电脑上打开桌面版，登录百度网盘并导入音乐目录。网盘有新文件时先更新对应音乐库。
2. 打开「设置 → 歌曲识别 → 曲目资料同步」。桌面启动、更新音乐库后会核对资料，也可以点「立即同步」。在曲目详情的「资料与识别」页查看「资料同步」一栏。
3. 匹配时优先核对文件内容和大小。缺少内容依据时，文件名与大小组合必须能在两端唯一对应，必要时还会比较父目录。已知内容冲突时会跳过。改过名字的文件可沿用仍有效的配对。
4. 歌名、歌手、专辑、分类、问题标记和歌词时间轴写入桌面本机曲库，封面按需缓存。桌面的手工修改优先。默认继续从网盘播放。

### 其他电脑通过 Tailscale 同步（0.0.36 起）

1. 在主机上完成同机配对并部署[只读资料服务](./agent-docs/corner-catalog.md)。在「设置 → 歌曲识别 → 曲目资料同步」复制主机地址。
2. 在其他 Mac、Windows 或 Linux 电脑上，用同一 Tailscale 个人账号联网。登录同一百度网盘，导入对应音乐目录，已导入的可以直接使用。
3. 在同一设置页点「连接 Tailscale」，粘贴主机名或资料页地址，点「连接并同步」。地址只需填写一次。启动、导入或更新音乐库后会自动核对，也会在后台检查新资料。「切回本机」可断开远端连接。

录音按百度文件 ID、大小和修改时间关联。版本对不上时跳过，不会按同名歌套用旧歌词。资料写在各自电脑的本地曲库，封面首次查看时缓存。主机离线时，可继续查看已同步的内容。播放器直接从百度网盘播放，网盘不会新增资料文件。使用这个功能不会提交转录，也不会改变歌单和收藏。

新歌需要先出现在百度网盘和两边的音乐库中。在主机和听歌的电脑上更新对应目录，主机上的 Corner Web 完成识别后，打开主机 Desktop 即可刷新可分享的资料。打开「设置 → 备份」可以另行导出自建歌单和收藏。

```sh
corner library sync connect music.example.ts.net
corner library sync status --json
corner library sync start
corner library sync disconnect
```

## 在桌面版管理网盘音乐

**目录整理后怎么更新**。0.0.39 起，已导入的百度目录可以直接更新。若原目录仍包含新子目录，更新原目录就能刷新路径、歌单和资料。首次使用的电脑直接导入存放音频的子目录，再连接资料主机。客户端保留手动编辑，联网后自动同步对应录音的资料。重新导入前无需清空曲库。扫描中断或目录列表不一致时会保留原索引，请等网盘整理完成再重试。

**百度 WMA 播放**。桌面端可导入 WMA，首次播放会先读取完整原件，在本机内存中解码，随后支持拖动进度。单个原件上限为 32 MiB，解码结果上限为 160 MiB。超长、受保护、损坏或编码不支持的文件可能无法播放。下载保留原格式。

- **单个文件**。在曲目或网盘目录里的音频上右键，选择「删除网盘文件…」。也可以从曲目详情的「文件」页打开删除清单。只想调整歌单时，选「从此歌单移除」即可，网盘原文件会保留。
- **批量选择**。在「所有音乐」、百度网盘、WebDAV、歌单、收藏或播放列表里打开「管理网盘文件」。这里仅列出网盘音频。可先搜索、按住 Shift 连选或「全选本页」，翻页和搜索会保留已选项。点击「已选」可集中核对，单次最多选 500 个文件。分批处理时可以点「停止后续批次」，当前已发出的请求会继续完成。网盘目录中尚未导入的音乐也可以选择，不会递归删除目录。
- **确认后才删除**。请核对来源、完整路径、数量及大小。操作会删除网盘原文件，其他设备也会受影响，WebDAV 文件可能无法恢复。本地音频和 Corner Web 曲库保持原样。成功的项目会从本机桌面曲库、歌单、收藏和播放列表中移除。其他电脑可更新对应音乐库来刷新索引。
- **遇到异常**。旧版 WebDAV 索引只记录路径，需先更新对应音乐库来绑定服务器、账号和版本。若文件已被替换或无法核实，Corner 会跳过。遇到网络中断或回执不完整，请刷新网盘目录核对结果，客户端不会自动重发删除请求。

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

## 曲目资料与检索

打开 Web 底部的「资料」或桌面侧栏的「曲目资料」。在「曲库概览」点歌曲、纯音乐、缺专辑、缺封面、待校对等统计，可直接查看对应的录音。点列表末尾的详情按钮可切换「歌词」「资料与识别」「文件」。顶部的左右箭头按打开时的列表顺序逐首查看已加载的曲目，不切换正在播放的音频。

从「曲目资料 → 检索曲目」或歌曲详情的「资料与识别」发起联网检索。模型按录音版本查找资料，Corner 还会用曲名和歌手查询 Apple 音乐目录，在本机比对专辑和时长。未核实录音或检索期间文件发生变化时保留原有资料。

- **曲目介绍**会显示查到的发行日期、厂牌、曲风、语言、创作署名、版本差异和歌曲含义。查不到的字段留空。
- **歌词**显示当前曲库保存的正文、来源和校对状态，提供已核对的歌词或译文网页。手动填写和隐藏优先。需要逐行跳播或校对时点「打开歌曲」。联网检索不上传音频、不调用 Soniox，也不把网页歌词自动写入曲库。
- **资料来源**列出可以打开的曲目、背景和歌词页面，注明来自音乐目录、网页搜索还是独立核对过的网页标题。后台工具调用次数不能代表搜索次数。音源指音频文件所在位置。

「检索记录」保留进行中的任务和最近 100 条历史记录。「查看结果」显示当时查到的介绍与出处和当前的曲库歌词。旧记录可点「重新检索」补查来源。切换页面不会打断检索。应用退出时未完成的任务会在下次启动后标为已中断。删除记录不会删除曲目或已经保存的资料。

桌面端可在「设置 → 大模型」配置 pi-web 和默认模型。Web 端在设置中选择联网检索模型。更换资料检索模型不影响歌词转录。

## Corner Web 音乐库

从「资料 → 曲库概览」进入「音频检查」或「待判断的录音」。点「管理与删除」或任一原因，逐首试听后点右侧的垃圾桶，也可以点「批量删除」。全选仅选中已加载的项目。确认框会列出曲名、喜欢标记及处理范围。成功的项目立即移出列表，失败的项目可单独核对、重试。

Web 删除会将本地音频移入 Mac 的废纸篓，百度网盘原件保留。「重复路径」只移除经核实指向同一文件的多余记录，保留原件和歌单中的对应曲目。「失效路径」仅清理仍然不存在的记录。文件发生变化时需刷新列表重新核对。

音乐库按添加到曲库的时间倒序排列，不按文件修改时间排序。点击「更新音乐库」会显示本次新增和恢复入库的曲目；重新扫描到、但没有变化的歌曲不列入结果。

## 曲目识别

曲名和歌手已正确时，可在「资料与识别」里点「确认现有资料」，无需选择别的录音。若检索出的名称与当前资料不同，可点「核对并采用」检查差异，保存后生效。修改曲目资料不会重命名原文件。

**新导入的本地音乐**。在 Corner Web 设置里开启「新歌识别」。复制到音乐目录后，后台等文件变化停稳约 12 秒再排队扫描，完成时长检查后处理新增或有变化的文件。大批量复制时需要更久。文件无需播放，可关闭网页。自动整理仅读取原音频，结果写进曲库。它不会替你改名、去重或修改网盘文件。

在「曲库概览」中可以看进度、暂停整理或重查缺项。整理会先检查本地标签、封面和配套歌词。配置 AcoustID 后可用指纹核对录音，并结合公开音乐目录补缺。仍有歧义时可用 Magpie 上的 Luna 联网查公开资料。类型判断还会用本机音频分析，保留「待判断」供复核。已手动编辑的字段优先。

用「歌曲」「纯音乐」「待判断」切换类型，搜索可组合标题、歌手、专辑、文件名和「缺歌手」「缺专辑」「缺封面」「有歌词」「缺歌词」「转录歌词」「歌词待校对」「歌词未听清」「歌词草稿」。「待判断的录音」能按「说话声为主」「自然声为主」「分类有分歧」「样本过短」「无法分析」筛选，支持与歌手或曲名组合搜索。确认类型后，该曲目会从相应的待判断列表移除。在「问题音频」中可按「音频片段」「疑似试听」「解码异常」「无法播放」继续筛选。点开详情查看实测时长与判断依据。短曲和现场版可能有意剪辑，请在删除前核实。安装 FFmpeg 后，Web 可以按需把本地 WMA 解码为临时 FLAC 播放和拖动。

**手动及播放时识别**。在详情的「资料与识别」中打开「识别曲目」，可以使用 AcoustID 指纹或 MusicBrainz 文字搜索。两端的识别窗口仅有一个有效候选时立即保存，有多个候选时，选中相符的录音后点击「采用所选版本」。确认的资料仅写入曲库，原始音频不会被修改。CLI 的 `track identify` 只预览。桌面的百度网盘和 WebDAV 文件做指纹识别时会临时读取音频，最多 256 MiB，等待读取上限 120 秒。指纹可以指向同一录音的多张专辑。

两端的自动识别开关默认关闭，分别保存。开启后，播放未识别的曲目也会触发查询。自动查询合并后有唯一有效候选时直接采用，多个候选按指纹、标签、曲长等评分，无法确定时保留原信息并显示候选。两路查询都成功且没有结果时显示「未匹配」，再次播放可重试。桌面的播放触发与 Web 的本地批量整理各自独立。

**同一台 Mac 上的桌面版**使用独立的 SQLite 库。桌面启动、更新网盘索引后及运行期间约每 30 秒通过本机接口检查变化。根据内容摘要、文件名和大小等信息关联百度曲目，跳过冲突项。同步包含标签、封面、类型、音频问题、简介和逐行歌词。手工修改优先，桌面已有的独立歌词也会保留。已关联的网盘曲目在本地去重后可以保留上次资料。桌面默认从网盘播放，设置里可以选择优先本机，找不到原件时回到网盘。其他电脑不会直接读取这台 Mac 的曲库。

### 歌词与 Soniox

在标有「待校对」的歌词上逐句点按试听，确认无误后点「确认无误」。有错字时点「修改歌词」，编辑后点「保存并确认」。行数不变时可以保留时间轴，增删行后会提示按纯文本保存。校对使用已有转录，不会再次提交音频。

1. 在运行 Corner Web 的 Mac 上配置 Soniox，见[安装与核查](./agent-docs/corner-web-enrichment.md)。在「设置」同时开启「新歌识别」和「新歌自动转录歌词」后，浏览器关闭也会继续处理新歌。
2. 新歌先检查已有歌词、类型与音频质量。对新入库、确认是歌曲、音频正常且缺歌词的录音，后台会去掉文件名、封面和标签，将转码后的**音频内容**上传给 Soniox，按时长计费。已有歌词、手动清空的歌词、纯音乐、待判断及问题音频均跳过。重新开启只从开启时起处理新歌。旧曲目可从「歌词」页单独提交。
3. 用长版替换原路径上标记为「疑似试听」或「音频片段」的文件时，Web 会按发现新版的时间判断是否自动转录。先删除片段再放入同名长版也适用。新文件须通过解码检查，时长也要比原片段多出 3 秒以上。原曲目编号和首次入库时间保留。同一路径只改变修改时间时，扫描器会核对已有的内容摘要。校验一致就保留识别结果和已保存的歌词。
4. 点击带时间的歌词可从该句播放。滚动查看其他段落后，可返回当前行。带时间的歌词可下载为 LRC，普通文本可下载为 TXT。校对时保持行数一致可沿用时间轴。旧版草稿仍可对照，采用草稿需明确保存。
5. 「待校对」表示已保存文字，但置信度、覆盖范围或重复情况值得复听。「未听清」没有可靠正文，保留处理状态防止重复付费。缺歌词统计包含这些曲目和跳过的问题歌曲。覆盖率仅统计歌曲。识别结果可能漏句或出现错字。

### 指纹识别与同机结果复用

桌面可在「设置 → 歌曲识别」开启「播放时自动识别」。底部播放器也提供手动识别按钮。播放触发的自动查询会核对当前曲目，切歌或关闭开关时不会把旧结果写给其他曲目。

桌面与 Web 同机运行时，可复用已保存的 MusicBrainz 识别结果。播放库、自动识别开关、待确认、无匹配记录仍各自独立。两端以文件名（不含目录）和字节数唯一匹配时直接复用，无需下载校验。候选不唯一或共享记录冲突时不自动应用，不覆盖已有识别；人工确认优先于自动识别。若文件名或字节数变了，仍可使用原有指纹识别。桌面离线保存会在 Web 恢复后重试；历史回填仅处理少量已识别曲目。

- 运行识别的主机需有 `ffprobe`（用于读标签）及 [Chromaprint 的 `fpcalc`](https://github.com/acoustid/chromaprint/releases)（用于算指纹；macOS 可 `brew install ffmpeg chromaprint`）。如启动环境找不到 `fpcalc`，为对应进程设置 `CORNER_FPCALC_PATH` 为可执行文件的绝对路径。
- 向 [AcoustID 注册应用](https://acoustid.org/new-application)获取 Application API Key，在「歌曲识别」中填写并保存，即时生效；同一用户的桌面和 Corner Web 共用配置。macOS 配置保存在 `~/Library/Application Support/corner/acoustid-client-key`（文件归当前用户所有，权限 `600`）；文件优先于 `CORNER_ACOUSTID_CLIENT_KEY` 环境变量。不要把 key 放进仓库或 CLI 参数里。AcoustID 只收到音频指纹、时长与应用 key，不收到原音频或文件路径；Corner 再向 MusicBrainz 查询匹配录音的元数据。
- 没有配置指纹依赖时仍可手动做文字搜索。网页和桌面通过回环服务交换已确认的识别与可同步的曲目资料。
- 自动识别默认超时：AcoustID 30 秒，MusicBrainz 空闲 30 秒 / 单请求总计 45 秒 / 限速队列 90 秒。可分别用 `CORNER_ACOUSTID_TIMEOUT_MS`、`CORNER_MB_IDLE_TIMEOUT_MS`、`CORNER_MB_DEADLINE_TIMEOUT_MS`、`CORNER_MB_QUEUE_TIMEOUT_MS` 调整（毫秒，允许 1000–300000）。本地 `fpcalc` 提取仍限 45 秒，网盘读取仍限 120 秒。
- 双通道一致性使用 NFKC/大小写/标点规范化后的分词 F1 与编辑相似度；题名和艺术家按 70%/30% 合并，默认下限分别为 85、80、综合 90，时长差最多 10 秒，版本标记必须一致。可用 `CORNER_IDENTIFICATION_TITLE_MIN`、`CORNER_IDENTIFICATION_ARTIST_MIN`、`CORNER_IDENTIFICATION_COMBINED_MIN`、`CORNER_IDENTIFICATION_DURATION_TOLERANCE_SEC` 调整。相同 MusicBrainz recording ID 直接一致；该比较不改变自动落库的综合置信度门槛。

### Corner 命令行（CLI）

在桌面版「设置 → 关于」里安装 `corner`。`corner <命令>` 默认管理桌面曲库。在 macOS 可自动启动播放器。在 Linux 请先打开应用，命令行会从 `$XDG_CONFIG_HOME/corner` 或 `~/.config/corner` 发现播放器。`corner --web <命令>` 只连接已运行的 Corner Web 后台服务。两者不回退到另一套库；自动化请按目标库查出新的曲目或歌单 ID，再用该 ID 操作。

```bash
corner search '泡沫' --json                       # 桌面曲库（含已导入的网盘）
corner libraries --json                            # 查看已导入的网盘目录和上次同步状态
corner cloud delete '<曲目ID>' '<另一曲目ID>' --json # 桌面版预览网盘原文件，不执行删除
corner cloud delete --confirm '<确认码>' --json     # 确认删除刚才列出的文件，确认码 5 分钟内有效且只能使用一次
corner library update --all --json                 # Agent 顺序更新全部已导入的桌面网盘目录
corner library update '<已导入的网盘根目录>' --json  # 只更新一个目录
corner --web playlists --json                      # 网页曲库
corner --web enrich status --json                  # 也支持 start、pause、retry
corner --web search --kind instrumental --json
corner --web search '问题音频' --json
corner --web lyrics status --json
corner --web search '歌词待校对' --json
corner --web track transcribe '<网页曲目 ID>' --json  # 会向 Soniox 上传音频并计费
corner library sync status --json                  # 也支持 start、prefer-cloud、prefer-local
corner search --kind song --json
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

当前曲库为 SQLite schema v9。升级包含 v8 的歌单元数据及 v9 的整理和同步记录。首次启动前，用 SQLite 在线备份 API 保存一致快照，只保留最新一份。旧程序无法打开新库，回滚需一起恢复与快照对应的应用、数据库和文件路径，恢复快照会丢失后续写入。安装本地模型、部署代理及排查问题见 [Corner Web 整理与同步](./agent-docs/corner-web-enrichment.md)。

两边均可管理各自的歌单、收藏和检索任务。播放控制和网盘同步仅支持桌面；网页版在浏览器内播放，本地曲库在后台自动扫描。开发版中可用 CLI 预览和保存识别候选；两条命令的目标曲库必须相同（网页两条都加 `--web`）：

```bash
node scripts/corner-cli.mjs track identify '<曲目 ID>' --json > preview.json
node scripts/corner-cli.mjs track identify '<曲目 ID>' --method fingerprint
node scripts/corner-cli.mjs track apply-identification '<曲目 ID>' '<已确认的候选录音 ID>' --from preview.json
node scripts/corner-cli.mjs --web track confirm-names '<曲目 ID>'
node scripts/corner-cli.mjs --web track confirm-lyrics '<曲目 ID>'
```

若已核对过每个本地曲目 ID 和路径，可用 `corner --web track delete <ID> [其他 ID…] --yes --json` 逐项处理。命令先获取当前版本，处理期间发生变化的条目会跳过并返回错误。仅用于本地曲库。

联网检索资料的 `--model` 接受 `服务商:模型 ID`，省略时使用目标端的默认模型。

```bash
corner song-info --track <曲目ID>
corner song-info --prompt "Cesária Évora - Sodade"
corner song-info --get "Sodade"
corner song-info --tasks
corner song-info --result <任务ID>
corner song-info --retry <任务ID>
corner song-info --cancel <任务ID>
corner song-info --delete <任务ID>
```
