# AmengBoard · AI 面板与联网能力 · 已解决清单

> 整理时间：2026-09-25（覆盖 12.16–12.22.3）
> 范围：AI 联网搜索 / 文件写入 toolcall / AI 面板模型选择下拉
> 整理：酒狐

## 📌 总览

| 模块 | 已解决问题 | 状态 |
|------|-----------|------|
| 联网搜索 | Bocha 替换 DDG、TorF 开关、关态门控 | ✅ 已构建 · ⏳ 真机验 |
| 文件写入 | 真 toolcall、GitHub-Markdown、路径白名单 | ✅ 已构建 · ⏳ 真机验 |
| 模型解析 | DSML 格式兼容（雷老师中转站） | ✅ 已构建 · ⏳ 真机验 |
| 模型下拉 | 超框(滚动条方案)、按厂商折叠、黑焦点框、滚动条可见 | ✅ 已构建 · ⏳ 真机验 |
| 触点检测 | 触点尺寸读取+可视化、最小触点尺寸滑块去噪、与多点共存可切换(both/and-or) | ✅ 已构建 · ⏳ 真机验 |
| 语音输入 | Vosk 前端接线：麦克风按钮+录音胶囊(mic/计时/✕/✓)、partial 覆盖输入框、懒加载 prepare、**首次启动后台搬运模型 + 专用清单文件 `speech-model.json`、打勾兜底 last-partial**、**喂 Vosk 前 ×32768 拉回 int16 尺度（关键修复）** | ✅ 已构建 · ⏳ 真机验 |
| 语音模型设置弹窗 | 首启检测中文目录 → 弹窗(输入框+确认键)选定第三方目录(默认 D:\.amengboardthird) → 窗口内进度条搬运 → 清单记 chosenDir；toast 升级图标 InfoBar 风 | ✅ 已构建 · ⏳ 真机验 |
| 语音纠错子代理 | 打勾后把识别文本交给当前 AI 模型润色（去空格+正语序+还原意图，似千问自动纠错）；输入框浮「纠错中…」；失败降级原文 | ✅ 已构建 · ⏳ 真机验 |

---

## 一、AI 联网与工具调用（12.17–12.21）

### 12.17 DuckDuckGo → Bocha + 真 toolcall 写文件
- **问题**：DDG 用不了；写文件此前走被弃用的围栏块伪实现。
- **修法**：联网搜索改调 **Bocha API**（`POST /v1/web-search`，Bearer）；配置独立存 `Websearch.json`（`{"Bocha":[base_url...,"sk-..."]}`）；写文件升级为注册 `write_file` toolcall（弃用旧围栏实现）。
- **成本**：流式两段式——首轮带 `tools` 边流边推 token；有工具则执行后补一轮不带 `tools` 终答。

### 12.18 联网改为 TorF 开关、默认关
- **问题**：「联网」曾被做成发送按钮。
- **修法**：`ai.html` `#btnSearch` 改成豆包风胶囊开关，默认 `.off`；`searchOn` 默认 `false`，`send()` 用 `forceWeb: searchOn`。

### 12.19 写文件 toolcall 修复 + GitHub-Markdown
- **问题**：写文件仍走被弃用旧实现；缺 GitHub 风格 Markdown 渲染。
- **修法**：清理旧实现，统一走 `write_file` toolcall；`marked@18`(GFM) + `dompurify@3` 渲染 AI 回复。

### 12.20 DSML 格式解析
- **问题**：`deepseek-flash`（雷老师中转站）把工具调用吐成 DSML 标签
  `<｜｜DSML｜｜ parameter name="k">v</｜｜DSML｜｜ parameter>`，
  旧解析器只认 Claude 风 `<parameter>`，参数全丢、文件没写。
- **修法**：`parse_text_tool_calls` 重写——直接按 `name="k"` 属性抽参，值终点优先 DSML 关闭标签、次之 `</parameter>`、再之 `<` 兜底，通吃两种风格。

### 12.21 关态门控 + 路径白名单修正
- **问题**：关了联网开关仍能调 `web_search`；写文件 `is_under_allowed` 因路径未 canonicalize 误拦。
- **修法**：三重保险
  1. `tools` 仅 `force_web` 为真时含 `web_search`；
  2. 文本兜底对 `web_search && !force_web` 跳过；
  3. 关态追加 system「请勿调用 web_search」；
  4. `is_under_allowed` 用 `canonicalize` 收录真实路径防重定向误拦。
- **构建**：遇 LNK1104（exe 残留占用）→ PowerShell `Stop-Process -Force` 清残留后重链即过。

---

## 二、AI 面板模型选择下拉（12.22–12.22.3）

