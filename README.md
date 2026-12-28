# Interva

[![Linux amd64 CI](https://github.com/chainlinn/Interva/actions/workflows/build.yml/badge.svg)](https://github.com/chainlinn/Interva/actions/workflows/build.yml)

Interva 的目标是让一个容器独立完成一场 AI 面试。人和 Coding Agent 都通过 Linux 命令行工具 `am` 管理实例。WebUI 只展示状态，关掉网页或断开 SSH 不应中断任务。

**当前进度：构建基线。** 仓库已有 `am version`、`am doctor`、可截图的 Linux 虚拟显示镜像和 GitHub Actions。腾讯会议登录、业务 Agent、任务执行和只读 WebUI 仍在规划中。完整的交互流程与验收标准见 [PLAN.md](PLAN.md)。

```text
人 / Coding Agent ──▶ am ──▶ 本机 Docker 或 SSH ──▶ 一个面试容器
                     │                              ├─ Agent 与工具
                     └─ 只读 WebUI                  ├─ 腾讯会议与 tmeet
                                                    └─ 独立账号目录与任务空间
```

## 现在可以验证什么

在 Linux amd64 上，使用 Go 1.25 或更新版本构建命令行工具。也可以从 [Actions](https://github.com/chainlinn/Interva/actions/workflows/build.yml) 的成功运行下载 `am-linux-amd64` 构建产物，解压后用 `sha256sum -c SHA256SUMS` 校验，并给二进制增加执行权限。

```sh
go build -o am ./cmd/am
./am version --json
./am doctor --json
```

`doctor` 只读检查当前 Docker CLI 所指向的引擎是否可达以及服务端平台是否为 `linux/amd64`。它不安装 Docker，也不代表会议账号已经登录。JSON 写到标准输出，成功返回 0，检查未通过返回 1，参数错误返回 2。

| 错误 | 含义 |
| --- | --- |
| `docker_cli_missing` | 没找到 Docker CLI |
| `docker_unreachable` | 引擎未响应、无访问权限或版本响应无效 |
| `unsupported_docker_platform` | 当前引擎与本阶段支持的平台不匹配 |

## 一起验证 CLI 和镜像

```sh
bash ci/verify.sh
```

完整验证使用 Linux amd64、Go、Docker、Git、Bash、jq 和 Python 3。脚本在构建后启动一个没有外部网络的临时容器，检查非 root 用户、X11、窗口管理器和 1280 × 800 的 PNG 截图。测试结束会删除临时容器。公开镜像只包含通用显示环境，不带第三方会议客户端、账号、会话或面试数据。

## 同仓发布

| 位置 | 职责 |
| --- | --- |
| [`cmd/am/`](cmd/am/) | Linux 管理命令和 JSON 输出 |
| [`runtime/`](runtime/) | 公共运行镜像及容器入口 |
| [`ci/verify.sh`](ci/verify.sh) | 本地和 CI 共用的验收脚本 |
| [`.github/workflows/build.yml`](.github/workflows/build.yml) | 构建、验证与标签发布 |

PR 和 `main` 推送只运行验证并提供构建产物。维护者推送 `vX.Y.Z` 标签时，验证成功后将同一次构建的镜像发布至 `ghcr.io/chainlinn/interva-runtime:vX.Y.Z`，并将 `am-linux-amd64`、`SHA256SUMS`、`image.txt` 发布到 [GitHub Releases](https://github.com/chainlinn/Interva/releases)。`image.txt` 记录镜像的不可变摘要。首次发布需在 GitHub Packages 核对镜像的可见性与访问权限。
