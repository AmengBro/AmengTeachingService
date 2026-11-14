# Advanced Installer 打包指南（MSI）

> 面向：本项目 `AmengBoard` v1.0.0，Tauri 2.x + 原生前端（无 NSIS）。
> 本文**对着 Advanced Installer 的实际界面逐步写**，照着点即可。
> 全文数字都是实测出来的，不是估计值。

---

## 零、先看清三件事（决定后面所有操作）

### 0.1 `cargo tauri build` 打出来的 msi **不能直接用**

实测：Tauri 生成的 msi 只有 **6.7 MB**，抓它生成的 WiX 源文件，里面**只有两行**：

```
Source="…\target\release\amengboard.exe"
Source="…\target\release\amengboard_lib.dll"
```

**8 个语音运行库 dll 和两个模型目录全都不在里面** —— 装完语音直接不可用。
那个 `amengboard_lib.dll`（444 KB）还是**静态库副产品**：查过 exe 的 PE 导入表，
一个 dll 都不依赖它，纯冗余。

所以本项目走 **Advanced Installer + 自己组织发布目录**这条路。

### 0.2 `target/release/` 有 **3.8 GB**，99% 是构建垃圾

| 内容 | 体积 | 进不进包 |
|---|---|---|
| `amengboard.exe` | 15.4 MB | ✅ |
| `*.dll`（8 个语音运行库，由脚本拷入） | ~72 MB | ✅ |
| `models/vosk-model-small-cn-0.22/` | 66 MB | ⚪ 分包 |
| `models/sense-voice/` | 229 MB | ⚪ 分包 |
| `amengboard_lib.dll` / `*.lib` / `*.rlib` | 146 MB + 54 MB | ❌ |
| `build/ deps/ incremental/ .fingerprint/ wix/ vosk-win64-*/` | **≈3.4 GB** | ❌ |

**别整目录打包。** 必须先把要的东西收集到一个干净的发布目录。

### 0.3 `.amengboard/` 绝不能进包

它是运行时数据目录，里面有 `ai/auth.json`（**DeepSeek 明文 Key**）、
`Websearch.json`（柏查 Key）、`snapshots/`（你的截图）、`stepfiles/`（你的笔迹）。
打包 = 把这些发给所有人。

---

## 一、准备发布目录（一条命令）

### 1.1 生成完整的发布目录（含模型）

```bash
cd "I:\Data-数据区\应用\自制\amengboard"
python tools/collect_models.py --out "D:\dist\AmengBoard"
```

按**特征文件**自动识别模型（不写死路径，`stt/` 换版本也照样能用），
按程序自己的查找规则摆好，跑完还会自检输出 `OK/NG`：

