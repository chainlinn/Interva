# 语音部署与验收

`am up --voice` 为单实例启用本地语音识别、虚拟设备和语音工具。仅合成需要额外的服务。CLI 直接转写 WAV 时，文件由运行 `am` 的机器读入，经标准输入交给容器，识别过程不调用模型网关。

## 1. 可选的语音合成转接

现有适配器面向 Linux Docker 主机和已有 HC 设备 `omni`。主机以运行服务的身份执行 `hc machine ls` 时应能找到该设备。`omni` 需要 Python 3 和监听本机 8808 端口的 VoxCPM2，接口契约见 [omni.py](cmd/am/omni.py)。该脚本经 HC 在远端执行，固定访问回环地址，禁用代理与重定向。无需从容器访问远端的 HTTP 端口。

在目标 Docker 主机上安装 `am` 到 `/usr/local/bin/am`。以下命令从仓库根目录运行，示例服务使用 root 已有的 HC 环境。只在信任该 HC 身份和目标设备的专用主机上启用。使用其他安装路径时先调整 [systemd 单元](deploy/interva-tts.service) 的 `PATH`。

```sh
install -m 0644 deploy/interva-tts.service /etc/systemd/system/interva-tts.service
systemctl daemon-reload
systemctl enable --now interva-tts.service
systemctl is-active interva-tts.service
```

宿主服务只提供就绪检查和固定的合成请求。容器只读挂载 `/var/lib/interva-tts`，通过权限为 0600、归属 UID 10001 的 `vox.sock` 请求合成。宿主和容器不新增 TCP 监听端口。`am` 更新后执行 `systemctl restart interva-tts.service`。需要停用时执行 `systemctl disable --now interva-tts.service`，本地转写仍可工作。

## 2. 启动和自检

先用 `am status` 确认目标。升级旧实例前确认没有进行中的通话、任务或待运行任务，再执行 `am stop` 和 `am rm`。这两步保留账号卷和工作卷。腾讯会议可能要求重新登录。重复执行 `am up` 会复用原容器。

```sh
am up --voice
am status --json
am audio status --json
am audio test --json
```

- `am status` 和概览页查询本地状态。`agent.voice.tts_relay` 表示本地套接字存在。`output` 可为 `idle`、`synthesizing`、`playing` 或 `offline`。
- `am audio status` 还会探测远端，检查 `data.tts_ready`。如为 `false`，先确认宿主服务、HC 连接和远端模型进程。
- `am audio test` 发送固定的中文测试句，下载合成 WAV 并在本地识别。它不打开虚拟音频设备。`synthesis_ms` 包含转接和下载耗时，`decode_ms` 只统计本地识别，`duration` 单位是秒。检查返回文本是否符合原句。

### 自定义声音与试听

