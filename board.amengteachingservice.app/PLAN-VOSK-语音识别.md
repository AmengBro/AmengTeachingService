# AmengBoard · Vosk 离线语音识别嵌入计划

> 状态：**模型与运行库已就位并实测通过**；Rust 集成代码未动工
> 路线：**Rust 内嵌**（vosk crate + cpal 采音），模型**打进安装包**
> 交互：前端触发形态**待定**，本文只约定后端接口，前端怎么用后面再定
> 配套：**前端接入契约见 `docs/语音识别-前端接入文档.md`**（命令/事件/文案/配置，
> 已冻结）。两份文档以接入文档为准；本文讲**后端怎么实现**，接入文档讲**前端怎么用**。
> 编制：2026-09-25

---

## 〇、实测结论（2026-09-25 已跑通，动工前必读）

资产已落地并**在真机上跑通完整链路**（DLL 加载 → 模型加载 → 建识别器 → 流式喂 PCM → 取 JSON 结果）。

```
stt/                                           132.2 MB
├── model/
│   └── vosk-model-small-cn-0.22/               65.1 MB（解压后）
│       ├── am/final.mdl  conf/  graph/  ivector/
├── vosk-win64-0.3.45/
│   ├── libvosk.dll              25.22 MB   运行期必须，与 exe 同级
│   ├── libstdc++-6.dll          25.39 MB   运行期必须（MinGW）
│   ├── libgcc_s_seh-1.dll        0.58 MB   运行期必须（MinGW）
│   ├── libwinpthread-1.dll       0.35 MB   运行期必须（MinGW）
│   ├── libvosk.lib              15.48 MB   仅链接期，**不打包**
│   └── vosk_api.h                0.01 MB   参考用
└── _selftest_tone.wav                      自检产物，可删
```

尺寸澄清：`vosk-model-small-cn-0.22` 官方 zip 是 **41.87 MB**（43,898,754 字节，已逐字节核对），
解压后 **65.1 MB**。它不是 26MB —— 26MB 是 `libvosk.dll`（25.22MB）和 `libstdc++-6.dll`（25.39MB）
的体积，三个数容易记混。

### 🔴 资产本身完全正常，但有一个**必须处理的致命坑**

**Vosk / Kaldi 读不了非 ASCII 路径的模型。**

A/B 对照实验（同一份模型、同一份 DLL，只换路径）：

| 模型路径 | `vosk_model_new` |
|---|---|
| `C:\Users\...\Temp\...\vosk-model-small-cn-0.22`（纯 ASCII） | ✅ 成功，全链路跑通 |
| `I:\Data-数据区\应用\自制\amengboard\stt\model\vosk-model-small-cn-0.22` | ❌ `Folder '...' does not contain model files` |

**试过、全部无效的绕过手段**（别再重复踩）：
- Windows 8.3 短路径 —— 短名只缩短最后一段，父目录 `I:\Data-数据区\应用\自制\` 的中文仍在，照样失败
- `\\?\` 长路径前缀 —— 无效
- 相对路径 —— 不能用：Vosk 会拿 CWD 拼绝对路径，而 Tauri 的 CWD 不确定，是隐患不是解法

**根因**：日志里中文文件夹名**显示正常**，说明目录列举没崩；挂的是 Kaldi 用 ANSI API
**打开单个文件**那一步（父目录中文被 ANSI 转换搞坏）。

**为什么这条对本项目是致命的**：
1. **开发路径就是中文** —— `I:\Data-数据区\应用\自制\amengboard`，本地跑不起来就没法开发
2. **部署路径也是中文** —— `C:\Program Files\...`，装完一样废
3. 项目自己的 `data_dir()` 会回退到 `%USERPROFILE%\.amengboard`，而**用户目录名可能是中文**
   （教室机 `C:\Users\张老师\`），同样踩雷

**解法（写进代码，不是靠人肉规避）**：
启动/首次使用时做一次「模型路径 ASCII 化」：
```
若 模型目录路径 含非 ASCII 字符：
    拷贝到  C:\ProgramData\AmengBoard\vosk\<模型名>\
    之后一律从该 ASCII 绝对路径加载（并缓存，不重复拷）
