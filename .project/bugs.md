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

## BUG-019：其他会话持有 EDA 租约时无法登记独立工程

- 状态：修复已加载到运行中的 Runtime；原生 DRC 与产品试验待复验。
- 来源日期：2026-12-28
- 实际与预期：任一沙箱持有租约都会拒绝给其他会话登记夹具。独立副本的登记、校验和初始检查点应可先完成，首次 EDA 调用再按资源与隔离条件等待。
- 根因：为避免运行中的 Sandboxie 缺失新目录的拒绝规则，`provision` 在复制前对整个资源池执行租约检查，把登记和目录启用绑在一起。
- 修复：在所有现有受管沙箱已禁止访问的目录暂存工程和检查点；确认没有旧编辑器可访问新增目录后再启用副本。仍有进程的隔离箱保留现场；已核实没有进程的隔离租约不阻止健康箱启用新副本。
- 运行修复：现场排队时限调整为 900 秒，保持双箱上限和 3 GiB 保留内存；OpenCode 插件保留本机 HTTP 请求直到 Runtime 回执或工具取消，避免运输层先终止合法排队。
- 验证：资源池与 Windows 驱动定向测试 8/8、Runtime 类型检查通过；两个现场沙箱的目录规则均覆盖暂存位置。正常关闭确认无项目的隔离窗口后回收沙箱，在无租约时加载修复。层级仿真实机已读回根页和模板页，源文件哈希不变。Windows 重启后恢复 Runtime，七个目标均有独立工程和检查点；SI/PI 在其他租约存续时登记并正确暂存。RC、绘图、PCB 三个项目经受管 CLI 成功打开，RC 和绘图分别在 A、B 箱持有重叠租约。任务原生 DRC 与产品试验独立跟踪。
- 回退：保留并正常启用已登记的暂存工程后撤销修复；无需改动 SQLite 表结构或删除工程。
- 授权依据：用户报告登记夹具受活动租约阻塞并明确要求修复。
- 关联记录：`REQ-086`、`CHANGE-400`、`CHANGE-407`。

## BUG-018：GPT-6.2 Sol 的上下文窗口被设为 128,000 Token

- 状态：已修复。
- 来源日期：2026-11-11
- 实际与预期：Pi 将 `gpt-6.2-sol` 当作 128,000 Token 模型，可能过早压缩。用户明确指出此模型支持 500,000 Token，并要求修正 Boardx 内置 Runtime 设置。
- 根因：注册 OpenAI 兼容模型时对所有模型使用相同的窗口默认值。
- 修复：在共享模型定义中为精确 ID `gpt-6.2-sol` 使用 500,000 Token；未知模型继续使用 128,000 Token。
- 验证：修复前回归断言复现 128,000；修复后普通聊天、设计模型和旧环境变量三条入口均验证 500,000，输出上限和其他模型的窗口保持不变。模型测试 10/10、Runtime 类型检查通过。
- 回退：撤销模型定义与对应回归测试，无数据迁移。
- 关联记录：`REQ-003`、`REQ-041`、`CHANGE-302`。

## BUG-017：长原理图快照的中文字符传输损坏触发误拦截

- 状态：已修复，并通过 RP2350A 活动页实绘复验。
- 实际与预期：同一保存版反复报告「图页内容发生变化」，写前回执为零写入；未编辑的图页应通过一致性核对。
- 根因证据：运行时保存的两个恢复点与原生只读探针相比，1,633 条记录只有开关 `LCSC Part Name` 的「水」在 CLI 传输后成了两个替换字符；十次独立原生读回正文一致。
- 修复：CLI 往返的图页快照及版本比较源码采用 ASCII JSON 转义，解码后仍按原内容核对；不掩盖人工修改。
- 验证：回归测试覆盖中文、补充平面字符、JSON 转义和实际内容修改。修复后同一保存版的续画获得六批 `saved=true`、`verified=true`，补齐缺失的 21 个接地端点。
- 回退：反向应用源码传输修改和回归测试，不涉及工程迁移。
- 关联记录：`REQ-065`、`CHANGE-281`。

## BUG-016：原生导线被替换后阻止其他图页初始化 SDK

