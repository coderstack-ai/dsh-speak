# dsh-speak · 音频输出

让 agent 在这台电脑上出声，并指定用哪块声卡：音频文件、在线流、合成提示音，以及实时推送的 PCM —— 既可以用工具推，也可以让任何本地程序通过 WebSocket 直接推。

- **agent 工具**：`audio_devices`、`audio_select_device`、`audio_test`、`audio_play`、`audio_stream`、`audio_stop`、`audio_status`、`audio_ws`。
- **设置界面**：设置 → **音频输出** — 选择输出声卡、调音量、点「测试声卡」听一段 440→880 Hz 扫频音；还有一个 **WebSocket 服务** 卡片，可以填端口、启动 / 停止 / 断开生产者。
- **WebSocket 入口**：独立监听默认 `ws://127.0.0.1:8765/`（端口和启停都在设置里），另有跟随 DSH 端口的固定入口 `ws://127.0.0.1:<DSH 端口>/dsh-speak-api/ws`。二进制帧就是 s16le PCM，连上即播。

## 它是怎么工作的

声卡的选择只存在于浏览器页面里（`HTMLMediaElement.setSinkId` / `AudioContext.setSinkId`），Host 进程本身发不出声音。所以这个插件分成两半：

| 半边 | 文件 | 职责 |
|---|---|---|
| Host | `lib/index.mjs`、`lib/bridge.mjs`、`lib/api.mjs`、`lib/tools.mjs`、`lib/ws.mjs`、`lib/ws-stream.mjs`、`lib/ws-server.mjs` | 注册 8 个工具；在回环地址上开一个 `/dsh-speak-api` 前缀路由（命令队列 + 带 `Range` 的文件流 + WebSocket 服务的启停接口）；用 `ws.mjs` 手写 RFC 6455，既挂在 DSH 端口上，也由一个可配端口的独立监听（`ws-server.mjs`）承接 |
| Client | `lib/client.js` | 页面里的音频引擎：长轮询取命令、执行播放、回报状态；同时渲染「设置 → 音频输出」页面（声卡、音量、测试、WebSocket 服务控制） |

工具调用会等到页面确认「已经开始播」才返回，因此 agent 能立刻知道有没有出声；「实时」PCM 走 Web Audio 的 `AudioBufferSourceNode` 无缝排期，WebSocket 来的数据也走同一条队列。

## 用法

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

## WebSocket 实时 PCM

有两个入口，同一个服务端、同一条播放链：

| 入口 | 地址 | 启停 |
|---|---|---|
| 独立监听 | `ws://127.0.0.1:8765/`（端口可在设置里改，也可由 `audio_ws start` 指定） | 设置页「启动 / 停止」按钮，或 `audio_ws` |
| 同端口固定入口 | `ws://127.0.0.1:<DSH 端口>/dsh-speak-api/ws` | 跟随插件，始终可用 |

设置 → 音频输出 → **WebSocket 服务**：填端口（`0` = 让系统分配），点「启动」/「按此端口重启」/「停止」/「断开生产者」；端口会被记住（存在 `<DSH_HOME>/dsh-speak/ws.json`）。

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

## 配置

`cordis.patch.yml` 里该行的 `config` 全部可选：

| 字段 | 默认值 | 说明 |
|---|---|---|
| `apiPath` | `/dsh-speak-api` | 页面与 Host 之间的回环 HTTP 前缀 |
| `legacyApiPaths` | `["/dsh-speek-api"]` | 旧前缀别名，仍未刷新的页面 / 生产者也能连；`false` 关掉 |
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

## 改名历史

这个项目叫过 `dsh-audio`，然后 `dsh-speek`（名字拼错了），现在是 `dsh-speak`。包名、插件 id、回环前缀（`/dsh-speak-api`）、状态目录（`<DSH_HOME>/dsh-speak`）、日志前缀都是当前名字；**工具名仍然是 `audio_*`**，设置里的入口仍然是「音频输出」，行为没有变化。

旧设置不会丢：

- **独立监听的端口**：新目录里没有 `ws.json` 时，依次读 `<DSH_HOME>/dsh-speek/ws.json`、`<DSH_HOME>/dsh-audio/ws.json`；下一次启动就把端口写进新目录。
- **页面选的声卡和音量**：读不到新键（`dsh-speak.sink` / `dsh-speak.volume`）时依次回落到 `dsh-speek.*`、`dsh-audio.*`，随后写回新键。
- **旧前缀还能用**：`/dsh-speek-api` 和 `/dsh-speek-api/ws` 作为别名注册，还没刷新的页面或旧的 WebSocket 生产者不会断；不想要别名就设 `legacyApiPaths: false`。
- **装过的旧链接**：profile 里 `node_modules/dsh-audio`、`node_modules/dsh-speek`（都指向旧目录）已换成 `node_modules/dsh-speak` → `D:/Projects/dsh-speak`；换机器或重装时用 `link:D:/Projects/dsh-speak`。
- 改了模块 id，所以**刷新一次网页端**才会用上新的一半。

## 限制

- **必须有打开的网页端页面**：播放发生在页面里，页面关掉就没有声音；工具会明确回报「未连接」，WebSocket 生产者会收到 `error` 并被关闭。
- **启用 / 重装后刷新一次页面**：浏览器端的模块由页面按需加载，在线切换插件后刷新页面（或打开一次 设置 → 音频输出）即可恢复连接；正常启动 DSH 时无需操作。
- **需要先点过页面**：Chromium 的自动播放策略要求一次用户交互，否则 `play()` 会被拒绝——点一下页面或按一次「测试声卡」即可解锁。
- **声卡名称取决于浏览器授权**：只看到「输出设备 N」时，点一次「刷新设备」；浏览器不给名字时，下拉框里仍可用设备序号区分。
- **独立监听要一个空闲端口**：端口被占用时启动会失败，设置页会把系统给的错误直接显示出来；换一个端口再按一次即可。它只处理 WebSocket 升级，普通 HTTP 请求回 426。
- **回环路由不走 DSH 的会话鉴权**：与 `dsh-android-adb` 相同，路由只在 `127.0.0.1` 上接受请求，并自行做回环校验。WebSocket 同理——只监听回环地址，不做鉴权，本机任何进程都能连。
- **只播放浏览器能解码的格式**：mp3、m4a/aac、flac、ogg/opus、wav、webm，以及 mp4 音轨；其他格式需要先转码。WebSocket 的 PCM 只按 s16le 解释，采样率/声道由 `start` 帧决定。
