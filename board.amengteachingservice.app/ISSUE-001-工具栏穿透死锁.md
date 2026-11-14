# ISSUE-001 · 批注模式下无法通过工具栏触发穿透

> 状态：已修复（M0 spike 阶段）
> 严重级别：**致命** —— 会导致程序被锁死，只能杀进程

---

## 一、问题描述

批注模式（批注层未穿透）下，点击工具栏上的「穿透」按钮**没有任何反应**。

进一步观察发现：不只是穿透按钮，**整个工具栏都点不动**。

---

## 二、根因分析

### 2.1 本质：一个循环依赖

```
穿透功能的作用    → 让批注层让路
触发它的按钮      → 长在工具栏上
批注层挡住工具栏  → 你就无法触发「让批注层让路」
                → 批注层永远挡着          ← 死锁
```

这不是实现错误，而是**架构层面的循环依赖**：把「解除阻塞」的开关放在了「被阻塞的对象」后面。

### 2.2 直接原因：视觉透明 ≠ 事件透明

启动日志给出了决定性证据：

```
[启动] ink  ex_style=0x08040198 layered=0 transparent=0 no_activate=1 tool_window=1
[启动] dock ex_style=0x00040118 layered=0 transparent=0 no_activate=0 tool_window=0
```

**`WS_EX_LAYERED` = 0** —— 说明 Tauri 在 Windows 上是用 **DWM** 实现透明的，**不是分层窗口**。

由此推出关键事实：

> **批注层虽然视觉上透明，但在 Windows 的鼠标命中测试上是「实心」的，会吃掉整个屏幕矩形范围内的所有点击。**

对比一下两种透明机制：

| 机制 | 视觉透明 | 事件透明 | 本项目的状态 |
|---|---|---|---|
| `WS_EX_LAYERED` + 透明像素 | ✅ | ✅（透明像素不参与命中测试） | ❌ 未使用 |
| DWM（扩展框架 / 合成） | ✅ | ❌ 命中测试仍然实心 | ✅ 当前使用 |

### 2.3 触发条件：Z 序

批注层与工具栏**都带 `WS_EX_TOPMOST`**。

> 同为置顶窗口时，`WS_EX_TOPMOST` 只保证它们都在普通窗口之上，**彼此之间谁在上面完全由 Z 序决定**。

于是判定链条成立：

| 环节 | 状态 | 后果 |
|---|---|---|
| 批注层是否全屏实心 | 是（DWM 透明） | 吃掉全屏点击 |
| 批注层是否穿透 | 批注模式下**否** | 事件不外放 |
| 批注层与工具栏的 Z 序 | 运行期决定 | 一旦批注层在上 → 工具栏死 |
| 工具栏能否自救 | 需先摸到它 | **循环依赖，走不通** |

**注意**：早期版本用「鼠标移入工具栏时抬升 Z 序」来兜底，但这个方案有个致命前提——**你得先能摸到工具栏**。如果一开始就被压死，自救路径根本不存在。这是本 issue 最需要吸取的教训。

---

## 三、涉及的相关代码位置

| 文件 | 位置 | 职责 |
|---|---|---|
| `src-tauri/tauri.conf.json` | `app.windows[]` | 两个窗口的 `transparent` / `alwaysOnTop` / `focus` / `decorations` 配置 |
| `src-tauri/src/win32.rs` | `punch_hole()` | **新增**：在窗口上挖洞（`SetWindowRgn`） |
| | `clear_hole()` | **新增**：恢复完整矩形区域 |
| | `raise_to_top()` | Z 序抢位（`SetWindowPos` + `HWND_TOPMOST`） |
| | `set_click_through()` | 穿透兜底实现（`WS_EX_TRANSPARENT`） |
| | `set_no_activate()` | 批注层不抢焦点（`WS_EX_NOACTIVATE`） |
| `src-tauri/src/lib.rs` | `sync_ink_hole` 命令 | **新增**：计算工具栏矩形并在批注层上挖洞 |
| | `raise_dock` 命令 | 抬升工具栏 Z 序 |
| | `set_click_through` 命令 | 穿透开关（官方 API） |
| | `place_windows()` | 启动时摆放窗口 |
| | `setup()` | 启动顺序：摆窗 → 挖洞 → 打印样式 |
| `src/dock.js` | `[data-ct]` 点击处理 | 穿透按钮 → `invoke("set_click_through")` |
| | `orb pointerup` | 工具栏拖动结束后 → `invoke("sync_ink_hole")` |
| | `pointerenter` / `focus` | 抬升 Z 序（兜底） |
| `src-tauri/capabilities/default.json` | `permissions` | `core:window:allow-set-ignore-cursor-events` 等 |
| `src-tauri/Cargo.toml` | `windows` features | 需 `Win32_Graphics_Gdi`（`SetWindowRgn` 依赖） |