- 状态：代码修复并通过真实落盘夹具回归；真实跨页写入复验待完成。
- 来源日期：2026-11-06
- 实际与预期：用户授权的自主跨页实验中，EDA 改线为 P1 产生新线组，P2 初始化却因 P1 旧线组身份冲突而停止。旧导线引用应失效，新线组应取得独立身份，不能误把旧引用转给新线组或阻塞其他页。
- 根因：SDK 把图页内无线组专用标识的导线按空器件编号归到同一个疑似身份集合，几何及原生 ID 均变化时仍把已消失的导线当成可能的旧身份。
- 修复：Bundled SDK 的 `identity.py` 将被原生编辑器替换的线组识别为新对象，注销旧活动身份；保留器件及相同原生 ID 的冲突约束。
- 验证：新增 Python SDK 回归；`DrawingLab-C-698744e` 的实际 `.esch2` 和旧账本在修改前复现冲突、修改后能重建三组线的身份。实机重开和后续 P2 写入未验收。
- 回退：反向应用线组身份规则及对应测试即可，无数据迁移。
- 关联记录：`REQ-065`、`CHANGE-271`。

## BUG-015：流式聊天工具调用反复拆组、回执错位和图片加载后丢失底部跟随

- 状态：已修复，已通过隔离回放。
- 来源日期：2026-12-27
- 用户报告与授权：用户明确要求检查并修复 USB 转 UART 会话 UI，指出工具突然出现、无法自动归集和向下追加，并要求移除编号。
- 实际与预期：执行状态变化时工具行重排，图纸结果集中在回复末尾；加载多张图片后底部内容离开视口。应按调用开始顺序稳定追加，状态更新不拆组，查看历史时保持阅读位置。
- 根因：旧分组依赖完成状态，流式与历史分开挂载，原理图回执独立于时间线渲染；仅观察滚动容器尺寸和部分事件计数，遗漏内容异步增高。
- 修复范围：`src/App.tsx`、`src/chat-display.ts`、`src/ChatWorkspace.css` 和 `tests/chat-display.test.mjs`。连续调用共组，正文、用户输入、问答和图片保留顺序。失败、进行中、写入回执和已打开详情可见。按工具动作、器件和页码标注，不展示调用编号。图片缩略预览支持放大，内容变化时有条件跟随底部。
- 验证：生产构建通过，8 项测试通过。用本地只读会话的脱敏事件序列和替代图片在 Edge 回放 40 次调用、5 张图片；400、420、520、1440px 验证图片加载、乱序结束、持续追加、详情展开、上翻暂停与回到底部。未重发模型请求或操作 EDA。
- 回退：仅反向应用本次工具时间线及样式、测试的差异（包含先行进入 `796015b` 的对应片段），不要整体回退其他任务的仓库快照。未改变存储格式。
- 关联记录：`REQ-074`、`CHANGE-266`。

## BUG-014：已落盘的原理图后台撤回被误标为待核对

- 状态：已修复，真实 EDA 复测通过。
- 来源日期：2026-12-27
- 用户任务：用测试用例实测原生原理图 SDK 及单批次恢复。
- 实际表现：在活动 P2 撤回三端分支后，独立文件对照表明新增器件和导线均已移除，但历史回执为写入未知、未确认保存。
- 预期表现：恢复前仍检查草稿和版本；恢复后用稳定的磁盘数据证明目标页图元恢复。若仍无法读到稳定版本，则保持待核对，不重发撤回操作。
- 根因：撤回后的落盘检查复用了写入前的画布状态限制，且一次采集不稳定时没有只读复采。初次实测无法进一步区分该次失败发生在活动画布状态检查还是读前后文件一致性检查。
- 修复范围：`apps/pi-runtime/src/schematic-background.ts` 的撤回后独立读回改用保存版比对模式，允许一次只读复采；仍校验确定的页 ID、落盘状态和原始图元。撤回前的草稿保护不变。
- 验证结果：`tests/schematic_sdk_live.mjs` 的 SDK-LIVE-05 在隔离工程重新写入并撤回三端分支，确认目标文件、画布及其他页。Runtime 原理图定向 50/50，类型检查通过。
- 回退方式：仅回退 `undoBackgroundSchematic` 的撤回后读取改动。
- 依据：在原生 SDK 实机验收中发现并处理。
- 关联记录：`REQ-065`、`CHANGE-235`

