# storage-lvm-thin-pool-exhaustion-planner

LVM thin pool 达到空间阈值时的恢复规划器。输入 data/metadata 使用率、阈值、
快照、origin、写入速率和可扩展空间，计算 **清理 → 合并 → 扩展 → 拒绝写入**
的操作顺序，输出每轮操作、剩余空间和不可恢复卷。

> **重要说明：本工具为纯模拟器。所有卷状态（data/metadata 占用、快照、写入）
> 均为内存中的模拟数据，不执行任何真实 LVM 命令，不触碰任何真实设备。**

## 环境

- Node.js >= 24.16.0

## 使用

```bash
node src/cli.js examples/scenario.json
```

### 输入格式

```json
{
  "pool": {
    "dataSize": 1000, "dataUsed": 830,
    "metadataSize": 100, "metadataUsed": 85,
    "extendableData": 200, "extendableMetadata": 50,
    "thresholds": { "data": 80, "metadata": 80 }
  },
  "volumes": [
    { "name": "origin-a", "type": "origin", "used": 400, "writeRate": 20 },
    { "name": "snap-a1", "type": "snapshot", "origin": "origin-a",
      "used": 150, "writeRate": 10, "removable": true, "createdAt": 1 }
  ],
  "maxRounds": 8
}
```

卷字段说明：

- `type`: `origin` 或 `snapshot`；快照通过 `origin` 指向父卷，支持快照链。
- `writeRate`: 每轮模拟写入量（同时按比例产生 metadata 开销）。
- `removable`: 是否允许被清理（删除快照释放空间）。
- `overwritesOrigin`: 合并该快照是否会覆盖 origin 当前数据；为 `true` 时
  合并一律被拒绝（`merge-skipped / would-overwrite-origin`），保证 origin 安全。

### 恢复顺序（每轮）

1. **应用写入**：活跃卷按 `writeRate` 增长 data 与 metadata。
2. **清理**：删除 `removable` 快照（最旧优先），释放 data 与 metadata。
3. **合并**：按链深度从靠近 origin 的快照开始合并回 origin；绝不执行会覆盖
   origin 的合并。
4. **扩展**：**metadata 压力优先于 data 压力**——metadata 超阈值时先扩展
   metadata，再处理 data；无可扩展空间时记录 `extend-failed`。
5. **拒绝写入**：仍超阈值时按写入速率从高到低拒绝卷写入；池写满时相关卷
   标记为不可恢复。

### 输出

每轮输出操作列表与剩余空间（data/metadata 用量与百分比），结尾列出不可恢复卷。

## 测试

```bash
node --test
```

覆盖场景：metadata 满（优先级与清理）、快照链合并与 origin 保护、扩展失败
后的拒绝写入与不可恢复卷报告。
