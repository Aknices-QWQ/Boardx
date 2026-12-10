# Bug 修复记录

此文件记录按 `.project/README.md` 中 Bug 快速修复流程处理的问题。只有用户明确要求修复具体 Bug 时，才可实施最小可回退修复。每项修复完成或受阻时登记稳定且不回收的 `BUG-###` 编号，并在 `.project/change-log.md` 追加日志。

## 记录模板

```text
## BUG-###：简短标题
- 状态：已修复 / 待处理 / 受阻
- 来源日期：YYYY-MM-DD
- 用户报告：
- 实际表现：
- 预期表现：
- 根因：
- 修复范围：
- 验证结果：
- 回退方式：
- 授权依据：用户当前指令中明确要求修复该 Bug
- 关联记录：CHANGE-###、REQ-###（如适用）
```

## 当前记录

## BUG-001：资料平台 WebView2 黑屏、卡顿、登录弹窗和立创商城操作超时
- 状态：异步窗口修复已桌面验证；直接 REST 诊断连接器已实测当前 LCSC 页面检测到已登录，用户所见提示与历史任务仍待关联确认
- 来源日期：2026-12-06
- 用户报告：资料平台网页新窗口黑屏并导致 Boardx 卡住；立创商城工具报错“Boardx WebView2 未能在 30 秒内完成立创商城操作。”；随后报告在商城登录窗口手动点击登录后无法弹出第二个窗口。
- 实际表现：旧版筛选请求连续两次在 30 秒后超时。首轮修复桌测中，商城页面正常加载、Boardx 主窗口保持响应，筛选请求约 12 秒进入登录暂停提示。用户报告认证状态没有共享，登录弹窗尚未完成桌面验证。
- 预期表现：资料页面和商城窗口可正常加载且 Boardx 保持响应；相同注册主域名下的 WebView2 窗口共享登录配置，不同主域名使用各自配置；商城页面中的统一认证链接可打开弹窗，用户手动登录后认证状态能在该主域名的窗口间生效。
- 根因：旧命令在 WebView2 脚本执行后同步等待异步 COM 回调，而回调依赖主线程处理，导致 Pi Runtime 命令队列超时。商城登录 WebView2 未注册 `on_new_window` 回调，未处理页面请求的新窗口。
- 修复范围：`src-tauri/src/lib.rs` 将资料平台窗口操作异步派发到主线程；`src-tauri/src/lcsc_browser.rs` 将商城窗口创建派发到主线程，将 WebView2 脚本等待放到阻塞任务线程，并增加只读诊断命令；新增 `webview_profile.rs`，用 Public Suffix List 解析注册主域名，并为每个主域名分配独立 WebView2 数据目录和固定 profile 标识；商城后台窗口沿用 `szlcsc.com` 的现有数据目录；同域主窗口、认证弹窗和后台筛选窗口使用相同数据目录、profile 标识及连接模式；资料检索页可查看脱敏的页面及任务诊断结果。
- 验证结果：Tauri `cargo check`、开发版 `cargo build`、前端生产构建、Pi Runtime 类型检查、相关 Rust 文件格式检查和 `git diff --check` 通过。主域名归组的 4 项单元测试通过。通过本机只读 REST 连接器实际读取 LCSC WebView2，结果为页面 `readyState=complete`、主机 `www.szlcsc.com`、账户链接和问候语可见、登录提示不可见、当前无筛选任务等待登录；页面仍有登录入口，因此该入口本身不能判断未登录。诊断不返回 URL 路径、Cookie、令牌或页面文本。用户看到的具体旧提示或历史任务尚未关联。
- 回退方式：恢复 `src-tauri/src/lib.rs`、`src-tauri/src/lcsc_browser.rs`、`src-tauri/src/webview_profile.rs`、`src/ResearchView.tsx` 和 `src/App.css` 中本次修改，并移除 `psl` 依赖。新主域名配置目录创建后保留其中数据，不自动删除。
- 授权依据：用户于 2026-12-06 明确要求修复该 Bug；用户随后提供立创商城 WebView2 30 秒超时报错以协助定位。
- 关联记录：`CHANGE-057`、`CHANGE-058`、`CHANGE-063`、`CHANGE-064`、`CHANGE-068`、`CHANGE-069`、`CHANGE-070`、`CHANGE-074`、`CHANGE-075`