## BUG-013：schematic_layout 暴露的添加器件助手与工具说明不一致导致 Layout AttributeError

- 状态：已修复（代码与测试通过；运行中的 Pi Runtime 需重启生效）
- 来源日期：2026-12-23
- 用户报告：按 `schematic_layout` 流程读取真实几何（6 个器件、0 根导线，几何哈希 `4e329cb1...`）后，布局脚本调用 `layout.add_existing` 报 `Layout object has no attribute 'add_existing'`；按工具说明改用 `add_part` 仍报 `Layout object has no attribute 'add_part'`。两次尝试只得到布局脚本接口失败，未生成布局版本、未修改原理图；用户随后明确指出“bug fix”。
- 实际表现：`apps/pi-runtime/src/schematic-layout-python.ts` 只在受限执行命名空间提供顶层函数 `add_existing(layout, cid, **kwargs)` 和 `add_part(layout, cid, def_, ...)`，`Layout` 类没有对应方法；模型按工具说明写成 `layout.add_existing(...)` / `layout.add_part(...)` 时触发 `AttributeError`。`last-run.json` 记录 `AttributeError: 'Layout' object has no attribute 'add_part'`，`.boardx/layouts/` 下只有 `geometry.json` 与 `last-run.json`，没有 `revisions/`。
- 预期表现：工具说明与受限执行环境接口一致；`Layout` 方法与顶层助手函数两种写法均可添加现有器件和新增器件，并保留原有 `_boardx_meta` 来源标记与编译校验。
- 根因：工具 `promptSnippet` 和 `invalid_component_meta` 错误信息只写了 `add_existing`/`add_part`，未明确它们是顶层函数或给出调用示例；`schematic-layout-python.ts` 未将这两个助手绑定到 `Layout`，导致模型合理推断的方法调用失败。
- 修复范围：`apps/pi-runtime/src/schematic-layout-python.ts` 在受限执行器内为 `sl.Layout` 增加 `add_existing` 和 `add_part` 包装方法并委托给原顶层助手；`apps/pi-runtime/src/schematic-layout.ts` 明确 `promptSnippet` 和 `invalid_component_meta` 的两种调用形式；`apps/pi-runtime/src/schematic-layout.test.ts` 新增 `layout.add_existing` / `layout.add_part` 回归测试。不改变原有顶层函数、几何、版本存储、写入或保存逻辑。
- 验证结果：定向 `schematic-layout.test.ts` 7/7 通过；Pi Runtime `typecheck` 通过；全量 Runtime 测试 119/120，唯一失败为既有 `research.test.ts` 外部搜索回退断言，与本次无关；目标文件 `git diff --check` 通过。未重启运行中的 Pi Runtime，未操作真实 EDA。
- 回退方式：回退 `apps/pi-runtime/src/schematic-layout-python.ts` 中 `_layout_add_existing`/`_layout_add_part` 与 `sl.Layout.add_existing`/`add_part` 绑定、`apps/pi-runtime/src/schematic-layout.ts` 的说明文字和 `apps/pi-runtime/src/schematic-layout.test.ts` 的新增用例后重启 Pi Runtime；无数据结构或用户数据迁移。
- 授权依据：用户在当前指令中明确要求“bug fix”；属 Bug 快速修复范围。
- 关联记录：`CHANGE-216`

## BUG-012：带前导空白的有效 PDF 规格书被资料缓存误拒

