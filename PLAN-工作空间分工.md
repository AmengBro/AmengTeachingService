# AmengTeachingService 工作空间分工设想

> 来源：A萌菌 2026-10-25 提供的**手绘草稿**（泉州市中学科技作业纸背面）+ 同日补充决策
> 状态：**设想阶段**，仅记录，尚未开工
> 整理：酒狐（手写转录 + 与磁盘现状对照 + 决策落档）

---

## 一、命名与仓库结构（已定案）

**包名用长的**：`<名字>.amengteachingservice.app`。手稿/口头习惯写的 `xxx.ats.app`
**仅作简称保留，正式目录名一律用长名**（避免两套名字并存）。

**仓库结构：一仓六目录**（现在就是这样），**不用 git submodule**（太复杂，不要）。

```
I:\Data-数据区\应用\自制\AmengTeachingService\   ← 一个 git 仓库
├─ board.amengteachingservice.app      ← 唯一有内容的（amengboard 迁过来的）
├─ com.amengteachingservice.app        ← 空壳
├─ ppt.amengteachingservice.app        ← 空壳
├─ ai.amengteachingservice.app         ← 空壳
├─ random.amengteachingservice.app     ← 空壳
└─ sidebar.amengteachingservice.app    ← 空壳
```

> 手稿第一项写的 "cam.ats.app (main pavilion)"，结合磁盘上存在 `com.` 且其余命名一一对应，
> 判定为 **`com`（手写 c/a 混淆）**。"amsys" 指代什么不重要，按 `amengteachingservice` 理解即可。

---

## 二、逐项转录（手稿原样，保留为原始记录）

### 1. `com` —— 主 pavilion（主体）

- **模型放这里**（models here）
- **`.exe` / `installer.exe` 放这里**，安装形态**参照 Visual Studio Setup**
- 存放**共享 / 公开的资源与配置**（shared/public resources and configs）
- **主设置在这里**（The main settings is here）
- 旁注框：**Big Plan —— 省 C/E 盘空间**

### 2. `board` —— 从 Amengboard 拆出来的部分

> The project: Amengboard.
> I plan to divide it into three parts: (PPT.ats.app, board.ats.app, ai.ats.app).
> AI move to be a single part（单独做成一部分）。

### 3. `ai` —— 单独的一部分

> It will be a part of Amengboard. It'll be an agent in the future.

### 4. `random` —— 随机点名器

> a random-name-picker. It's suggested to be with sidebar.ats.app.

### 5. `sidebar` —— 侧边栏

> Sidebar MUST be a whole（整体必须做成一体的）
> can be adjusted. Size, position - w…

草图要点：

- 左侧一条**竖长窄条**（若干小按钮）→ 点击某项 → 展开成**较宽的窗口**；
- 窄条上标注：**sidebar**；
- 宽窗里能显示 **"number with text"**（数字 + 文字）；
- 右侧批注：
  - `number with text`
  - **can customized, with call #title**（可自定义，用 call #title 形式）
  - **call #wrap board's separate info**（call #wrap 板子各自的独立信息）
- 底部批注：**need to be beautiful. open ai.ats.app**

---

## 三、已定案（2026-10-25 补充决策）

### 3.1 `ppt` —— 独立程序

> **`ppt` 带走整个 `ppt.rs` 和配套的加载、缩略图之类的功能，使其成为独立程序。**

即：PPT 翻页器全部相关能力（COM worker、页数读取、缩略图导出、pptpager / pptwait 窗口、
缩略图面板、动画进度处理……）整体搬进 `ppt.amengteachingservice.app`，**独立运行**。

### 3.2 `board` —— 基本就是现在的 amengboard

> **board 就是 amengboard，几乎没失去什么**，除了两处：
> ① **AI 面板从「内置」变成「外置 exe」**；
> ② **PPT 功能变成独立 exe**。

即 board 保留批注层（ink）、工具栏（dock）、各覆盖层窗口、设置等本体，
只把 AI 与 PPT 两块"摘出去"改为**与外部 exe 协作**。