---

## 四、依赖的判定条件

修复的有效性依赖以下条件同时成立：

1. **能取到两个窗口的 HWND** —— `WebviewWindow::hwnd()` 成功返回，否则挖洞无从谈起
2. **能取到窗口的位置与尺寸** —— `outer_position()` / `outer_size()` 返回物理像素坐标
3. **坐标系转换正确** —— `SetWindowRgn` 使用**相对窗口左上角的客户区坐标**，需要 `dock 坐标 − ink 坐标`
4. **批注层确实铺满主显示器且左上角在原点** —— 否则上述减法的基准不对（当前 `place_windows()` 保证这一点）
5. **`SetWindowRgn` 对 WebView2 承载的窗口有效** —— 它是窗口级操作，与内容无关，理论上成立，但仍需实测
6. **工具栏窗口矩形覆盖所有可交互元素** —— 挖洞挖的是整个 dock 窗口矩形，弹窗也在其内

---

## 五、解决方案

采用三层防御，从「根治」到「兜底」：

### 第 1 层（根治）：在批注层上挖洞

**原理**：用 `SetWindowRgn` 把批注层的窗口区域设为「全屏 − 工具栏矩形」。这块区域在命中测试上**根本不存在**，鼠标事件自然落到工具栏上。

**关键是它绕开了 Z 序** —— 不再需要「抢」，因为那本来就不是批注层的地盘。

```rust
// win32.rs
pub fn punch_hole(ink: isize, x: i32, y: i32, width: i32, height: i32) {
    const BIG: i32 = 32767;
    let full = CreateRectRgn(-BIG, -BIG, BIG, BIG);   // 代表整窗
    let hole = CreateRectRgn(x, y, x + width, y + height);
    CombineRgn(Some(full), Some(full), Some(hole), RGN_DIFF);  // 整窗 − 洞
    SetWindowRgn(hwnd_of(ink), Some(full), true);
}
```

**注意**：`SetWindowRgn` 成功后区域归系统所有，不要再手动释放。中间的 `hole` 需要自己 `DeleteObject`。

**调用时机**：
- 启动完成、工具栏定位之后（`setup()`）
- 工具栏被拖动之后（`dock.js` 的 `orb pointerup`）

### 第 2 层（保险）：Z 序抬升

保留 `raise_to_top()`，在启动摆放窗口后调用一次。用于覆盖挖洞失效的极端场景。

### 第 3 层（逃生）：预留全局快捷键

若前两层都失效（例如挖洞对 WebView2 窗口无效），需要一个**不依赖屏幕点击**的入口。计划用 `tauri-plugin-global-shortcut` 注册一个组合键强制切换穿透。

> 本层尚未实施，等第 1 层实测结果出来再决定是否需要。

---

## 六、备选方案与取舍

| 方案 | 原理 | 评价 |
|---|---|---|
| **挖洞**（当前采用） | `SetWindowRgn` 让区域从命中测试消失 | 根治、与 Z 序解耦；代价是工具栏矩形内无法批注 |
| Z 序抢位 | `SetWindowPos(HWND_TOPMOST)` | 治标；有循环依赖，单独使用会死锁 |
| `WS_EX_LAYERED` + 色键 | 让透明像素不参与命中测试 | 会与 Tauri 的 DWM 透明打架，风险高 |
| 子类化 `WM_NCHITTEST` 返回 `HTTRANSPARENT` | 在窗口过程里放行指定点 | 干净但要替换窗口过程，与 wry 的消息循环冲突风险大 |
| 缩小工具栏窗口到贴合内容 | 减少「实心」面积 | 治标不治本，工具栏仍可能被压 |

---

## 七、验证方法

启动后按顺序检查：

1. **启动日志**应出现「已为工具栏在批注层上挖洞」
2. **批注模式下直接点工具栏按钮** —— 应立刻有反馈（这是本 issue 的核心验收点）
3. **点「穿透」按钮** —— 批注层应放行点击，能点到桌面图标
4. **拖动工具栏到别处** —— 新位置依旧可点（验证 `sync_ink_hole` 在拖动后重新执行）
5. **在工具栏矩形内尝试批注** —— 预期**写不上字**（这是挖洞的已知代价，属于设计取舍）