- 状态：已修复（代码与测试通过；运行中的 Pi Runtime 需重启生效）
- 来源日期：2026-12-20
- 用户报告：SY8081DQC 的立创商城 PDF 规格书在 Boardx 设计记忆中绑定后，资源下载报“请提供 PDF 或纯文本文件直链，已保留来源。”，无法缓存；用户明确要求“修复这个bug”。
- 实际表现：2026-12-19 17:00 UTC 左右绑定 `atta.szlcsc.com/.../6FBB98B556B85C0B71BE59BC14B46BA3.pdf`，`downloadPublicFile` 实际返回 HTTP 200、`application/pdf`、893022 字节，但缓存校验抛错，资源保持无缓存并记录该错误；另一镜像链接 `datasheet.lcsc.com/.../8b9ea88ed1583f67c6de57f2280cfbb4.pdf` 返回 HTTP 403，与本问题无关。
- 预期表现：内容为 PDF（允许文件头前存在空白字符或 UTF-8 BOM）的资料应被识别并缓存为 `application/pdf`；HTML 等非 PDF 响应仍应拒绝。
- 根因：`apps/pi-runtime/src/design-resources.ts` 的 `download()` 只检查前 5 个字节是否严格等于 `%PDF-`。该规格书原始字节以单个空格 `0x20` 开头（` %PDF-1.5`），导致魔数判断失败，随后又不满足 `text/plain` 分支而抛出“请提供 PDF 或纯文本文件直链”。PDF 解析库 `unpdf` 可直接读取该原始字节。
- 修复范围：`apps/pi-runtime/src/design-resources.ts` 新增 `isPdf()`，跳过可选 UTF-8 BOM 与 PDF 规范允许的前导空白（TAB/LF/FF/CR/空格）后检查 `%PDF-`，`download()` 改用它判断 PDF；保留原有 32 MiB 上限、`text/plain`/`text/markdown` 分支和错误提示。`apps/pi-runtime/src/design-memory.test.ts` 增加前导空白、BOM 与非 PDF 拒绝的回归用例。不修改下载器、不重写缓存字节、不改动用户设计记忆数据。
- 验证结果：回归复现确认实际文件头为 ` %PDF-1.5` 且 `downloadPublicFile` 返回 893022 字节；`npm --prefix apps/pi-runtime run typecheck` 通过；`npm --prefix apps/pi-runtime test` 113/113 通过（含新增 PDF 识别用例）；`unpdf` 可解析该原始 PDF。未重启运行中的 Pi Runtime 或其桌面应用，未重新触发用户项目的资源缓存。
- 回退方式：回退 `apps/pi-runtime/src/design-resources.ts` 的 `isPdf()` 及 `download()` 调用，以及 `apps/pi-runtime/src/design-memory.test.ts` 的回归用例后重启 Pi Runtime；无数据结构或用户数据迁移。
- 授权依据：用户在当前指令中明确要求“修复这个bug”；属 Bug 快速修复范围。
- 关联记录：`CHANGE-212`

## BUG-011：中止回复后联网检索工具活动永久显示“未完成”

- 状态：已修复（代码与前端构建通过；需刷新/重启 Boardx 前端生效）
- 来源日期：2026-12-20
- 用户报告：聊天工具卡片中的“联网检索”卡在“正在调用联网检索 / 未完成”，只读诊断后明确要求“修复”。
- 实际表现：2026-12-19 16:46:15 UTC 发起的 `web_search` 在约 4.76 秒时随整条回复被中止，工具结果为 `This operation was aborted`；历史回看时该工具活动仍为 `running`，前端 `live=false` 将 `running` 显示为“未完成”。
- 预期表现：回复因停止、切换页面/会话或连接中止而结束时，不应保留永久“执行中/未完成”的工具活动；历史数据中的遗留 `running` 活动应显示为明确终态。
- 根因：前端在流被中止或未收到 `tool_end` 时通过 `replySnapshot` 持久化了仍为 `running` 的 `ToolActivity`；`ToolActivity.status` 没有中止态，`readProjects()` 只把 `run.status === 'running'` 修正为 `interrupted`，未收尾 `run.activities` 中的 `running` 活动。
- 修复范围：`src/project-store.ts` 新增 `settleRunningActivities()`，在 `readProjects()` 读取历史 single 回复和 `src/App.tsx` 的 `sendMessage()` 最终保存快照时将遗留 `running` 活动标记为 `failed`（工具卡显示“失败”）；不改变工具执行、重启或服务端中止逻辑，不迁移或删除用户数据。
- 验证结果：`npm run build`（`tsc -b && vite build`）通过；`git diff --check` 无新增问题。未在运行中的 Tauri/WebView2 界面上实测中止后回看路径。
- 回退方式：回退 `src/project-store.ts` 的 `settleRunningActivities` 与 `readProjects()` 调用，以及 `src/App.tsx` 的导入和 `finally` 中 `activities` 收尾后重新构建前端；无数据结构或用户数据迁移。
- 授权依据：用户在当前指令中明确要求“修复”该 Bug。
- 关联记录：`CHANGE-211`