### 12.22.1 超框根因与修法（滚动条方案）
- **根因**：`.ddMenu` 默认向下展开，模型按钮在窗口最底部 → 下沿超出面板，被 `.panel{overflow:hidden}` 裁掉。
- **第一版误修**：改成 `.up` 向上弹 → 被 A萌菌 纠正「不超出可以用滚动条解决的」。
- **最终修法**：向下展开 + **动态限高**。`openModelMenu()` 用 `getBoundingClientRect()` 取「面板底边 − 菜单顶边」剩余空间，÷ `--ai-scale` 还原（`.panel` 用 `transform:scale` 承接缩放），设为 `menu.style.maxHeight` → 超出滚动、绝不溢出。
- ⚠️ **教训**：动态限高**不能设保底下限**——下限 > 剩余空间时必被 `overflow:hidden` 裁（见 12.22.3）。

### 12.22.2 按厂商折叠分组（accordion）
- **旧**：平铺「厂商标签 + 模型」。
- **新**：按厂商拆 `.ddSection`，每个厂商一个可点折叠头（厂商名 + 未配 key 提示 + chevron），点一下展开/收起；`modelExpanded` 集合首次**只展开当前选中模型所在厂商**，其余收起。

### 12.22.3 截图二轮修复（A萌菌 真机截图暴露）
- **① 黑粗焦点框**：焦点环规则漏 `.ddBtn` → WebView2 默认黑色 outline（触摸点击必触发）。
  修：`.ddBtn:focus/:focus-visible { outline:2px solid var(--focus-color); outline-offset:1px }`（统一 accent 绿环）。
- **② 菜单底被裁 + 滚动条隐形**：`Math.max(140, avail)` 强制下限撑出面板 + WebView2 默认覆盖式滚动条触摸下隐形。
  修：maxHeight 去下限（`Math.max(0, avail)` 恰占满剩余空间绝不越界）+ `.ddMenu` 自定义 6px 滚动条（`--stroke-control` 圆角 thumb，hover 加深为 `--fg-secondary`）。
- **构建**：新 bundle `ai-BXoHrvsV.js`，`cargo build --release` 零 warning；字节级校验：含 `ddBtn:focus` / `ddMenu::-webkit-scrollbar`，`Math.max(140` 已从产物消失。

---

## 三、触点大小检测与最小触点尺寸滑块（12.23）

### 12.23 触点检测做进去 + 最小触点尺寸滑块（现场可调）
- **背景**：C1 待实测——红外屏是否上报接触面积未知。现状 `pointerInfoOf()` 已读 `width/height/pressure`，但缺「最小阈值过滤」与「现场可见读数」。
- **改动**：
  - `theme.js` 加 `minTouchSize:12`（px，0–200），走三层配置优先级。
  - `settings.html` 橡皮卡片加**最小触点尺寸滑块** `rngMinTouch`，`settings.js` 引用 + syncUI + bindSlider（拖动实时广播、松手落盘）。
  - `ink.js` 加 `touchValid(p)`（真上报 w/h>1 且 最大边≥minTouchSize）；`palmContactArea()` 只累加通过它的触点 → **抗伪触点/噪声**。
  - **检测可视化**：调试窗 HUD 新增「触点尺寸」行，`updateHudTouch()` 实时显示每个触点 `w×h@压力`，被过滤标 `(x)` + 有效计数——教室机先开调试窗看实值再定阈值。
  - 标定日志补打 `最小触点 / 有效触点`。
- **取舍（已升级为全局去噪层）**：原方案只过滤「面积」判定、不动几何多点；**用户要求「最小触点」与「多点」必须共存可切换**，故升级——`validPointers()` 先过 `touchValid`，`palmBoundingBox(valid)` 与 `palmContactArea()` 共用，三模式（contacts/area/both）均生效；`both`+`and/or` 让两种信号可组合。✅ 已完成可勾。

---

## 四、构建 / 调试铁律（沉淀，防复发）

