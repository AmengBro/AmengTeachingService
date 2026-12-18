# ISSUE-004 · 触点在工具栏 / 悬浮球上时仍串线；双指同时落笔只有一指能写

> 状态：待真机日志定位（2026-12-18 报告，尚未修）
> 严重级别：高 —— 串线会污染笔迹；双指不能同时写影响课堂多手同时板书
> 关联：12-11 笔画归属修复（`stroke-owner.js`）、12-14 手势互斥、`ISSUE-001` 穿透/挖洞

---

## 一、现象

12-11 的 `pointerId` 归属修复后，**双指都在画布上**时已经不再串线；但用户真机反馈还有两条：

1. **一个触点落在工具栏或悬浮球上、另一个触点在画布上写字时，还是会出现串线**
   （一笔被拉出连线 / 混入另一触点的坐标）。
   - 工具栏 = dock 窗口（贴底 / 右下工具条）
   - 悬浮球 = dock 的 `#orb` 或置底模式的 `exitorb` 小窗
2. **两个触点同时落在画布上时，只有其中一个点能作出笔迹**，另一个完全不出墨。

---

## 二、代码级已知事实（先摆依据，不猜结论）

- ink 的指针监听**只挂在 `canvas` 上**（`pointerdown / pointermove / pointerup / pointercancel`，见 `src/ink.js`）。
  - 指针落在 `#bbToolbar`、`#bbMoreWrap`、`#bbPagerWrap`、`#captureOverlay` 这些同窗口 DOM 覆盖层，
    或落在 dock / exitorb 独立窗口上时，**不会触发 canvas 的 pointerdown** ⇒ 不会进 `activePointers`。
  - 非黑板模式 dock 区域还在 ink 窗口上**挖了洞**（`sync_ink_hole` / `punch_hole`），
    该区域上的触点由系统直接路由给 dock。
- 正常笔画：`canvas.pointerdown` 里 `if (!active) beginStroke(e.pointerId)` 绑定 `ownerId`；
  `pointermove` 里 `strokeSamplesFor(samples, e, active.ownerId)` **逐样本按 pointerId 过滤**，
  `pointerup/cancel` 只认 `shouldCommitStroke(e.pointerId, ownerId)`。
- `if (!active)` ⇒ **单活动笔画模型**：第二指落下只进 `activePointers` 供手掌判定，不会建新笔画；
  它的 move 样本又被 `ownerId` 过滤掉 → 这就是现象 2 的直接原因（12-11 修复的已知副作用，不是回归）。
- 落点不在 canvas 的触点不进 `activePointers` ⇒ 手掌判定的触点数、手势触点表都比真实少一个。
- 仍存在**未过滤指针 ID 的旧路径**（codex 12-14 报告的三遗漏之一，尚未动）：
  - `eraserGesture === "right"`（右键临时橡皮）的 `pointermove` 直接把 `samples` 全部 push 进 `active.points`；
  - 若复现时走的是右键 / 掌擦等特殊分支，需要和普通笔分支分开排查。

---

## 三、候选根因（待真机日志验证，先不预设立场）

### 3.1 为什么「一指在工具栏/悬浮球 + 一指在画布」还会串线

- **H1 同时落下时的跨窗触控路由 / pointerId 撞号**：
  两指几乎同时落下但分属 dock（或 exitorb）与 ink 两个窗口时，进入 canvas 的
  pointermove 可能没有对应的 pointerdown，或 DOM `pointerId` 由各自 WebView2 独立分配而**撞号**
  （如都从 2 开始）。一旦混入事件的 `pointerId === ownerId`，
  `strokeSamplesFor` 会把它当成起笔手指的样本，坐标就被拼进同一笔 → 长直线/折线。
- **H2 未经过 pointerdown 的 move**：
  触点先落在 dock/orb，再滑到画布上；或系统把同一组触点的部分 move 投给 canvas。
  `activePointers.has(id)` 不成立（不会更新触点表），但当前笔画若恰好 ownerId 相同就会吃进这些样本。
- **H3 Windows 触摸隐式捕获 / 抬指顺序**：
  不同窗口的触摸捕获释放时机不同，可能出现「dock 上的指头抬起/移动」与 canvas 笔画提交交错，
  需要真机事件序列确认。

> 注：以上都只是与代码事实相容的假设，**尚未拿到真机 pointer 事件序列**，不能当结论用。

### 3.2 双指同时只有一指可写

- 确定原因：`single active stroke` 设计 + `ownerId` 过滤。
  想支持双指同时各写各的，需要把 `active` 从单对象改成
  `Map<pointerId, stroke>`（多活动笔画），渲染层同时画出多条 active，
  抬手按各自 owner 提交/回退；手掌判定继续看 `activePointers`，并确保切手掌时能整批回退这 50ms 的墨迹。

---

## 四、真机复现与取证步骤

1. **串线对照**（笔工具、黑板模式）：
   - A 组：双指都在画布上乱画 → 预期不串（当前已修）。
   - B 组：一指按住 dock 工具栏（或悬浮球），另一指在画布上写 → 记录是否出现跨屏连线。
   - C 组：先把一指按在工具栏/悬浮球上，再把另一指落到画布写，最后滑动第一指 → 记录连线出现时机。
2. **双指书写**：
   - 两指同时落画布，各自画一条线 → 记录是否只有先落下的指头出墨。
3. **日志埋点（建议下一步做）**：
   - canvas：`pointerdown / pointermove(含 e.pointerId、ownerId、activePointers keys、samples 的 pointerId 列表) / pointerup / pointercancel`；
   - dock / exitorb：各自的 `pointerdown/up` 与 `other-window-pointerdown`；
   - 用 `invoke("js_log", …)` 落 `amengboard.log`，真机复现后按时间戳对齐两条链路。
   - 注意：本机无多点触控 + CDP 运行时探针已失效 ⇒ 只能纯逻辑单测 + 真机日志。

---

## 五、修复方向草案（先报告，不动手）

- **触点台账上移到窗口级**：在 ink 窗口用捕获阶段监听指针起止，凡落点不能画（覆盖层按钮）也记录为「非画布触点」，
  并明确标记来源窗口；不让未经过 down 的 pointerId 进入笔画样本。
- **多活动笔画表**：`activeStrokes = new Map()` 按 `pointerId → stroke` 管理，支持双指同时写；
  `pointermove` 用 `e.pointerId` 查表直接归属，仍保留 coalesced 逐样本过滤。
- **统一特殊笔画归属**：右键橡皮也走 ownerId 过滤，填掉 codex 12-14 的遗漏①；
  并检查 `endEraserGesture` 是否绑定对应 pointerId（遗漏③同 ID 跳点也一并复核）。
- 回归探针：新增「多活动笔画归属」「非画布触点隔离」的纯函数单测；真机按第四节 B/C 组复验。

---

## 六、影响范围

- `src/ink.js`（canvas 指针监听、`active` 生命周期、`enterPalmEraser` / `enterRightEraser`）
- `src/stroke-owner.js`（纯函数归属规则）
- 可能涉及 `src-tauri/src/win32.rs` 挖洞 / 窗口路由与 `dock` 窗口的触摸捕获行为
- 不改 UI 布局