| 用途 | 落到哪（相对安装目录） |
|---|---|
| Vosk 模型 | `models\vosk-model-small-cn-0.22\` |
| SenseVoice 模型 | `models\sense-voice\` |
| **8 个运行库 dll** | **exe 同级**（最容易漏的一项） |

### 1.2 只生成主包（不含模型）—— **推荐给 Advanced Installer 用**

```bash
python tools/collect_models.py --out "D:\dist\AmengBoard"
```

然后**手动把 `models\` 整个目录从发布目录移走**，只留 exe + 8 个 dll（约 **87 MB**）。
理由见 §四。

### 1.3 自动出分包（可选）

```bash
python tools/collect_models.py --out "D:\dist" --split
```

实测产出：

| 分卷 | 原始 | **zip 后** |
|---|---|---|
| `AmengBoard-1.0.0\`（exe + 8 dll，**无 models**） | 87.4 MB | **≈ 40 MB** |
| `models-vosk.zip` | 66 MB | **42 MB** |
| `models-sensevoice.zip` | 229 MB | **149 MB** |

---

## 二、Advanced Installer 操作步骤

### 2.1 新建项目

1. 打开 Advanced Installer → **New Project**
2. 选 **MSI**（不要选 EXE，那个会走它自己的逻辑）
3. 填基本信息：
   - **Product Name**：`AmengBoard`
   - **Product Version**：`1.0.0`
   - **Manufacturer**：你的名字或学校
   - **Upgrade Code**：让它自动生成（⚠️ **记下来**，以后升级要靠它识别"同一个产品"）

### 2.2 【产品】页 → 组件（Component）

对应你截图里的 `MainFeature` 节点。按下表建：

| 组件名 | 装到哪 | 装什么 | 大小 |
|---|---|---|---|
| `MainFeature`（默认已��） | `[ProgramFiles64Folder]AmengBoard` | exe + 8 个 dll | 87 MB |
| `SpeechModelsFeature` | 同上，子目录 `models\` | 两个模型目录 | 295 MB |

**操作**：

1. 右键 `MainFeature` → **Add Files**（或工具栏 `Add Files`）
   选发布目录里的 `amengboard.exe` 和 **8 个 `.dll`**
2. 右键 `MainFeature` → **Add Folder**（或 `Add Directory`）
   选 `models` 目录 → 目标改到 `[ProgramFiles64Folder]AmengBoard\models`
3. 勾选这个组件的 **Install only if the component is selected**
   → 用户就能在安装向导里**不装语音模型**

> ⚠️ **不要用 `Add Directory` 直接指 `target/release/`**。
> 那个目录 3.8 GB，而且 Windows Installer 会把 `AmengBoard\release\AmengBoard\release\...`
> 这种重复路径写进注册表（Advanced Installer 的已知行为），装完卸载都清不干净。

### 2.3 勾上「不装模型」时怎么让程序找得到

程序按这个顺序找模型（见启动日志 `[语音] Vosk 查找 / SenseVoice 查找` 两行）：

```
设置项里指定的路径  →  <exe同级>\models\  →  C:\ProgramData\AmengBoard\  →  放弃（语音不可用，其余功能正常）
```

所以模型装在 `[ProgramFiles64]\AmengBoard\models\` 是**默认就能找到**的，
不需要任何额外配置。`Program Files` 需要管理员权限，但模型只读不写，没有问题。

### 2.4 【产品】页 → 启动方式和快捷方式

1. 双击你截图里的 **`APPDIR`** 节点（它就是 `[ProgramFiles64Folder]AmengBoard` 的别名）
2. 在 **Shortcut to** 里选 `amengboard.exe`
3. 勾 **Start Menu** 和（可选）**Desktop**
4. ⚠️ **不要勾 "Run after install"** ——
   AmengBoard 启动即铺满全屏的透明批注层 + 悬浮球，安装完自动弹出来会很吓人。

### 2.5 【产品】页 → `ProductInformation`

对应你截图右边的 `HK_UM\Software\...`：

- **Version**：1.0.0（与 `Cargo.toml` / `package.json` / `tauri.conf.json` 一致）
- **Subject / Comments**：随便写，例如"屏幕批注与课件联动工具"
- ⚠️ 这个节点是**注册表写入点**，不是文件。别在这里加文件。

### 2.6 【文件、文件夹和快捷方式】页

对应你第二张截图那一整棵树。这页通常是空的（文件都在【产品】页配了）。
如果发现这里被加进了东西，检查是不是误操作 —— **`target/release/` 里的东西
只能从【产品】页进，不能从这页进**。

### 2.7 WebView2 前置（**教室机必看**）

Advanced Installer 有 **`Prerequisites` → `Microsoft Edge WebView2 Runtime`** 这一项：

- **必须勾上**。教室机的 Win10 **不保证预装 WebView2**，
  缺了它程序会起不来（窗口一个都建不出来）。
- 勾 **Bootstrapper**（联网时下载，约 1.5 MB 安装器）
- 或勾 **Offline**（把 ~130 MB 运行时一起打进安装包，**教室机推荐**，
  内网环境下 Bootstrapper 会失败）

### 2.8 构建

工具栏点 **Build**（或 `Ctrl+B`），等它跑完。
产物在输出目录的 `MSI\` 子文件夹里。

### 2.9 安装与验证

在**一台干净机器**上装一遍（开发机有 300% 缩放、I 盘这些特殊性，测不出来）：

- [ ] 装完能启动，桌面出现快捷方式
- [ ] 批注层铺满全屏、右下角出现悬浮球
- [ ] 装了模型的话：日志里 `[语音] Vosk 查找 … 结果=已就绪`
- [ ] 没装模型的话：**程序正常、只是语音不可用**（不崩、不弹错窗）
- [ ] 卸载一次，确认 `Program Files\AmengBoard` 与 `%USERPROFILE%\.amengboard` 都清干净

---

## 三、模型分包方案

主包 87 MB（zip 后 40 MB）已经很友好了，**模型那 295 MB 完全没必要塞进安装包**。

| 分卷 | 内容 | 用户怎么用 |
|---|---|---|
| `AmengBoard-1.0.0-Setup.msi` | exe + 8 dll（87 MB） | 装完直接能用（批注/橡皮/黑板/AI/PPT 全在） |
| `models-vosk.zip`（42 MB） | 解压到 exe 同级的 `models\` | 轻量中文识别，课堂够用 |
| `models-sensevoice.zip`（149 MB） | 同上 | 多语种（英/日/韩/粤），更准 |

用户在设置 →「语音」里可以直接填模型路径，也可以靠默认查找规则自动命中。
**两个模型二选一或都装**。

---

## 四、几个坑（都实测撞过）

### ① `onnxruntime.dll` 有两个版本，必须是 **17.0 MB** 那份

`stt/` 里同时躺着 v1.12.19（10.4 MB）和 v1.13.8（**17.0 MB**）。
"先到先得"会让结果**取决于目录遍历顺序** —— 同样的命令打出两个不同的包，
其中一个运行时才失败。`collect_models.py` 已按版本优先级取，并把冲突打印出来。

### ② `collect_models.py` 找 exe 的路径曾少一级

`STT` 指到 `…/amengboard/stt/`，exe 在 `…/src-tauri/target/release/`。
写死 `dirname(STT)/target/release` 会**静默产出没有 exe 的主包**。
现在改成逐级上溯 5 层。

### ③ 别指望 `cargo tauri build` 带资源

已在 §0.1 说明。要么像本文这样用 Advanced Installer 自管文件，
要么在 `tauri.conf.json` 的 `bundle.resources` 里显式声明。

### ④ `dist/` 和 `node_modules/` 也不是产物之外的垃圾

`dist/` 是前端构建结果（**已经被编进 exe 了**，不要再打进安装包），
`node_modules/` 是依赖，都不需要。

---

## 五、一句话速查

```
1) python tools/collect_models.py --out D:\dist\AmengBoard
2) 把 models\ 移走（留 exe + 8 dll，约 87 MB）
3) Advanced Installer：New MSI → 【产品】页加文件/文件夹 → 组件分主包与模型
4) Prerequisite 勾 WebView2（教室机勾 Offline）
5) Build → 在干净机器上验一遍
```

真机验完记得回来勾掉 `docs/打包验收清单.md` 里的项。