1. 改前端 → `pnpm build` → `cargo build --release`（须见 `Compiling amengboard`；只 `Finished` = 前端旧的）。
2. 杀进程用 PowerShell `Stop-Process -Force`（Bash `//F` 不转 `/F` → LNK1104 锁 exe）。
3. `custom-protocol` feature 必须默认开，否则 release 造出开发版连 vite devUrl。
4. 面板内浮层超框优先「动态限高 ÷ scale + 可见滚动条」，**不翻方向**；限高**禁设保底下限**。
5. WebView2 弹层/按钮必须显式配焦点环（触摸点击必触发 outline），否则吃默认黑框。
6. `transform:scale` 缩放下 `getBoundingClientRect` 返回视觉(已缩放)坐标，算 max-height 须 ÷ scale 还原。
7. **凡新建窗口，label 必须同步进 `capabilities/default.json` 的 `windows`** —— 漏了则该窗口里 core 命令（`destroy()`/`listen()` 等）全部被 ACL 静默拒绝，现场只剩「按钮点不动/进度不动」（12.26 speechsetup 实锤）。
8. **CSS `display:flex` 会盖过 `hidden` 属性的 UA `display:none`** —— 有 `display:*` 的元素一律配 `[hidden]{display:none!important}` 兜底，否则「空错误条」「完成后的进度条」关不掉。
9. **Vosk `accept_waveform_f` 期望 int16 幅度 [-32768, 32767]，不是 [-1,1]** —— 源码 `Recognizer::AcceptWaveform(const float*)` **原样拷贝、不归一化**，与 `char*`/`short*`（PCM 16-bit）同域。喂 [-1,1] 归一化 float 会小 32768 倍 → Vosk 听来是静音 → 结果恒空（`{"partial":""}` / `{"text":""}`）。归一化音频喂 `_f` 前**必须 ×32768**。

---

## 五、待真机验证（300% 触屏）

- [ ] 联网开关关 → 不再自联；开 → Bocha 返回结果
- [x] 触点检测·共存可切换：最小触点尺寸已升级为全局去噪层，与多点(contacts/area/both)共存，`both`+`and/or` 已落地（待真机验手感）
- [ ] 触点检测：开调试窗看实机触点 w/h/pressure 读数；调 `minTouchSize` 去噪效果；切 contacts/area/both 三种方式 + and/or 组合确认手掌判定符合预期
- [ ] `write_file` 真落盘（桌面变量展开 `%USERPROFILE%` / `%Desktop%`）
- [ ] DSML 格式调用精确匹配、落盘
- [ ] Markdown（含 GitHub 风）暗色排版观感
- [ ] 模型下拉：向下不超框(超出滚动)、滚动条可见可拖、各厂商可折叠、当前厂商默认展开、模型按钮焦点环为绿而非黑
- [ ] 折叠 + 滚动条在 300% 下坐标正确（÷ `--ai-scale` 还原）
- [ ] 语音模型弹窗三连修（六）：完成键可点、无多余 UI、装完设置页记录实时更新
- [x] 语音识别出字已验证（12.26，A萌菌 真机确认，int16 尺度 ×32768 修复生效）
- [ ] 语音纠错子代理（九）：打勾后自动润色，输入框显示「纠错中…」→ 文本变通顺

---

## 六、语音模型存放位置弹窗三连修（12.26，A萌菌 实测截图）

| 现象 | 根因 | 修复 | 勾 |
|---|---|---|---|
| 完成点不动 | `speechsetup` 窗口不在 capabilities `windows` 列表 → `destroy()` 被 ACL 拒绝 | 加进 windows + `core:window:allow-close/allow-destroy`；JS 侧 destroy 失败兜底 close + 落日志 | [x] |
| 多余 UI（空红错误条 + 完成后 0% 进度条同屏） | `.err/.progressArea/.doneArea` 的 `display:flex` 盖过 `hidden`；listen 也被 ACL 拒 → 进度永远 0% | `[hidden]{display:none!important}` 兜底；进度监听失败落日志 | [x] |
| 记录没更新 | 后端清单其实已写对（`chosenDir: D:\.amengboardthird` 铁证），但设置页开着没人通知它刷新 | 设置页监听 `setup-done` → 实时刷新「当前模型位置」+ 提示「记录已更新」 | [x] |

另：安装成功后恢复输入框可用（之前一直灰着像卡死）。

---
## 七、语音识别结果未进输入框（extract_text 键名坑，12.26 续，A萌菌 实测）

| 现象 | 根因 | 修复 | 勾 |
|---|---|---|---|
| 调整模型位置后，识别结果仍不进输入框（录音全程框空、点✓也无字） | `extract_text()` 只认 Vosk 结果 JSON 的 `"text"` 键，但 `vosk_recognizer_partial_result()` 返回的键是 **`"partial"`**（见 `stt/vosk-win64-0.3.45/vosk_api.h` line 269）。后果：① 增量结果永远空串 → 录音中收不到实时字；② `last_partial` 兜底缓存永远填不进 → 点✓后若 `final_result` 因无句末边界返回空串，整条退化成空文本 | `extract_text` 两个键都认（优先 `text`，其次 `partial`）。日志铁证：模型已就绪 `D:\.amengboardthird\vosk\vosk-model-small-cn-0.22`、采音已启动 48k/2ch/f32，但整段录音无任何 final/partial/error → 确认是解析层把文本吞了，非模型/音频链路问题 | [x] |

