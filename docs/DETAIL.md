# 边牧桌宠（Border collie pet）

右下角一只边牧桌面宠物（用户提供的插画），监控 **所有工作区** 的任务执行状态，弹出三色提示气泡；并支持 **固定到桌面**——DSH 最小化后宠物仍以置顶小窗形式显示在屏幕最前面。

## 功能

### v3.0.0 精简版：移除 3D / 装扮与画面设置 / 耳机 / OBS 直播源 / 直播伴侣捕获窗

v3.0.0 为正式发布的精简大版本，在 v2.3.0「菜单窗口关闭即销毁」基础上做纯减法，保留全部打字键鼠联动、键盘/鼠标绘制、按键气泡、尾巴拍键与其它功能：

- **删除 3D 引擎**：删掉 catEngine3d.ts / keyboard3d.ts / furShader3d.ts，前端只保留 2D Canvas 引擎；package.json 移除 three 依赖；vite 移除 obs.html 入口。
- **删除装扮与画面设置**：移除渲染模式（2D/3D）、项圈铃铛、电竞耳机三项设置（menu.html / index.html / style.css / menuMain.ts / main.ts）。AppSettings 删除 renderMode、collarColor、headphoneMode。
- **删除耳机支持**：catEngine.ts 删除 setHeadphones / headphonesOn / headsetSpring / drawHeadphonesBack / drawHeadphonesFront / getHeadphoneLedColors 及 pacing 引用。
- **删除 OBS 透明直播源**：删除 obs.rs、obs.html、obsMain.ts、obs::* 调用（含 SSE 广播、OBS 菜单、get_obs_url 命令、state 转发）。
- **删除直播伴侣捕获窗**：删除 sync_live_capture_window / close_live_capture_window / live_creating 及相关托盘菜单、状态字段（liveCaptureEnabled 等）。
- **Rust 设置契约**：AppSettings 删去 obs/live/render/collar/headphone 相关共 11 个字段；旧 settings.json 的未知字段由 serde 自动忽略。Rust 单测 56 passed（privacy 交互测试照旧 skip）；前端 tsc 0 错误；冒烟 /health 200、伪 Host/Origin 403、/hook 200/403/415 全过；OBS 端口 27421 关闭。
- **保留**：键盘/鼠标/打字联动与音效、按键气泡、尾巴拍键、隐私守卫、呼噜声、帧率、语言、MCP、拖动/peek/点击跳转。


### 气泡导航 403 修复（2026-12-24 第二轮，v3.0.1 修复②）

- **症状续**：上面「呼起修复」部署后，真实点击气泡仍然无效。CDP 活体诊断（WebView2 remote-debugging-port 接入宠物页面）定位：前端 mcpPort 正确（27430）、点击后 `fetch POST /dsh/navigate` **确实发出**、无 JS 报错——但引擎端 `nav-from-pet` 从未出现，导航从未入队。
- **根因**：#163 HTTP 加固给 `/dsh/*` 路由的宽松门（`validate_dsh_route_headers`）要求 `Sec-Fetch-Site ∈ {same-origin, none}`。但宠物页面源是 `tauri.localhost`，对 `127.0.0.1:27430` 的 fetch 按 Fetch 规范属**跨站**，WebView2 实际发送 `Sec-Fetch-Site: cross-site` → 引擎 403 → 前端 `.catch(()=>{})` 静默吞掉。时间线吻合：#163 加固（12-20）之前真实点击可用（12-15 有成功日志），加固后全部失效。原单元测试甚至把 cross-site 被拒断言成了预期行为。
- **修复**：宽松门放行 `cross-site`（Origin 门才是真正边界——它已把调用方限定为本 webview 或同端口回环）；严格门（/hook、/mcp、/health）不变。同步修正单元测试：tauri.localhost + cross-site 应通过，evil origin + cross-site 仍拒绝。
- **验证方法**（可复用）：`WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9223` 启动宠物 → CDP `Runtime.evaluate` 钩 `window.fetch` 记录请求 → `Input.dispatchMouseEvent` 在 `#agent-bubble` 中心合成真实 DOM 点击 → 观察 fetch 日志与 host.log 的 `nav-from-pet`。

### 气泡点击呼起修复（2026-12-24，v3.0.1 修复①）

