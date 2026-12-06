# dsh-speak · 音频输出 + 文本转语音

让 agent 在这台电脑上出声，并指定用哪块声卡；同时把 Breeze TTS 2 接进来，让 agent 不只是放文件，还能直接说话。

设置 → **音频输出** 分两个标签：

| 标签 | 内容 |
|---|---|
| **声卡配置** | 声卡选择、音量、测试扫频音、WebSocket 服务（音频文件 / 在线流 / 实时 PCM 都走这里） |
| **服务** | 文本转语音：下拉选择服务（默认 **Breeze TTS 2**），下面是合成试听、连接设置、音频播放中继、音色工坊、音色库 |

- **音频工具**：`audio_devices`、`audio_select_device`、`audio_test`、`audio_play`、`audio_stream`、`audio_stop`、`audio_status`、`audio_ws`。
- **语音工具**（从 `dsh-breeze` 并入，名字没变）：`breeze_speak`、`breeze_voices`、`breeze_voice_save`、`breeze_voice_delete`、`breeze_convert`、`breeze_status`、`breeze_config`。
- **WebSocket 入口**：独立监听默认 `ws://127.0.0.1:8765/`（端口和启停都在设置里），另有跟随 DSH 端口的固定入口 `ws://127.0.0.1:<DSH 端口>/dsh-speak-api/ws`。二进制帧就是 s16le PCM，连上即播。

## 它是怎么工作的

声卡的选择只存在于浏览器页面里（`HTMLMediaElement.setSinkId` / `AudioContext.setSinkId`），Host 进程本身发不出声音。所以这个插件分成两半：

| 半边 | 文件 | 职责 |
|---|---|---|
| Host · 音频 | `lib/index.mjs`、`lib/bridge.mjs`、`lib/api.mjs`、`lib/tools.mjs`、`lib/ws.mjs`、`lib/ws-stream.mjs`、`lib/ws-server.mjs` | 注册 8 个音频工具；在回环地址上开一个 `/dsh-speak-api` 前缀路由（命令队列 + 带 `Range` 的文件流 + WebSocket 服务的启停接口）；用 `ws.mjs` 手写 RFC 6455，既挂在 DSH 端口上，也由一个可配端口的独立监听（`ws-server.mjs`）承接 |
| Host · 语音 | `lib/tts/`：`index.mjs`、`config.mjs`、`tools.mjs`、`routes.mjs`、`breeze-client.mjs`、`playback.mjs`、`server-manager.mjs`、`output.mjs`、`wav.mjs`、`ws.mjs` | 注册 7 个 `breeze_*` 工具；把 `/tts` 挂到同一个前缀下（`/dsh-speak-api/tts/...`）；读写 Breeze 配置；合成、音色库、克隆；音频播放中继（把 WAV 转成 PCM 推到播放地址） |
| Client | `lib/client.js` | 页面里的音频引擎（长轮询取命令、播放、回报状态）+ 设置分区的两个标签：声卡配置与「服务」（Breeze 面板、`breeze_speak` / `breeze_convert` 的语音卡片） |

工具调用会等到页面确认「已经开始播」才返回，因此 agent 能立刻知道有没有出声；「实时」PCM 走 Web Audio 的 `AudioBufferSourceNode` 无缝排期，WebSocket 来的数据也走同一条队列。

语音那一半不依赖浏览器：合成在 Host 里完成，音频落成文件；想让它立刻出声，就把文件交给播放中继（`playbackUrl`，默认 `ws://127.0.0.1:8765/`，也就是本插件自己的独立监听），或者用 `audio_play` 播这个文件。

## 用法

### 声卡配置（音频工具）

```
audio_devices                     # 看有哪些输出声卡，当前选了哪个
audio_select_device { device: "扬声器" }
audio_test                        # 用当前声卡放 1.2 秒扫频音
audio_play { kind: "file", path: "D:/music/demo.mp3" }
audio_play { kind: "url", url: "https://example.com/live.mp3" }
audio_play { kind: "tone", frequency: 880, seconds: 2, waveform: "square" }
audio_stop
audio_ws { action: "info" }       # WebSocket 地址、协议、当前生产者
```