---

## 八、方案修正（v2）—— 改用 owner 层级，放弃挖洞

### 修正原因

挖洞虽然能让工具栏可点，但它是**绕过问题而非解决问题**：

- 它是"在批注层身上开个口子"，属于补丁，不是层级关系的正确表达
- 代价明显：被挖掉的矩形（440×260）内**无法批注**
- 一旦工具栏移动，就要重新挖洞，状态需要持续同步

### 正解：用 Windows 的 owner 机制建立确定的阶梯

期望的层级是：

```
Z top     工具栏（dock）
          批注层（ink）
Z bottom  其他窗口
```

Windows 有一条现成的机制保证这个顺序：

> **附属窗口（owned window）永远显示在它的 owner 之上。**

把 dock 设为 ink 的 owned window，这个顺序就由**系统保证**，不需要运行期反复抢 Z 序，也不需要挖洞：

```rust
// win32.rs
pub fn set_owner(owned: isize, owner: isize) {
    SetWindowLongPtrW(hwnd_of(owned), GWLP_HWNDPARENT, owner);
}
```

在 `setup()` 摆放完窗口后调用一次：

```rust
win32::set_owner(dock_hwnd, ink_hwnd);
win32::raise_to_top(dock_hwnd);   // 再抬一次，保证初始状态立刻正确
```

### 为什么这样就够

| 层级 | 保障机制 |
|---|---|
| 工具栏在批注层之上 | owner 机制（系统保证） |
| 批注层在其他窗口之上 | `WS_EX_TOPMOST` |
| 工具栏在其他窗口之上 | `WS_EX_TOPMOST` |

三者叠加，正好得到期望的阶梯。`WS_EX_TOPMOST` 负责"整组压住普通窗口"，owner 机制负责"组内谁在上"。

### 保留的部分

挖洞的代码（`punch_hole` / `clear_hole` / `sync_ink_hole` 命令）**保留但不自动调用**，作为极端情况下的备选手动手段。

`raise_to_top()` 也保留，用于 owner 设置完成后的初始化。

---

## 九、新增的诊断手段

新增命令 `diagnose_owner`，它做一件很直接的事：

**取工具栏实际可见区域中的一点，调用 `WindowFromPoint`，看 Windows 认为那个点归谁。**

```rust
pub fn window_at(x: i32, y: i32) -> isize {
    WindowFromPoint(POINT { x, y }).0 as isize
}
```

输出示例：

```
✅ 工具栏可点
探测点 (1830, 1020)
期望 dock = 0x1a0234
实际命中  = 0x1a0234
ink       = 0x2b0568
dock.owner = 0x2b0568     ← 等于 ink 即表示 owner 关系已建立
```

这比推断 Z 序可靠得多——**它问的是 Windows 本身**。同时输出 dock 的 owner 句柄，可以直接核对 `set_owner` 是否生效。

---

## 十、附带修复：工具切换没有生效

**现象**：选中「选择」或「橡皮」后，批注层的行为仍然是「笔」（一直画线）。

**原因**：spike 早期的 `ink.js` **根本没有"当前工具"这个概念**，不管工具栏选了什么，`pointermove` 一律画线。工具栏的选择状态只存在于 dock 窗口内部，从未广播出去。

**修复**：

1. `dock.js` 在工具切换时广播事件
   ```js
   emit("tool-change", current);
   ```
   并在启动时补发一次初始工具，避免批注层不知道初始状态。

2. `ink.js` 监听该事件，维护 `tool` 状态，并按工具分流行为：

   | 工具 | 行为 |
   |---|---|
   | `pen` | `source-over` + 3px 画线 |
   | `eraser` | `destination-out` + 44px 擦除 |
   | `select` | 不绘制（仅证明事件到达本层） |

3. `ink.js` 的 HUD 增加一行「当前工具」显示，便于肉眼确认状态是否同步。

**这条是独立的 bug**，与层级问题无关，但在测试时容易被误认为是层级导致的操作失效。

---

## 十一、遗留问题

- 工具栏若被拖到副显示器，需要重新评估坐标系与 owner 关系
- 「工具栏窗口矩形内无法批注」的取舍问题，在 owner 方案下**已经不存在**（不再挖洞）
- 若目标环境存在第三方 TOPMOST 窗口（任务管理器、锁屏等），需要验证 owner 阶梯是否依然稳定
