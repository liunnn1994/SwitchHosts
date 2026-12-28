# SwitchHosts · Native Shell

桌面端和 Web 共享 [NSH](https://nsh.dev/docs/) TSX 界面与 Rust 业务逻辑。原生客户端通过 NSH 模块在进程内调用后端。HTTP 服务只在开启 Web 控制时运行。

## 安装与运行

Windows 任选一个 EXE 即可。便携版 `SwitchHosts.exe` 可直接运行，安装版 `SwitchHosts-Setup.exe` 为当前用户安装程序、开始菜单快捷方式和卸载入口。两者都内置桌面和 Web 界面，无需另带资源目录。桌面运行时会在系统临时目录释放 SVG 图标，正常退出时清理。两版共用用户配置，卸载会保留配置。macOS 和 Linux 请完整解压并保留资源目录。

默认使用追加模式，只替换 SwitchHosts 标记之间的内容。覆盖模式会替换整个系统 hosts 文件，包括未受管理的行。

- **桌面模式**　Windows 双击 `SwitchHosts.exe`，通过系统管理员授权后直接进入主界面。macOS 打开 `SwitchHosts.app`，Linux 运行 `./SwitchHosts`。桌面模式不需要应用密码，默认不监听端口。macOS 和 Linux 写入时可能要求系统授权，Linux 需要 pkexec 和桌面授权代理。
- **桌面同时提供 Web 控制**　在「设置与备份」打开「开启 Web 控制」，复制 Web 访问码，再点击地址打开浏览器。开关只对本次运行生效。关闭开关或退出应用会停止服务并作废访问码。最小化到托盘时服务继续运行。
- **仅 Web 模式**　在终端执行 `SwitchHosts.exe --web`（PowerShell 使用 `.\SwitchHosts.exe --web`），Linux 使用 `./SwitchHosts --web`，macOS 使用 `./SwitchHosts.app/Contents/MacOS/SwitchHosts --web`。在[本机控制台](http://127.0.0.1:39861/)输入终端显示的随机访问码。用 Ctrl+C 停止。服务需要 hosts 写权限，无桌面环境时应预先配置权限。
- **沙盒**　在任一模式追加 `--sandbox`，只操作独立的测试配置及模拟 hosts。Windows 可执行 `.\SwitchHosts.exe --sandbox`，无需提权。

### Web 访问控制

默认监听和客户端白名单均为 `127.0.0.1`，端口为 `39861`。同一配置只允许运行一个实例。桌面已启动时请使用「设置与备份」中的 Web 开关。关闭 Web 控制后可修改设置，点击「保存 Web 设置」或直接开启即可保存。桌面设置保存在数据目录的 `data.web.json`（沙盒为 `sandbox.web.json`），重启后保留配置，仍需手动开启。独立 `--web` 模式只使用本次命令行参数。

```powershell
.\SwitchHosts.exe --web --web-host 127.0.0.1,192.168.1.10 --web-host hosts.home.arpa --web-allow 127.0.0.1,192.168.1.20 --web-allow laptop.home.arpa --web-password '替换为强密码'
```

| 参数 | 桌面设置及行为 |
| --- | --- |
| `--web-host` | 监听 IP 或域名。仅接受列出的访问地址。域名需要解析到本机可绑定的地址，并可在客户端解析。 |
| `--web-allow` | 允许的客户端 IP 或域名。按直接连接的实际 IP 匹配，忽略转发头。经过 NAT 或代理时看到的是出口或代理 IP。 |
| `--web-password` | 可重复传入多个密码，任意一个均可登录。不设置时使用本次随机访问码。桌面只保存 Argon2id 哈希。留空保留已有密码，填写新密码替换全部，勾选清除后恢复随机访问码。 |

两组地址各自独立，填写后替换默认值。要同时保留本机访问，请在两组中都包含 `127.0.0.1`。地址可用英文逗号分隔或重复传参，支持 IPv4、IPv6 和域名，不填协议或端口。开启时解析域名，地址变化后需要重新开启。只使用信任的域名。监听地址中任何一个无法绑定都会导致整次开启失败。

**安全提示**　当前为明文 HTTP，仅在可信网络使用，勿直接暴露到公网。持有密码或会话令牌的人可以读写配置并切换 hosts。命令行密码可能出现在终端历史和进程参数中，优先在桌面设置中输入。关闭服务会使会话令牌失效，自定义密码保留。


## 管理配置

1. 点击顶部加号或右键配置列表空白处新建，选择本地、远程、组合或文件夹。本地条目在编辑器内编辑，Ctrl/Cmd+S 保存。草稿保存在当前客户端，未应用的编辑不会进入导出备份。
2. 主窗口、托盘和网页开关使用同一个服务。开关提交时合并当前草稿，版本冲突会拒绝写入。通过「同步」载入最新版本。只读系统视图展示实际文件，合并预览按配置顺序解析启用的源。
3. 远程源支持 HTTP(S)、自定义 CA 及 DNS over HTTPS。订阅间隔为秒，0 关闭定时刷新。仅对信任的来源启用自动刷新。关闭证书验证会使订阅容易被篡改。
4. 设置中可以预览并选择导入 v3、v4、v5 JSON 备份。替换会把旧配置移入回收站。新导入的条目默认关闭，远程条目需手动刷新一次才参与自动刷新。导出使用 v5 备份格式，不包含草稿、历史、偏好或回收站。
5. 历史保存写入前的快照，可复制或从快照新建。遇到未完成的事务，检查系统文件后再选择保留或恢复。恢复前会核对系统文件，防止覆盖第三方改动。

### 消息列表

点击右上角铃铛查看本次会话最近 100 条操作结果和错误。新消息出现时铃铛以蓝色高亮显示，打开列表即标为已读。列表按时间倒序排列，可以删除单条消息或清空。桌面端和每个浏览器页面各自记录消息，退出应用、刷新页面或断开 Web 连接时清除，不写入备份。

提示悬浮在右上角，自动消失，也可手动关闭。耗时操作只显示临时进度。若有未完成的系统写入，关闭恢复对话框后可通过顶栏警告图标重新打开。

### 配置树操作

- 悬停配置行，点击开关旁的铅笔编辑配置。右键也可以编辑、移入回收站，远程配置另有刷新。点击文件夹箭头可折叠或展开。
- Ctrl／Cmd 点击增减选择，Shift 点击连续选择。右键已选项操作整组选中项，右键未选项只操作该项。拖到行上缘或下缘排序，拖到文件夹中间移入。按 Esc 清除多选。
- 左侧工具栏切换配置树、全局查找替换、历史、合并预览、回收站和设置。回收站支持只读预览，右键可还原或永久删除。
- 顶部两侧按钮控制面板显隐。拖动分隔线调整宽度。收起配置树后，当前配置的开关显示在顶部。右边栏显示规则数、订阅刷新信息、文件夹选择模式或组合成员。

## 从源代码运行

安装 [NSH 0.11.1](https://nsh.dev/docs/installation/)、mise、rustup 和 PowerShell 7。在项目根目录运行 `mise install`，使用项目固定的 Java 和 Rust 版本。原生平台在对应系统上打包。Linux 构建依赖见 `.github/workflows/desktop.yml`。

### 运行验证

运行 `mise run tla` 检查全部 TLA+ 模型，运行 `mise run verify` 同时执行 Rust 测试、TLC 切换路径重放、NSH 类型检查和界面测试。首次运行需要下载并校验 TLC。详见[模型范围与反例](tla/README.md)。

在仓库根目录打包 Web 并启动独立服务。首次建议用沙盒，真实模式移除最后的 `--sandbox`。

```sh
nsh package frontend --target web -o web
SWH_WEB="$PWD/web/SwitchHosts" cargo run --manifest-path backend/Cargo.toml --locked -- --web --sandbox
```

上面的命令用于 POSIX shell。PowerShell 先执行 `$env:SWH_WEB = (Resolve-Path web/SwitchHosts).Path`，再执行从 `cargo run` 开始的部分。桌面端使用打包脚本构建，原生模块由程序启动时注册，单独使用 `nsh run frontend` 缺少该模块。

```sh
cargo test --manifest-path backend/Cargo.toml --locked
nsh check frontend
nsh test frontend
pwsh -File scripts/package.ps1
```

Windows 构建需要 Windows SDK 的 rc.exe 和 NSIS 3 的 makensis.exe，生成 `dist/SwitchHosts.exe` 和 `dist/SwitchHosts-Setup.exe`。macOS 和 Linux 生成 `dist/SwitchHosts-<platform>-portable.tar.gz`。当前未配置发布签名、自动更新源或 macOS 常驻特权助手。

## 数据和 API

- 默认目录为 `~/.switchhosts-nsh`。正式配置为 `data.json`，沙盒为 `sandbox.json` 和 `sandbox.hosts`。原版 `~/.SwitchHosts` 不会被原地升级，使用备份导入迁移。切换数据目录前停止服务并复制整个目录。
- `SWH_DATA` 指定私有数据目录。配置、代理、命令输出、历史和恢复文件以明文保存。请勿把该目录放在 Web 静态目录下。`SWH_WEB` 指向打包后含 index.html 的目录，Windows 单文件版固定使用内置网页，忽略该变量。
- `SWH_AFTER_APPLY` 为服务启动者指定的本地命令，仅实际写入成功后执行，超时为 30 秒，沙盒不执行。浏览器不能设置这条命令。
- API 需要 `X-SwitchHosts` 请求头，使用随机访问码时可直接将它作为令牌。自定义密码模式先向 `POST /api/login` 发送 JSON `{"password":"你的密码"}`，使用返回的 `token` 作为该请求头的值。不要把访问码写入 URL。兼容路径为 `GET /api/list`、`GET /api/toggle?id=...` 和 `GET /api/refresh?id=...`。推荐通过 `POST /api` 明确指定目标状态，避免重试导致二次反转。

```sh
curl -H "X-SwitchHosts: $CODE" -H 'Content-Type: application/json' -d '{"action":"state"}' http://127.0.0.1:39861/api
curl -H "X-SwitchHosts: $CODE" -H 'Content-Type: application/json' -d '{"action":"toggle","rev":1,"id":"REPLACE_WITH_ENTRY_ID","on":true}' http://127.0.0.1:39861/api
```

第二条请求要使用第一条返回的实际 `rev` 和条目 ID。保存失败时保留草稿，冲突后先重新读取配置。

## 来源

后端的选择、聚合、DNS、历史命令、导入、编码、授权和补偿逻辑及相关测试改编自 oldj 等贡献者的 [SwitchHosts 5.0.3](https://github.com/oldj/SwitchHosts)，保留 Apache-2.0 许可于 `backend/LICENSE-SwitchHosts`。不依赖本地 vendor 目录构建。

图标取自 [Kubai 索引](https://icons.kubai.design/data/index.json) 中名称与标签匹配的 [静态 SVG](https://icons.kubai.design/docs/)，版本 0.35.2。应用和托盘使用 network，列表和操作按钮使用 Kubai Line，条目使用 file-text、globe、layers、folder 和 folder-open。图标许可与第三方声明位于 `frontend/icons`。