工具推 PCM（s16le，base64）：

```
audio_stream { action: "start", sampleRate: 24000, channels: 1 }
audio_stream { action: "write", data: "<base64 PCM>" }   # 可多次
audio_stream { action: "end" }
```

### 服务（语音工具）

```
breeze_status                                              # 服务是否可达、当前音色与配置
breeze_speak { text: "晚风起来了，我们回去吧。", play: true }   # 合成并直接放出来
breeze_speak { text: "...", voice: "female_001" }          # 用已保存的音色
breeze_voices                                              # 列出已保存 / 缓存的音色
breeze_voice_save { name: "narrator", refAudioPath: "D:/ref.wav", refText: "参考音频里说的每一句" }
breeze_voice_delete { id: "narrator" }
breeze_convert { sourcePath: "D:/in.wav", voice: "female_001" }   # 换个音色重说
breeze_config { action: "set", fields: { baseUrl: "http://127.0.0.1:8080", voice: "female_001" } }
```

`breeze_speak` 的结果带 `path`，可以直接交给 `present`，也可以用 `audio_play` 播。

## 「服务」标签

- **服务**：下拉选择文本转语音服务，目前只有 **Breeze TTS 2**（默认选中）。选择写进配置文件（`provider` 字段），换服务后下面的面板与工具都跟着走。
- **服务可达**：显示地址、采样率、鉴权方式；不可达时给出服务端错误。配置文件路径也在这一张卡里。
- **连接设置**：`baseUrl`、`Bearer Token`、输出格式（wav / mp3 / pcm）、`cfgScale`、`seed`、全局表演描述；「保存」写回配置文件。
- **音频播放**：`playbackUrl`（默认 `ws://127.0.0.1:8765/`）、采样率、增益、响度拉平、合成后自动送播放；「发送测试音」走完整条链路，确认地址对不对。
- **音色工坊**：设计新音色（描述 + 试听 + 保存）或克隆参考音频（上传 WAV + 逐字转录 + 保存）。
- **音色库**：列出服务端音色，选一个就切换过去。
- **试听**：写一句话、可选本次表演描述，合成后先送播放服务，页面播放器只当兜底。

语音接口挂在同一个前缀下（面板与工具都用它）：

| 端点 | 作用 |
|---|---|
| `GET /dsh-speak-api/tts/providers` | 可用服务列表与当前选择 |
| `GET /dsh-speak-api/tts/status` | 服务可达性、默认参数、播放中继状态 |
| `GET|PUT /dsh-speak-api/tts/config` | 读写配置（token 只回 `***`） |
| `GET /dsh-speak-api/tts/voices` | 音色列表 |
| `POST /dsh-speak-api/tts/voices/save` | 保存音色（`audioPath` 或 `audioBase64`） |
| `DELETE /dsh-speak-api/tts/voices/:id` | 卸载音色 |
| `POST /dsh-speak-api/tts/speak` | 合成（`play: true` 同时送播放中继） |
| `GET /dsh-speak-api/tts/playback` · `POST /dsh-speak-api/tts/playback/test` | 中继状态 / 测试音 |
| `GET /dsh-speak-api/tts/audio/:name` | 生成的音频文件 |
| `WS /dsh-speak-api/tts/ws` | 实时 PCM 入口：二进制帧 = s16le PCM，正好是本插件自己的播放协议 |

## WebSocket 实时 PCM

有两个入口，同一个服务端、同一条播放链：

| 入口 | 地址 | 启停 |
|---|---|---|
| 独立监听 | `ws://127.0.0.1:8765/`（端口可在设置里改，也可由 `audio_ws start` 指定） | 设置页「启动 / 停止」按钮，或 `audio_ws` |
| 同端口固定入口 | `ws://127.0.0.1:<DSH 端口>/dsh-speak-api/ws` | 跟随插件，始终可用 |

设置 → 音频输出 → **声卡配置** → **WebSocket 服务**：填端口（`0` = 让系统分配），点「启动」/「按此端口重启」/「停止」/「断开生产者」；端口会被记住（存在 `<DSH_HOME>/dsh-speak/ws.json`）。

连上之后：

