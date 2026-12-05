# 0004 公共配置模板与个人配置分离

- 状态：accepted
- 日期：2026-12

## 背景

宿主包内的 `config.jsonc` 曾直接包含开发者个人的 `exclude`、`rules`、`aliases` 和本机路径，随仓库和发布包暴露；同时构建又需要一份可复现的默认配置。

## 决策

- 仓库只提交公共模板 `hosts/config.template.jsonc`。
- 个人配置放在 `hosts/config.jsonc`，加入 `.gitignore`，不进入版本控制。
- `scripts/build-hosts.ts` 只从模板生成各宿主包的 `config.jsonc`；发布包永远是通用配置。
- 个人使用时通过 `--config hosts/config.jsonc` 或 `SKILL_ROUTER_CONFIG` 显式指定。
- `PLUGIN_DATA` 的首次运行种子复制仍以宿主包内的通用 `config.jsonc` 为模板。

## 后果

- 仓库、源码 tag 和发布 zip 不再包含个人配置。
- 本地个性化不会被构建自动带进公共产物；需要个人配置时显式传路径。
- 配置模板是唯一的公共默认值来源，个人配置不参与构建。

## 备选方案

- 继续提交个人 `hosts/config.jsonc`：被拒；会暴露个人配置。
- 构建时优先使用个人配置：被拒；发布包可能夹带个人值，且 CI/本地行为不一致。
