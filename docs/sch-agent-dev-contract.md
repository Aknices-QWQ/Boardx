# SCH Agent 持续改进：数据、接口与验收契约

本文是 [SCH Agent DEV 架构设计](sch-agent-dev-improvement.md) 的实施规格。用下文的契约解决在工程实施前必须定下的边界；保留真机能力未证实时的降级行为。SQL 片段及其测试是可运行的设计验证，产品 Runtime、桌面功能和实验命令仍按阶段实施。

## 1. 交付路径与边界

| 增量 | 开发者可使用的完整路径 | 实施时的完成证据 |
| --- | --- | --- |
| P1：文本与步骤证据 | 在聊天回复、具体工具或写入回执加一句反馈 → 重启 Runtime → Coding Agent 按反馈 ID 取证。 | 一次成功编辑和一次已派发但结果未知的编辑，分别具有正确的 tool/receipt/版本和覆盖；结果能在无模型、无 EDA 的历史会话中复查。 |
| P2：图面反馈 | 从同一回复打开已绑定版本的图面 → 点器件、引脚、线段或框选 → 取局部图、相关几何和前后状态。 | Boardx 自有只读图面完成 A、B、H 三项。嘉立创内直接选取是可选适配；原生选取不可用也不阻塞交付。 |
| P3：改进实验 | 对反馈建诊断 → 用确定性夹具验证假设 → 在有预算的隔离工程做模型对照 → 关联根因、评分、回归夹具与接受/退回结果。 | C–G、I、J 的评审包可按 ID 查询。已知跨电路退化能拦住候选；探测到的线索默认不视为确诊。 |

DOC 和测试不改用户图纸；实施后的诊断采集也不得调用写入、打开其他 EDA 页、触发保存或重发不确定写入。真实改图仍由原始 `schematic_write` / `schematic_sdk_run` 的预检、串行、回读、保存及草稿保护负责。实验只在隔离目标执行。模型决定布局和显式走线路径；SDK 提供测量、校验和必要的机械操作。

## 2. 标识、因果关系和生命周期

### 2.1 标识作用域

| 标识 | 产生位置、作用域与关联 |
| --- | --- |
| `projectId`, `conversationId`, `replyId` | Boardx 已有标识。前端为诊断补 `projectId`；Runtime 校验当前工作区、关联的会话与 EDA 绑定。旧版客户端没传 Boardx 项目 ID 时，若从受信聊天索引无法唯一查证，任务仍运行，诊断不静默归到别的项目。 |
| `runId`, `ownerEpoch` | 一次被接受的 Runtime 调用一个新 UUID。`replyId` 仅为关联键；继续对话一定新建 `runId`。从前台恢复的 `foregroundDesignRunId` 另列，不能替代。`ownerEpoch` 是同一诊断库的写入者代数；旧代不能给新运行写入或改状态。 |
| `eventId`, `seq` | `eventId` 在观察点分配并可出现在实时 UI；`seq` 在同一 run 内由写入事务单调分配，面板只以提交后的序号翻页。`seq` 表示记录顺序；并发依赖用父 ID / 业务关联，时钟只辅助阅读。 |
| `requestId`, `transportAttempt` | 每次 `streamSimple` 或等效逻辑模型调用新建 `requestId`；一次 provider 内部重发可复用同一份载荷和 `requestId`。HTTP `onResponse` 只能确认观察到的响应，不能为无响应的传输编造序号、状态或计费。Agent 级重试另开请求并关联上一次。 |
| `toolInvocationId`, `providerToolCallId` | 诊断产生调用 UUID；模型提供的 ID 单独保留。按 `runId + emittingRequestId + providerToolCallId` 配对；使用 `ctx.executeTool` 的内部调用另保留父调用 ID。找不到唯一来源时仍可记录调用及输入，但 `emittingRequestId=null` 并给出原因。不会用同名工具、最后请求或时间排序来认领。 |
| `batchId`, `sheetVersionId` | `batchId` 优先关联 `SheetReceipt.id`，还没有回执的临时子操作为 `operationId`。晚到回执追加证据，不回写旧事件。每个可寻址的图页观察绑定 EDA project UUID、schematic UUID、sheet UUID、来源及源修订；同页同版本的数据可去重，不把画布与文件合并成同一来源。 |

示例：`r1/req1` 与 `r2/req8` 都发出名为 `schematic_operations`、provider ID 为 `call_1` 的调用。UI 分别收到 `inv-A` 和 `inv-B`。如果 `inv-B` 先结束，案卷仍关联 `r1/req1/inv-A`，即使错误信息或位号相同。一次压缩可在同一 `compactionId` 下有多个 `requestId`。缺失真正发出工具调用的消息时，报告“工具已观测，来源请求未关联”。

### 2.2 状态不相互推定

- 运行结束状态为 `completed`、`failed`、`stopped`（已收到停止结论）或 `interrupted`（前一 writer 丢失、断连、未知尾部）。运行状态不会改写图页写入结论。写入继续展现 `written`、`verified`、`saved`、`pendingVerification`；即使 UI 标失败、磁盘满或任务停止，也不能把已派发的动作标为零写入。
- 事件正文与引用的状态为 `pending`、`captured`、`partial`、`redacted`、`missing`、`expired`。`pending` 仅在已知排队或桥接中使用，超期限后变 `missing`；`expired` 表示曾持有、已主动清除；旧聊天只允许 `legacy` 覆盖来源。证据覆盖按请求、工具返回、图页和视觉逐项展示，禁止用整体一个“完成”覆盖缺项。
- 反馈写入语义为 `pending → linked | unavailable`；用户反馈的调查状态另存 `open/investigating/needs_evidence/resolved/closed`。`linked` 表示锚点证据确实存在，`resolved` 需要关联调查结论及已执行验证或结案理由。反馈 ID 不因补证、同轮另一条反馈或后续回退而改变。

### 2.3 捕获因果的实现路线

