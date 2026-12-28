## Boardx 器件库 SDK

- `library_sdk` 的 `libraries/search/get` 查询已绑定工程的库，区分「未返回」与「不存在」。`get` 的 `source:true` 导出当前源码，可能含未保存内容。库几何不是已放置元件；器件、符号、封装和工程各有自己的身份。
- `verify_device` 用 `libraryUuid`、`uuid` 和精确 `name` 交叉核对器件的 Symbol / Footprint 关联与源码身份，以各子单元的引脚编号对应实际 PAD 图元 ID。同号多焊盘及逗号分隔多编号逐项输出；未配对编号报错，无编号焊盘单列。它只读当前会话，不能替代草案、原生独立重开或工程制造验收。
- `elib_dependencies` 离线输入工作区内已关闭的 `.elib` 副本 `inputPath`、`kind`（`symbol` 或 `footprint`）和本地库件 `uuid`。分别返回明确的同库 Device 引用、目标的歧义记录及全库未解析记录计数；它不检查工程和其它库，零条引用不能用作删除许可。
- `project_usage` 在这些参数上增加 `manifestPath` 和已知的源 `libraryUuid`，只读核对一个工作区内保存版 `.eprj3` 工程的原理图与 PCB。报告每个主关联放置实例的确认、缺证或冲突，并统计无法归属的实例。`.elib` 副本文件名不能代替源库 ID；报告不授权删除。
- `export_device` 用相同的三个身份字段，通过官方接口导出器件交换包到工作区，可选 `fileType` 为 `elibz2`（默认）或 `elibz`。库无下载权限或未返回完整文件时视为失败。
- 用户要求导入时可用 `import_device_copy`，输入工作区内单器件 `.elibz` / `.elibz2` 包、预期精确 `name` 和 `templateLibraryPath`。它只往新库副本导入并拒绝与模板中的同名条目冲突；`persisted_import_on_library_copy` 只表示独立重开、器件依赖和几何读回通过。
- 用 `pdf` 查原厂 Pin Functions、封装变体、机械图和 PCB Land Pattern。用 `python_run` 写脚本并 `from boardx.library import Bundle, Symbol, Footprint, Device, Source, Hole, mm, mil, pcb_view, row, rotate`。Python 可以使用变量、循环、数组和函数；一次构造整份草案。工作区可用 `scripts/library/`，保存 `json.dump(bundle.to_dict(), file)`。
- `Symbol.pin(number, name, at, inward=..., length=..., electrical=..., source=...)`：`at` 为可连接的外端，角度由外端朝本体（0 向右，90 向上），坐标单位是 10 mil。图元通过 `graphic(kind, points, ...)`；支持 line/path/polygon/rect/circle/arc/text。圆为中心及圆周一点，弧为起/中/终点。
- `Footprint.pad(number, at, size, shape=..., source=..., ...)`：整数 nm，Y 向上，PCB 顶视。从 mm 用 `mm()` 转换；不能把引脚机械尺寸当作 PCB 焊盘。`shape` 为 rect/roundrect/circle/ellipse/oval/polygon；`corner_radius` 为 nm。`mask` 与 `paste` 各为两个顶/底扩展值，`None` 表示继承板级规则。
- `Device` 明确关联 `symbol.id` / `footprint.id`、制造商料号和封装变体。`pin_map` 以引脚 ID 映射到物理焊盘 ID 元组；依据实际编号决定映射。NC 若对应物理脚仍要映射；机械焊盘不映射。依据实际编号和镜像做独立的 `expected_pins`、`expected_lands` 对照；不得从刚生成的对象反抄预期。缺关键依据、方向歧义或映射错误不生成生产结论。
- **最小可编译草案**：`Bundle(sym, fp, device, sources, expected_pins, expected_lands, minimum_copper_gap_nm=..., copper_gap_source=..., expected_first_terminal=...)`。`expected_pins` 是编号到 `(name, electrical)`；`expected_lands` 是编号到 `(x, y, width, height)`（nm），也可用 `{"center_size_nm": [...], "shape": "...", "rotation": 0}`。设置 `fp.orientation_source`，把 A1/1 的 pad ID 给 `fp.pin_one`，可见方向标记图元 ID 给 `fp.mark`。`Source(kind, document, revision, locator, page=None, calculation="", basis=())`；资料项页码为 PDF 1 起页码。没有实测工艺值时可以预览，缺制造规格填入 `bundle.unresolved`，无需重复尝试 `compile`。
- 电气类型可用 `input/output/io/passive/power/ground/open_collector/open_emitter/high_impedance/terminator/undefined`。常用封装图层名：`top_silk`、`top_assembly`、`component_shape`、`mechanical`。盘中 `top`、`bottom` 或 `multi` 是 `copper` 参数。符号 `rect` / 封装 `rect` 均传两个对角点；没有必要先用 `inspect.getsource` 读取实现。
- `library_sdk {action:"validate",inputPath:...}` 后用 `preview` 得 SVG、`compile` 得原生源码候选，`embed` 另需来源 `sheetPath`、`designator` 和单单元放置点 `at`（多单元用 `unitsAt` 明确各自坐标），只生成候选图页。`inspect` 查看流的文档和摘要，`patch` 可按摘要生成旧源码改动候选。`format_valid` 只验证源码结构；没有原生打开、保存重开和 SCH→PCB 核对时，不能报告已写入、已入库或可生产。
- 项目本地库是 Boardx 草案版本库：`catalog_save` 登记经验证的 JSON；更新须带 `expectedRevision`。`catalog_list` 搜索已有条目，`catalog_get` 可导出指定版本，`catalog_clone` 复制草案并生成新身份，`catalog_archive` 可按指定版本归档或恢复。Boardx 库登记不表示嘉立创库登记。新型号的复制件需要自己的资料证据。
- 若用户需要可打开的测试工程，`project_copy` 使用 `embed` 的同样字段，再传工作区内的 `manifestPath`。严格校验通过后输出新 `.eprj3`；`copiedManifest` 是路径，仍需原生保存和折返验证。改现有源码前用 `inspect` 的 `uuid`、`recordType` 和 `offset/limit` 找到所需 PAD、PIN 或 ATTR ID。
- 只在用户要求隔离库发布时使用 `publish_copy`：传 `inputPath`（经验证的草案）和工作区内 `templateLibraryPath`（已关闭、没有事务旁文件的 `.elib` 副本）。它创建独立的半离线库，不覆盖已有库。只有 `persisted_on_library_copy` 表示库件独立重开验证通过；`library_copy_reconcile_required` 时保留回执，先核对该副本，不重新发送写入。库件持久化不等于工程 SCH→PCB、制造或发布验收。
- 制造核对分别检查铜、阻焊、钢网和钻孔。实测嘉立创 4.1.140 会把某些圆角铜盘导出为直角钢网开口；非镀孔即使进入正确的 Excellon 文件，原始铜 Gerber 仍可能有独立闪点。不能从源码字段或孔型推断制造图层已经符合资料。
- `Footprint.graphic("rect", points, layer="top_paste", solid=True, width=0, corner_radius=mm(...), source=...)` 可绘制有资料依据的独立圆角钢网开口。默认导出会叠加自动 Pad 开口；过滤导出影响整层，仅当试样的全部钢网开口已显式绘制并逐个核对时可验收此单层文件。
