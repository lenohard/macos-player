# Corner 跨电脑曲目资料

从 0.0.36 起，macOS、Windows 和 Linux 的 Desktop 可以通过个人 Tailscale 账号读取主机整理好的百度曲目资料。主机服务是单独部署的 macOS 进程，不随安装包分发。客户端默认只尝试同机 Corner Web。使用普通播放功能无需配置资料服务。

## 使用

- 0.0.39 支持百度 WMA。整理目录后在主机更新原来的导入根目录，等同机配对完成后再更新其他电脑。文件版本键包含百度文件编号、大小和修改时间。网盘移动可能改变修改时间，同一录音在各端都刷新网盘索引后会自动重新取回资料。已确认的标记随对应曲目一起同步，客户端保留手动编辑。
- 主机在 Corner Web 整理本地文件，在本机 Desktop 导入对应的百度目录，确认「设置 → 歌曲识别 → 曲目资料同步」有匹配结果。已脱离本地库但仍与网盘版本对应的历史资料可以继续使用。
- 登录同一 Tailscale 个人账号的另一台电脑，在 Desktop 登录相同的百度账号并导入目录。已有曲库无需重新导入。在「设置 → 歌曲识别 → 曲目资料同步」点「连接 Tailscale」，填入主机的完整 MagicDNS 名称或 `https://music.example.ts.net/corner-catalog/`，然后点「连接并同步」。
- 验证通过后，后台接收索引，再分批补齐已有百度曲目的资料。启动、导入和更新音乐库会自动触发同步，运行时每 30 秒检查变化。点击「立即同步」会重新检查本机曲库。需要停止时选择「切回本机」。已匹配的文字和已缓存的封面保留。跨机模式的音频始终由当前电脑向百度网盘请求。
- 如果主机或 Tailscale 离线，仍可使用已同步资料。首次访问某张未缓存封面、首次配对和获取新资料需要主机在线。主机 Desktop 退出后仍能提供上次入库的资料，重新打开主机 Desktop 后才能接收 Web 的新识别结果。
- 本机整理曾生成 `enrichment/drive/local.json` 和 `enrichment/organize/packets.jsonl` 时，已失去本地原件的旧配对可以从唯一保留的同一录音补歌词。需要旧配对的完整文件摘要、两端的音频包摘要和编码参数全部一致。仅补正文和时间轴，保留各自的专辑、封面及主配对。手动编辑、已有歌词、问题音频和纯音乐会跳过。缺少清单时仍可正常同步。清单和内部配对证据留在主机。
- 新版曲目检索将资料来源存入可选的 `song_research` 表，用歌曲缓存的 ID 与更新时间共同校验。主库版本仍为 v9。发布服务可读取没有该表的旧库，跨机只传通过检查的文字字段和公开链接。检索记录、提示词、录音核对清单均不共享。
- 上传新歌后，主机和其他电脑都需要在 Desktop 更新对应的百度音乐库。资料服务不会自行上传音乐、扫描网盘目录、转录、改名、移动或删除文件。歌单、收藏、播放进度和各设备私有设置不在同步范围内。

## 主机部署

1. 需要 Node.js 22.22 或更高版本、macOS 的 Tailscale Serve、同一用户的路径路由服务和已完成同机配对的 Desktop 曲库。先 `npm ci`，再 `npm run build:catalog`。把 `out/catalog/host.cjs` 安装到用户私有的服务目录。Desktop、Corner Web 和资料服务分别构建，服务无需百度或 Soniox 凭据。
2. 设置 `CORNER_PROFILE` 为主机 Desktop 的用户数据目录，例如 `~/Library/Application Support/corner` 的绝对路径。`BAIDU_ROOT` 指定一个已导入的百度目录，如 `/[1]-music`。`PORT` 默认 8987，服务仅监听 `127.0.0.1`。`BASE_PATH` 默认空，部署到路径路由时指定 `/corner-catalog`。在 `CORNER_PROFILE/local-library/catalog-publisher` 中只写入主机的完整 MagicDNS 主机名，文件权限设为 0600。主机不能同时配置 `catalog-client`。
3. 在本机路径路由器的 `ROUTES` 注册 `["/corner-catalog", 8987]`，保持请求路径和 Host，转发前删除传入的 `x-corner-source-port`。只有来自 IPv4 回环、路径完全等于 `/corner-catalog/v1/session` 的 POST 请求才由路由器将源端口设为 `String(req.socket.remotePort)`。保留路由器所属 LaunchAgent `com.user.path-router` 和回环端口 8990。修改后先检查语法，再重启路由器。
4. 主机通过 `com.user.corner-catalog` LaunchAgent 运行 `node host.cjs`。更新时原子替换单个脚本，执行 `launchctl kickstart -k gui/$(id -u)/com.user.corner-catalog`。更新路由不需要重启 Web 或播放服务。访问 `/corner-catalog/` 只会看到设置说明。验证成功的依据是客户端能够完成会话和索引检查。
5. 停用时先停止资料服务并移除专用路由和主机标记。不要移动数据库或删除封面缓存。主机资料仍由本机 Web 和 Desktop 独立维护。

### 数据边界和故障处理

- 仅接受 HTTPS、默认端口和指定的 `*.ts.net` 主机名格式。客户端不会跟随重定向。登录时校验 Tailscale 服务端进程、路径路由器、两跳回环连接和主机所属的未标记个人身份。身份标头由 [Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve) 设置。浏览器跨源请求、其他账号、标签设备和普通局域网代理不能建立会话。不要把这个接口加入 Share Hub 的 Web 代理白名单。
- 主进程仅在内存持有短期会话，过期自动重新验证。配置文件只保存主机名。目录服务用 SQLite 只读连接和 `query_only` 限定访问，按 `tracks` 与 `track_enrichment` 的文件版本连接，排除已删除、错版、未配对和从其他电脑导入的记录。只发送白名单字段和经过验证的缩略图，不暴露原始网盘 ID、本机路径、用户凭据、音频、数据库文件或 Web 管理接口。
- 传输索引按百度文件 ID 的字符串值、大小和毫秒修改时间生成不含路径的键。资料修订号由实际字段决定，避免扫描目录后重发全部资料。客户端收到数据后再次核对本机文件版本及字段所有权。已有手动编辑和手动清空优先。文件被替换、同名文件来自其他目录、未经确认的录音均不能凭曲名共享时间轴。
- 客户端将资料写入本机 `local-library/library.sqlite`，图片按需放入 `local-library/covers`。`catalog-client.index` 只缓存当前主机的版本键和修订号，服务端确认版本后才复用。中断后按已写入的曲目继续，切回本机后清除远端索引。没有新的数据库迁移。
- 遇到连接失败，先检查两台电脑是否使用相同的 Tailscale 个人账号并且能通过 HTTPS 访问主机。再检查 `corner library sync status --json`、主机 Desktop 是否已更新网盘音乐库，以及资料服务和路径路由器的状态。主机的目录读写错误不会触发云端变更。
