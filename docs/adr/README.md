# 架构决策记录

这里记录已经锁定的设计选择与理由。ADR 是不可变记录：新决定追加新 ADR，旧 ADR 只标记 superseded，不重写。

| 编号 | 决策 |
| --- | --- |
| [0001](0001-path-only-router.md) | Path-only 路由，不返回文件内容 |
| [0002](0002-two-tool-contract.md) | 固定两个工具与共享工具契约 |
| [0003](0003-trigger-architecture.md) | 渐进披露触发层，不注册原生技能根 |
| [0004](0004-config-template.md) | 公共配置模板与个人配置分离 |
| [0005](0005-remove-host-bundles.md) | 移除宿主插件包构建产物，保留 thin 模板 |
| [0006](0006-full-description-and-session-reuse.md) | 搜索结果返回完整 description，会话内复用已知技能 |