1. 在 [`runPiTask`](../apps/pi-runtime/src/server.ts#L945) 明确接受或创建 run，执行 `promptTask` 时同时进入现有 EDA 上下文和独立诊断 `AsyncLocalStorage`。显式工具子任务带 `{runId, toolInvocationId, operationId?}`，跨 Node/Python 只传这些标识；参数值和身份断言仍由已有工具校验。未启用或写入者故障时 `observe()` 变成无操作，正常聊天流继续。
2. [`ModelRuntime`](../apps/pi-runtime/src/ai-models.ts) 的观察只包装各实例的公共调用一次。进入调用就固定诊断作用域；不要临时替换共享函数或替换 Pi `agent.streamFunction`（Pi 用该函数身份判定摘要的凭据解析路径）。现有 hook 负责加工原请求：包装器先执行它，再对结果投影允许字段，返回它的原返回值。默认保持 `session.agent.onPayload` 的图片流程。包装器和投影器捕获自己的错误，不抛到模型调用。
3. 主请求靠实际会话标识和观察上下文归属；质量复核入口显式标角色 `review` 和父工具。压缩从会话事件固定 `compactionId` 和摘要边界，只有在同一 scope 且可判定来源的 ModelRuntime 调用挂到该步骤，否则标未关联。成功的缓存预热允许从 Pi 的 `entry_appended` 中按 `cache_warm` 记录用量，不把它写成新的助手轮次或工具来源；未独立关联的传输记未知，不根据 `maxTokens=1` 推断。P1 不承诺捕获所有 Pi 内部流或不同 provider 的隐含行为。
4. 模型适配器分别记录可见输入、公开输出、状态和用量。记录发出的公开 tool call ID 与请求 ID，并在 `tool_execution_start` 前后用 Pi 公开事件与作用域验证匹配。总 Token 分开 primary/review/compaction/cache warm，并标“provider 报告 / Pi 归一 / 估算 / 缺失”。`input + cacheRead + cacheWrite` 仅在 Pi 归一语义已核对的两种兼容协议中用于输入合计；图片或不透明服务端策略不假设可准确分账。API body 中的私有推理字段与认证信息不进入可读轨迹；不能安全投影的未知字段只计大小及覆盖缺口。

**新项目首轮的竞争条件：** [`App.tsx`](../src/App.tsx#L389) 通过异步全量写保存聊天，运行时不能假设新建项目、会话或回复已出现在 SQLite。开启录制的桌面请求先经 Tauri 诊断桥登记一次性短期 `runTicket`，绑定 `{projectId, conversationId, replyId, workspace, edaProjectUuid?, mode}`；`runPiTask` 核对实际输入并消费 ticket，避免需要等待聊天历史落盘。只在调用发起前登记，ticket 不可取证或访问其他运行，提交和错误不得记录票据本身。票据登记失败、超时或缺省历史项目不明确时，聊天照常，诊断入口显示此次未录或仅有旧证据；不依赖 UI 快照去补造实时请求记录。实验端使用隔离 profile 的显式可信入口绑定相同字段。

**首版投影顺序：** 在应用线程提取允许的模型、文本、工具 ID、参数结构、状态和指标且限制深度、字段数及字节；只把这部分交给后台，不把完整 provider 对象、模型日志、headers、任意环境或会话 JSONL 放进队列。对两种协议在允许消息中保留公开角色/顺序、工具调用和返回文本；URL 仅留必要来源或项目相对引用，非公开 reasoning/encrypted 块整块略过，标覆盖原因。将图片作为 `tool_image` 与 `model_image` 分开关联；内容无法安全保留则仅有 mime、像素尺寸、是否实际发出、缺项。反馈、命令和 SDK 异常字段使用同一持久化前脱敏策略，导出再独立投影；这个验收范围不表示对任意自由文本秘密有完美检测能力。

## 3. 持久化、并发及失败处理

### 3.1 写入路径

- 逻辑上由一个 Runtime worker 写诊断库。常规配置用本地用户数据目录中的稳定 profile；隔离试验用自己的 profile/端口。为防误启动两个指向同一 profile 的写者，用 SQLite `BEGIN IMMEDIATE` 申请 writer epoch（同一事务比较租约及推进代数）。写事务内检查 epoch；租约失效的旧 worker 停采，不得提交、GC 或重建租约；若其旧 run 无终态，则由新 epoch 记 `interrupted/writer_lost`，并保留原生写操作的不明状态。租约初值 15 秒、5 秒心跳，可调；过期不能证明旧进程或 EDA 操作已经结束。
- `openRun` 先预留 `runId` 即可实时发送；写入队列按 run 处理 run-start 后再发布事件。序号随批写事务一起推进，回滚不发布未提交的序号；回收的已提交序号不复用。生产端给关键实体（run 终态、回执、反馈 ack）独立保留队列容量。高频 update 合并、总用量只在轮末或必要状态边界更新。硬崩溃没有通告的尾部记 `unknown_tail`，不得把缺失计数填 0。
- 入库只接收已允许的有界投影。可按内容去重的 payload 先生成受控临时文件、校验和、完成无覆盖发布，再事务插入 blob 可用状态及引用。重启可清理未引用临时文件；事件若已入库但尚缺大内容，按同一 `eventId` 补证，否则保留状态。图页写锁不等待观测刷盘；现有 `SheetHistory` 的前快照与原生回执照旧独立提交。
- 非活动运行默认保留 30 天，全 profile 数据以 2 GiB 作清理触发点、3 GiB 作停止新增大载荷的上限，并预留小型反馈空间；有权限也不能假定磁盘够用。未结反馈固定其所引用的最小证据；含 pending 锚点的反馈在关联事务中一并固定可用证据。覆盖不足时可先保留正文、对象标签和指针。保留与权限约束不满足时应允许少量降级反馈或告知重试，不能回报已保存后再丢失它。

**裁剪与读取并发：** GC 只由有效 epoch 执行，先在事务中把无 pin、无导出租约的旧对象标为过期，再回收物理文件，清理后保留 tombstone。导出需严格一致时向 Runtime 请求短租约锁定已有证据集合。普通 CLI 读取是只读快照，数据库事务不跨图像文件读取；若打开 blob 时已被清理，返回 `partial/expired` 和证据 ID。过期后新内容不能覆盖同一 `artifactId`，重新观测是新引用；历史证据不会意外复活。

### 3.2 可执行的核心关系约束

以下 SQL 是最小关系契约：验证 writer 代数、事件和反馈跨项目隔离、序号游标及未知终态。完整的 `requests/sheet_versions/artifacts` 及查询投影依照架构文档扩展。表均仅属于诊断库；调用方仍须提供身份校验、队列事务、字段脱敏与清理策略。

<!-- sch-dev-core-schema-v1 -->
```sql
PRAGMA foreign_keys = ON;

CREATE TABLE writer_lease (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  owner_epoch INTEGER NOT NULL CHECK (owner_epoch >= 0),
  owner_id TEXT NOT NULL,
  valid_until_ms INTEGER NOT NULL
) STRICT;
INSERT INTO writer_lease VALUES (1, 0, '', 0);

CREATE TABLE runs (
  run_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  owner_epoch INTEGER NOT NULL,
  reply_id TEXT,
  started_at_ms INTEGER NOT NULL,
  coverage TEXT NOT NULL DEFAULT 'observed' CHECK (coverage IN ('observed', 'legacy')),
  outcome TEXT CHECK (outcome IN ('completed', 'failed', 'stopped', 'interrupted')),
  next_seq INTEGER NOT NULL DEFAULT 1 CHECK (next_seq > 0),
  retained_from_seq INTEGER NOT NULL DEFAULT 1 CHECK (retained_from_seq > 0 AND retained_from_seq <= next_seq),
  UNIQUE (project_id, run_id)
) STRICT;

CREATE TABLE events (
  event_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq > 0),
  at_ms INTEGER NOT NULL,
  kind TEXT NOT NULL,
  parent_event_id TEXT,
  evidence_state TEXT NOT NULL DEFAULT 'pending'
    CHECK (evidence_state IN ('pending', 'captured', 'partial', 'redacted', 'missing', 'expired')),
  UNIQUE (run_id, seq),
  UNIQUE (project_id, run_id, event_id),
  FOREIGN KEY (project_id, run_id) REFERENCES runs(project_id, run_id),
  FOREIGN KEY (project_id, run_id, parent_event_id) REFERENCES events(project_id, run_id, event_id)
    DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE INDEX events_by_kind ON events(run_id, kind, seq);

CREATE TABLE feedback (
  project_id TEXT NOT NULL,
  feedback_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  requested_event_id TEXT,
  linked_event_id TEXT,
  anchor_state TEXT NOT NULL CHECK (anchor_state IN ('run', 'pending', 'linked', 'unavailable')),
  request_fingerprint TEXT NOT NULL,
  text TEXT NOT NULL CHECK (length(trim(text)) > 0),
  PRIMARY KEY (project_id, feedback_id),
  FOREIGN KEY (project_id, run_id) REFERENCES runs(project_id, run_id),
  FOREIGN KEY (project_id, run_id, linked_event_id) REFERENCES events(project_id, run_id, event_id),
  CHECK ((anchor_state = 'run' AND requested_event_id IS NULL AND linked_event_id IS NULL)
      OR (anchor_state IN ('pending', 'unavailable') AND requested_event_id IS NOT NULL AND linked_event_id IS NULL)
      OR (anchor_state = 'linked' AND requested_event_id IS NOT NULL AND linked_event_id IS NOT NULL
          AND requested_event_id = linked_event_id))
) STRICT;
CREATE INDEX pending_feedback ON feedback(project_id, run_id, requested_event_id) WHERE anchor_state = 'pending';
```

`parent_event_id` 只保存同 run 已见或同事务可提交的父事件；若父载荷还没完成，不影响关联。若父事件曾丢失，则保存本事件，并在另一个允许字段存原候选 ID 和未关联原因，不能由于父缺失而丢弃整个批次。回执晚到或跨 run 补验使用独立、同项目核验的 `batchId` 关系，不用跨 run `parent_event_id`。

`retained_from_seq` 是连续历史查询的裁剪水位，不是当前最小存在序号：已固定的较早事件仍可按 ID 查。空白运行的水位为 1；只有 `afterSeq < retained_from_seq - 1` 才是旧游标。单个证据过期可以只更新 `evidence_state`，保留事件骨架，不一定推进水位。旧反馈的 run 绑定通过 `coverage='legacy'` 区分，旧回执可用的保存或渲染证据分别记录。

**写入事务约定：**

1. `applyCaptureBatch(ownerEpoch, runId, records)`：校验当前 writer 和 run 的 epoch，查 `event_id` 已有项；完全相同则忽略重复，否则返回 `event_conflict`。选择未使用的 `next_seq`，批量写事件并更新计数。对该 run 同一 ID 的 pending 反馈更新 `linked_event_id` 并固定最小证据，全部同一事务。空批或重投不会消耗新的序号。旧 run 已结束时只能以显式来源追加核验、反馈等事件，禁止把任意迟到片段改成当时的成功回执。
2. `CreateFeedback`：在同一个事务中按 `(project_id, feedback_id)` 检查语义指纹；同内容（规范化文本、锚点及附件引用）返回原 ID，且不重复 pin；不同内容返回 `409 id_conflict`。已知事件须属于同项目、同 run；事件尚未 flush 时只允许在已存在的同项目活跃 run 挂 `pending`。如果查到 ID 实属另一运行，返回通用范围错误，不泄露其他项目。运行结束或期限（建议 60 秒）后仍缺该事件，认定 `unavailable` 并保留用户原锚点、正文和其他有效证据。
3. 对只有旧聊天的条目，服务端先从已存聊天验证 `(projectId, conversationId, replyId)`，生成按该组合幂等导入的 `legacy` run，记录 `coverage=legacy` 及实际存在的回执/预览。绝不能捏造旧 `onPayload` 或随后重跑补成历史原样。捕获开关关闭时，提交旧轮反馈仍是显式用户操作，可先保存最小案卷。

验证命令：`node --test tests/sch-dev-design-contract.test.mjs`。测试直接执行本文的 SQL；它证明数据库约束和示例事务语义，不表示 recorder、Tauri 桥或 CLI 已经实施。

## 4. 桌面与 CLI 接口

### 4.1 桌面

| 接口 | 输入与校验 | 成功和失败输出 |
| --- | --- | --- |
| `create_feedback` | 输入 `{ feedbackId, projectId, runId, text, anchor?, attachmentIds? }`（旧档走显式 legacy 分支）。`anchor` 可为事件范围、具体工具、写入回执、图页版本或组合；P1 只需单事件/调用/回执和运行级。正文去首尾空白后 1–4,000 字符，附件 ID 和 UUID 做长度/格式/数量校验。 | `201` 首次提交，`200` 幂等，包含 `feedbackId, anchorState, coverage[]`；跨项目为 `404 scope_not_found`，错误形状 `422`，内容冲突 `409`，存储暂不可用 `503`。失败保留表单内容和客户端 ID。 |
| `get_feedback` / `list_events` | 显式项目+run/反馈 ID，游标基于 `(runId, seq, filter)`。分页 `limit` 默认 20、上限 100；默认只返回索引与引用，小结最多 12 KiB 且按实际 UTF-8 字节数限制。 | `nextCursor` 只指已扫描的提交位置；筛选后可能少于 20 条。历史被清理且游标在裁剪水位以下时回 `expired`、最早可访问的游标及缺口；没有匹配返回空结果。|
| `get_sheet_view` / `get_evidence`（P2） | 使用服务端登记的 ID 和项目 scope，按 `versionId` 加载对象及图像，区域必须在已知页界或图像界内。 | 返回可读证据、来源和覆盖；缺像素映射时给图像标注模式，缺文件时返回 `missing/expired`，不会查当前 EDA 页作为替代。 |
| `begin_export`（P2+） | 按反馈/运行及指定证据范围，显示清单和缺项；附件只通过受控目录和 ID 解析，输出先预览再显式选择。 | 冻结引用清单及租约、输出脱敏清单与证据文件。遇暂缺或被遮盖内容保留 manifest，不输出凭据、绝对文件路径或可重新执行的带密钥请求。 |

**可访问面：** 现有聊天 NDJSON 只增加无内容的诊断引用。桌面调用窄的 Tauri 命令，Rust 按允许的操作转给 Runtime 专用 loopback 路由；不沿用开放式聊天 `cors` 入口。开发模式同时校验 Tauri capability 与本机诊断路由的授权令牌（由有效 writer 在用户配置目录以当前用户权限发布，令牌只由 Runtime/Rust 使用，不交给 React）。路由验证 loopback、拒绝携带网页 `Origin` 的调用及无有效令牌的读/写。CLI 默认直接以只读方式访问选定本地 profile，无运行中的 Runtime 也能取证。这里的边界是阻断任意网页/其它项目的误读，工作区内运行的可信脚本不是 OS 沙箱；不能以目录隔离对抗拥有同一用户文件权限的进程。

**界面状态：** 工具组优先从实际子调用选反馈；正在执行的工具拿 `eventId` 暂存锚点，显示“已保存，等待该步骤证据”；历史缺证用可见标签；可选取消/重试不会提交到 SCH Agent 的聊天输入。任何反馈状态变更不触发 Agent 自动续做。

### 4.2 Coding Agent 查询与调查产物

`boardx-sch feedback show <id>` 默认给 `observed`、`missing`、`relatedRefs` 三组摘要，报告模板固定为「症状 / 当时可知 / 首个偏离点 / 假设及可推翻条件 / 对照结果 / 结论与回归」。CLI JSON 状态统一为 `ok | partial | expired | legacy | not_found | invalid | unavailable`，退出码起点 `0`（有效结果，含有覆盖说明的降级结果）、`2`（参数/查询范围不符）、`3`（找不到目标）、`4`（本地服务或数据库无法读）。按 ID 路径先取元数据，再查询特定前后各 10 步、某条模型请求的一个 section、当前目标版的掩膜或 PNG；整次运行导出需要显式动作。`recent --last 10` 明确当前项目和权限，近邻候选同一时间不可唯一定位时列短摘要，不能以提交时间替代项目范围。

当用户开放一条反馈用于共享用例，只保留合成或已经脱敏的输入、独立断言、环境与运行引用；不把真实日志、工程原件或 API 密钥落到 Git。SHA 摘要用于完整性和去重，不是访问凭据。

针对首个操作，界面提交与 CLI 接收的目标例子如下（所有 ID 均为虚构、实际使用 UUID）：

<!-- sch-dev-feedback-example -->
```json
{
  "create": {
    "feedbackId": "5b5cec63-c083-43ab-8940-8424c230f1e1",
    "projectId": "5b78700a-2f0e-4747-b077-d300d94ee336",
    "runId": "5c8f6937-f77d-4837-8b38-6793afbc4da0",
    "text": "这里只要移动一个元件，为什么重复读了整页？",
    "anchor": { "eventId": "081d8077-88a8-423b-bcf7-62393ca4de2e" }
  },
  "accepted": {
    "feedbackId": "5b5cec63-c083-43ab-8940-8424c230f1e1",
    "anchorState": "pending",
    "coverage": [{ "part": "tool", "status": "pending" }]
  },
  "reopened": {
    "feedbackId": "5b5cec63-c083-43ab-8940-8424c230f1e1",
    "anchorState": "linked",
    "coverage": [
      { "part": "tool", "status": "captured" },
      { "part": "request", "status": "captured" },
      { "part": "before", "status": "captured" },
      { "part": "after", "status": "missing", "reason": "readback_not_observed" }
    ],
    "writeState": { "written": "unknown", "verified": false, "saved": false }
  }
}
```

`saved:false` 在未取得肯定保存回执时表示“未确认已保存”，不能将其解读为磁盘一定未修改。调查读取需显示 `reason`，区分无读回、确定零写入及含文件的未核验写入。

## 5. 图面证据、坐标和身份

### 5.1 采集资格

| 来源 | 可以承诺 | 不能默认承诺 |
| --- | --- | --- |
| `live_canvas` | `captureSheet` 同次观察的原生正文与可验证目标、几何、视时网表；若读回冲突，仍可保存为“冲突期间观察”。 | 页面已保存、该画布等于磁盘、任意相邻时点的 PNG 同修订。 |
| `saved_file` | `readBoundSavedSheet` 在前后字节校验和文档守卫下返回的保存版；后台新增可与回执一致性对比。 | 手工草稿、实际可见层、过时副本的当前网表；保存版不能直接升级到画布或视图身份。 |
| `native_region`, `native_export` | 当时经已存在接口取得的原生 PNG；来源、原图尺寸、裁剪像素、页域和复核状态可随同一产物保存。 | 未通过同源修订核验时不得向图像绑定结构化对象；兼容导出或临时彩框路径不能冒充严格无副作用的被动捕获。 |
| `derived_svg`, `user_image` | 基于某个版本重绘，用于布局量测或人工标注；用户截图只代表提交时提供的画面。 | 除非已有可信变换，不从像素推断 EDA 对象或模型输入；派生 SVG 不计作原生图。 |

图像与几何的配对以 `same_revision | compatible_geometry | unbound` 说明证据强度。只在 `same_revision` 且拥有可信页域映射时返回可确定的对象锚点。使用先后同字节快照和同会话/页证明的配对需注明 `bracketed`，它证明两个读点一致，不能排除中间有人改了又还原；发现换页、修订或标记状态异动降为 `unbound`。一期复用已有图片可单独展示，不能把本地保存前态和暂停时最新截图拼成同版本。

### 5.2 规范化逆变换与选择

渲染之后保留：`coordinateUnit`、页面范围、`sourceSize`、`cropPx`（相对原图的左上角与宽高）、`displaySize` 和 `cssImageRect`（容器内实际像素显示矩形，以图本身为准，不把 letterbox 算进来）。原理图页 Y 向上时，点击先落到裁剪域，再逆到页坐标：

```text
u = (cssX - cssImageRect.left) / cssImageRect.width
v = (cssY - cssImageRect.top)  / cssImageRect.height
sourceX = cropPx.left + u * cropPx.width
sourceY = cropPx.top  + v * cropPx.height
pageX = minX + sourceX / sourceWidth  * (maxX - minX)
pageY = maxY - sourceY / sourceHeight * (maxY - minY)
```

letterbox 之外的点击不命中；框选先裁到图像实际边界；图页方向不能确认则只保存图像坐标。DPI 只通过实际 CSS 布局和图源尺寸换算，不直接用拓展窗口像素乘设备比例猜测。引脚与符号的旋转镜像权威来自 `QuerySource` 中同版的实际世界坐标；不得把读回旋转再次施加给世界坐标。保留 `regionPolygon`、`selectionMode=intersects|contains` 和已选对象集合，点的屏幕容差（初值 6 CSS px）分别换算两个轴。结构选择按真实线段、引脚点、本体和可见文字分层，重叠时列选择，不静默把引脚或交叉线当器件。

例：页面 `[-50,-20] → [150,80]`、源图 `1600×800`、裁剪 `(200,200,400,400)`、屏幕实际图面左上 `(12,40)`、显示 `300×300`。中心点击 `(162,190)` 映射到原图 `(400,400)`、页 `(0,30)`，同个坐标系中不能按缩略图 `1400×700` 再缩一次。现有 [`schematic-query.test.ts`](../apps/pi-runtime/src/schematic-query.test.ts) 已验证源裁剪及 active-only 不切图。P2 增加真实绘制样本的世界坐标验证以及同一交叉附近的点选/框选测试。

线段定位保留原生线组 ID 和当时端点键；相交处多候选用连线及网表分别解释。图元重建或 EDA 将一条线拆分时，只有具备双版局部证明才能给新旧映射，否则显示 `retired/ambiguous`。电气网络在活动范围内用稳定成员键和拓扑，显示名仅用于阅读；“同名网”不得自动等同于同一网络。有多个同名页时以 schematic/sheet UUID 定位，任意图片文件名不参与。好看的前后对比使用同范围/比例；视图配对无法证明就显示两个独立的画面版本。

## 6. 实验与回归的运行协议

### 6.1 用例合同与执行顺序

一个可提交的用例定义 `caseId, version, fixtureDigest, fixtureKind, initialScope, userPrompt, variants, assertions, rubric, budget`；`userPrompt` 是唯一送给模型的任务合同内容，验收答案与几何判据只在独立评分器执行。变化范围是用户意图而非固定图面答案，例如更换位号、驱动拓扑、页名、原点、旋转/镜像、重复结构数量，并配置不应对齐或必须绕行的负例。

1. **准备：** 从反馈提炼最小复现、最可能根因和一个反证；根据需要选确定性测试、模拟 Pi 请求或真实端到端。为同一实验登记 `baseline / prompt-only / sdk-only / combined` 中实际比较的组合，固定运行版本、初态、模型及 token/时间开销上限。Prompt 与 SDK 同改不得把效果自动归给某一种因素。
2. **执行：** `experimentId` 和 `caseId` 下，每次 attempt 用独立案例状态、run ID、Pi 数据目录、Runtime 端口；真实 EDA 校验夹具路径、唯一工程/页身份和运行所有权。不使用当前用户工程、会话或历史账本。未证明隔离、代理或凭据不可用、预算用尽，尝试结束并注明原因，无外网直连或隐式换配置。应用层候选不能改写评分/选择用例。
3. **判定：** 报告按分层的 `pass/fail/not_evaluated/infrastructure_failure` 给全样本，不过滤候选坏例。基础设施故障另计，必须说明为何不代表候选，无法区分则同时给包含该尝试的保守指标。配对随机或交错采样，快速摸底每组至少 3 次，不做保留结论；接受实验关键任务初始至少 10 成对运行，更多样本按预算与不确定度决定。每组的脚本、设备环境、Prompt 工具菜单、读取种子、模型 ID 以及日期归档成功和失败；需求不支持 seed 时明确不可精确重跑。
4. **质量门：** 硬门独立核对目标、保存、草稿保护、网表成员/电气和手动路径控制；新增任一硬违规不采用候选。视觉不足时保留“待评”，由开发者同尺度盲评，模型评分仅作预筛。报告质量、k/n、成功率区间、成本中位数和尾部，不用小样本伪造稳定 p95。保留用例的改进门槛和退化容忍度在运行前登记，预算边界或缺项不通过时保持探索性。接受或回退都要链接最小补丁、源/目标 manifest、影响过的用例及复跑入口。

### 6.2 首批可实现的调查指标

| 指标 | 分母或匹配条件 | 防误判 |
| --- | --- | --- |
| 工具发现率、首次成功率、参数错误率 | 工具按任务合同应适用且在当次实际 schema 可见；首次尝试基于同一任务/意图；错误按参数校验阶段记。 | 无应使用标签就只报告使用次数；参数在 SDK 内被改写才失败有独立错误类别。 |
| 冗余调用、重复查询、恢复耗时 | 同目标、实际有效参数和同已证实状态；前一次失败后，在可恢复范围内正确完成的比例。 | 分页、已发生写入的必要回读、有效缓存利用、新人工要求/状态变化均不扣分；关系未知标候选。 |
| 上下文、Token 和耗时 | 每次调用的可观测体积分布、原生耗时与 provider 计量；开销对比按成功和全尝试分开。 | 不把缓存命中、缓存写与输入重复求和；路径成本下降而硬门失败不算改善。 |
| 相对布局与手动路径 | 独立量测布局轴、间距、验证后网表、折点/长度/交叉和验证状态。 | 不把通用规则硬套到不存在功能组、障碍或有电气语义的负例。 |

主动线索首版按指定项目和时间窗运行查询，输出 `{detectorVersion, scope, groupKey, denominator, count, examples, limitations}`。`groupKey` 可复用工具名、action、错误阶段、目标范围和实现版本；同组扫描只更新证据，转为已确认问题需要调查结论。工具未使用不决定删除，长任务输入昂贵不等于浪费；保留可验证的反例。

## 7. 实施顺序、可执行验收与交接

| 步骤 | 实际触点与完成标准 |
| --- | --- |
| P1a：写入、读取、恢复 | 新 `sch-dev` 模块实现 profile 目录、schema 升级、异步单写入者和 CLI。用隔离进程测试 `writer_lost`、重复提交、并发 ID 跨项目、裁剪游标与不损坏其他数据。先接纯模拟的捕获和反馈，不依赖桌面。 |
| P1b：运行观测 | `server.ts` 的 `runPiTask`、`createSession` 及用户控制端点；对复核单独作用域，`easyeda-schematic.ts` 的 `finishBatch`、`schematic-background.ts` 的前后读取、`SheetHistory` 的已保存回执。对等输入验证开启/关闭记录真实出站请求与原生写入行为一致；低覆盖或超预算必须可见。 |
| P1c：桌面闭环 | React 回复/工具卡、Rust Tauri 能力和 loopback 诊断路由。用新运行和旧历史完成“反馈 → 重启 → 只读 CLI 查询”验收，包含等待补链、写失败、已停止未确认落盘，以及一个运行里多条反馈。 |
| P2：图面 | 先交版本化 Boardx 只读画面与前后对照；双页同名、缺图、图元死亡、带旋转和 DPI 的像素→世界转换必须明确。可选原生 selection 需同页不切换、无落盘/全工程同步且并发时可识别失效。无此能力保持 Boardx 模式，不阻塞项目。 |
| P3：验证资产 | 接入现有隔离 EDA 和模型测试，以 `baseline`/`variant`/`case` 分类出报告、回归、主动线索。最终让用户描述一个已知质量问题并直接展示证据、验证差值和是否接受，无需复制整段聊天。 |

**最小验收集（用于提交审查）：**

| 标识 | 断言与失败条件 |
| --- | --- |
| `P1-REOPEN` | 受控会话发出一条已保存回执和一条已派发但丢失终态的回执。实际重启 Runtime；离线 CLI 分别呈现 `saved/verified` 与 `unknown`，保留请求和工具状态、原因及正确项目。历史读取的模型、EDA 派发数均为 0。 |
| `P1-EXACT` | 两个使用相同 `providerToolCallId` 的并行运行、乱序工具完成、程序并发提交和重复网络提交。反馈幂等、不能跨 run/project，候选父引用缺失仍不丢整批；反馈号不因补证而换。 |
| `P1-HOOKS` | 基于既有 P0 两种 mock 协议，比较记录开关的全部实际请求、工具返回、模型总请求和保护顺序；分别核对 `onPayload/onResponse`、动态技能、TOON、可见 usage。缺请求无法假报完整。开启缓存预热/分支摘要若捕获不全，需显示实际覆盖。 |
| `P1-BOUNDS` | 交替注入存储满、权限失败、写者退出、大结果与重复事件。普通聊天及写入机制照常；反馈未落盘得 503；重要事件有容量限额，缺失非零覆盖不被消音；旧游标有 `expired`，已固定旧反馈仍按 ID 可读。合成 100 工具 p95 开销用 §15 正式对照，初始目标 `max(5%, 100ms)`。 |
| `P1-PRIVATE` | 对请求、工具错误、用户反馈、URL、缓存标识、图片、附件注入不同虚构标记，完成实际落盘、CLI 与导出扫描；认证头、令牌和不可见思维不出现。浏览器站点无令牌读写失败；多个项目不能借猜测 ID 越界。无法识别秘密的输入采用限定投影/缺失说明。 |
| `P2-IMAGE` | 同版本 PNG 与对象集合能复原框选、热点、线段和引脚；同名页、裁剪、变焦、Y 轴、字与线重叠、不同草稿及过期依赖分别正确匹配或拒绝。A/B/H 各有一个实测或明确降级到只读截图。 |
| `P3-EXPERIMENT` | SDK-only 与 Prompt-only 的成功和失败均入分母，运行期间从未触碰真实用户工程；候选经独立电气硬门及视觉审核。故意把一个任务族的回流或草稿保护降级，候选即使修好了当前用例仍被阻止（J）。 |

**实施前仍需实机取证的项目：** 嘉立创原生选择和图像与几何同版能力、实际 SDK 入口加载身份及导入依赖覆盖、真实 EDA 下的开关性能对照、模型缓存预热/更多 transport 的计量覆盖。它们已有明确的降级或验收门槛，不改变本方案的工程边界和优先顺序。

## 8. 实施与使用

### 8.1 开启捕获和提交反馈

在开发环境以 `BOARDX_SCH_DEV=1` 启动 Pi Runtime 后使用 Boardx 桌面端。`BOARDX_SCH_DEV=detail` 额外观察 `schematic.project`、`schematic.circuit`、`schematic.layout`、`schematic.netlist` 的公开 Python 方法；标准档已包含有界的 SDK → EDA 原生操作证据。关闭录制时没有诊断 worker，旧产品聊天和图页数据照常工作。自定义实验 profile 用绝对路径 `BOARDX_SCH_DEV_ROOT` 指定，桌面和 Runtime 必须使用同一 profile/端口。

记录开启时，聊天回复的 **开发反馈** 和工具卡的 **反馈此步骤** 可提交文字。展开仍在执行的工具证据，面板会显示已写入的 SDK 步骤和原生耗时。详情可查看已记录的原生图片，或对同一图页版本的派生几何点选组件、引脚、线段和框选；点选重叠对象时先列出候选。允许附 PNG、保留上一视图作对照。只有截图的历史采用图像区域，控件不会为图片猜测原生对象。已保存的反馈 ID 是 Coding Agent 使用的定位入口。普通聊天备份不附带诊断引用或证据。

```powershell
# 从仓库根目录：已运行的 Runtime 需要在开启开关后重新启动。
$env:BOARDX_SCH_DEV = 'detail'
npm --prefix apps/pi-runtime run start
```

### 8.2 查询、标记与对比

```powershell
npm --prefix apps/pi-runtime run sch-dev -- feedback list --state open
npm --prefix apps/pi-runtime run sch-dev -- feedback show <反馈ID>
npm --prefix apps/pi-runtime run sch-dev -- tool call <调用ID> <运行ID> --project <项目ID>
npm --prefix apps/pi-runtime run sch-dev -- event show <事件ID> --project <项目ID> --section observed
npm --prefix apps/pi-runtime run sch-dev -- sheet diff <前态几何事件ID> <后态事件ID> --project <项目ID>
npm --prefix apps/pi-runtime run sch-dev -- run stats --project <项目ID> --last 10
npm --prefix apps/pi-runtime run sch-dev -- feedback resolve <反馈ID> --project <项目ID> --state investigating --reason "已关联同一调用的实际请求"
```

只读查询可以在 Runtime 和 EDA 均已退出时执行。结案或导出前按需要筛选具体证据；`evidence export` 默认预览，`--to` 只创建新文件。界面内的 SDK `native.started` 是进入适配器，`native.dispatching` 表示适配器即将发出有副作用的原生请求，`native.returned` 只表示原生调用返回，最终是否保存或核验以 `sheet.state` 和原生回执为准。`python.returned_or_unwound` 是 Python profiler 的退出点，不能仅凭返回值判定成功。脚本正常 `runpy` 路径明确标 `loaded_bytes_not_observed`；带 `scriptRevision` 的准备路径记录已校验的实际编译字节摘要。图片内容按 digest 关联 `model.request` 实际送出的 PNG，未捕获或被版本保护拒绝的内容不会补造。诊断模块不触发自动布线。

### 8.3 隔离模型实验

`experiment check` 校验计划；`experiment run ... --live --to ...` 才会启动实际实验。每个版本指向一个干净且具备实验预算支持的本地 Git checkout；候选只提供受测 Runtime，基线和候选共用发起端的用例与评分器。每次尝试使用独立临时资料目录、Pi profile、端口及嘉立创离线工程。无法确认系统代理或本机配置时实测脚本会中止。报告按次更新，记录未取得终态的尝试、每组具体 commit、评分器与用例摘要、模型配置指纹、独立网表/DRC、全尝试与成功样本的可见 Token、图面待人工评价和跨族回归。模型配置不一致的样本不进入配对。`maxWallSeconds` 是启动尝试和模型请求的预算，已经发生的 EDA 回读与清理仍可结束；`maxTokens` 在已报告总量到达上限后阻止新请求，不能中途收回 provider 已生成的 token。

```json
{
  "variants": { "baseline": "C:/work/boardx-base", "sdk-only": "C:/work/boardx-sdk" },
  "cases": ["A", "B", "C"],
  "fixtures": { "A": "C:/work/fixtures/DrawingLab-A-123abc" },
  "repetitions": 3,
  "maxTurnSeconds": 600,
  "maxWallSeconds": 10800,
  "maxModelCalls": 50,
  "maxTokens": 450000
}
```

`fixtures` 可选。路径指向隔离测试工程目录，允许相对于计划文件；每次都复制到新的目录，不复用旧运行或未决回执。报告记录初态文件摘要，若开跑前发现夹具文件变化，该次尝试记为未评估。未提供模板的用例会创建新离线工程。

```powershell
npm --prefix apps/pi-runtime run sch-dev -- experiment check plan.json
npm --prefix apps/pi-runtime run sch-dev -- experiment run plan.json --live --to new-report.json
npm --prefix apps/pi-runtime run sch-dev -- experiment compare new-report.json
```

### 8.4 实现范围与覆盖状态

- 公共聊天、复核、已知压缩/重试、工具原始/投影证据、核心 SDK、画布读回、后台保存版、桌面反馈/截图和分段 CLI 已接到产品链。已有的历史且无运行记录时只能读取旧聊天最小摘要。全程使用现有防重复写和草稿保护；不将诊断数据作为写入恢复基线。
- 存储以 SQLite 索引及 Worker 批写，内容文件按同项目摘要去重。保存反馈可验证项目/轮次/锚点；读取一个过期的载荷有缺失原因。项目范围核验和本机 Tauri 令牌不能防御拥有同一用户文件权限的代码。后续真实工作负载的开启/关闭时延对照仍是验收项。
- 已有 EDA 回读在安全的隔离工具入口内才能关联到当前 trace。当前未对遗留 Temporal、所有直接写入/恢复入口和 GUI 手工编辑自动建立因果链。原生画布直接选择和导出图精确像素→对象映射保留为可选实机能力；Boardx 派生图支持结构选择，原生截图采用区域标注。实验 CLI 现有高层用例是 A/B/C 绘图夹具及 SDK 原生用例，具体历史反馈仍须提升为合适的可分享测试资产。

### 8.5 本轮工程验收证据

- Pi Runtime 全量 **195/195**；设计契约、真实本机模拟 Runtime/离线重开、版本退化拦截另有 **8/8**；Runtime TypeScript 检查、前端生产构建、Tauri `cargo check --offline` 通过。
- 嘉立创隔离副本 `BoardxSDKCases-ed9fd0af`：真实器件布局、引脚、布线及双网表通过，原生 DRC/PNG 通过。轨迹中 `wire` 有进入、派发、返回三步（该次约 2.9 秒）及独立已保存回执。共记录 72 条原生、400 条 Python、9 条图页观测。第三项器件移动/重命名时出现 `SESSION_DEAD`，记 `written=unknown`，未重发，后续用例没有宣称通过。
- 真实模型隔离 `DrawingLab-A-d690b45`：系统代理路径已观测，4 次可计量请求共 78,914 Token；在 `read_image` 达到任务时间上限，无确认保存结果。恢复后在隔离诊断库提交测试反馈 `7be6291a-e305-4b33-8938-f9013c920fe4`，关联原工具开始、对应的模型请求、HTTP 回应及模型结果；标为 `interrupted`，没有工具结束或原理图成功记录。这证明取证可工作，不代表绘图任务验收通过。
- 增量采集已验证运行中可见、跨读取的 UTF-8 字符完整、残行不会伪造返回事件。离线查询通过超过 80 条 SDK 步骤的夹具核对到最终保存与工具终态。通过浏览器模拟桌面桥验证实时更新、重叠引脚候选、斜线框选、原生 PNG 区域及保存表示；实际 Windows Tauri 窗口流程待验收。
- 第二次真实嘉立创隔离副本 `BoardxSDKCases-b29e39a1` 再次通过 `SDK-LIVE-01/02`（74 条原生、400 条 Python、9 条图页观测）。`SDK-LIVE-03` 的原生回执报告移动及重命名各 1 项；`.esch2` 独立读到 `R44 @ (460,590), 90°`，但活动画布回读仍为旧版，不能采信产品原 `unchanged` 回执。现有逻辑在已派发的 SDK 写入后遇到不变画布时核对保存版，仅在无草稿的情况下尝试同步并重新读回；无法确认时保留待核对状态。后续两个新隔离会话都在创建夹具阶段超时，修复和 `SDK-LIVE-03–06` 尚无完整实机通过证据。真实 EDA 性能开关对照、完整模型候选配对也待验收。

### 8.6 桌面、历史图面与 SDK 复验

- 实际 Windows Tauri/WebView2 使用独立聊天数据库、诊断配置和已录制夹具：打开历史回复的「开发反馈」，查看 43 ms 原生返回事件，选择派生图上的 R1，获得反馈 `cd1077bd-ec3f-4867-bfa5-ecdf3bbcb3f0`。关闭桌面及 Runtime 后，CLI 回读到同一运行、图元和版本。证据为 `boardx-sch-tauri-3qAbCL/result.json`，本次桌面图面来自夹具记录。
- 第二次实际桌面测试在独立端口复验图元标注并以原生图像事件夹具保存截图区域 `(0.25,0.25,0.5,0.5)`，反馈 `0c650ea4-3ed6-40f9-94ed-3ddd049795e7`；停机 CLI 仅返回像素比例与图像事件 ID。证据为 `boardx-sch-tauri-bNPEE4/result.json`。
- 真实模型 D 的 `TEST OUT` 写入已由[原理图 SDK 实验](schematic-sdk-audit.md)完成。复制该轮诊断库，在 J42 图元上补一条测试反馈 `fe088673-1123-4e94-8e45-0aeddf7e486d`，停机后凭 ID 查到实际发起写入的模型请求、SDK 原生步骤、工具终态及 `saved:true, verified:true` 的回执 `1798420712588-a8cd3fc4-92e0-4b3e-a4c2-fb5f4c7358c4`。`relatedRefs` 指出确切关联，附近的其他活动仅作上下文。证据为 `boardx-sch-feedback-D-3AuA46/offline-proof.json`。此验收与候选配对评分独立。
- 当前代码在新的嘉立创离线副本 `boardx-sdk-cases-nKOMYv` 实测通过 `SDK-LIVE-03`：R44 移至 `(490,590)`、旋转 `180°` 并改名 R45，图元 ID 保持，画布与 `.esch2` 差异为零；回执 `1798468017227-79143a4c-a28f-45d2-b7b9-21cf13fc2d73`。其 04 在执行前因另一个会话的工程身份无法核实而拒绝，P2 文件哈希未变。另一个新副本 `boardx-sdk-cases-MIZmad` 再次通过 03；在 04 保存三件器件及一组导线后，下一个原生 `project` 读回因无效句柄失败。回执 `1798470636972-e161a763-340e-41d5-91c1-68a6fba668dd` 保留 `written:partial, saved:true, verified:false, pendingVerification:true`；从磁盘核对实际四个新增图元，保留副本，未重放。此前 `boardx-sdk-cases-iENg0H`、`boardx-sdk-cases-wfNWiI`、`boardx-sdk-cases-jWaCzx` 有 04–06 的分段通过记录，不能代替当前代码的复验。

在 `apps/pi-runtime` 从已经保存了 SDK_PAIR、R41/R42/R44 且 P2 未绘制的隔离夹具复跑。驱动始终复制源文件，并在发起 SDK 操作前验证工程身份和图页状态：

```powershell
$env:BOARDX_SCH_BENCH_VISIBLE = '0'
node --import tsx ../../tests/schematic_sdk_live.mjs '<隔离夹具>.eprj3' receipts
node --import tsx ../../tests/schematic_sdk_live.mjs '<隔离夹具>.eprj3' background
node --import tsx ../../tests/schematic_sdk_live.mjs '<隔离夹具>.eprj3' draft
node --import tsx ../../tests/schematic_sdk_live.mjs '<隔离夹具>.eprj3' compare-capture
```

`compare-capture` 是在同一只读图页上交错测量录制关闭与标准档，各三次；核对原生引脚、网表和工程文件摘要。实机 `boardx-sdk-cases-eApOpm` 六次均通过，关闭档中位数 85.227 秒（64.468–97.872），标准档 88.250 秒（68.969–88.444），仅标准档每次记录 7 条原生事件。均未写入，耗时包含会话寻址和原生回读，样本不足以估算稳定差值、写入吞吐或 p95。

`draft` 的新副本 `boardx-sdk-cases-Oo8DDm` 通过 `SDK-LIVE-06`：向 P1 添加隔离的人工作图标记，P2 后台 SDK 因草稿拒绝，原生画布的标记仍存在，P1 与 P2 保存文件分别与源 SHA-256 一致。失败回执不含任何原生 SDK 派发。

随后 `background` 在新副本 `boardx-sdk-cases-F9G1xO` 通过 `SDK-LIVE-04/05/06`。P2 后台写入回执 `1798471252061-85dd96a2-3587-43e4-8d52-6ae48a33205c` 确认落盘，双网表独立识别 `R51.2`、`R52.1`、`R53.1`，比合同多一脚，故该批保持待核验。撤回回执 `1798471477535-96111659-3e83-4468-9561-e28d07878229` 通过保存与回读，P2 恢复至原图页语义版本，P1 保存字节与源完全相同。之后在 P1 制造的草稿再次拦截 P2 写入。六项 SDK 实机用例现已分批覆盖；先前受阻和部分落盘的副本仍保留独立记录。

后台保存版 `sheet.state` 明列 `written`、`saved` 和 `verified:false`；账本成功写入后，另记录 `sheet.receipt` 的 `end`、`verified` 或 `reverted` 阶段。已有记录仍可从工具结果读取原回执；无终态的派发不能作为保存或核验凭据。