## BUG-010：get_context 将成对的占位值误作目标工程和图页

- 状态：代码已修复，用户选择稍后自行重启 Pi Runtime 生效。
- 来源日期：2026-12-13
- 用户报告：Boardx 多次声称改为读取活动页，实际工具参数仍带有占位目标，反复报工程不一致。
- 实际表现：旧 Runtime 的 `/api/schematic/direct` 使用双 `unused` 目标复现 HTTP 400。
- 预期表现：读取活动页时使用真实活动页或请求选择；保留指定的上下文字段，不将不完整或错误的显式目标回退到活动页。
- 根因：`BUG-003` 的兼容逻辑只识别空白字符串，非空 `unused` 被当作显式目标，跳过活动页解析。Responses 请求默认省略 strict，服务端可能把共享工具的可选分支变为必填；未对外部模型生成过程作推断。
- 修复范围：仅对 Responses 的 `schematic_operations` 声明 `strict:false`。Pi 校验前对 `get_context` 只保留相关字段；Pi 和直调入口将双 `unused` 按未指定目标处理，单侧占位拒绝。保留显式工程校验。
- 验证结果：Runtime 类型检查通过。默认环境 50/51 项通过，既有检索测试缺少代理重试；仅为测试进程提供回环占位代理后 51/51 通过。模拟 Responses 经 Pi 调用真实 EDA，确认仅 action 必填、写工具声明不变，P1 器件、导线、网表读取成功；直接执行错误工程仍拒绝。未重启用户运行中的服务，未改图。
- 回退方式：回退 `apps/pi-runtime/src/agent-policy.ts` 的请求扩展、`easyeda-schematic.ts` 的读取参数处理和 `schematic-query.test.ts` 的相关用例后重启 Runtime。
- 授权依据：用户提供失败参数并明确要求“修复这个问题”，随后选择“稍后自行重启”。
- 补充复现与修复（2026-12-13）：原问题继续出现，用户提供的目标变为双 `x`。旧服务返回 400，首版修复也会保留该目标。补充识别双 `x`，以及同一个值同时填入两个目标 ID、快照 ID、原理图 ID 与热点标签的情况。单侧 `x` 报目标不完整。
- 补充验证：类型检查及原理图 18 项测试通过。独立进程回放完整 `x` 请求，直调和 Pi 参数预处理后均读到 P1 的器件、导线与网表，真实不匹配目标仍拒绝。桌面 12:17 启动时复用了 10:06 的独立 Runtime，按用户选择等待自行重启。
- 关联记录：`BUG-003`、`REQ-021`、`CHANGE-156`、`CHANGE-157`

## BUG-009：新器件自动编位号尚未完成即被判定为图页冲突

- 状态：已修复
- 来源日期：2026-12-13
- 用户报告：用户要求修复工具在 EDA 自动编位号后仍报告“读取期间变化”。
- 实际表现：新放置器件初次回读的 Designator 仍为空、Unique ID 尚未生成，短时间内重复读取仍返回未分配快照；随后 EDA 自动写入 C3/gge7，触发写入前/批次核验的外部变化错误，造成部分写入且未保存。
- 预期表现：写入器件后等待 EDA 的位号与唯一 ID 均分配并稳定，再继续下一项；同时继续检测新器件之外的图纸改动和已经分配标识的变化。
- 根因：旧 settlePlacement 只触发一次 Protel2 网表读取后读取单个源码快照，将当时尚未执行的异步自动编号当作并发编辑。
- 修复范围：新增有界的原子 EDA 等待脚本；每 150 ms 回读，最多 30 次。只容忍当前新器件的占位/未分配位号、ID 及层级刷新，其他对象变化、已分配标识变化或超时均停止后续写入。
- 验证结果：Pi Runtime 类型检查及 50 项测试通过，含生成的 EDA 脚本延迟补号测试。真实 P1 原理图只读执行该脚本成功，且前后源码完全一致；没有重放真实放置或连线写入。原会话已产生的部分写入未保存。
- 回退方式：回退 `apps/pi-runtime/src/easyeda-schematic.ts`、`apps/pi-runtime/src/schematic-history.ts`、`apps/pi-runtime/src/schematic-query.test.ts` 中 `placementState`、`placementIsSettled`、`placementSettlingScript` 和调用改动；不涉及 EDA 数据。
- 授权依据：用户当前指令明确要求“修复”。
- 关联记录：`REQ-012`、`REQ-032`、`CHANGE-153`

