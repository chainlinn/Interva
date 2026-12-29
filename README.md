# Interva

[![Linux amd64 CI](https://github.com/chainlinn/Interva/actions/workflows/build.yml/badge.svg)](https://github.com/chainlinn/Interva/actions/workflows/build.yml)

Interva 用 `am` 管理独立的 AI 面试终端。人和 Coding Agent 使用同一套 Linux 命令。一个私有容器运行 Pi、腾讯会议、官方 tmeet 和持久化任务队列。关闭管理端后任务仍可继续执行。当前支持状态检查、截图、日程查询和可选的虚拟音频。支持按会议号提交入会任务，已完成真实测试会议入会、虚拟麦克风开麦和一次听答。已支持连续听答，自动离会仍待验收。

[Agent 使用指南](AGENT.md) · [发布与实施计划](PLAN.md)

## V0 面试委托

在完成一次性授权与排期配置后，运行 `am interview submit ./candidate --json` 提交背景 Markdown、简历 PDF 和 evaluation 的 16 道主问题，使用返回的 `data.id` 跟踪进度。打开面板的「面试管理」查看任务、日历和报告。排期与面试使用独立模型上下文，真实外联默认关闭。详见 [落地方案、CLI 和验收范围](INTERVIEW.md)。

## 最短流程

管理机和运行节点使用 Linux amd64。在管理机上下载 [Actions](https://github.com/chainlinn/Interva/actions/workflows/build.yml) 成功运行附带的 `am-linux-amd64`，解压后执行以下命令。也可以用 Go 1.25 或更新版本执行 `go build -o am ./cmd/am` 从源码构建。

```sh
sha256sum -c SHA256SUMS
install -m 0755 am-linux-amd64 /usr/local/bin/am
am doctor --json
# 空白 Debian 主机首次安装 Docker 时，由 root 显式执行 am host init
am up --agent
am status --json
am login
```

`am up` 首次创建 `interva-default` 和两个独立命名卷，等待显示服务健康。重复执行复用实例。已停止时启动原容器。开发版首次运行会用二进制内嵌的 Dockerfile 和入口脚本在目标机构建 `ghcr.io/chainlinn/interva-runtime:dev`，需要访问 Docker Hub 和 Debian 软件源。这个标签仅在目标机生成，不会自动推送。正式版默认拉取匹配版本的 GHCR 镜像。

## 配置模型和运行任务

```sh
# 交互式隐藏输入密钥。只有明确免认证的服务才使用 --no-key。
am model set --base-url https://gateway.example.org/v1 --model your-model
am model test
am task submit --after 60s --require meeting_status,meeting_screenshot --json '检查登录状态并保存一张截图'
am task list --json
am ui
```

无需配置模型即可运行 `am task check` 做离线诊断。模型、日程授权、去重、取消、恢复、文件导出和面板访问详见 [AGENT.md](AGENT.md)。账号卷与工作卷可能含敏感数据，请勿公开。客户端登录和 `tmeet` 授权独立。

### 浏览器设置

运行 `am ui` 后访问 [运行概览](http://127.0.0.1:8815/)，选择右上角的[声音与设置](http://127.0.0.1:8815/settings)。概览和设置共用一个端口。默认仅监听回环地址，局域网部署可使用下方的 systemd 服务。

- **声音**提供默认音色、自然语言风格、录音或文件克隆、浏览器试听、合成参数、语音检测和打断设置。
- **模型与对话**配置网关地址、模型、密钥、角色偏好、输出上限和任务超时。已有密钥不回显。切换接口地址时需要重新提供密钥或显式选择免密。
- **会议与任务**支持按会议号入会、定时下发任务、按任务授权语音工具，以及主动发声、听取、打断和虚拟麦克风控制。普通试听不会向会议发声。

设置页可执行写操作。浏览器访问权等同于使用这些受限管理功能的权限。同源检查和请求令牌用于防止其他网页发起操作，无法隔离同机其他用户。账号登录和 OAuth 继续由本人在交互终端完成。服务升级后重启 `am ui` 并刷新页面。

### 局域网直接访问

如需从固定管理设备打开页面，请在目标 Linux 主机上安装 [systemd 单元](deploy/interva-ui.service)。示例里的 `192.0.2.50/32` 替换为管理设备的实际 IPv4 地址，`meeting.lan` 替换为服务器的局域网域名。如只用 IP 访问，可省略 `--hostname`。先确认没有其他程序占用监听端口。

```sh
install -m 0644 deploy/interva-ui.service /etc/systemd/system/interva-ui.service
printf '%s\n' 'INTERVA_UI_ARGS=--listen 0.0.0.0:8815 --allow 192.0.2.50/32 --hostname meeting.lan' > /etc/default/interva-ui
systemctl daemon-reload
systemctl enable --now interva-ui
```

浏览器使用 `http://服务器IPv4:8815/settings`，无需 SSH 转发。`--allow` 是来源网段限制，所有放行来源都能修改设置并操作会议。不要公开到互联网。地址发生变化后更新 `/etc/default/interva-ui` 并执行 `systemctl restart interva-ui`。HTTP 不加密，替换密钥或使用敏感样本时建议启用 HTTPS。在参数中加入 `--tls-cert /path/fullchain.pem --tls-key /path/key.pem`，使用浏览器信任且匹配访问地址的证书。直接录音依赖浏览器安全上下文，普通局域网 HTTP 仍可上传文件、试听并保存。

## 启用语音

在 Docker 主机上运行 `am up --voice` 即可启用容器内语音识别和虚拟音频，包含 `--agent` 的能力。已有实例需先确认没有会议或活动任务，再依次执行 `am stop`、`am rm`，保留两个卷。首次构建还需要访问 PyPI 和 GitHub，目标机按摘要校验模型并保存在私有镜像中。

合成使用已有的 VoxCPM2 服务。当前适配器要求 Docker 主机的 HC 能连接名为 `omni` 的设备，该设备本机的 `127.0.0.1:8808` 提供语音接口。按 [语音部署指南](VOICE.md) 配置一次转接服务即可。仅使用本地转写时可跳过此步骤。

```sh
am up --voice
am audio status --json
am audio test --json        # 固定短句合成后直接转写，不播放、不采集
am transcribe --input sample.wav --json
```

## 登录与观察

首次运行 `am up --meeting` 会在目标 Docker 主机使用 [私有构建配方](runtime/meeting/Dockerfile) 从腾讯官方下载 Linux amd64 客户端 3.26.10.401、校验 SHA-256 并构建本地镜像。需要出站 HTTPS 和 Debian 软件源访问权限。不要把生成的私有镜像或登录后的实例上传到公共仓库。通用显示镜像和业务镜像使用不同标签。

已有纯显示实例时，先核对 `am status --json` 确认目标。执行 `am stop` 和 `am rm` 保留卷，再执行 `am up --meeting`。对已安装腾讯会议的现有实例重复执行 `am up --meeting` 会复用当前容器，不会自动升级或替换实例。

**请使用独立的企业微信测试账号。** 同一账号登录另一台电脑可能导致原会话下线。首次使用时，`am login` 只选择企业微信入口。本人在终端阅读并确认腾讯协议后，使用企业微信扫码并在手机上确认。不要把二维码、授权界面或截图贴到公开的日志、Issue 或 AI 对话中。

如终端太窄，可在自己的电脑通过已有 SSH 别名连接管理机，开启短时只读预览。

```sh
ssh -t -L 127.0.0.1:8814:127.0.0.1:8814 interview-host am login --view
```

按终端提示完成协议确认后，打开 http://127.0.0.1:8814/ 。预览仅监听管理机的回环地址，最长 5 分钟，页面观察到登录成功后结束。只在可信单用户机器上开启，使用结束可按 Ctrl+C 关闭。二维码过期时重新执行登录命令。Web 页没有任何写操作，也不提供远程桌面。

| 命令 | 作用 |
|---|---|
| `am login --json` | 选择企业微信入口或重新打开过期二维码。不会代为确认条款或输出二维码。等待本人授权时返回 `action=waiting_for_user` |
| `am status --json` | 只读探测桌面状态。无需联网访问管理端或上传屏幕 |
| `am screenshot --output current.png` | 显式将画面保存到运行 am 的计算机，文件权限 0600，拒绝覆盖已有文件。可能包含个人信息或登录二维码 |

容器内通过窗口进程、几何尺寸、中文 OCR 和二维码位置识别状态，普通查询只返回枚举。遇到未知窗口时不会猜测点击位置。识别规则针对固定版本和 1280 × 800 虚拟屏幕，换版本应重新验证。账号目录保留不等于免登录。实际重建测试中曾再次要求授权，重建后请先检查状态再决定是否需要扫码。

## 按会议号入会

在 `am up --voice` 创建的实例里先完成企业微信桌面登录。`am meeting status` 返回 `home` 后，提交你有权参加的测试会议号。此操作无需 `tmeet` 或大模型授权。

```sh
am meeting status --json
am join "$MEETING_CODE" --json
am task get "$TASK_ID" --json
am task logs "$TASK_ID" --json
```

若需要持续听答，使用 `am join "$MEETING_CODE" --voice`，或在设置页的「会议与任务」中勾选「入会后自动解除虚拟静音并开启听答」。默认先静音入会，执行 `am mic unmute` 后开始听答。请仅在获准使用语音的会议中开启。用 `am talk status --json` 查看[上一轮分段耗时](VOICE.md#查看回答延迟)，`am talk stop` 停止本场听答。

提交成功只表示任务已入队。用返回的 `data.task_id` 查询结果。计划入会可加 `--after 60s` 或 `--at` 和带时区的 RFC3339 时间。任务会先静音虚拟麦克风，再调用客户端。详见 [入会状态与权限](AGENT.md#7-按会议号入会)。

## 通过 SSH 管理

```sh
am doctor --host interview-host --json
am host init --host interview-host   # 仅在需要安装或启动 Docker 时执行
am up --agent --host interview-host --json
am status --host interview-host --json
```

`--host` 使用已有 SSH 别名或 `user@host`。请先核实服务器指纹，确保非交互 SSH 登录成功。目标机通过本机 Unix socket 访问 Docker，需要具备相应权限。管理机只需要 OpenSSH 客户端和 `am`，无需安装 Docker。CLI 不保存 SSH 私钥，不打开新的管理端口。省略 `--host` 永远指向本机，不会沿用上次目标。使用脚本时请给每个命令传入相同的目标。

## 状态与数据

| 命令 | 行为 |
|---|---|
| `am version` | 查看 CLI 版本，无需连接服务器 |
| `am doctor` | 检查目标、系统架构、根分区和 `/dev/shm` 可用空间、到 GHCR 的 TCP 443 连接以及 Docker 引擎 |
| `am host init` | 在 systemd 管理的 Debian amd64 上按需安装并启动 Docker，已有可用引擎时不修改系统 |
| `am up` | 默认启动通用显示环境。`--meeting` 启动私有会议镜像，`--agent` 追加 Pi 与工具，`--voice` 再启用语音，`--image REF` 可选择已构建的兼容镜像 |
| `am status` | 只读查询实例。未创建时报告 `absent` |
| `am stop` | 停止容器并保留数据。显式停止的容器不会随 Docker 自动启动 |
| `am rm` | 只移除已停止的自有容器，保留两个卷 |
| `am purge --confirm default` | **不可逆**。容器已移除时，显式清除当前目标上确定归属于 `default` 的两个卷 |

`--json` 在标准输出中返回单个 JSON 对象。退出码 0 表示命令成功，1 表示执行失败，2 表示参数无效。`ok` 表示操作是否成功，`container.state` 与 `container.health` 分别表示 Docker 的运行和健康状态。`healthy` 表示当前镜像的健康检查通过。语音镜像检查显示服务、Agent、PulseAudio 和语音进程的套接字，远端合成可用性需单独查看 `am audio status`。纯显示实例报告 `client=not_installed`。会议实例还需判断 `container.client=running` 和 `container.account=ready`。其他账号状态包括 `login_required`、`consent`、`scan`、`confirm`、`expired`、`reauth_required`、`attention` 和 `unknown`。`ghcr_tcp_reachable` 只测 TCP 连通性，无法验证镜像权限；断网时仍可复用缓存的镜像。

`interva-default-profile` 挂载到 `/home/meeting`，`interva-default-workspace` 挂载到 `/workspace`。容器以 UID 10001 运行，启用 `no-new-privileges`、`--cap-drop ALL`、512 MiB 共享内存上限和 `unless-stopped` 重启策略。不要挂载宿主 Docker socket、真实账号目录或 SSH 密钥。

### 换版本与回退

1. 运行 `am status --json` 记下 `container.image` 和 `container.image_id`。确保旧版仍可用，并在数据格式变更前备份两个卷。
2. 运行 `am stop` 和 `am rm`。两步都不删除数据卷。
3. 运行 `am up --image <仓库:版本>` 或 `am up --image <仓库@sha256:摘要>`。镜像需要 `io.interva.runtime=display-v1` 标签和健康检查。仅使用可信镜像。
4. 如需回退，重复第 2 步，再用旧版镜像启动。修改过的数据格式可能需要从备份恢复。`am` 不自动迁移或覆盖数据。

常见错误包括 `docker_cli_missing`、`docker_unreachable`、`ssh_unreachable`、`container_name_conflict`、`volume_name_conflict`、`stop_required`、`image_mismatch` 和 `runtime_unhealthy`。遇到名称冲突先核对目标机和资源标签，工具会拒绝接管同名的非自有资源。

## 验证与发布

- `go test ./...` 和 `go vet ./...` 运行离线检查。可通过 `INTERVA_TEST_SSH_HOST` 指定一台已授权的测试机，额外执行只读的 `doctor` 和 `status` 检查。
- [`ci/verify.sh`](ci/verify.sh) 在 Linux amd64 上构建并校验 CLI、非 root 运行、窗口管理器和 1280 × 800 的截图。需要 Docker、Go、Bash、Git、jq 和 Python 3。
- [Debian host lifecycle](https://github.com/chainlinn/Interva/actions/workflows/debian.yml) 在 GitHub 托管的临时运行器中创建独立 Debian 虚拟机和一次性 SSH 身份，验证初始化、重启、重建、数据保留及同名资源保护。不读取真实服务器配置。
- [构建工作流](.github/workflows/build.yml) 在 PR 和 `main` 推送时执行验证。推送 `vX.Y.Z` 标签后，验证通过才向 GHCR 发布同版本镜像，向 [GitHub Releases](https://github.com/chainlinn/Interva/releases) 发布 `am-linux-amd64`、`SHA256SUMS` 和记录镜像摘要的 `image.txt`。还需在首次发布时核对 GHCR 可见性。公共镜像不带腾讯会议安装包、凭据或面试数据。