- **症状**：DSH 主窗在后台（或被关闭到托盘/隐藏）时，点击宠物头顶气泡没有任何反应——不跳会话、DSH 也不弹到前台。
- **根因**：`activate_dsh_window`（lib.rs）枚举顶层窗口时用 `IsWindowVisible != 0` 过滤，**只找可见窗口**。DSH 主窗一旦被隐藏（关窗进托盘、被其它窗口管理工具隐藏），枚举直接匹配不到目标，函数静默 `return`——前台切换整条链路（气泡点击 → POST /dsh/navigate → on_click → 激活）全部空转。实测确认：隐藏状态下 `EnumWindows` 找不到 DSH 窗（vis=False），而隐藏窗口的标题仍然保留（可匹配）。
- **修复**：枚举改为双槽收集——优先可见窗口，同时记录第一个隐藏的 DSH 主窗作为兜底；激活前若目标被最小化先 `SW_RESTORE`、若不可见先 `SW_SHOW` 把它弹出来再置前台。另增两级前台锁兜底：原有 `AttachThreadInput`（挂到当前前台线程）之外，新增 Alt 键轻点技巧（`keybd_event(VK_MENU)` 授予一次前台权），覆盖桌面无前台窗口（`GetForegroundWindow()==NULL`，实测远程显示会话下出现）导致原兜底被跳过的场景。
- **验证**：隐藏 DSH 主窗后 POST /dsh/navigate，窗口被重新弹出（vis=True）；冒烟 200/403 全过。

### 进程与内存优化（2.3.0 新增）