## BUG-008：基础供电设计重复追问可选指标并扩展交付范围

- 状态：已修复（提示策略已验证，真实模型复测待完成）
- 来源日期：2026-12-13
- 用户报告：最近 DC/DC 会话对已答「未定」「随便」的纹波、误差重复询问，简化目标后仍耗时完善文档和器件依据。
- 实际表现：首份方案前 3 轮共 11 题，用户简化后说「继续」又触发 53 次工具调用并额外生成方案文件。
- 预期表现：仅澄清影响当前任务的关键缺项或冲突，尊重可选项答复与后续简化指示，完成必要核对即交付。
- 根因：系统与询问工具提示缺少可选项答复规则，记忆提示把用户决定的条件泛化为必答项，缺少按交付范围停止补查的指引。
- 修复范围：`apps/pi-runtime/src/agent-policy.ts`、`apps/pi-runtime/src/ask-user.ts` 统一询问规则，续聊沿用简化范围，按需复用依据、合并记录。
- 验证结果：Pi Runtime 类型检查和 42 项测试通过。独立加载普通、YOLO、Sleep 各自开启和关闭设计记忆的提示，6 种组合通过。未调用外部模型重跑。
- 回退方式：撤回上述两处文件中本次提示词改动。
- 授权依据：用户点名过度询问和过度设计并明确要求「先修复」。
- 关联记录：`REQ-026`、`REQ-031`、`REQ-033`、`CHANGE-147`

## BUG-007：PCB 目录操作、写入核验和聊天回执异常

- 状态：已修复
- 来源日期：2026-12-12
- 用户报告：用户要求修复 `REQ-029` 检查中发现的可复现故障，并明确允许在真实 EDA 会话中验证。
- 实际表现：新建 PCB 错误地要求已有 PCB UUID；目录操作因参数二次序列化失败；普通 Board 关联被误作复用模块关联；错误位置或走线属性可误报成功；聊天工具卡默认折叠，未直接呈现实际写入结果。
- 预期表现：目录操作按明确目标执行并回读；放置、移动和走线按实际属性核验及保存；聊天直接显示成功、失败和部分写入的实际情况。
- 根因：生成的 CLI 脚本参数边界错误，目录关联和异步更新处理不足，回读只核对 ID 或数量，工具结果没有独立的可见回执。
- 修复范围：修正 `pcb_operations` 目标参数、目录核验与复用模块保护；回读器件坐标/层/角度及走线端点/网络/层/线宽，最后复查走线各段，独立报告保存回执；工具事件向聊天界面传送醒目的写入回执。
- 验证结果：29 项 Pi Runtime 测试（含 9 项 PCB 回归测试）和前端构建通过。真实嘉立创 EDA 临时 PCB 实测创建、重命名、放置、移动、走线、对象回读及删除，通过后清除临时板并核对原目录与标签页；聊天回执尚待桌面端验收。Pi Runtime 全量类型检查最近一次仅报 Design Memory 测试的类型错误。
- 回退方式：按本记录回退 PCB 工具及专项测试、与 PCB 有关的工具事件/聊天回执和提示词改动；不涉及数据迁移。
- 授权依据：用户针对已复现问题明确要求“修复并尝试改进”，随后授权在真实会话中操作。
- 关联记录：`REQ-029`、`DEC-023`、`CHANGE-133`

## BUG-006：立创商城设置将旧 Runtime 的 HTML 404 当成 JSON

