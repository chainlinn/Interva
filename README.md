# Interva

[![Linux amd64 CI](https://github.com/chainlinn/Interva/actions/workflows/build.yml/badge.svg)](https://github.com/chainlinn/Interva/actions/workflows/build.yml)

Interva 用 `am` 管理独立的 AI 面试终端。人和 Coding Agent 使用同一套命令。**M1 支持在本机或 SSH 目标上运行一个隔离的虚拟显示容器。** 腾讯会议、企业微信登录、Agent 和只读 WebUI 的交付顺序见 [PLAN.md](PLAN.md)。

## 最短流程

管理机和运行节点使用 Linux amd64。在管理机上下载 [Actions](https://github.com/chainlinn/Interva/actions/workflows/build.yml) 成功运行附带的 `am-linux-amd64`，解压后执行以下命令。也可以用 Go 1.25 或更新版本执行 `go build -o am ./cmd/am` 从源码构建。

```sh
sha256sum -c SHA256SUMS
install -m 0755 am-linux-amd64 /usr/local/bin/am
am doctor --json
# 空白 Debian 主机首次安装 Docker 时，由 root 显式执行 am host init
am up
am status --json
```

`am up` 首次创建 `interva-default` 和两个独立命名卷，等待显示服务健康。重复执行复用实例。已停止时启动原容器。开发版首次运行会用二进制内嵌的 Dockerfile 和入口脚本在目标机构建 `ghcr.io/chainlinn/interva-runtime:dev`，需要访问 Docker Hub 和 Debian 软件源。这个标签仅在目标机生成，不会自动推送。正式版默认拉取匹配版本的 GHCR 镜像。

## 通过 SSH 管理

```sh
am doctor --host interview-host --json
am host init --host interview-host   # 仅在需要安装或启动 Docker 时执行
am up --host interview-host --json
am status --host interview-host --json
```

`--host` 使用已有 SSH 别名或 `user@host`。请先核实服务器指纹，确保非交互 SSH 登录成功。目标机通过本机 Unix socket 访问 Docker，需要具备相应权限。管理机只需要 OpenSSH 客户端和 `am`，无需安装 Docker。CLI 不保存 SSH 私钥，不打开新的管理端口。省略 `--host` 永远指向本机，不会沿用上次目标。使用脚本时请给每个命令传入相同的目标。

## 状态与数据

| 命令 | 行为 |
|---|---|
| `am version` | 查看 CLI 版本，无需连接服务器 |
| `am doctor` | 检查目标、系统架构、根分区和 `/dev/shm` 可用空间、到 GHCR 的 TCP 443 连接以及 Docker 引擎 |
| `am host init` | 在 systemd 管理的 Debian amd64 上按需安装并启动 Docker，已有可用引擎时不修改系统 |
| `am up [--image REF]` | 支持带标签或 SHA-256 摘要的兼容运行镜像。已有实例时不静默替换镜像 |
| `am status` | 只读查询实例。未创建时报告 `absent` |
| `am stop` | 停止容器并保留数据。显式停止的容器不会随 Docker 自动启动 |
| `am rm` | 只移除已停止的自有容器，保留两个卷 |
| `am purge --confirm default` | **不可逆**。容器已移除时，显式清除当前目标上确定归属于 `default` 的两个卷 |

`--json` 在标准输出中返回单个 JSON 对象。退出码 0 表示命令成功，1 表示执行失败，2 表示参数无效。`ok` 表示操作是否成功，`container.state` 与 `container.health` 分别表示 Docker 的运行和健康状态。即使显示服务为 `healthy`，本阶段仍明确报告 `client=not_installed` 和 `account=unknown`。`ghcr_tcp_reachable` 只测 TCP 连通性，无法验证镜像权限；断网时仍可复用缓存的镜像。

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
