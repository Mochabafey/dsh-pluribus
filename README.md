# dsh-xdev — 跨设备协作插件（@local/dsh-xdev）

把多台 DeepSeek Harness 设备连起来：群聊、@ 其他设备的 Agent 干活、把别人的消息并入自己的会话。

- 设计文档：[PLAN](docs/cross-device-dsh-plugin-PLAN.md)
- 进度记录：[PROGRESS](docs/cross-device-dsh-plugin-PROGRESS.md)
- 待办/想法：[IDEAS](docs/cross-device-dsh-plugin-IDEAS.md)
- 插件详情：[DETAIL](docs/DETAIL.md)

## 快速开始

1. 在 DSH 里安装本目录为 bundle（插件 → 添加 → 本地目录，或 `plugin_manager install_bundle`）。
2. 打开任一对话 → 「跨设备」标签页 → 创建房间；或点会话标题栏的「加入协作」。
3. 两台设备：都配置同一个 `relayUrl`（见 `cordis.patch.yml`）→ 自动发现后优先 **局域网直连**，否则走中继。
4. 没有中继也可以：在 XDev 侧栏「局域网配对」生成 6 位配对码（10 分钟有效），把「地址:端口 + 配对码」发给对方，对方填进「对方地址」并连接。
5. 在房间里写 `@设备名 任务内容`，或让 Agent 调 `xdev_mention` 工具。

## 开发

```sh
cd dsh-xdev
node --test tests/          # 135 项测试
node relay/server.js        # 本地中继（可选）
```

中继部署与限制见 `relay/README.md`；安全模型见 `docs/DETAIL.md`。