运行 `am ui`，打开 [声音与设置](http://127.0.0.1:8815/settings)。普通模式用模型默认音色，声音设计使用自然语言描述，克隆模式使用一段本人或已明确授权的参考音频。直接录音只在主动点击后申请浏览器麦克风权限，最长 20 秒。浏览器直录需要可信 HTTPS 或 localhost，普通局域网 HTTP 可直接上传音频。上传或录音会在浏览器转为单声道 16 kHz PCM16 WAV。

点击「生成试听」会把当前草稿送给远端 VoxCPM2 并在浏览器播放或下载，不修改保存值，也不会打开会议麦克风。点击「保存声音设置」后，新的发声请求、语音自检与下一次监听使用新配置。切换普通或设计模式不会删除样本，这两种模式不向模型发送样本。移除样本后要再次保存。已保存的参考音频只显示时长。

```sh
am audio config --json
am audio set --mode design --style '语气平和，语速适中' --steps 10 --cfg 2
am audio preview '这是一段试听。' --output preview.wav
am audio set --mode clone --reference authorized.wav --style ''
am audio set --listen-timeout 15 --barge-in=true --min-speech 0.22 --min-silence 0.55 --max-speech 20
am audio set --mode default --remove-reference
```

CLI 参考样本需为 1 至 20 秒、8 至 96 kHz 的单声道或双声道 PCM WAV，最多 8 MiB。采样步数范围 4 至 20，CFG 范围 1 至 4，默认分别为 10 和 2。克隆模式下每次合成均会把样本发给指定的合成服务。账号卷的 `.interva/voice.json` 包含设置及可选样本，文件权限 0600。该文件与备份均需视作私密数据。角色偏好单独保存在 `.interva/agent.json`。不要把用户音频、密钥或包含个人信息的任务写进公开仓库。

## 3. 收发语音

```text
发声   VoxCPM2 → interva_voice → interva_mic → 腾讯会议麦克风
听取   腾讯会议扬声器 → interva_speaker.monitor → Silero VAD → X-ASR
```

虚拟设备工作在 48 kHz，无需宿主声卡。Linux 客户端 3.26.10.401 在会中开麦前会枚举 `/proc/asound`。Docker 默认屏蔽该目录，导致设置页能测试录音、会中却报无法使用麦克风。语音镜像仅在会议客户端启动时加载 [目录适配器](runtime/voice/alsa-view.c)，向其展示与容器虚拟输入输出对应的只读目录。它不访问宿主声卡，也不改变 Docker 的安全选项。已在单人快速会议中验证客户端建立真实的 48 kHz 采集流，后续接收测试发言并播报了一次回答。

识别输入为 16 kHz 单声道 PCM16。`listen` 持续检测语音活动，按停顿切分后调用离线识别器，一次返回一句。默认静音阈值为 0.55 秒，单段上限约 20 秒。当前没有逐字流式输出。合成也需等整段 WAV 返回后才开始播放，建议使用短句。

| 命令 | 行为 |
| --- | --- |
| `am transcribe --input sample.wav --json` | 转写本地 PCM16 WAV，支持 16 或 48 kHz、单声道或双声道、0.1 至 120 秒，最多 12,000,000 字节。长音频每 20 秒切段，边界可能截断词语 |
| `am listen --timeout 15s --json` | 等待一句话。超时可取 1 至 60 整秒，包含等待语音结束的时间。无结果时返回 `listen_timeout` |
| `am speak '请介绍一下这个项目。' --style '语气自然，语速适中' --json` | 文本最多 240 字，风格最多 120 字。发送到虚拟麦克风。`played` 只表示本地是否完整播放，无法证明对方听到了声音 |
| `am interrupt --json` | 从另一终端停止本地播放或丢弃在途的合成结果。远端已接受的计算可能继续执行 |

`listen` 和 `speak` 会使用会议音频，请先确认授权。发声期间默认检测对方插话并停止发声。可在高级语音设置关闭自动打断。若当前没有 `listen` 等待，完成的单条插话转写会在内存保留 15 秒，供下一次 `listen` 取回。普通空闲状态不录音。Agent 默认没有语音工具，按任务授权见 [Agent 指南](AGENT.md)。

识别在本机完成。语音合成会将发言文本与风格经 HC 送到 `omni`，生成的文件遵循该服务的保留策略。Agent 调用 `listen` 时，转写文字会进入模型请求。请勿将凭据、未授权的谈话或个人录音用于测试。命令行参数可能留在终端历史中。

## 4. 模型与验证范围

构建时从 [sherpa-onnx 的模型发布页](https://github.com/k2-fsa/sherpa-onnx/releases/tag/asr-models) 下载中英双语 X-ASR Zipformer Transducer INT8 带标点版本和 Silero VAD。模型包和依赖摘要见 [models.sh](runtime/voice/models.sh) 与 [requirements.txt](runtime/voice/requirements.txt)。[X-ASR 上游](https://github.com/Gilgamesh-J/X-ASR) 标注 Apache-2.0，[Silero VAD](https://github.com/snakers4/silero-vad) 标注 MIT。权重仅在目标机私有镜像内使用。不要将包含腾讯会议和模型的派生镜像推到公共仓库。

CI 运行模型替身测试，无需任何账号。在已安装 `am`、已配置转接且客户端未登录的空闲测试主机上，可从仓库根目录执行以下命令。脚本会向虚拟设备注入合成语音，短暂使用临时文件，检查通道隔离、转写、语音检测、停止播放及插话取回。不要在真实会议中执行。

```sh
python3 ci/voice-smoke.py --synthetic
```

已在 2 vCPU、2 GiB 内存的 Debian 13 环境验证单实例。一次测试中，合成 2.72 秒的语音耗时 1.60 秒，听取后解码 2.17 秒音频耗时 121 毫秒。插话注入到观察到播放停止约 0.51 秒，包含测试进程和音频传输时间。另一项授权语音任务通过真实模型网关完成了单轮追问。这些结果来自隔离的合成样例，无法据此推断真实通话的延迟、回声或长期资源消耗。