- **菜单窗口即时回收**：`lib.rs` 的 `SIDE_MENU_IDLE_DESTROY_SECS` 由 25 改为 0——菜单（设置面板）窗口关闭后立即销毁其隐藏的 WebView2 窗口，不再等 25 秒空闲宽限期才回收（每个隐藏菜单窗口对应约 35–55 MB 的渲染进程内存）。`schedule_side_menu_idle_destroy` 的 `menu_open / menu_creating / menu_close_gen` 守卫不变：关闭回调触发前若菜单已被重开，销毁会被跳过并复用仍存活的窗口，重开依旧即时，只有销毁已发生后才走新窗口创建。
- **崩溃转储进程（crashpad-handler）无法关闭（调研结论，留档）**：宠物自身没有任何崩溃上报/收集机制，WebView2 的 crashpad-handler 进程（约 3 MB）纯属冗余，但**该进程无法通过任何开关移除**，属 WebView2 平台限制。实测验证：`--disable-crash-reporter` 与 Chromium 真正控制 crashpad 启动的 `--disable-breakpad` 都已确认传入浏览器进程命令行（`Get-CimInstance Win32_Process` 核对），crashpad-handler 照常启动；WebView2 官方无 API 级开关——`IsCustomCrashReportingEnabled` 只控制是否把转储上传微软、不控制进程是否启动（见 [WebView2Feedback #4966](https://github.com/MicrosoftEdge/WebView2Feedback/issues/4966)），[#2445](https://github.com/MicrosoftEdge/WebView2Feedback/issues/2445) 也明确 WebView2 故意在用户数据目录保留崩溃转储供宿主应用自行收集。事后强杀该进程 8 秒内不复活，但按进程名强杀过于脆弱（依赖运行时行为、可能误伤、崩溃场景下行为未知），未采用。结论：放弃移除，保持默认。

### 气泡文案简化与版本管理教训（2.2.1）

- **完成/失败气泡回到固定短文案**：完成气泡不再拼接 usage 后缀（「执行完成（入 X · 出 Y · 缓存 Z tok）」在 300px 窗口的单行药丸里必然被截断成「执行完成（入 …」，观感破碎），失败气泡不再嵌入 `detail.message`（错误详情本就完整进入 DSH 会话与宿主日志，气泡只做轻提醒）。`usageSuffix/formatUsage` 已删；`usageBySession` 累计保留——数据没丢，只是不再往气泡上放。设计定调：**桌宠气泡是状态灯，不是信息板**。
- **两行气泡实验结论（留档）**：五轮构建验证了在 300px 宠物窗口里做两行自适应气泡的三条死路——① 纯 CSS `-webkit-line-clamp`（需要 `display:-webkit-box`）会让 flex 容器的内蕴宽度计算被 min-content 污染：长药丸塌缩成短条、短药丸折成两行，无论 span 用 `flex:1` 还是 `flex:0 1 auto` 都无法同时救两端；② `width:max-content` 能救宽度但救不了钳制，二者不可兼得；③ JS 测量截断（Range 数行 + 二分找前缀）机制上可行，但维护成本与收益不成比例，随整体回退放弃。若未来再做，正确方向是结构化双行（桥接拆主/副行字段、独立 span 各自单行渲染），而不是让单个文本节点折行。
- **插件 JS 更新必须热重载**：引擎 exe 部署流程完善，但 pet-service.js/pet-bridge.js 是宿主进程加载的——改完文件不重启宿主（或 plugin_manager 停用→启用对应条目）就看到旧代码行为，2.2.1 收尾时「执行完成（入 …」残留正是这个原因。dsh-pet 的宿主条目 id：`include:border-collie-pet`，set_plugin false→true 即热重载，宠物进程与 DSH 会话都不受影响。

### 桥接状态语义与安全加固（2.2.0 新增）

插件桥接层（宿主 ↔ 内嵌引擎）：

- **思考中气泡**：新增 `thinkingStart` 桥接事件——Agent 开始输出思考时猫冒「思考中…」气泡（`status:"thinking"`、`ttlMs:0` 常驻），随后被 runningStart/runningEnd 事件覆盖；宿主以 `lastPhaseSent` 对重复阶段事件去重。
- **token 用量统计**：usage 事件按会话累计输入/输出/缓存 token（2.2.1 起仅作数据留存，不再拼入完成气泡）。
- **多会话文案**：≥2 个任务并发时，运行中文案升级为「N 个任务运行中 · 思考中…／任务执行中…」。
- **fail 抑制窗口沿用 10s**：`agent/error` 先于 `agent/status=idle` 到达时，「执行失败」不被 idle 转出的「执行完成」覆盖。
- **引擎版本 badge**：设置页「内嵌猫联动」区新增「引擎 vX」（仅 kurocat 形态显示），版本号读自引擎 `tauri.conf.json`，随 `status` RPC 下发；`VENDOR-NOTICE.md` 上游标注勘误为 qianyiai/KuroCat。

引擎侧 backport（对照上游 v5.1.7/v5.1.8/v5.2.5 单体 release，cherry-pick 式摘取，未整体跟随上游）：

- **HTTP 请求门加固（上游 #163）**：`/hook`、`/agent/event`、`/mcp`、`/health` 走严格校验——`parse_loopback_authority` 要求 Host 为 loopback 且端口匹配、Origin 必须缺席、`Sec-Fetch-Site=none`，封死 DNS rebinding 与浏览器跨站打点两条攻击面；`/dsh/*` 走宽松门 `validate_dsh_route_headers`（额外放行 `tauri.localhost` Origin——宠物 webview 气泡点击的 fetch 自带 WebView2 Origin，严格门会误杀自身的气泡跳转功能，此为 dsh-pet 适配点）。其余加固：请求行/头 8KB 有界读取（`read_line_bounded`）、头数上限 64、并发连接上限 64（`McpConnGuard`）、chunked 尺寸行/尾行有界化、POST 必须 `application/json`（415）。
- **hook CLI stdout 应答安全化（上游 #153）**：进程式 hook 探测的应答不再原样透传 AI 客户端的输出（此前 Antigravity 遗留 PreToolUse 输出可让后续工具调用被静默放行，且无界读取可卡死探测进程）——现固定为 `hook_cli_stdout_reply` 安全应答：PreToolUse→`{"decision":"ask"}`（绝不 allow）、Cursor `beforeSubmitPrompt`→`{"continue":true}`、其余 `{}`；`get_agent_hooks_config` 生成的 hooks 配置同步移除 PreToolUse 事件（Antigravity 保留 PostToolUse 事后事件）。上游 600 行配置自动清理代码未搬——dsh-pet 从不写用户配置文件。
- **WebGL 上下文丢失恢复（上游 #292）**：3D 引擎 context lost 后按 400/1200/2500ms 退避自动重建渲染引擎，重试耗尽才降级 2D 并置不可用标志——瞬时休眠唤醒/驱动重置不再把用户永久踢到 2D；`applySettingsPatch` 与 `dshpet-settings` 监听在 3D 模式切换时同步复位退避状态。

验证：引擎 61 个单元测试全绿（新增 9 个覆盖上述三点；`privacy::tests::windows_password_detector_*` 为上游遗留交互式测试，无人值守环境跳过）；桥接层 mock `/hook` 自检通过；新引擎（27430 端口）冒烟——`/health` 带 loopback Host=200，无 Host／伪造 Host／外域 Origin=403，`/hook` 合法 JSON 无 Origin=200（`{"dispatched":..,"ok":true}`），浏览器头=403，`text/plain`=415。

### 每事件气泡配置（2.1.1 新增）

- 设置 → 桌面宠物 → 内嵌猫联动，新增**每个事件的配置表**：💻执行中 / ✅执行完成 / ❌执行失败 / ⏳等你确认，各自可设置「停留时长（秒，0 = 常驻直到点击关闭）」与「呼起 DSH」勾选。
- 默认值：执行中 0s（常驻——只要有任务在跑就一直显示，宿主 3 秒心跳持续维持；任务全部结束自动消失）、完成/失败 180s、等你确认 180s + 呼起。
- 宿主把 `notice` 持久化到 `settings.json` 并在每次激活时下发桥接；桥按 kind 应用 `ttlMs` / `foreground`。
- Rust 端 `ttlMs: 0` 现在表示「常驻直到点击关闭」（上游无条件钳制在 1s–300s，常驻原本不可实现）；前端 `scheduleTtlClear` 把 ≤0 视为不自动隐藏。
- 修复：「执行中」气泡此前默认 45s TTL，长任务跑到一半会消失；现三处默认值统一为 0，并自动迁移旧设置里的 45000。

### 气泡点击跳转（2.1.0 新增）
- 状态气泡可点击：单击气泡 → 宠物在**自身进程内**把前台交给 DSH 主窗（`activate_dsh_window`，Windows 前台锁只允许当前持有前台的进程转交，点击时宠物正持有前台）→ 宠物把 sessionId 写入自身 loopback 服务（`POST /dsh/navigate`）→ 插件每秒轮询（`GET /dsh/pending-nav`，取走即清）→ 网页端 `take-navigation` → `openSession` 跳转。
- 点击同时**消除气泡**（跳转即确认）。关闭后若 DSH 仍有任务在跑，恢复「任务执行中」气泡。
- 气泡可见性通过 `set_agent_bubble_open` 同步给 Rust 命中检测：气泡可见时其顶部条带停止点击穿透（`over_agent_bubble`），隐藏后恢复——没有这一步，点击会穿透窗口落到桌面。
- `lastSessionId` 保留策略：新事件带 sessionId 才更新（心跳的 working 不带有效 id，若无条件覆盖会抹掉 done/error/waiting 刚设置的会话 id）。
- 完成/失败气泡时长 6.5s/8.5s → **20s**（2.1.0）→ **180s**（2.1.1）：完成与失败是用户必须看到的结果，180s 保证读对话时也不会错过；等待确认维持 90s，运行中常驻不变。
- 点击路径曾用外部 PowerShell helper 激活 DSH——Windows 前台锁会静默拒绝无前台窗口的进程，已废弃（`activate-dsh.ps1` 仍保留用于 ask/waiting 路径的辅助呼起）。

### KuroCat 外挂形象（0.6.0 新增，0.6.1 互斥完善）

- `settings.json` 新增 `petMode`（`collie` | `kurocat`）、`kurocat`（桥开关，默认开）、`kurocatPort`（默认 27420）、`kurocatAutostart`。
- **互斥语义（0.6.1）**：选择 kurocat 形象时，内置边牧的全部出口关闭——页内 widget 整个不渲染（`delegated` 早退）、固定中的 tkinter 窗立即停掉并写 `pinned.json=false`（防止下次重启复活）、DSH 启动时不再自动恢复固定窗；任务监控完全由桥转发给 KuroCat。切回 collie 时 sidecar 停止、固定窗恢复原逻辑。
- **桥接模块**（`kurocat-bridge.js`）：每次转发前 `GET /health`（250ms 超时）探测本机 KuroCat；不在线则静默跳过。事件经 500ms 窗口合并（last-wins），只 POST 最后一条到 `POST /hook`。
- **事件映射**：`runningStart`→`working`（敲键盘）、`runningEnd`→`done`、`fail`→`error`（附原因）、`ask`→`waiting`；`source` 固定 `"DSH"`。桥接事件只在 `runningSet` 空变非空 / 非空变空的边界触发，避免并发闪烁。
- **接线点**（`pet-service.js`）：`agent/status`（首任务开始 / 全部结束）、`agent/error`、`session/event`（ask_user_question / approval/asked）各加一行 `kuroBridge.bridgeEvent(...)`，与 `writeState` 同步触发，且**不受 pinned 限制以外的新条件影响**（仍沿用 `if (!pinned) return` 既有门槛）。
- **Sidecar 生命周期**：`kurocat-start` RPC 以 detached 方式 spawn `KuroCat.exe`（探测 `%LOCALAPPDATA%\KuroCat` 与 Program Files），等待端口就绪（最多 4s）；切回 `collie` 形象或 `apply` 时 `petMode=kurocat + autostart` 自动拉起。
- **新增 RPC**：`kurocat-status`（探测 + 汇报）、`kurocat-start`、`kurocat-stop`；设置页每 5s 轮询 `kurocat-status` 显示连接状态点。

### 自定义宠物图片（0.5.0 新增）

- 设置页新增「宠物图片」区：选择本机图片 → 前端 canvas 统一转为 PNG（长边 ≤ 600px）→ `set-image` RPC 上传。**图片字节被复制进插件目录** `.companion/pet-custom.png`，与原文件路径彻底解耦——用户之后删除、移动、重命名原图都不影响宠物显示。
- 图片保存在 `.companion/pet-custom.png`，`settings.json` 的 `image` 字段置为 `"custom"`；`reset-image` 删除文件并回到 `"default"`。
- **页内宠物**：轮询 `status` RPC，发现 `image` 变化即切换 `<img>` 数据源；自定义图按宽高比适配 300×272 盒（不放大）。
- **桌面固定窗**：`companion.py` 轮询 `settings.json`，`image` 变化时运行时重载图片（`set_image_mode`），窗口尺寸跟随新图调整并保持左上角不动；带透明通道的图在装有 Pillow 时先合成到品红键色（`flatten_custom_image`），避免 tkinter 键色混合出现紫边。
- 上传上限 8 MiB（解码后）；Host 校验必须是 PNG（`data:image/png;base64,`），JPEG/WebP 等在页内已转 PNG，不会到达 Host。

### 固定到桌面（0.3.0 新增）

- 宠物右上角有一个 📌 圆形按钮。点击后：
  - 页内宠物收起，改为一个 **独立置顶小窗** 显示在桌面（DSH 主窗口之外）；
  - DSH 最小化、被遮挡时，宠物窗仍保持在最前面；
  - 宠物窗可拖动，任务气泡照常弹出。
- 再次点击 📌（页内右下角残留的小按钮）取消固定：小窗关闭，宠物恢复为页内显示。
- 固定状态保存在 `localStorage`（key: `border-collie-pet:pinned`），刷新页面后保持。
- 小窗由 DSH 自带的 Python（tkinter）渲染，随固定/取消启停；DSH 退出时小窗随进程树自动关闭。

### 执行中状态（浮动动画）

- 任务开始（`agent/status` = running）时，小狗**整只轻微上下浮动**，表示 DSH 后台正在执行。
- 任务结束（完成/失败/等你确认）时立即停止浮动并归位，由三色气泡接管提示。
- 动画只在 canvas 内移动图片（不移动窗口本身），幅度按尺寸档位缩放（8/5/3 px），严格限制在头部留白内，不会露出键色透明边界。
- 采用当前单布尔逻辑：任一会话状态切换即触发生效/停止（多会话并发可能存在误报，暂不处理）。

### 三色任务气泡

| 状态 | 触发 | 气泡样式 |
|---|---|---|
| 执行完成 | 任意工作区任务从运行转为停止 | 浅绿底 / 绿边 |
| 执行失败 | 任务出错（Host 监听 `agent/error`） | 淡红底 / 红边，附简短原因 |
| 等你确定 | Agent 发起用户提问（`tool/call: ask_user_question`）或审批（`approval/asked`） | 淡黄底 / 黄边 |

- 气泡**不会自动消失**；点小狗 = 把 DSH 主窗呼叫到前台并消除气泡。
- 页内模式与桌面固定模式行为一致。

## 实现说明

- **Host 服务**（`pet-service.js`）：**函数插件**（`apply(ctx)` + `inject: ["webServer", "connection"]`，与 prompt-polish 同款）。注册一条 webServer 路由 `POST /border-collie-pet/rpc`（走 connection 信任墙，浏览器 cookie 鉴权），dispatch `pin` / `status` / `test` 三个 action；同时监听 Host 事件（`agent/status`、`agent/error`、`session/event` global）把任务状态写进 `.companion/state.json`。**不 import 任何 `@deepseek-ai/*` 包**——link 安装的插件真实路径上方没有 node_modules，bare import 会在激活时报 ERR_MODULE_NOT_FOUND。
- **RPC 协议**：`{action:"pin", value:true|false}` → 启停伴生窗并持久化到 `.companion/pinned.json`；`{action:"status"}` → 查询当前固定状态（含 `image`、`hasCustomImage`、`petMode`、`kurocat*` 与插件 `version`，版本号从 `package.json` 读取一次并缓存）；`{action:"settings", value}` → 尺寸/声音/图片/形象/KuroCat 开关；`{action:"set-image", value:<dataURL>}` → 上传自定义图片；`{action:"reset-image"}` → 恢复默认；`{action:"get-image"}` → 读取当前自定义图片（data URL）；`{action:"kurocat-status"|"kurocat-start"|"kurocat-stop"}` → KuroCat 桥接管理与探测；`{action:"test", kind}` → 预览气泡。
- **固定状态持久化 + 随 DSH 自启**：`apply` 时读 `pinned.json`，若上次固定过则自动重新拉起伴生窗（DSH 重启后宠物自动回到桌面）。
- **置顶小窗**（`companion.py`）：tkinter 无边框窗（`overrideredirect` + `-topmost`），品红色键控透明，加载 `pet-flat.png`（构建期 alpha 二值化预合成，避免键色混出紫边），轮询状态文件显示气泡；轮询命令文件响应退出指令（读后即清空，防重放）。宿主 spawn 前先清空命令文件，避免残留 quit 指令把新窗口秒杀。优先 `pythonw.exe` 启动（无控制台闪窗）。
- **气泡交互**：气泡不自动消失；点小狗 = 把 DSH 主窗呼叫到前台（ctypes EnumWindows + SetForegroundWindow，区分点击与拖动）并消除气泡；新结果替换旧气泡内容。
- **孤儿防护**：Host 启动伴生窗时把自身 pid 作为第 5 个命令行参数传入，伴生窗在启动瞬间记为常量，每次轮询检查**这个启动时记下的 pid** 是否存活，宿主死亡则窗口自关。**不能读 state.json 的 `owner` 字段**——新宿主会覆盖该字段，孤儿窗会误判自己仍有主。该修复用于避免重装/重启后残留幽灵窗口导致双窗。
- **Client 模块**（`client.js`）：宠物右上角 📌 按钮，点击 `fetch` 调 RPC 路由；固定后页内宠物收起、只留小按钮可取消；页内模式保留三色气泡（远程事件订阅）。固定状态同步存 localStorage（`border-collie-pet:pinned`）。
- **素材**：`pet.png`（300×272）内嵌为 data URL，无 SVG 裂纹问题；用户自定义图存放在 `.companion/pet-custom.png`（运行时写入，不入库）。
- 打字监控与鼠标跟踪功能已按需求移除。

## 限制

- 桌面小窗需要**带 tkinter 的 Python 3**。查找顺序：DSH 自带运行时 → 用户级安装（`%LOCALAPPDATA%\Programs\Python\Python3xx`）→ 系统级（`C:\Python3xx`）→ `PATH`。找不到时点 📌 会返回明确原因，页内宠物不受影响。
- **仅支持 Windows**（`package.json` 的 `os` 声明为 `win32`）：置顶窗与窗口呼前都依赖 Win32 API（ctypes / winsound），macOS 与 Linux 无法使用桌面固定功能。
- 气泡为纯展示，不做点击跳转；点小狗只负责呼前 DSH。
- 提示音直接播放 `C:\Windows\Media\*.wav`（不依赖系统事件绑定——部分机器上 SystemQuestion 事件未绑定音频，`MessageBeep(MB_ICONQUESTION)` 会静默）。
- RPC 路由只在本机 GUI 会话内可用（cookie 鉴权）；浏览器验证需要带登录态的 GUI 地址。
- 发布到市场的完整流程见 [PUBLISH.md](PUBLISH.md)。