- 状态：已修复
- 来源日期：2026-12-12
- 用户报告：立创商城设置显示 `Unexpected token '<', "<!DOCTYPE "... is not valid JSON`。
- 实际表现：本机 4180 的 `/health` 正常，`GET /api/lcsc/settings` 却返回 HTML 404，页面直接显示解析异常。
- 预期表现：正常读取设置；接口缺失或响应异常时提供可操作提示，刷新成功后清除旧错误。
- 根因：旧 Pi Runtime 早于商城接口代码启动，仍占用 4180；设置页未检查响应类型就调用 JSON 解析。
- 修复范围：重启本工作区旧 Pi Runtime，由 Boardx 监管进程加载当前源码；`src/LcscSettings.tsx` 统一处理读取、保存、移除和 WebView2 开关的响应，处理缺失接口、非 JSON 及无效状态，保留后端 JSON 错误信息。
- 验证结果：用实际 404 和模拟 HTML 200、损坏 JSON、空状态、JSON 502 检查错误提示；重启后直连 4180 实测 HTTP 200、application/json，前端解析函数读出未配置状态。前端生产构建及组件 Oxlint 通过。未使用真实密钥验证商城业务。
- 回退方式：仅还原 `src/LcscSettings.tsx` 本次响应处理和提示改动，无凭据或数据迁移。
- 授权依据：用户对“直接修复并重启验证”明确回复“是”。
- 关联记录：CHANGE-131、REQ-030

## BUG-005：多个 EDA 会话未触发 Boardx 目标选择

- 状态：已修复
- 来源日期：2026-12-12
- 用户报告：检测到多个已打开工程的嘉立创 EDA 会话时，没有触发让用户指定目标。
- 实际表现：CLI 将候选工程和图页拼入错误文本，Agent 可能只转述错误；Boardx 没有弹出选择并等待用户回答。
- 预期表现：多个可识别会话且调用未指定目标时，Boardx 应通过现有询问交互让用户选择目标工程和图页，选择后继续原操作；取消或无效选择不得静默选取。
- 根因：EDA CLI 会话选择仅抛出普通 Error，没有接入 Boardx 已有的 `ask_user` 等待通道。
- 修复范围：为 EDA CLI 增加当前 Agent 调用上下文内的会话选择回调；多会话时生成单选询问，用户选择对应会话后继续调用；使用 `AsyncLocalStorage` 隔离并发聊天任务；扩展 `ask_user` 复用等待和校验结果的能力。
- 验证结果：Pi Runtime TypeScript 类型检查通过；20 项 Pi Runtime 测试全部通过。真实双 EDA 窗口交互尚未在桌面实例复测。
- 回退方式：回退 `apps/pi-runtime/src/easyeda-cli.ts`、`apps/pi-runtime/src/ask-user.ts` 和 `apps/pi-runtime/src/server.ts` 中本次会话选择回调及询问复用改动；无需迁移或删除用户数据。
- 授权依据：用户于 2026-12-12 明确要求直接修复此 Bug。
- 关联记录：CHANGE-124

## BUG-004：boardx-dev 启动的 Tauri 开发版因 Rust future 非 Send 而构建失败

- 状态：已修复
- 来源日期：2026-12-12
- 用户报告：boardx-dev 启动器无法使用；用户诊断后明确要求“fix it”。
- 实际表现：`boardx-dev status` 正常识别 CLI 管理的 runner 和 Vite，但 runner 日志显示 Tauri 构建失败，桌面应用无法启动。
- 预期表现：通过 boardx-dev 启动的 Tauri 开发栈应成功构建并运行。
- 根因：`execute_research_search` 在异步命令中创建同步 `MutexGuard`，并在 `spawn_blocking(...).await` 期间保留该 guard，导致命令 future 不满足 Tauri 要求的 `Send`。
- 修复范围：在 `src-tauri/src/research_search.rs` 将 `SEARCH_LOCK` 获取限制在独立词法作用域中，使锁 guard 在首次 await 前释放；移除窗口构建闭包中的未使用原子计数递增。
- 验证结果：`cargo check --manifest-path src-tauri/Cargo.toml`、`cargo build --manifest-path src-tauri/Cargo.toml` 及 `rustfmt --check` 均通过。`boardx-dev restart` 返回退出码 0；随后状态记录中的 runner 仍存活，Vite 已在 1420 端口就绪，启动日志无 Tauri 编译错误。
- 回退方式：仅回退 `src-tauri/src/research_search.rs` 中词法作用域改动及未使用计数移除；无用户数据迁移或删除。
- 授权依据：用户报告故障后明确回复“fix it”，要求修复当前启动 Bug。
- 关联记录：CHANGE-123、REQ-022