### 3.3 `com` —— 共享资源

> **共享资源可以存放模型、通用配置、缓存等。**

- **模型**（语音模型等大件）—— 同时也是"省 C/E 盘空间"那条 Big Plan 的落点；
- **通用配置**（各子项目共用的那份）；
- **缓存**。

### 3.4 安装器 —— 参考 VS Setup，但是"下载 + 安装"型

> **安装器我计划参考 VS setup 一样，但是架构不一定是 tauri，是一个下载 + 安装的东西，
> 但是可能依赖 GitHub Release 提供下载，必须留调试入口。**

要点拆解：

| 项 | 内容 |
| -- | -- |
| 交互形态 | 参照 **Visual Studio Setup**（逐组件勾选、可选安装） |
| 技术架构 | **不一定是 Tauri** —— 是"下载 + 安装"型程序 |
| 下载源 | **可能依赖 GitHub Release**（各子项目的 exe / 模型从这里拉） |
| 🔴 **必须留调试入口** | 安装器要保留一个**绕过正式流程**的调试入口（便于开发期免安装直跑、便于定位安装问题） |

> ⚠️ 这条对架构影响不小：**调试入口的形态要先定**（环境变量？命令行参数？隐藏的"开发者模式"开关？），
> 否则后面每个子项目都要在"被安装"和"被直跑"两种模式下都正常，工作量翻倍。
> 建议开工前先把这个约定敲定，并让所有子项目从第一天就遵守。

### 3.5 `random` 与 `sidebar` —— 独立程序 + 主启动方式

> **random 是单独程序，sidebar 是它的主启动方式之一**，当然这个不是立马就要做的。

- `random.amengteachingservice.app` = **独立程序**（不是 sidebar 的子功能）；
- **`sidebar` 是它的主启动方式之一**（此外 presumably 还有别的启动方式，如命令行 / 快捷方式）；
- 优先级：**不急**，排在后面做。

### 3.6 AI 分离后的配置

> **AI 分离后使用独立配置文件，结构与 amengboard 内相同。**

即 `ai` 独立成 exe 后，配置**独立成文件**，但**结构与现在 amengboard 里那份保持一致**
（现在在 `.amengboard/ai` 目录下）⇒ 迁移时不用改配置格式，只是换了位置与宿主。

---

## 四、跨平台策略（2026-10-25 追加）

> 「我有时候希望部分功能（除了 ppt）可以跨平台。」
> **10-25 补充：macOS 直接排除** —— 手上没有 mac、不发行 mac 版本、
> 也没有学校把 mac 当一体机。⇒ **跨平台目标只剩 Linux（国产一体机）**。

### 4.0 范围收窄后的现实

| 平台 | 决定 |
| -- | -- |
| **Windows** | ✅ **主战场**（学校现役一体机、amengboard 现在就跑在这上面） |
| **Linux**（统信 / 麒麟等国产一体机） | 🔵 **部分功能要能上** ⇒ 范围 = ai / random / sidebar / com |
| **macOS** | ❌ **不做**（不发行、无设备、无学校需求） |

> ⚠️ **由此浮现一个必须先想清楚的问题**：
> 若近期真要上 **Linux 一体机**，那 board 的核心（ink 批注层 + dock 工具栏）也必须能在
> Linux 上工作 —— 而它整条链是 Win32（`WS_EX_TRANSPARENT` 穿透、`SetWindowRgn` 挖洞、
> `WS_EX_NOACTIVATE`、DWM 标题栏），**Linux 侧要走 X11/Wayland + 合成器 API，
> 是另一个量级的工程**。
> ⇒ **「近期交付平台」是整个路线的头号岔路口**，见第六节第 1 条。

### 4.1 现状实测（board 侧的 Win32 耦合有多重）

