# Boardx 文档

## 架构与 SDK

- [系统架构](architecture.md)
- [Agent Runtime 审查、架构与编排实验](agent-orchestration.md)
- [Agent Runtime 上下文、工程记忆与 Benchmark](agent-context-memory.md)
- [电路仿真基础设施、操作与 Benchmark](simulation-infrastructure.md)
- [原理图多人协作需求](schematic-collaboration-requirements.md)
- [原理图相对布局 SDK](schematic-layout-sdk.md)
- [原理图 SDK 能力审查、调用示例与实验](schematic-sdk-audit.md)
- [SCH Agent 开发阶段持续改进系统](sch-agent-dev-improvement.md)
  - [数据、接口与验收契约](sch-agent-dev-contract.md)
- [PCB SDK 设计与验收](pcb-sdk-design.md)
- [PCB 信号及电源完整性：实现、数据与 Benchmark](pcb-sipi.md)
- [器件库 SDK：官方能力、架构、用法与实测](library-sdk.md)

## 硬件设计案例

- [P1 LDO：原理图版本与验证截图](examples/p1-ldo/README.md)
- [5 V 至 3.3 V / 1 A 降压电源：设计约束与验证清单](examples/buck-5v-to-3v3-1a.md)

## 文件放哪里

| 内容 | 目录 |
| --- | --- |
| 架构、开发指南和接口规格 | `docs/` |
| 文档和 README 使用的插图 | `docs/assets/` |
| 具体设计案例的说明、版本截图和验收记录 | `docs/examples/`，同一案例的资料放在一起 |
| 应用界面资源和安装包图标 | `src/assets/`、`public/`、`src-tauri/icons/` |

临时调试截图和导出图留在本地；需要长久保留的，再放进对应案例并补一条说明。
