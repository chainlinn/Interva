# 使用容器内的 Agent

`am` 在 Linux 管理机上运行。一个私有容器同时运行腾讯会议、Pi Agent、`tmeet` 和任务队列。CLI 通过 `docker exec -i` 把结构化请求发给容器内的 Unix socket。管理端断开后，任务依靠容器自己的时钟和 SQLite 继续执行。

## 1. 启动实例

```sh
am doctor
am up --agent
am status --json
am tools
```

`--agent` 包含 `--meeting` 的能力。首次构建会在目标主机取回腾讯会议、Node.js 运行环境及锁定的 npm 依赖。已有旧版显示或会议容器时，先确认实例没有活动任务，再执行 `am stop`、`am rm`、`am up --agent`。两个持久卷都会保留。已运行的 Agent 实例不会被 `up` 静默替换。换版本需要按同样步骤重建。

## 2. 仅用 CLI 连接模型

使用支持 **OpenAI Chat Completions、流式响应和工具调用** 的网关。填写 API 根路径，例如 `https://gateway.example.org/v1`。不要填写完整的 `/chat/completions` 地址。容器中的 `127.0.0.1` 指向容器自己的网络空间。

```sh
am model set --base-url https://gateway.example.org/v1 --model your-model
am model test
am model status --json
am ask '你能使用哪些工具？'
```

默认在控制终端隐藏输入密钥。远程操作时分配 TTY，如 `ssh -t interview-host am model set --base-url https://gateway.example.org/v1 --model your-model`。非交互部署可把密钥管理工具的单行输出通过管道交给 `--key-stdin`。只在明确无需认证的网关使用 `--no-key`。清除配置用 `am model clear`。配置修改与正在执行的任务互斥。

- `model test` 发出一个最小真实请求，适用于验证连通性。工具支持需进一步通过任务验证。
- 配置位于容器账号卷的 `/home/meeting/.interva/gateway.json`，目录 0700、文件 0600，包含明文密钥。仅授权可信的宿主管理员和容器用户访问，优先使用专用、限额的短期凭据和 HTTPS。不要把配置放到镜像、任务文本或仓库。
- 模型会收到任务指令和相应工具的文字结果。截图只保存到本任务目录，模型收到状态和文件元数据。实际日程查询可包含会议主题、时间、会议 ID 等信息，请选用获准处理相关数据的网关。

## 3. 提交和取回任务

以下命令要求模型依次调用状态和截图工具。`--require` 需要网关支持具名的 `tool_choice`。任务提交后，记下 `data.task_id` 就可以断开 SSH。

```sh
am task submit --after 60s --request-id daily-health-001 \
  --require meeting_status,meeting_screenshot --json \
  '检查腾讯会议登录状态并保存一张截图，报告实际状态和文件名。'
```

重新连接后执行以下命令，把 `ID` 替换成返回的任务 ID。

```sh
am task list --json
am task get ID --json
am task logs ID --json
am task file ID --file screen.png --output current.png
```

`task get` 包含任务原文、结果、文件列表和 UTC 时间，请按敏感内容保管。`task file` 只创建新文件，权限为 0600。用 `am logs --json` 查看最近的状态和工具事件，日志中不记录提示词、模型推理过程、密钥或截图。

| 场景 | 命令与行为 |
|---|---|
| 即时问答 | `am ask '问题'` 提交后等待结果，允许纯文本回答 |
| 后台任务 | `am task submit '指令'` 至少需要一次真实成功的工具调用，缺少执行证据时报 `missing_tool_evidence` |
| 无模型诊断 | `am task check --after 60s` 由确定性程序检查状态，写出 `screen.png` 和 `report.json`，不会调用模型 |
| 指定时间 | `--at 2027-01-05T13:55:00+08:00`，和 `--after` 二选一 |
| 主动取消 | `am task cancel ID`，取消正在执行的模型请求或尚未运行的任务 |
| 恢复等待 | 解决缺失授权或配置后执行 `am task resume ID`，从任务起点重新执行 |
| 重复提交 | 同一 `--request-id` 与相同参数返回原 ID，参数冲突会拒绝。未提供 ID 时合并内容和调度参数完全相同的未完成请求 |

同一时间只有一个任务运行。延迟表示最早开始时间，排队可能推迟实际执行。任务在提交时写入 `/workspace/state.db`，文件位于 `/workspace/tasks/<ID>/`。重启时保留 `queued` 与 `waiting_for_user`，中断的 `running` 标记为 `failed/runtime_interrupted`，避免盲目重放。模型任务最多 8 轮、12 次工具执行和 180 秒。提交不代表执行成功，请检查 `data.state` 以及工具日志。

## 4. 独立授权腾讯会议 CLI

```sh
am tmeet status
am tmeet login
am tmeet list --json
am tmeet get MEETING_ID --json
```

`am tmeet login` 仅在交互终端运行，例如 `ssh -t interview-host am tmeet login`。通过腾讯官方链接在浏览器核对身份并完成 OAuth，保持该命令运行到授权完成。密钥和登录链接不得粘贴给 Agent。`tmeet status` 只反映本地授权数据；`list` 可验证云端读取权限并消耗调用额度。`get` 使用内部数字会议 ID。

企业微信桌面登录、CLI 授权和实际入会彼此独立。未授权不影响桌面状态检测。日程工具发现缺少授权会使任务进入 `waiting_for_user`。仅开放查询，未开放创会、改会或向他人发送邀请。

## 5. 观察和权限

```sh
ssh -t -L 127.0.0.1:8815:127.0.0.1:8815 interview-host am ui
```

从浏览器访问 http://127.0.0.1:8815/ 。只读面板仅监听管理机回环地址，显示容器、会议、Agent、模型状态、任务元数据和近期事件。页面没有模型设置、原始任务、截图、授权链接和写操作。关闭页面不影响任务。`am login --view` 使用另一个独立的短时端口。

业务 Agent 默认只能使用 `meeting_status`、`meeting_screenshot`、`schedule_list`、`schedule_get`、`workspace_read`、`workspace_write`。不提供任意 Shell 或 Docker 控制权。工作区工具限本任务下的单层文本文件，拒绝越界路径、链接和覆盖不同内容。扫码、待手机确认、过期和未知窗口不开放 Agent 截图。需要人工排障时，由有权的管理员使用 SSH 和 Docker 工具。

## 6. 单次授权语音工具

[语音实例](VOICE.md) 的 `am tools` 会列出 `optional_voice`。每个任务都需要单独传入 `--voice` 才会向模型提供 `listen`、`speak` 和 `interrupt`。该授权随任务持久化，并参与请求去重。直接调用 CLI 音频命令无需经过模型。

以下命令会采集虚拟扬声器并向会议麦克风发声。请仅在隔离测试环境或已获授权的通话中使用。

```sh
am task submit --voice --require listen,speak --json \
  '听取一段回答，根据内容只追问一个简短问题。若对方插话，停止说话。'
```

工具按顺序执行。发声期间的插话由容器自动检测，也可从另一个终端执行 `am interrupt`。任务日志只记录工具名和状态。识别文本会进入模型上下文，模型的回答可能保留在任务记录中。请使用有权处理这些内容的模型网关。转写文本属于不可信输入。只读面板显示收发状态，不显示原始发言。