| 指标 | 数值 | 说明 |
| -- | -- | -- |
| `src-tauri/src` 总行数 | 10,348 | `lib.rs` 4759 / `speech.rs` 3060 / `ppt.rs` 1767 / `win32.rs` 756 |
| `win32.rs` | 756 行 | 全部 Win32 原语集中在这一个文件 ✅ 边界很干净 |
| `lib.rs` 里 `win32::` 调用点 | **63 处** | 用到 **23 种能力** |
| `speech.rs` | 直接用 `windows` crate | 音频采集（WASAPI）是 Windows 专有 |
| `Cargo.toml` 平台相关依赖 | **只有 `windows` 一个** | 没有 cpal / portaudio / rodio |

23 种能力清单（按用量）：`raise_to_top` 8 / `refresh_caption` 6 / `ex_style_of` 6 /
`strip_caption` 5 / `set_owner` 5 / `set_no_activate` 5 / `set_click_through_ex` 5 /
`owner_of` 4 / `strip_thickframe` 3 / `describe` 3 / 其余各 1（`punch_hole`、
`reset_window_region`、`window_at`、`root_window_at`、`capture_screen`、
`exclude_from_capture`、`include_in_capture`、`foreground_pid`、`activate_window`…）

### 4.2 各子项目的跨平台现实性

| 子项目 | 跨平台 | 理由 |
| -- | -- | -- |
| `com` | ✅ **天然可以** | 只是模型/配置/缓存的共享目录，无平台语义 |
| `ai` | ✅ **最容易** | WebView + HTTP + 配置，无 Win32 依赖；**且它本来就要独立成 exe** |
| `random` | ✅ **容易** | 纯逻辑 + UI 窗口 |
| `sidebar` | ✅ **容易** | 纯 UI 窗口（窗口行为要做平台适配，但无系统级依赖） |
| `board` | ⚠️ **最难** | 核心能力全是 Win32 语义，见下；**Windows 保留** |
| `ppt` | ❌ **确定不行** | COM 自动化 + PowerShell + Win32，Windows 独占 |

**board 为什么难**——它的产品核心恰好是 **非 Windows 平台没有等价物**的几件事：

| 能力 | Windows 做法 | Linux / 其他平台 |
| -- | -- | -- |
| 鼠标穿透到下面的 PPT | `WS_EX_TRANSPARENT` | **无等价物**（X11 需合成器/形状输入区域配合） |
| 批注层挖洞（露出下面的 PPT） | `SetWindowRgn` 挖洞 | **无等价物** |
| 覆盖层不抢焦点 | `WS_EX_NOACTIVATE` | 有近似但语义不同（X11 焦点模型 / Wayland 需 `ActivationPolicy` 类手段） |
| 窗口归属与层级 | `SetWindowLong(GWLP_HWNDPARENT)` | X11 需自建 WM 协议，语义不同 |
| 无边框覆盖层的标题栏问题 | GDI `DrawCaption` 渐变栏 | 无此问题（但有另一类合成器问题） |

### 4.3 🔑 关键洞察：**这次拆分本身就是让跨平台成为可能的前提**

board 里最"不可跨平台"的部分是 **ink（批注层）+ dock（工具栏）**——而
**PPT 功能外置、AI 面板外置**这两刀，恰好把 board 剩下的 Win32 依赖**收敛到这两块**。

所以自然的分工是：

```
跨平台阵营：com（数据） + ai（AI） + random（点名） + sidebar（侧边栏）
Windows 阵营：board（批注 + 工具栏） + ppt（PPT 联动）
```

**跨平台的部分恰好都是"新拆出来的独立程序"** ⇒ 不需要为兼容去改现有代码，
新程序从第一天就按跨平台写，反而更干净。

### 4.4 地基是现成的

代码里**已经有**平台降级的写法（不是从零开始）：

```rust
#[tauri::command]
fn refresh_caption_of(app: AppHandle, label: String) -> Result<(), String> {
    #[cfg(windows)]      { /* 真实现 */ }
    #[cfg(not(windows))] { Err("该方式仅支持 Windows".into()) }  // 优雅降级
}
```