```
落地要点：
- **用 `%ProgramData%`（`C:\ProgramData`）而不是 `%LOCALAPPDATA%`** —— 后者含用户名，
  用户名叫「张老师」时又变回中文路径。`C:\ProgramData` 是 Windows 自己建的，**保证 ASCII**，
  且本目录 `AmengBoard\` 由安装程序/首次运行创建，标准用户可写，不需要管理员。
- 这**不违反**项目「刻意不用 AppData」的既有决策：那条规矩针对的是**用户数据**（设置/草稿），
  这里是 Vosk 强制的**只读模型缓存**，性质不同。用户数据仍然走 `data_dir()`，不动。
- 拷贝失败要在 UI 上明确报错，不能静默——否则表现为「麦克风点了没反应」。

### 自检脚本（已可复用）

```powershell
python tools/vosk_selftest.py           # 用仓库内 stt/model 下默认模型
python tools/vosk_selftest.py <模型目录>  # 指定目录，用于排查路径类问题
```
退出码 0 = 全通。它逐个校验关键文件、加载 DLL、建模型、建识别器、流式喂 PCM、解析结果 JSON。
**Rust 侧集成完成后，这个脚本仍然是「资产是否完好」的第一道裁判**——
结果不对时先跑它，能立刻区分「资产坏了」和「Rust 代码写错了」。

---

## 一、目标与边界

**要做**：在 AI 面板（`ai.html`）里加一个离线语音输入入口。按下 → 说话 → Vosk 在本地识别 → 文本落进输入框。全程不联网。

**不做**（本计划明确排除）：
- 不做云端 ASR 兜底（与"离线"目标冲突）
- 不做语音唤醒词 / 常开监听
- 不做说话人识别
- 不改 `ink` / `dock` 两个窗口的任何逻辑（识别只发生在 AI 面板）

**成功判据**：
1. 断网、拔网线，点麦克风能识别出中文文本
2. 首次点麦克风到开始收音 ≤ 3s（模型加载），之后每次 ≤ 200ms
3. 连说 10 句课堂常用语（"帮我讲解这道题"等），可懂率肉眼可接受（不要求字字正确）
4. 不点麦克风时，进程内存不增加（模型不预加载）

---

## 二、架构：为什么是 Rust 内嵌

```
┌─ ai.html / src/ai.js ─────────────────────────────┐
│  麦克风按钮 → invoke("speech_start")               │
│  listen("speech-partial") → 实时填输入框           │
│  listen("speech-final")   → 定稿，光标就位         │
└───────────────────┬───────────────────────────────┘
                    │ Tauri IPC（只传事件，不传音频）
┌───────────────────▼───────────────────────────────┐
│  src-tauri/src/speech.rs（新增）                   │
│  ┌─────────────────────────────────────────────┐  │
│  │ 采音线程（cpal / WASAPI）                    │  │
│  │  └→ 混单声道 → 线性重采样到 16k → Int16      │  │
│  │       └→ Recognizer.accept_waveform()        │  │
│  │            └→ partial_result() → emit 事件   │  │
│  └─────────────────────────────────────────────┘  │
│  Model（懒加载、全局缓存、Send+Sync）              │
│  libvosk.dll（随 MSI 分发，exe 同级目录）          │
└───────────────────────────────────────────────────┘
```

**为什么不让 WebView2 采音（前端 `getUserMedia`）**：
1. 要多一道 WebView2 麦克风权限的不确定性，出问题时排查面横跨浏览器与系统隐私设置；
2. 20ms 一块 PCM 走 IPC，累积开销不划算；
3. 本项目已有"Rust 干活、前端只发命令收事件"的成熟范式（`ai_chat` 的 `ai-token` 流式事件就是模板），沿用同一套心智负担最小。

**音频数据不出进程**——识别在 `speech.rs` 内部闭环，只把**文本**推给前端。这也顺便满足了隐私要求：录音永不落盘、永不出网。

---

## 三、改动清单

### 3.1 `src-tauri/Cargo.toml`

```toml
[dependencies]
# 离线语音识别：Vosk 的 Rust 安全封装（基于 vosk-sys 裸 FFI）。
# 注意 vosk-sys 不自带 C++ 库，必须自备 libvosk.lib / libvosk.dll —— 见 3.2。
vosk = "0.3"
# 采音：Windows 走 WASAPI，纯 Rust，无 C 依赖、不需要 cmake。
cpal = "0.15"
```

**没有**引入 `hound`、`dasp`、`rubato` 之类——重采样自己写 15 行线性插值就够，Vosk 对 16k 输入不敏感于这点音质损失。

### 3.2 二进制资产：`stt/`（**已就位**，见第〇节）

2026-09-25 已下载并解压到位，布局见第〇节。重建方式（换机器 / 换模型时用）：

| 资产 | 来源 | 尺寸 |
|---|---|---|
| `vosk-win64-0.3.45.zip` | [vosk-api v0.3.45](https://github.com/alphacep/vosk-api/releases/tag/v0.3.45) → 走 `https://gh-proxy.com/` 前缀（GitHub 直连不通） | 14.9 MB |
| `vosk-model-small-cn-0.22.zip` | `https://hf-mirror.com/localstack/vosk-models/resolve/main/` （**2.99 MB/s**） | 41.87 MB |