| 方向 | 帧 | 含义 |
|---|---|---|
| 生产者 → 插件 | 二进制 | 原始 PCM，**signed 16-bit little-endian**，追加到当前流 |
| 生产者 → 插件 | 文本 `{"type":"start","sampleRate":24000,"channels":1}` | 可选；不发就用默认值，第一帧二进制自动开流 |
| 生产者 → 插件 | 文本 `{"type":"end"}` | 收尾：等页面把缓冲播完再回 `ended` |
| 生产者 → 插件 | 文本 `{"type":"status"}` / `{"type":"ping"}` | 查计数器 / 心跳 |
| 插件 → 生产者 | `ready` `started` `ack` `ended` `error` `pong` | JSON 文本帧；`ack` 每 500 ms 一次，带 `bytes`/`chunks`/`queuedMs` |

最小的生产者（Node，无依赖）见 `.probe/ws-client.cjs`，核心就是握手 + 掩码帧：

```js
// 握手之后
send(0x1, JSON.stringify({ type: 'start', sampleRate: 24000, channels: 1 }))
for (const chunk of pcmChunks) send(0x2, chunk)   // 50 ms 一片最顺
send(0x1, JSON.stringify({ type: 'end' }))
```

要点：

- **背压**：插件用「已发送未播完」的毫秒数本地记账，超过 `wsHighWaterMs` 就 `socket.pause()`，降到 `wsLowWaterMs` 以下再恢复——生产者不会把内存撑爆。
- **半关闭**：生产者发完最后一帧后 `end()` 掉写端也没问题，插件会把剩下的缓冲播完、回 `ended`、再关连接。
- **多生产者**：默认最多 4 个；同一时刻只有一路在播（一块声卡一条播放链），`audio_ws stop` 可以全部踢掉。
- **语音中继**：`breeze_speak` / 工坊试听 / 测试音都是往 `playbackUrl` 推 PCM；它和外部生产者共用同一个播放服务，所以能直接听到。

## 配置

`cordis.patch.yml` 里该行的 `config` 全部可选：

| 字段 | 默认值 | 说明 |
|---|---|---|
| `apiPath` | `/dsh-speak-api` | 页面与 Host 之间的回环 HTTP 前缀 |
| `legacyApiPaths` | `["/dsh-speek-api"]` | 旧前缀别名，仍未刷新的页面 / 生产者也能连；`false` 关掉 |
| `tts` | true | 是否挂载「服务」标签的 Host 半（`breeze_*` 工具 + `/tts` 路由） |
| `maxFileBytes` | 536870912 | 单个音频文件上限（512 MiB） |
| `defaultVolume` | 0.8 | 页面首次使用的音量 |
| `pollWaitMs` | 20000 | 页面空闲时一条长轮询最多挂多久 |
| `resultTimeoutMs` | 15000 | 工具等页面回话的时限 |
| `wsPath` | `<apiPath>/ws` | 挂在 DSH 端口上的固定 WebSocket 路由 |
| `wsChunkMs` | 50 | 每个交给页面的 PCM 片长度 |
| `wsHighWaterMs` | 3000 | 超过这个缓冲就暂停生产者 |
| `wsLowWaterMs` | 1200 | 低于这个缓冲就恢复生产者 |
| `wsMaxClients` | 4 | 同时连接的 WebSocket 生产者上限 |
| `wsMaxFrameBytes` | 1048576 | 单个 WebSocket 帧上限 |
| `wsHost` | `127.0.0.1` | 独立监听的绑定地址 |
| `wsPort` | 8765 | 独立监听的初始端口；设置页选过之后以 `ws.json` 为准 |
| `wsAutoStart` | true | 插件加载时是否自动启动独立监听 |

Breeze 自己的设置在另一个文件里（面板或 `breeze_config` 都能改）：`<DSH_HOME>/dsh-speak/tts/config.json`，生成的音频在 `<DSH_HOME>/dsh-speak/tts/audio`。

## 迁移

### 从 `dsh-audio` / `dsh-speek` 改名

