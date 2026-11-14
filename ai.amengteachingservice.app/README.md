# AmengAI（ai.amengteachingservice.app）

AmengTeachingService 的 AI 助手，**2026-10-25 从 board（amengboard）拆出的独立程序**。

分工设想见工作空间根的 `PLAN-工作空间分工.md` 与 `PLAN-执行路线.md`。

## 窗口配置的理由（`src-tauri/tauri.conf.json` 不能用注释，写在这里）

`decorations: true` + `transparent: false` —— **用普通系统标题栏**。

这是拆分定案「**AI 是跨平台部分，不需要 win32**」的直接结果：

| 原来（board 内的 AI 窗口） | 现在（独立程序） |
| -- | -- |
| 无边框透明卡片 + 自绘顶栏 | 普通窗口 + 系统标题栏 |
| 需要 win32 标题栏守卫压住 GDI 渐变栏（拦 WM_NCPAINT + WM_NCACTIVATE 后补擦） | **不需要** —— 有真标题栏，NCCALCSIZE 正常让出 NC 区，没有 GDI 打架那一回事 |
| 前端手写顶栏拖动（触屏与鼠标两条分支 + 串行化位置发送器） | **不需要** —— 拖动 / 缩放 / 贴边是系统白送的 |

⇒ 本程序主体**零平台相关代码**，这是"跨平台部分"该有的样子。

仍保留的两项：

- `alwaysOnTop: true` —— AI 面板要在 board 的全屏批注层（ink）之上显示。
  它是独立进程，靠 TOPMOST 窗口层级压在 ink 之上（普通 topmost 排名高于 toolwindow）。
- `skipTaskbar: true` —— 它是浮动工具，不该占任务栏与 Alt+Tab。

## 语音为何仍是 Windows-only

`src/speech.rs` 整条链是 Windows 专有：采音走 WASAPI（`Win32_Media_Audio` + COM/IMMDevice），
模型是 `libvosk.dll`（`LoadLibraryExW` 动态加载）。没用 cpal —— 语音部分就是 Windows 专用，
为它多背一棵依赖树 + 重写采集层不划算。

做法是**能力隔离而非整体放弃跨平台**：

- AI 主体（对话 / 流式 / 工具调用 / 会话 / 配置）**零平台相关代码**，Linux 上原样编译运行；
- 语音用 `#[cfg(windows)]` 包住，非 Windows 上接口返回"不可用"，AI 面板照常可用（只是没有语音输入）。

依赖本身已是 `[target."cfg(windows)".dependencies]`，Linux 构建根本不会拉那棵树。

## 与 board 的跨进程协作（`src/ats_ipc.rs` + `src/ats-ipc.js`）

board（常驻）起 `std::net::TcpListener` 在 `127.0.0.1` + 随机端口，把 `{port, token}` 写进
`<ATS_HOME>/runtime/board.json`；本程序的前端读它、用 WebSocket 连上。

目前只有一类真实需求：**AI 请求 board 帮忙截图**（区域框选 UI 与 `capture_screen` 都在
board 的 ink 层，且要排除 dock 工具栏）。为 3 个消息类型搭服务器框架是过度设计 ——
**先用真需求把协议喂大，而不是预设计**。

## 数据目录

`<ATS_HOME>/.amengai/`（`ATS_HOME` 未设置时退回 exe 同级）。
结构与原 board 的 `.amengboard/ai/` 一致（拆分定案：AI 分离后用独立配置文件，结构与 amengboard 内相同）。
