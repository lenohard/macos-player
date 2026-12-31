# Corner Web 整理与桌面同步

## 数据归属

- Web 进程独占 `server-library/library.sqlite`，桌面进程独占 `local-library/library.sqlite`，均位于 `~/Library/Application Support/corner/`。新版本升级到 schema v9。两个程序通过回环接口交换资料，各自管理歌单、收藏、凭据和播放状态。
- Web 默认索引 `/Volumes/Mote/music`。开启自动音频识别后，`library-watch.ts` 等待文件变化停止约 12 秒再排队扫描。另有启动和每小时的全库扫描。掉盘、扫描不完整、空文件都需要分别处理，禁止根据一次扫描失败删除记录。扫描按文件 ID、大小和修改时间核对工作结果。更换音频后重新判断时长、封面和音频类型。
- 同路径恢复时，若文件大小相同、修改时间改变且库内有内容摘要，扫描器在 SQLite 事务外读取整个文件，读取前后检查文件身份。摘要一致才会同步调整 `tracks.modified_at` 和 `track_enrichment.modified_at`，保留资料及已保存的时间轴。旧草稿按原时间戳保存，不能作为新版本的可用草稿。
- 后台整理不会改名、移动、去重或删除音频，也不会改动网盘。若开启 Soniox 自动转录，符合条件的音频会转码后上传，详见下方。一次性改名需要同时处理路径关联的 `song_meta`、播放历史和歌单引用，保留旧名供查找，预检同名、大小写和 Unicode 规范化。外置盘上的 `._*` 是资源文件。空文件和失效路径要在问题清单中分别显示。
- 类型来自本机音频分析和已校验的曲目资料。自然声、对白、过短片段或互相矛盾的结果保留待判断。对于 15 分钟以上的配乐读物或电影对白，若两组检测均支持说话且演唱置信度很低，标为「以说话声为主」待判断，跳过自动付费转录。长演唱会不会仅因时长被跳过。问题标签优先展示实测时长。常见的风险包括 VBR 标头给出完整录音长度、MP3 后缀内含 FLAC 或 M4A、FLAC 中间插入 ID3。按扩展名或 30 秒时长直接去重会混入其他版本。
- 桌面 `metadata-mirror.ts` 启动后定期检查版本。摘要一致优先，避免在摘要相冲突时凭同名同大小套资料。匹配不明时保留现状，已脱离本地库的网盘文件保留上次资料。默认从百度网盘播放。选择优先本机后仅使用已匹配且版本仍有效的副本，可回退到网盘。其他电脑可以在 0.0.36 起选择 [Tailscale 只读资料服务](./corner-catalog.md)，每台设备保留自己的曲库和封面缓存。

## 安装与核查

安装器在 Apple Silicon Mac 上使用 Python 3.11+、uv、Swift、FFmpeg、ffprobe 与 fpcalc。模型、缓存、音频分析结果和草稿在用户目录下的 `enrichment/`，安装器以固定版本和摘要核验。可选的 Demucs 使用独立环境。只做离线核验时加 `--check`，未安装可选组件时省略 `--with-stems`。

```sh
python3 scripts/setup-enrichment.py --with-stems
python3 scripts/setup-enrichment.py --check --with-stems
npm run typecheck
node --experimental-transform-types --test src/main/*.test.mjs
(cd scripts/enrich && "$HOME/Library/Application Support/corner/enrichment/venv/bin/python" -B -m unittest discover)
corner --web lyrics status --json
corner --web enrich status --json
corner --web search --kind instrumental --json
corner --web search '问题音频' --json
corner library sync status --json
```

