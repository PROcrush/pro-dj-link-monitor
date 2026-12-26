# PRO DJ LINK Monitor — 非官方项目

[English](README.md) | [简体中文](README.zh-CN.md)

[![CI](https://github.com/PROcrush/pro-dj-link-monitor/actions/workflows/ci.yml/badge.svg)](https://github.com/PROcrush/pro-dj-link-monitor/actions/workflows/ci.yml)

一款面向 macOS 和 Windows 的开源 PRO DJ LINK 监听器，用于监看 DJ
播放状态、波形，并为时间码导向的 VJ 工作流提供桥接。

> 这是一个独立、非官方的互操作项目，与 AlphaTheta Corporation、Pioneer
> Corporation/Pioneer DJ、TC Supply 或 Resolume B.V. 无隶属、认可、赞助、
> 授权或认证关系。

## 2.0.0-rc.1 · 预发布版

**首次连接设备请使用默认的「被动监听」。** 打开应用后需要手动点「开始监听」。
被动监听只接收已有的 PRO DJ LINK 数据，不声明虚拟播放器，也不访问碟机曲库。

针对用户反馈的碟机卡死现象，本版调整了设备发现与曲库读取方式。故障原因尚未确认，
仍需在受影响的机型和固件上验证。请先在非演出环境用实际设备测试完整监看。

### [下载 2.0 RC1](https://github.com/PROcrush/pro-dj-link-monitor/releases/tag/v2.0.0-rc.1)

| 平台 | 安装包 |
| --- | --- |
| macOS · Apple Silicon（arm64） | [DMG](https://github.com/PROcrush/pro-dj-link-monitor/releases/download/v2.0.0-rc.1/PRO-DJ-LINK-Monitor-2.0.0-rc.1-mac-arm64.dmg) · [ZIP](https://github.com/PROcrush/pro-dj-link-monitor/releases/download/v2.0.0-rc.1/PRO-DJ-LINK-Monitor-2.0.0-rc.1-mac-arm64.zip) |
| Windows · x64 | [安装版](https://github.com/PROcrush/pro-dj-link-monitor/releases/download/v2.0.0-rc.1/PRO-DJ-LINK-Monitor-2.0.0-rc.1-win-x64-setup.exe) · [便携版](https://github.com/PROcrush/pro-dj-link-monitor/releases/download/v2.0.0-rc.1/PRO-DJ-LINK-Monitor-2.0.0-rc.1-win-x64-portable.exe) |

打开前请核对 [SHA-256 校验值](https://github.com/PROcrush/pro-dj-link-monitor/releases/download/v2.0.0-rc.1/SHA256SUMS.txt)。Mac 应用采用本地临时签名，未经 Developer ID 签名或公证。
Windows 安装包未签名。Gatekeeper 或 SmartScreen 可能显示警告。

测试前请在「关于」中核对版本。旧版 v1.4.4 不包含本次保护措施。

## 连接设备与快速开始

1. 将电脑、播放器和混音台接入同一个可信的有线局域网交换机。从源码启动时，在项目目录
   依次执行 `npm ci` 和 `npm start`。macOS 需允许本地网络访问，Windows 防火墙授权
   仅限可信专用网络。
2. 新接入网卡后，可在停止状态点击**刷新网卡**。选中连接 DJ 设备的有线 IPv4 网卡，
   保持**被动监听**，点**开始监听**。
3. 在**设备诊断**中查看设备编号、距上次广播的时间和每秒收包数。设备在线时，
   若碟机没有向电脑发送曲目或时间信息，界面中的对应数据仍会缺失。
4. 在**实时监看**中按 **1–4** 聚焦对应 Deck，按 **Esc** 返回四台视图。
   四个 Deck 面板按数据可用性显示 BPM、播放状态、MASTER、ON AIR、时间、
   艺人、调性、波形、Beat Grid 和 Cue。
5. 如需曲名和波形，在非演出环境先停止监听，选择具体的有线网卡和**完整监看**，
   再点**开始监听**。等待虚拟播放器就绪后，可用**刷新曲库**重新读取曲目信息。
   选择全部网卡时只能被动监听。
6. 在**输出设置**中配置 Web Console、OSC、Resolume Arena 和 LTC 路由。
   WebSocket 和 Web Console 默认仅供本机访问。仅在可信设备需要查看时开放局域网访问。

**若碟机变慢或失去响应**，点击**切回被动**，停止虚拟播放器广播并取消曲库读取。
如需同时关闭监听和输出，点**停止监听**。记录异常发生在打开应用、点击开始还是切歌后，
避免反复刷新，也不要在演出中尝试复现。

## 两种模式的网络行为

| 模式 | PRO DJ LINK 通信 | 可获得的数据 |
| --- | --- | --- |
| 被动监听 | 只接收现有数据，不启用 Virtual CDJ，不发起 DBServer 请求 | 设备广播、节拍和可见的状态或位置。曲名、Cue、波形和精确时间可能缺失 |
| 完整监看 | 在所选子网声明虚拟播放器，通过 TCP 访问符合条件的曲库来源 | 兼容设备可提供曲名、波形、Beat Grid 和 Cue |

两种模式都不会向 CDJ 发送加载曲目、播放、暂停、Master 或 Sync 控制命令。
被动监听的限制只针对 PRO DJ LINK，Web、WebSocket、OSC、Arena 和 LTC 输出独立配置。
时间来源缺失或过期时，界面保留不可用状态，不会用 `00:00:00:00` 代替。

### RC4 共享 U 盘保护

上方下载链接仍指向 RC1。以下行为适用于 2.0.0-rc.4。若发生现场卡顿，先停止监听并导出诊断。
若电脑仅用于监看，可将它与 DJ 网络隔离，保留碟机和混音台之间的连接。排查请在非演出环境进行。

- 有碟机通过 LINK 使用另一台碟机的 USB 或 SD 卡时，如果借用方或供盘机正在播放、
  加载、循环或处于 On Air，监看器会取消并暂停对该来源的所有曲库读取。桌面和网页
  刷新、波形样式切换和自动重试均受限制。其他独立来源仍可正常读取。
- 加载时只要能识别供盘机，就会先保护该来源。单条空盘状态不能证明借盘机已退出。
  即使上一条状态为 Cue，播放位置变化或乱序的播放报告也会阻止读取。连接曲库前及每次
  发送命令前都重新检查许可，避免状态中断后继续请求波形或 Cue。
- 保护期间保留已读到的当前曲目信息。刚换的新曲可能暂时没有曲名、波形、Beat Grid 或
  Cue。出现“共享介质保护中”时无需反复刷新。参与设备持续报告空闲至少 3 秒后才可恢复。
  供盘机和借用机都必须有近期播放状态，设备公告或位置包不能替代。共享来源的新请求先等待至少 1.2 秒，两次读取至少间隔 2 秒。
- 收到同一槽位的介质名称、创建日期或总容量变化时，丢弃旧盘数据，等待新的曲目状态。
  若设备没有发送介质信息，或两块盘上报的这些字段相同，无法仅凭这些字段区分它们。
- 完整监看仍有虚拟播放器握手与保活流量。需要避免主动访问碟机时，请选被动监听。
  若设备上报紧急模式，监看器会停止虚拟播放器和所有曲库读取，自动退回被动监听。
  “设备诊断”会记录保护切换。以上为软件防护措施，尚未在实机上确认卡顿原因和处理效果。

### 同一网络有多台电脑时

- 只让一台电脑开启完整监看。识别到其他电脑的同名监看器正在发送保活，或握手时收到
  混音台的编号分配指令，会退回被动监听。可用该电脑的网页查看器查看其他屏幕。
- 监听端口已被其他程序使用时，启动会中止并释放本次绑定的端口。请勿为了运行监看器
  在演出中关闭其他 DJ 软件。也不要在 DJ 网络上反复重启监看器。
- 若出现卡顿，请先停止监听，导出“设备诊断”，再重启程序。安装包与源码可能版本不同，
  请在导出的文件中确认 `appVersion`。

### 完整监看的其他保护措施

- 发现播放器后先观察编号 3 秒，再申请空闲编号。启动时分步发送，每步只向所选子网
  广播一次。虚拟播放器就绪后才读取曲库。
- 若编号冲突、无空闲编号、实体播放器超限、全部播放器失联或发送广播失败，自动退回
  被动监听。设备数据过期时暂停相关读取。
- 多个 Deck 共用同一来源的同一曲目时合并读取。同一来源的不同曲目逐个查询，
  非共享来源两次读取至少间隔 500 毫秒。曲名、首个可用波形、Beat Grid 和 Cue 共用一次
  DBServer 会话。自动模式优先取详细波形，切换样式时优先复用缓存，按需补读。
- 同一来源连续失败或同一首曲目反复失败时，先后等待 10 秒、20 秒再重试。第三次失败后暂停相应来源或曲目，
  请先检查设备，至少等待 30 秒后再手动刷新。停止监听、切歌或退回被动模式时，
  取消不再需要的读取。

## 运行要求与机型兼容性

- 使用 macOS 或 Windows 及有线 IPv4 网卡。源码开发需要 Node.js 22.12 或以上版本。
  暂不支持 Linux。
- 完整监看时，只要网络中有需要 1–4 号的播放器（包括较早的 CDJ 机型），最多允许
  **3 台实体播放器**，还需为虚拟播放器留出编号。识别到的播放器均为 CDJ-3000、
  CDJ-3000X 或 XDJ-AZ 时，上限为 **5 台**。桌面面板显示 1–4 号 Deck。
- **CDJ-3000X 和 CDJ-1500X 尚未实机验证，兼容性未知。** 数量限制只反映程序的
  处理规则。请用实际的机型、固件、编号、USB 共享方式、混音台和交换机组合验证。
- Resolume Arena、BlackHole 和 VB-CABLE 由各自厂商单独提供和授权。
  连续 LTC 音频可通过 Windows WASAPI 辅助程序输出到 VB-CABLE 等端点，
  macOS 可使用已安装的虚拟声卡。协议模块保留实验性 TCNet 捕获功能。

## 从源码开发

```sh
npm ci
npm test
npm start
```

自动测试覆盖协议和读取队列。正式演出前，请在目标设备上确认播放稳定性、音频路由及 LTC 锁定。

## 网络接口

| 接口 | 默认状态 | 绑定/目标 | 说明 |
| --- | --- | --- | --- |
| PRO DJ LINK UDP | 运行时接收 | 绑定全部 IPv4 地址，指定网卡后按子网过滤 | 端口 50000、50001、50002。仅完整监看向 50000 端口广播 |
| DBServer TCP | 仅完整监看 | 使用所选网卡的源 IP | 先查询 12523 端口，再连接设备返回的服务端口 |
| TCNet UDP 捕获 | 桌面配置默认关闭 | 本地网卡 | 实验端口 60000、60001、60002、65023、65024 |
| WebSocket | 开启 | `127.0.0.1:7071` | 本机 JSON 状态输出 |
| Web Console | 开启 | `127.0.0.1:7072` | 只有明确开启可信 LAN 后才绑定局域网 |
| OSC | 关闭 | `127.0.0.1:9000` | 用户可修改目标地址 |
| Arena Web API | 关闭 | `127.0.0.1:8080` | BPM/Downbeat 回退，默认不持续拖动 Clip |
| Audio LTC | 关闭 | 所选音频端点 | 必须显式配置虚拟/物理路由 |

可信 LAN Web Console 不提供账号认证或 TLS。禁止把 7071/7072 端口映射到公网，也不要在
不可信 Wi-Fi/VLAN 中使用。详见 [SECURITY.md](SECURITY.md)。

## 时间与输出

Deck 时间只计算一次，并由桌面 UI、LAN Viewer、OSC、Arena 和 LTC 共享。系统优先使用
最近收到的有效绝对位置包，必要时回退到 Beat Grid。Deck 暂停时保持最后一个有效时间位置。

桌面端和网页端用本机时钟补间计时、播放头和进度，前台以 60 FPS 为目标。
跟随视图显示约 20 秒波形。桌面使用已缓存的最多 6000 个波形点，局域网仍最多传送
2200 个点。视图切换和逐帧绘制不会请求碟机，也不改变 OSC、LTC 或 WebSocket 的输出频率。
暂停或时钟过期后停止外推，切回前台时按最新有效状态重新绘制。

自动 LTC 与 Arena 时间码在相同优先级下保留当前播放源。另一台有有效时间的碟机需要持续
至少 150 毫秒保持更高优先级才会接管。当前源失效后，其他有效播放源可以立即接管。
单独的拍点包不再延长旧拍号的有效期。5、6 号机断流也会通知输出端，桌面仍显示四个 Deck。
只修改网页或 WebSocket 设置时，其他输出继续运行。慢客户端会跳过中间状态。

24、25、30 fps LTC 在 48 kHz 下按帧编码。macOS 仍采用分段文件，变速会调整帧号，
跳转和循环可触发重新定位。分段切换和实际声卡延迟仍须用目标声卡和 Arena 验证。

### 常用 OSC 字段

- `/vj/deck/{deck}/timingValid`
- `/vj/deck/{deck}/timecode`
- `/vj/deck/{deck}/timecode/frame`
- `/vj/arena/sourceDeck`
- `/vj/arena/timingValid`
- `/vj/arena/timecode`
- `/vj/arena/elapsed`
- `/vj/arena/progress`

`LTC delay compensation` 只影响生成的 LTC 音频，不会移动统一 Deck、OSC 或 TCNet 时间。

## 构建应用

### macOS Apple Silicon

```sh
npm run package:mac
```

### macOS Intel

```sh
npm run package:mac:x64
```

公开分发 macOS 应用需要 Developer ID 签名和公证。macOS LTC 辅助程序通过
`/usr/bin/swift` 编译，因此该开发路径需要 Xcode Command Line Tools。

### Windows x64

请在原生 Windows 10/11 环境安装 Visual Studio 2022 Build Tools
（Desktop development with C++）和 CMake。

```bat
npm run package:win
```

预打包步骤会构建匹配架构的 WASAPI 辅助程序。Windows ARM64 脚本仍属实验性，需在真实
ARM64 硬件验证。详见
[`src/windows-audio-helper/README.md`](src/windows-audio-helper/README.md)。

NSIS 安装版/便携版外层 Stub 可能显示为 32 位，但其中的 Electron 应用和辅助程序均为 x86-64。

## 仓库结构

```text
src/main.cjs                    Electron 主进程
src/renderer/                   桌面 UI
src/prolink/                    协议、时间与输出模块
src/windows-audio-helper/       原生 WASAPI LTC 辅助程序源码
tests/                          主回归测试
labs/timecode-consistency/      隔离的时间/捕获实验
labs/ltc-audio-timecode/        LTC 渲染与路由实验
docs/                           可公开的架构/研究文档
```

生成的安装包、原生二进制、WAV 和真实数据包捕获不会提交到 Git。运行 macOS 驱动实验时，
请从 BlackHole 官方仓库单独克隆源码。

## 捕获与诊断隐私

可在**设备诊断**中点击**导出诊断**，保存脱敏 JSON。报告包含应用版本、导出时间、当前监看模式、
设备编号与机型、距上次广播的时间、收包和读取次数、排队情况、最近一次读取耗时及事件。
停止监听后，`mode` 和保护来源保留停止时的状态。`traffic.startedMode` 是启动模式，
`sharedMedia` 列出供盘机、借盘机和待确认退出的编号，`cancelledReads` 记录取消的读取次数。
`traffic` 还记录虚拟播放器握手和保活发送数、曲库业务请求总数、
最近 64 条业务请求的时间、来源编号、类型以及受保护的来源编号。一次曲库读取任务可产生
多条业务请求，统计不含端口发现、连接握手或关闭消息。这些明细仅供手动导出。
报告不包含 IP、MAC、曲名、本地路径或原始异常。

直接以被动监听开始时，曲库读取次数应保持为零。从完整监看切回被动监听时，会取消
待处理的读取并保留此前的统计。取消的请求只计入发起次数，暂停或等待重试的曲目仍可能
在队列内。重新开始监看会重置统计，请先导出。

分享前请核对报告。反馈问题时请补充操作系统、播放器型号与固件、编号、USB 来源、
监看模式，并区分只有屏幕卡住还是声音也中断。原始 TCNet 或 PRO DJ LINK 抓包、
波形日志及完整状态导出可能包含网络或曲目信息，请勿直接附到公开 Issue。

## 参与贡献

提交改动前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)。项目坚持“不控制 CDJ”的安全边界，
协议、时间和输出生命周期改动必须补充测试。

## 致谢

协议互操作研究基于 Deep Symmetry 社区及相关开源项目的公开工作。来源、许可证和署名详见
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 创作者

由 [PROcrush](https://github.com/PROcrush) 创建并维护，欢迎开源社区参与贡献。

## 许可证

项目原创代码采用 MIT License。单独标识的 `src/prolink/virtualCdj.cjs` 因启动模板和逻辑
改编自 Deep Symmetry 的 beat-link 项目，采用 EPL-2.0。详见 [LICENSE](LICENSE)、
[LICENSES/EPL-2.0.txt](LICENSES/EPL-2.0.txt) 和
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

所有产品名称和商标均属于其各自权利人。