这个项目叫过 `dsh-audio`，然后 `dsh-speek`（名字拼错了），现在是 `dsh-speak`。包名、插件 id、回环前缀（`/dsh-speak-api`）、状态目录（`<DSH_HOME>/dsh-speak`）、日志前缀都是当前名字；**音频工具名仍然是 `audio_*`**，设置里的入口仍然是「音频输出」。

旧设置不会丢：

- **独立监听的端口**：新目录里没有 `ws.json` 时，依次读 `<DSH_HOME>/dsh-speek/ws.json`、`<DSH_HOME>/dsh-audio/ws.json`；下一次启动就把端口写进新目录。
- **页面选的声卡和音量**：读不到新键（`dsh-speak.sink` / `dsh-speak.volume`）时依次回落到 `dsh-speek.*`、`dsh-audio.*`，随后写回新键。
- **旧前缀还能用**：`/dsh-speek-api` 和 `/dsh-speek-api/ws` 作为别名注册，还没刷新的页面或旧的 WebSocket 生产者不会断；不想要别名就设 `legacyApiPaths: false`。

### 从 `dsh-breeze` 并入

语音半边原来是独立插件 `dsh-breeze`，现在整个搬进了本插件的「服务」标签。迁移要点：

- **配置**：新位置 `<DSH_HOME>/dsh-speak/tts/config.json`；新文件不存在时**读一次旧文件** `<DSH_HOME>/dsh-breeze/config.json`，下一次保存就写到新位置。环境变量 `DSH_SPEAK_TTS_HOME` / `DSH_SPEAK_TTS_CFG` 优先，旧的 `DSH_BREEZE_HOME` / `DSH_BREEZE_CFG` 仍然认。
- **音频**：默认输出目录跟着走，变成 `<DSH_HOME>/dsh-speak/tts/audio`；想留在原处就把 `outputDir` 指过去。
- **API**：`/dsh-breeze-api` 换成 `/dsh-speak-api/tts`；`/dsh-breeze-api/ws` 换成 `/dsh-speak-api/tts/ws`。
- **工具名不变**：仍叫 `breeze_*`，因为它们操作的是 Breeze 这个服务；已有的提示词不用改。
- **两个插件不要同时装**：`dsh-breeze` 与本插件的语音半会抢同名工具。迁移后卸掉 `dsh-breeze`（`plugin_manager remove_bundle dsh-breeze`），或者用 `tts: false` 关掉这里的语音半。
- **设置界面**：原来的「Breeze 语音」独立分区没了，内容都在「音频输出 → 服务」里。

## 限制

- **必须有一块可用声卡、需要先点过页面**：Chromium 的自动播放策略要求一次用户交互，否则 `play()` 会被拒绝——点一下页面或按一次「测试声卡」即可解锁。
- **播放在页面里**：`audio_*` 与「送播放服务」的中继都要有打开的网页端页面；页面关掉就没有声音，工具会明确回报「未连接」。
- **启用 / 重装后刷新一次页面**：浏览器端的模块由页面按需加载，在线切换插件后刷新页面（或打开一次 设置 → 音频输出）即可恢复连接；正常启动 DSH 时无需操作。
- **声卡名称取决于浏览器授权**：只看到「输出设备 N」时，点一次「刷新设备」；浏览器不给名字时，下拉框里仍可用设备序号区分。
- **独立监听要一个空闲端口**：端口被占用时启动会失败，设置页会把系统给的错误直接显示出来；换一个端口再按一次即可。它只处理 WebSocket 升级，普通 HTTP 请求回 426。
- **回环路由不走 DSH 的会话鉴权**：与 `dsh-android-adb` 相同，路由只在 `127.0.0.1` 上接受请求，并自行做回环校验。WebSocket 同理——只监听回环地址，不做鉴权，本机任何进程都能连。
- **只播放浏览器能解码的格式**：mp3、m4a/aac、flac、ogg/opus、wav、webm，以及 mp4 音轨；其他格式需要先转码。WebSocket 的 PCM 只按 s16le 解释，采样率/声道由 `start` 帧决定。
- **Breeze 服务要自己跑**：插件只负责调用 `baseUrl` 指向的 Breeze TTS 2 服务（可用 `autostart` + `serverCommand` 让它顺带拉起），模型与显存不在本插件范围内。