- 自动整理对新内容读取标签、配套资料与指纹。AcoustID 只接收指纹、时长和应用 key。目录检索按服务限速，Magpie 使用 `codex/gpt-6-luna`，要求返回实际的 `web_search_call` 和匹配网址。该检索不会收到音频文件、转录文字和完整路径。没有外部服务时保留已有结果，服务恢复后可用「重查缺项」。
- 界面识别和自动识别可直接采用唯一有效候选。多候选保留评分或选择流程。CLI 的 `track identify` 只预览。手动修改优先，`track edit <id> --kind auto` 可撤销类型覆盖。独立的歌词队列在提交前和入库时复核文件版本、手动覆盖与保存状态。
- Web 发现文件在用户资料根目录，桌面在 `desktop-cli/`。勿输出令牌。检查 Share Hub 已部署副本及回环端口时，以 launchd 实际路径为准。仓库和运行目录可能不同。代理按方法开放 `/library/enrichment`、`/tracks/:id/cover` 和 `/tracks/:id/transcribe`，保留同源和所有者检查。禁止代理 `/internal/shared-identification/v2` 与 `/internal/soniox` 及其子路径。音频请求须保留 Range 和 Content-Range。
- 本地 WMA 需要已安装的 FFmpeg。Web 按需从只读文件描述符解码，限制为 ASF 输入，临时 FLAC 上限 160 MiB，最多缓存 3 份，空闲 180 秒清理。测试首段和尾段 206、FLAC 文件头、浏览器可播放与拖动。此兼容策略只作用于 Web 本地音乐。
- 发布前检查 `electron-builder.web.yml` 里的 Python 资源。打包工具可能会把源码硬链接到暂存包。用独立副本部署并验证签名，再改动源码或清理暂存目录。升级前使用 SQLite 在线备份 API，旧程序与旧库成套保留一份。回滚前先停两个进程，核实文件路径和近期写入，不能只降级程序。任何包含私有歌单、文件清单、歌词、报告或网盘标识的文件都留在用户目录。

## Soniox 上传与计费

`lyrics configure` 只在运行 Corner Web 的主机上执行。先用本机的密钥管理方式准备环境变量 `SONIOX_API_KEY`。不要把密钥写在命令行、网页、日志或仓库里。首次配置后仍须另行开启自动转录，换密钥时保留原有开关。Web 主进程使用 Electron safeStorage 和 macOS 钥匙串加密，配置位于 `server-library/credentials/soniox-key.bin`。

```sh
corner --web lyrics configure
corner --web lyrics status --json
corner --web lyrics enable      # 仅在允许付费处理新歌时执行
corner --web lyrics disable     # 停止自动排队，已提交的任务仍会完成
```

- **范围**。新歌以库内的创建时间为准。原路径的试听版或残缺片段被替换时，扫描器在当前文件版本的 `track_enrichment.evidence_json.clipReplacement` 记录替换时间和原片段秒数。自动转录开启后发现的长版需通过解码检查、时长增加超过 3 秒，并符合新歌的全部条件。普通重扫、恢复相同文件或仅修改标签不会让旧库重新计费。未开启「新歌识别」时，可在「曲库概览」中手动整理。开关互相独立。
- **传输**。主进程通过标准输入向受限环境的 Python 子进程传递凭据。只读打开音乐根目录中的原件，检查文件摘要、实际容器与时长，转换为无标签的 16 kHz 单声道 FLAC。以随机名上传给 Soniox，异步识别并启用语言检测。歌词不交给其他模型补写。可选的人声分离用于本机判断类型。
- **中断恢复**。`enrichment/soniox-v1` 以音频文件的 SHA-256 寻址，原始结果写入本机私有压缩缓存后，依次删除远端转录与音频。记录不明确时按随机标识核对服务器端状态，避免重发可能已计费的请求。不要直接移除回执、pending 标记或手工重发 POST。Web 重启后会检查未完成项。遇到额度或认证问题先查提供方账户，再更新密钥或恢复开关。
- **数据库**。沿用 schema v9。在有效文件版本的 `track_enrichment.local_lyrics` 保存按行断开的识别文字，在 `evidence_json.soniox` 保存状态、时间和语言。识别量不足时保留 `unclear` 状态而不写正文。已有 `song_meta` 歌词、`manual_lyrics`、手工清空和旧版草稿需要分别核对。已校对且保留时间轴的版本使用 `manualTiming`。桌面通过原资料同步接口取得文本和时间，仅读取已配对的 Web 库结果。
- **验证**。先用单元测试模拟上传、丢失响应、重复消息和清理失败。集成检查可在隔离目录通过现成的已清理缓存验证新歌入队、逐行跳播、LRC 下载和重启恢复，无须再上传。设备所有者在 Hub 的转录按钮调用 `POST /tracks/:id/transcribe` 并明确提供 `provider`，仅 `soniox` 请求付费转录，`legacy` 只读旧稿。旧客户端空请求不计费。