⇒ 跨平台改造的形态是**给每个 Win32 命令补一个 `#[cfg(not(windows))]` 分支**，
而不是重写架构。

### 4.5 建议：把"跨平台"做成**逐特性决策**，不是整体决策

不要问"board 要不要跨平台"，而问"**这个具体功能值不值得跨**"：

- 值得跨的（纯逻辑/纯 UI/纯网络）⇒ 放 ai / random / sidebar，直接就跨了；
- 不值得跨的（要摸系统窗口行为）⇒ 留 Windows，把跨平台版本定位成"**功能子集**"，
  而不是"功能完全一样的移植"。

> ⚠️ 现实提醒：**跨平台 ≠ 同一份代码跑两处**。最省力的路径是
> "把跨平台的部分**物理拆成独立程序**"（= 这次拆分的思路），
> 而不是"同一份代码加 `#ifdef` 到处切"。

---


## 五、现状对照（记录时的实际情况）

| 子项目 | 磁盘状态 | 定位（已定案） |
| -- | -- | -- |
| `board.amengteachingservice.app` | **有内容** | = amengboard 本体（ink / dock / 设置 / 覆盖层），AI 与 PPT 外置 |
| `com.amengteachingservice.app` | 空壳 | 共享资源（模型 / 通用配置 / 缓存）+ 安装器 |
| `ppt.amengteachingservice.app` | 空壳 | **独立程序**：整套 PPT 能力 |
| `ai.amengteachingservice.app` | 空壳 | **独立程序**，独立配置文件，将来是 agent |
| `random.amengteachingservice.app` | 空壳 | **独立程序**（随机点名器），sidebar 是其主启动方式之一 |
| `sidebar.amengteachingservice.app` | 空壳 | 侧边栏，整体一个；也是 random 的启动方式之一 |

仓库根已有 `.git`（main 分支）、`README.md`、`LICENSE`。

---

## 六、仍待确认

> ✅ 命名（用长名）、✅ 仓库结构（一仓六目录，不用子模块）——10-25 已定案，不再是待办。

1. 🔴 **调试入口的具体形态**（环境变量 / 命令行参数 / 隐藏开关）——
   连带决定各子项目"被安装"与"被直跑"两种模式如何共存。
2. **`board` 与 `ppt` / `ai` 的通信协议**：外置 exe 怎么被唤起、怎么互相传状态
   （TCP？本地 IPC？命令行参数 + 共享文件？）。
   ⚠️ 与跨平台直接相关：协议若走本地 socket，跨平台时（Windows↔Linux）两端要能互通。
3. **共享资源（模型 / 配置 / 缓存）的路径约定**：各子项目怎么找到 `com` 目录
   （相对路径 / 注册表 / 环境变量 / 固定安装路径）。
   ⚠️ 跨平台时"注册表"这条路直接不可用 ⇒ 建议走**环境变量 + 相对路径回退**。
4. **安装器的组件清单**：哪些子项目进安装器、哪些可选、能否单独装。
5. **GitHub Release 的发布流程**：谁发、tag 规则、下载源与校验（hash / 签名）。
6. **跨平台的目标平台**：~~先做 Linux 还是 macOS~~ → **macOS 已排除（10-25）**，
   只剩 **Linux（国产一体机）**。要定的是：**Linux 版覆盖哪些子项目**、
   **是"功能子集"还是"功能对齐"**。
7. 🔴 **近期交付平台是不是 Windows 一体机**（路线头号岔路口）：
   若近期就要上 **Linux 一体机**，board 的 ink/dock 必须有 Linux 方案
   （X11/Wayland + 合成器 API，**另一个量级的工程**），
   与"拆成独立程序"是两件独立的事，别混在一条路线上。
8. **board 的跨平台范围**：要不要做"功能子集版"（只做选择/文字/图片，不做穿透与挖洞）？
   还是干脆 board 只留 Windows、跨平台能力全部由 ai / random / sidebar 承担。

