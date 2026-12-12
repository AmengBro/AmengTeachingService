# ISSUE-003 · 退出 PPT 放映后穿透没有自动恢复，整台电脑点不动

> 状态：已修复（2026-12-02）
> 严重级别：**致命** —— 退出放映后批注层变成全屏实心，所有点击被它吃掉，
> 用户必须手动点一下悬浮球才能重新操作电脑（用户原话）。
> 关联：ISSUE-001（工具栏穿透死锁）· ISSUE-002（失焦时 DWM 标题栏）

---

## 一、问题描述

进入 PPT / WPS 放映、**退出放映**（Esc、翻页器「退出放映」、dock 的退出按钮都算）：

- 悬浮球 / 工具栏回来了，但**批注层仍然实心**；
- 桌面、PPT 编辑界面、任何其他程序**点不动**——点击全落在批注层上；
- 在悬浮球上**点一下**，立刻恢复正常。

进放映时 ink 一定会被 `hide`，退出时再 `show` —— 也就是**每次退出放映都会踩到**，
与是否真的用笔写过字无关。

**预期**：退出放映 = 回到"正常用电脑"，穿透必须自动打开，不需要用户再点一次。

---

## 二、现场证据

`docs/amengboard.log`（2026-10-30，一次真实放映，节选）：

```
04:07:13 [PPT] 本次放映使用内置批注器 = true     ← 用户点了「内部批注器」
04:07:18 [PPT] 本次放映使用内置批注器 = false    ← 又关掉了（当时还是可切换的旧版按钮）
04:07:20 [挖洞] ink 挖掉 1890,2100 60×60          ← 球还是收起的（60×60）
04:07:20 [PPT] 状态：放映=true … 判定=none        ← 放映判定抖动
04:07:21 [PPT] 状态：放映=false … 判定=none
04:07:21 [PPT] 退出放映态
04:07:21 [挖洞] ink 挖掉 3698,1864 168×168        ← 退出边沿把隐藏的球 show 回来（168×168）
        （中间 14 秒：日志里没有任何 [穿透] 命令 —— 这段时间电脑是死的）
04:07:34 [标题栏看门狗] dock 进入前台              ← 用户点了一下悬浮球
04:07:35 [穿透] enable=true → ex_style=0x080C00B8  ← 点球之后穿透才被打开
04:07:35 [挖洞] ink 挖掉 3065,1864 801×168        ← 球展开成工具栏（801×168）
```

关键信息：
1. 退出放映这条路径上一次 `set_click_through` 都没有；14 秒后用户点球，才出现
   唯一一条 `[穿透]` 命令，并把球从 60×60 展开到 801×168 —— "点一下悬浮球"这个
   动作本身就是唯一一次把穿透重新打开的操作。
2. 这次会话里批注器在退出前已经是 **false**（ink/dock 都处于隐藏态）。
   也就是说，问题**不需要用户用笔写字**就能复现：只要 ink 经历过
   `hide → show`，穿透位就会丢。

---

## 三、根因（两层，必须都修）

### 3.1 后端：tao 的 `show()` 会整体重写 `GWL_EXSTYLE`，把穿透位抹掉

批注层在 Windows 上**视觉透明 ≠ 事件透明**（见 ISSUE-001）：Tauri 的透明走
DWM，命中测试仍是实心。真正的"让点击穿过去"靠的是手工加的
`WS_EX_TRANSPARENT | WS_EX_LAYERED`（`win32::set_click_through`）。

问题出在 tao 的窗口实现（`tao-0.35.3/src/platform_impl/windows/window_state.rs`）：

```rust
pub fn set_window_flags<F>(mut this: MutexGuard<'_, Self>, window: HWND, f: F) {
    let old_flags = this.window_flags;
    f(&mut this.window_flags);
    let new_flags = this.window_flags;
    drop(this);
    old_flags.apply_diff(window, new_flags);   // ← 只要 flags 变了就进来
}
```

`apply_diff()` 的末尾（同文件 ~L427–441）会按 **tao 自己那份 `WindowFlags`**
重新算整套 `GWL_STYLE / GWL_EXSTYLE`，然后：

```rust
SetWindowLongW(window, GWL_STYLE,   style.0   as i32);
SetWindowLongW(window, GWL_EXSTYLE, style_ex.0 as i32);
```