---

## 八、★语音识别恒空真因：Vosk 要 int16 幅度，喂了归一化 [-1,1]（12.26 续4，A萌菌 实测日志 + Vosk 源码双铁证）

| 现象 | 根因 | 修复 | 勾 |
|---|---|---|---|
| 麦克风工作（任务栏提示占用）、音频持续流入（10 秒、17 万样本喂入 Vosk），但识别结果**恒为空**（`partial`/`text` 全 `""`、partial 产出=0） | Vosk `accept_waveform_f` **原样使用 float、不做归一化**（源码 `Recognizer::AcceptWaveform(const float*)`），与 `char*`/`short*` 同域，期望 **int16 幅度 [-32768, 32767]**。我们喂的是 [-1,1] 归一化 float（日志实测 `peak≈0.06~0.11`），**小 32768 倍 → Vosk 视作静音 → 恒空** | `run_capture` 喂 Vosk 前把 `pcm16k` 逐样本 `*= 32768.0` 拉回 int16 尺度；同时 32-bit int PCM 防御（`SampleKind::I32`）保留 | [x] |

**铁证链**：
1. `vosk_api.h`：`accept_waveform_f` 注释为 "Same as above"（与 `char*`/`short*` 的 **PCM 16-bit** 同域）。
2. `recognizer.cc`：三个重载都把数据**原样**塞进 Kaldi feature pipeline，无任何缩放。
3. 实测日志：`本批 RMS=0.000002~0.048`、`peak=0.0000~0.1139`（**归一化尺度**）+ 全程 `{"partial":""}` → 幅度与症状完全吻合。

---

## 九、语音纠错子代理（打勾后自动润色，12.26 续5）

**背景**：修好 int16 尺度后识别已能出字，但 Vosk 小模型质量有限（错字、语序乱、碎空格）。例：识别出「在 呀 而且 一个 测试 文件 请 你 帮 我 写 一份 测试 文静 到 著名」，实际意图是「请帮我写一个测试文件到桌面」。

**方案**：打勾（✓）后自动把识别文本交给当前 AI 模型做「去多余空格 + 修同音错别字 + 正语序 + 还原意图」，像千问 App 的自动纠错。

| 环节 | 实现 |
|---|---|
| 后端 | 新命令 `ai_polish(text, model_override)`：复用 AI 面板 provider/model/key，**非流式** POST `/chat/completions`（temperature 0.2），提示词 `AI_POLISH_PROMPT`；`api_type=responses` 走 `/responses`；空结果/失败退回原文 |
| 前端 | `speech-final` 里识别到文本即调 `polishSpeech()`；输入框浮出「纠错中…」胶囊；**仅当用户未改动输入框时才替换**；失败保留原文并（每会话一次）轻提示 |
| 触发 | 仅 ✓ 打勾（✕ 取消因 `discardFinal` 提前返回，天然不触发） |

**设计取舍**：复用当前模型（零额外配置）；不加设置开关（保持最简）；纠错为「尽力而为」，任何失败都降级为原文，绝不阻塞用户。

### 12.26 续6 修正（A萌菌 实测反馈）

| 问题 | 真因（实测） | 修复 |
|---|---|---|
| 纠错从未成功（日志 `解析响应失败：EOF`） | `deepseek-flash` 是**慢速思考模型**，遇到乱文本实测要 **98.1s**，超过原 30s 超时 → body 没读完 → 空串 → EOF 报错。**不是违禁词拦截**（DeepSeek 遇敏感词只礼貌拒绝，仍返回 200+JSON；`deepseek-chat` 同任务仅 0.7s） | 超时 30s→**120s**；加耗时日志；**疑似拒绝作答**（含「我不能/无法协助/抱歉/违反」）或空结果 → 保留原文 |
| 「纠错中」位置离谱 | 原设计浮在输入框右上角 | 改为：打勾后**录音胶囊保留，原 ✓/✕ 位置换成转圈**（`.recPill.processing`），识别定稿 + 纠错完成后再收起 |

**关键认知**：`deepseek-flash` 是慢速思考模型；纠错这类短任务应优先用快模型。

**待办（方向已定）**：识别质量差的**根源在 ASR**（Vosk 小模型把「请帮我写一个测试文件到桌面」识成含「死刑/奸杀」的乱码），计划换 **sherpa-onnx**（FunASR 系，纯 ONNX，C API + Rust crate）：SenseVoice-small-zh ~150MB（中文最强、自带标点）或 streaming-paraformer-zh-en ~70MB。

---

_整理：酒狐 · 2026-09-25（12.26 续6 更新）_