> ⚠️ **必须用 v0.3.45，不能用最新的 v0.3.50**：v0.3.50 那个 release 的 assets 是**空的**，没有 Windows 预编译包。

> ⚠️ **模型源选型（实测）**：`alphacephei.com` 官方源在国内 **0.041 MB/s**，41.87MB 要下 17 分钟；
> `hf-mirror.com` 上 `localstack/vosk-models` 有**字节数完全相同**的同一份文件，**2.99 MB/s**，
> 58 秒下完，SHA256 = `3af8b0e7e0f835ae9d414ce5df580237a3cfb08d586c9fbbb0f7ff29ad5b14ba`。
> `gh-proxy.com` 只有运行库、**没有**模型包（404），别指望它下模型。

> ⚠️ **中文模型精度预期**：官方指标 `vosk-model-small-cn-0.22` 字错率 SpeechIO-02 = 23.5%、SpeechIO-06 = 38.3%（[模型列表](https://alphacephei.com/vosk/models)）。课堂短句会有可感知错字。1.3G 的 `vosk-model-cn-0.22`（字错率 13.98%）不现实，因此**靠受限词表压精度**（见 3.5）。

`stt/` 要写进 `.gitignore`（132 MB 不进版本库）。

### 3.3 `src-tauri/tauri.conf.json`

```jsonc
"bundle": {
  // 语音识别资产：libvosk.dll 与其 MinGW 运行库必须在 exe 同级目录，
  // Vosk 的 C++ 库按 basename 解析依赖，放进子目录会加载失败。
  // stt/ 在仓库根（src-tauri 的上一级），故用 ../ 前缀。
  "resources": {
    "../stt/vosk-win64-0.3.45/libvosk.dll": "",
    "../stt/vosk-win64-0.3.45/libgcc_s_seh-1.dll": "",
    "../stt/vosk-win64-0.3.45/libstdc++-6.dll": "",
    "../stt/vosk-win64-0.3.45/libwinpthread-1.dll": "",
    "../stt/model/vosk-model-small-cn-0.22/": "models/vosk-model-small-cn-0.22/"
  }
}
```

**关键事实**（已核对 Tauri v2 文档与 `tauri::PathResolver` 源码）：Windows 上 `resource_dir()` **解析到 exe 所在目录本身**，所以 `"": ""` 这种映射就是把文件平铺到 exe 旁边——正是 Vosk 要的布局。

`libvosk.lib` **不打包**（只是链接期产物，运行期不需要）。

> ⚠️ 注意：`resource_dir()` 本身可能就是中文路径（装在 `Program Files` 下），
> 所以**不能**直接把 `resource_dir()/models/...` 喂给 Vosk —— 必须走第〇节的 ASCII 化中转。

### 3.4 `src-tauri/build.rs`

在现有 `rerun-if-changed` 之后追加：

```rust
// 语音资产也登记进变更监听：模型是构建期拷进安装包的，
// 换模型（比如从 small-cn 换到自训练模型）必须触发重打包，
// 否则会出现"改了模型、装出来的包还是旧的"。
println!("cargo:rerun-if-changed=../stt/model");
println!("cargo:rerun-if-changed=../stt/vosk-win64-0.3.45/libvosk.dll");

// 资产缺失时**立刻报错**，而不是让 vosk-sys 在链接期吐一堆看不懂的 LNK2019。
// 提示直接给解决办法，省掉一次翻日志。
let lib = std::path::Path::new("../stt/vosk-win64-0.3.45/libvosk.lib");
if !lib.exists() {
    panic!(
        "找不到 ../stt/vosk-win64-0.3.45/libvosk.lib ——\n  \
         运行 python tools/vosk_selftest.py 可诊断资产完整性；\n\
         资产缺失时按 PLAN-VOSK-语音识别.md 第〇节的来源表重新下载。"
    );
}
// 链接期搜索路径。**只用相对路径**：绝对路径会被写进构建产物，
// 换台机器（或换个人 clone）就链接失败。
println!("cargo:rustc-link-search=native=../stt/vosk-win64-0.3.45");
```

> 这是本计划里唯一"必须动到已有文件且容易踩坑"的一步。前面是 `println!` 在前、`tauri_build::build()` 在后的既有结构，追加即可，不要调整顺序。

### 3.5 `src-tauri/src/speech.rs`（新增，全部逻辑在此）

```rust
// ── 离线语音识别（Vosk）──────────────────────────────
// 设计要点（每一条都是踩坑换来的，改动前先读）：
//
// 1. **模型懒加载 + 全局缓存**：首次加载吃约 300MB 内存、耗时 1-3s。
//    绝不能进 setup() —— 本项目对启动耗时极度敏感（见 lib.rs
//    里 open_settings_window 的长注释：多初始化一个 WebView2 都要避免）。
//
// 2. **Model 是 Send + Sync，Recognizer 不是**。所以：
//    全局只放 Model（Arc 包），Recognizer 每次收音时在**采音线程内部**新建，
//    线程结束即销毁。这样彻底避开跨线程共享可变状态，
//    不需要 Mutex 套 Recognizer，也没有"边识别边重新加载"的竞态。
//
// 3. **cpal::Stream 在 Windows 上不是 Send**，不能塞进 static。
//    所以采音线程自己持有 Stream，通过 AtomicBool 停止位与外界通信。
//
// 4. **采样格式硬约束**：Vosk 只吃 16kHz / 单声道 / Int16 PCM。
//    设备常给 48kHz 立体声 f32，必须自己混单声道 + 重采样。
//
// 5. **模型路径必须 ASCII 绝对路径**（见第〇节，已实测）：Vosk/Kaldi 读不了
//    含中文的路径。resource_dir() 在 Program Files 下就是中文的，
//    所以加载前必须走一次「拷贝到 %ProgramData%\AmengBoard\vosk\ 再加载」。
//    这一条不做，开发机（I:\Data-数据区\...）根本跑不起来。
```

**公开接口**（前端只认这四个命令 + 四个事件）：

| 命令 | 签名 | 说明 |
|---|---|---|
| `speech_status` | `() -> SpeechStatus` | `{ dllOk, modelOk, modelName, listening }`，前端用来决定按钮是否可点、给不给提示 |
| `speech_prepare` | `(app) -> Result<(), String>` | 加载模型（幂等）。返回即"可以开始说话"，过程中 `emit("speech-state", {state:"loading"})` |
| `speech_start` | `(app) -> Result<(), String>` | 起采音线程。**必须在独立线程里跑**（同 `open_settings_window` 的理由：同步命令在主线程，阻塞会冻事件循环） |
| `speech_stop` | `(app) -> Result<(), String>` | 置停止位，采音线程收尾后 `emit("speech-final")` |

| 事件 | payload | 说明 |
|---|---|---|
| `speech-state` | `{ state: "loading"\|"ready"\|"listening"\|"stopping"\|"error", msg? }` | 状态机，前端驱动按钮外观 |
| `speech-partial` | `{ text }` | 增量识别结果，前端实时刷进输入框 |
| `speech-final` | `{ text, durationMs }` | 定稿 |
| `speech-error` | `{ text }` | 麦克风打不开 / DLL 加载失败 / 模型目录不对 |

**内部实现要点**：

```rust
// 模型缓存
static MODEL: OnceLock<vosk::Model> = OnceLock::new();

// DLL 显式加载：不依赖 Windows 搜索路径（PATH 里可能有别的版本，
// 或教室机被安全软件改了 PATH）。用绝对路径 + LOAD_WITH_ALTERED_SEARCH_PATH，
// 让 libvosk.dll 的兄弟 DLL（libgcc_s_seh-1 等）也从同一目录找。
// 必须在任何 vosk:: API 调用之前执行。
#[cfg(windows)]
fn load_vosk_dll() -> Result<(), String> { /* LoadLibraryExW */ }

// 采音线程主循环（伪码）
//   stream = device.build_input_stream(...)   // 回调把 f32/i16 塞进 ring buffer
//   recognizer = Recognizer::new(&model, 16000.0)   // 可选 grammar 受限词表
//   while !stop.load() {
//       drain ring buffer
//       mono    = 多声道求平均
//       resamp  = 线性插值到 16k
//       pcm     = (resamp * 32767.0) as i16
//       recognizer.accept_waveform(&pcm)          // 每 ~50ms 喂一批
//       if let Some(p) = recognizer.partial_result() { emit("speech-partial", p) }
//   }
//   let fin = recognizer.final_result();
//   emit("speech-final", fin)
```

**受限词表**（压精度的主要手段）：`Recognizer::new_with_grammar(&model, 16000.0, phrases)`。小模型支持运行时改词表。词表从配置读，默认预置课堂常用短语；配置没给就用 plain recognizer（自由识别）。

### 3.6 `src-tauri/src/lib.rs`（**只加不删**）

1. 顶部加 `mod speech;`（跟 `mod win32;` 并列，同样 `#[cfg(windows)]`）
2. `generate_handler![...]`（第 2848 行那段）追加 4 个命令，加在 `open_ai_window,` 之后
3. `default_settings()`（第 926 行）追加：

```rust
// 离线语音识别（Vosk）。默认**关闭**：模型占 300MB 内存，
// 且多数用户用不到，不该让所有人替这项能力付内存代价。
// 语音资产随安装包分发，所以默认路径指向 exe 同级，用户无需配置。
"speechEnabled": false,
"speechModel": "vosk-model-small-cn-0.22",
// 受限词表：留空 = 自由识别；填了 = 只用这些短语（精度显著提升，
// 但说不出词表外的话）。课堂场景建议开启。
"speechGrammar": "",
// 识别出文本后是否自动发送。默认 false —— 中文小模型会有错字，
// 让老师看一眼再点发送，比自作主张发出去安全得多。
// （这一项由前端消费，Rust 只负责存。）
"speechAutoSend": false
```

4. `APP_CFG_KEYS`（第 707 行）的 `behavior` 段追加 4 个映射，让 `config.json` 能预置到教室机：`("behavior", "speechEnabled", "speechEnabled")` 等
5. `ensure_app_config()`（第 722 行）的 `behavior._comment` 补上这几项的示例说明

### 3.7 前端（`ai.html` + `src/ai.js`）——**本轮只留接口，不实现**

本次只把后端做到"命令可调、事件可收"。前端触发形态（按住说话 / 点击切换 / VAD）**待定**，所以：

- `ai.html` 第 657 行的 `.toolRow` 里**预留位置**：加一个 `toolBtn` 麦克风按钮，但先 `disabled` + `title="语音识别（未启用）"`，跟"联网"按钮同款图标风格
- `src/ai.js` 里加一个**空壳模块**（`initSpeech()`），把 4 个命令与 4 个事件的监听都接好、把状态映射到按钮外观，但**不绑任何触发动作**。等形态定了，只需往这个模块里加"什么时候调 speech_start / speech_stop"

这样做的理由：后端接口一旦跑通就能独立验证（用 `pnpm tauri dev` + 控制台手调 `invoke`），不必等交互设计定稿，两件事解耦。

---

## 四、实施顺序（每步都可独立验证）

| 步骤 | 内容 | 验证方式 |
|---|---|---|
| **S0** ✅ | 资产下载 + 加载自检 | **已完成**：`python tools/vosk_selftest.py` 在 ASCII 路径下全通（见第〇节） |
| **S1** | 加 Cargo 依赖 + `build.rs` 链接配置 | `cargo build` 能过（此时还没有代码调 vosk API，只验证能链上） |
| **S2** | 写 `speech.rs` 的 **ASCII 化中转** + DLL 加载 + 模型加载 + `speech_status` | `cargo build --release` 后启动程序，`invoke("speech_status")` 返回 `dllOk:true, modelOk:true`。**这一步在中文路径工程下会直接暴露第〇节那个坑** |
| **S3** | 加采音 + 识别 + 事件 | 控制台 `await invoke("speech_start")` 后对着麦说话，看 `speech-partial` 事件 |
| **S4** | 打包配置（`resources`）+ 装 MSI 验证 | 装完从 `Program Files` 启动，S2/S3 复现（这一步才能暴露"开发机能跑、装完就废"的资源路径问题） |
| **S5** | 前端空壳模块 + 预留按钮 | 面板里按钮可见但禁用，无 JS 报错 |
| **S6** | 交互形态定稿后，接上触发动作 | 真人试说 10 句，记录识别结果，决定要不要调词表 |

**S2 要把 ASCII 化放在最前面写**——它是本计划唯一「不写就一定跑不起来」的一步，
而不是可选的健壮性加固。先写它，再用 `speech_status` 验证，比先写采音再回头debug 路径省事得多。

**S4 不能省**。`resource_dir()` 在 `cargo run` 与装在 `Program Files` 下是**两个不同路径**，资源类改动"开发机全绿、装完白屏"是本项目已经踩过的坑型（见 `build.rs` 里那段关于前端资源哈希的长注释）。

---

## 五、风险与预案

| 风险 | 概率 | 预案 |
|---|---|---|
| **Vosk 读不了中文路径**（第〇节，**已实测确认**） | **100%（不做处理必然触发）** | 已定方案：首次使用拷贝模型到 `C:\ProgramData\AmengBoard\vosk\` 再加载。**注意 `%LOCALAPPDATA%` 不行**——它含用户名，教室机用户名可能是中文 |
| **中文小模型精度不够**（字错率 23%-38%） | **高** | 主预案：受限词表（3.5）。备选：① 换 `vosk-model-cn-kaldi-multicn-0.15`（1.5G，不现实）② 若精度实在不行，本项目已有 DeepSeek 接口，可退化为"Vosk 只当兜底、主要用云端"——但这与你的离线诉求冲突，需你拍板 |
| **`libvosk.dll` 加载失败**（缺 MinGW 运行库） | 中 | 4 个 DLL 全打包（3.3 已列全）。用 `LoadLibraryExW` 显式加载而非依赖 PATH，失败时错误信息里带上**尝试的绝对路径**，不做静默兜底 |
| **链接期找不到 `libvosk.lib`** | 中 | `build.rs` 提前 panic 并打印解决办法（3.4），不让 LNK2019 裸奔 |
| **首次加载卡 3s，用户以为死机** | 中 | `speech_prepare` 立刻返回 + `speech-state: loading` 事件，前端显示"正在准备语音模型…"。**不要**把这个动作放在 `speech_start` 里同步做 |
| **主线程被阻塞冻住整个界面** | 中 | 采音与加载一律丢独立线程。这是本项目已记录的 P0 坑型（`open_settings_window` 那段注释：同步命令跑在主线程，主线程等主线程 = 自锁） |
| **MSI 体积从 ~15MB 涨到 ~60MB** | 确定 | 已接受（你选了打进安装包）。若后续反悔，改成 `tools/fetch-vosk.ps1` 拉模型到 `data_dir()`，代码里加一条路径回退即可 |
| **教室机没有麦克风 / 被系统隐私设置禁用** | 中 | `speech_status` 返回明确原因，前端给"未检测到麦克风"提示，而不是按钮点了没反应 |

---

## 六、构建与验收铁律（沿用 `AI-RESOLVED.md` 沉淀）

1. 改前端 → `pnpm build` → `cargo build --release`，**必须看到 `Compiling amengboard`**；只看到 `Finished` = 前端还是旧的
2. 构建前 PowerShell `Stop-Process -Force` 清残留 exe，否则 LNK1104
3. `custom-protocol` feature 不能关，否则 release 造出开发版连 vite devUrl
4. WebView2 新增按钮必须显式配焦点环（触摸点击必触发 outline），否则吃默认黑框
5. 本轮新增第 5 条：**换模型/改模型目录 → 必须重新 `pnpm tauri build`**，`cargo build` 不会重打包资源

---

## 七、待你拍板的两件事

1. **受限词表要不要开、词表内容**——这直接决定识别精度。建议先跑 S3 拿真实识别结果，再定词表，而不是现在拍脑袋写。
2. **前端交互形态**——按住说话 / 点击切换 / VAD。你说了"到时候交给前端"，所以本文只到 S5 为止；形态定了再开工 S6。

---

_编制：酒狐 · 2026-09-25_