而 `to_window_styles()` **根本不知道**我们手工加的 `WS_EX_TRANSPARENT |
WS_EX_LAYERED`（只有 `IGNORE_CURSOR_EVENT` 才会加这两个位）。于是任何一次
`set_window_flags` 都会把这套位**整体覆盖**掉。

`show()` 恰好一定会改变 `VISIBLE` 位：

- `tao::Window::set_visible(visible)` → `WindowState::set_window_flags`（同文件 L164）；
- 进放映 `hide()`：穿透位被抹掉，但窗口**看不见**，没有影响；
- 退出放映 `show()`：穿透位被抹掉，而窗口**立即可见** ⇒ 全屏实心 ⇒ 电脑点不动。

**为什么以前没发现**：程序启动时 `show` 是 tauri 建窗的一部分，dock.js 在页面
加载后马上又下发了一次 `set_click_through(true)`，正好把位补回来了。而 PPT
退出这条路径是"运行期 hide → show"，没有任何后续补刀，问题就暴露了。

> 同一个坑的另一个入口：`capture_screen()` 在 WDA 不可用时走
> 「hide → 截图 → show」兜底，同样会把穿透位抹掉（截完图批注层变实心）。
> 本次一并修了。

### 3.2 前端：退出放映时工具/穿透状态没有任何收敛

即使窗口位没被抹掉，退出放映时前端的意图本身也可能是"不穿透"：
放映期间用户切到**笔 / 橡皮**写字，`current = pen`、`clickThrough = false`。
退出边沿 `applyPptState(false)` 只还原了置底状态、去掉了
`ppt-hide-toolbar`，**完全没碰穿透**。

用户点悬浮球为什么能好：
- 球是收起态时，点一下 = 展开，`wantThrough = !!settings.autoThrough`
  （默认 true）⇒ 下发穿透；
- 球是展开态 + 笔时，点一下 = 收起，`keepWriting = true` ⇒ 仍然不穿透
  （这就是为什么有的用户点一下没用、要点两下——本次一并收敛）。

---

## 四、修复

### 4.1 后端（`src-tauri/src/lib.rs` / `win32.rs`）

| 改动 | 说明 |
|---|---|
| `static INK_CLICK_THROUGH` | 后端记账「穿透期望态」，默认 `true`（宁可穿透也不能挡住电脑） |
| `apply_click_through_to_ink(app, enable, reason)` | 把期望态落到 ink：穿透位 + `set_no_activate` + `strip_caption`（同一次重写会一起丢 TOOLWINDOW / 写回 WS_CAPTION） |
| `set_click_through` 命令 | 先记账再下发，日志格式保持 `[穿透] enable=…` 不变 |
| `apply_annotator_visibility(true)` | **显示 ink/dock 与补穿透一起丢进 `run_on_main_thread` 顺序执行**（见下） |
| `capture_screen()` 的 hide→show 兜底 | 对 ink 补回 |
| 样式看门狗（1.5s） | 比对 `win32::is_click_through` 与期望态，不一致就补回（最终一致兜底；前 4 秒与隐藏态跳过） |

**为什么必须进主线程顺序执行**：`ppt.rs` 的放映探测在后台线程，`w.show()`
会通过 `tauri-runtime-wry::send_user_message` 往主线程 **post 消息异步执行**。
如果 show 之后立刻补刀，补刀会**先**落地、随后又被 show 的样式重写抹掉。
放进 `run_on_main_thread` 后，主线程上 `show()` 走同步快路径（tao 的
`ThreadExecutor` 在事件循环线程内直接执行），返回时样式已写完，紧接着补刀
才是确定的。

### 4.2 前端（`src/dock.js`）

`applyPptState` 的**退出边沿**新增 `forcePassThroughAfterShow()`：

```js
current = "select";        // 「穿透开 = 选择」不变式
panel = null;
clickThrough = true;
render();
invoke("set_click_through", { enable: true });
emit("tool-change", "select");
emit("click-through", true);
emit("ink-visible", false); // 让路 = 隐藏批注（再选笔会重新显出来）
syncHole();
```

语义是**强制让路**，不是"恢复放映前"：退出放映就该回到正常操作电脑的状态，
不能把"笔还亮着但点不动"这种自相矛盾的状态留给用户。进放映的分支**不调**，
避免把刚进放映的批注也强制让路。