## BUG-003：原理图读取的空目标参数导致误报工程不一致

- 状态：已修复
- 来源日期：2026-12-12
- 用户报告：绘制 CH32V003 最小系统时，已打开正确工程仍反复提示工程不一致；诊断后要求“修改”。
- 实际表现：会话调用 get_context 时持续携带 projectUuid 和 sheetId 均为空字符串的 target，以及无关占位字段；活动页自动识别被跳过，空工程 ID 触发工程不一致错误。
- 预期表现：读取当前活动页时省略目标；兼容历史调用中的全空目标。不完整的显式目标应提示参数错误，真实错误工程仍应拒绝。
- 根因：resolveTargetOrSelection 以 target 对象是否存在判断显式目标，没有区分全空 ID 与有效目标。Agent 虽声称省略参数，实际调用仍携带空对象。
- 修复范围：easyeda-schematic.ts 在只读工具入口将全空或全空白目标按省略处理，拒绝不完整或类型错误的目标；工具及参数说明增加最小调用示例并要求省略无关字段。schematic-query.test.ts 增加不完整目标回归测试。
- 验证结果：Runtime 类型检查及 16 项测试通过。当前 Runtime 已加载修复；通过实际 HTTP 工具入口读取工程 111 / P1，省略目标、全空目标、全空白目标及正确显式目标均成功；缺少图页 ID 返回参数提示，错误工程 ID 仍返回工程不一致。未修改原理图。占位字段的模型生成来源尚未确定，未声称已验证模型不再生成占位字段。
- 回退方式：仅撤回上述工具入口兼容处理、说明和新增测试，再重载 Runtime；无需迁移或删除用户数据。
- 授权依据：用户在明确诊断结果后回复“修改”，要求修复当前 Bug。
- 关联记录：CHANGE-105、REQ-012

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

## BUG-002：立创商城器件查询误停在登录、无法读取结果或返回未筛选结果

- 状态：分类、关键词和枚举筛选已修复并桌测通过；页面不确认数值范围条件时会返回错误，数值范围提交和登录恢复待进一步验证。
- 来源日期：2026-12-11
- 用户报告：立创商城无法用于查询，明确要求修复。
- 实际表现：已登录的查询仍停在登录提示；分类页返回结果计数但读不到商品，放宽旧选择器后会读到页头推荐；选择封装后仍可返回未筛选的旧结果。
- 预期表现：已登录会话能按商城分类和关键词返回实际器件；筛选后返回匹配的商品，商城未确认筛选条件时报告错误。
- 根因：查询通过全页文案判断登录，加载期间可误判；分类依赖链接点击，可能在另一窗口打开。商品行在结果区域进入视口后才渲染，旧提取逻辑从全页锚点向上匹配。筛选选项使用鼠标按下和松开事件处理选择，另需提交“应用筛选”。
- 修复范围：`apps/pi-runtime/src/lcsc-browser-bridge.ts` 与 `apps/pi-runtime/src/lcsc-selection.ts` 共用登录状态判定，直接导航后台 WebView2 到目标分类，滚动并等待商品卡片，提交并核验枚举筛选，明确报告未确认的筛选。
- 验证结果：在 Windows 桌面版用实际 `lcsc_catalog` 工具验证分类列表、贴片电阻商品卡片、精确查询 `RC0603FR-0710KL`、零结果和 `1206` 封装筛选。`9–11 Ω` 数值范围未获页面确认，工具返回明确错误。Pi Runtime 类型检查和 3 项现有测试通过。实际登录或验证码后的恢复路径未复测。
- 回退方式：回退上述两个 Pi Runtime 文件中的本次修复，再重启 Pi Runtime。
- 授权依据：用户于 2026-12-11 明确要求修复立创商城无法查询。
- 关联记录：`REQ-010`、`BUG-001`、`CHANGE-080`