前后端两层是互补的：
- 只修前端：现场那条日志（球收起 / 选择工具 / 期望态本来就是 true）里，
  窗口位仍然被 `show()` 抹掉；前端事件若晚到或被 250ms 去抖吞掉，
  就得等看门狗 1.5s 后才兜底 —— 中间仍有一段时间电脑点不动。
- 只修后端：用户用笔写完退出时，期望态本身就是 false，补回去仍然不穿透。

---

## 五、验证

静态探针（不依赖运行环境，随时可跑）：

```
node tools/verify_ppt_exit_clickthrough.mjs   # 19 passed
node tools/verify_ppt_annotator_oneway.mjs    # 17 passed
node tools/verify_pager_ux_fixes.mjs          # 28 passed
node tools/verify_panel_collapse.mjs          # 全部通过
```

**运行时端到端探针**（2026-12-02 实跑，**12/12 通过**）：

```
node tools/verify_ppt_exit_runtime.mjs --yes
```

它额外起一个实例，用 CDP 在 dock 页面里真实走一遍
「进放映 → 退出 → 笔模式进放映 → 退出」，不打开 PPT。输出（节选）：

```
dock 注册了 ppt-state 监听器                          OK
进入放映：工具栏隐藏（ppt-hide-toolbar）               OK
默认选择态退出：球回到穿透样式                         OK
退出后工具收敛为「选择」                               OK
笔模式退出：球也回到穿透样式（强制让路）                 OK
笔模式退出后工具收敛为「选择」                         OK

[穿透] 窗口重新显示后补回，enable=true → ex_style=0x080C00B8   ← 后端补刀
[穿透] enable=true → ex_style=0x080C00B8                     ← 前端让路
[穿透] 窗口重新显示后补回，enable=false → ex_style=0x08040098  ← 笔模式：先按期望态（不穿透）
[穿透] enable=true → ex_style=0x080C00B8                     ← 退出时强制让路
```

`0x080C00B8` 同时含 `0x20`（`WS_EX_TRANSPARENT`）与 `0x80000`
（`WS_EX_LAYERED`）——这是"真的能穿透"的位级判据，不是看 UI 猜。
⚠️ 该探针需要临时给 `tauri.conf.json` 加 WebView2 调试端口并重新构建，
详细前置条件写在脚本头部；正式构建**不带**调试端口（已验证产物中没有
`remote-debugging-port` 字样）。

构建：`pnpm build` → `cargo build --release`（exit 0，仅两条既有 warning）。

真机验收（建议按顺序）：

- [ ] 进放映 → 点「内部批注器」→ 用笔写几笔 → Esc 退出 ⇒ **不点球**，直接点桌面图标能打开
- [ ] 同上，但退出前先把球收起（笔模式收起）⇒ 退出后同样能直接操作电脑
- [ ] 进放映后**不用**批注器，直接 Esc 退出 ⇒ 能直接操作电脑
- [ ] 退出后用**框选截图**（走 hide→show 兜底时）⇒ 截完图仍能直接操作电脑
- [ ] 日志应出现 `[穿透] 窗口重新显示后补回，enable=true …`（或前端那条 `[穿透] enable=true`），
      且**不再**需要出现"用户点球之后才补上"的 14 秒空窗
- [ ] 反复进出放映 5 次：悬浮球位置 / 置底策略 / 翻页器都正常，不闪

---

## 六、教训

1. **`show()` 不是"只改可见性"的无害操作**。tao 会借这次调用整体重写
   窗口样式；任何手工设置的 `GWL_EXSTYLE / GWL_STYLE` 都必须视为"会被清空"，
   在每次 `show()` 之后重新下发。
2. **跨线程调 Tauri 窗口 API 是异步的**（`send_user_message` → 主线程事件队列）。
   "show 完立刻补一刀"这种依赖顺序的代码，必须整体丢进 `run_on_main_thread`，
   否则补刀会跑在 show 前面，等于没补。
3. **状态机要有"退出即让路"的明确语义**。批注覆盖层是全屏实心的，
   任何"退出后还留在非穿透态"的路径都是 P0——它没有一个不依赖屏幕点击的出口。
4. 排查这类问题**先看日志里有没有对应的命令**：14 秒内一条 `[穿透]` 都没有，
   说明不是"命令下了没生效"，而是"根本没人下命令"——问题在意图层，不在实现层。
