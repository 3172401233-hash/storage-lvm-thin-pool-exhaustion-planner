// LVM thin pool 耗尽恢复规划器。
// 注意：本模块为纯模拟，不执行任何真实 LVM 命令，所有卷状态均为内存中的模拟数据。

export const DEFAULT_METADATA_RATIO = 0.02;

/**
 * 计算快照在链中的深度（origin 为 0，其快照为 1，以此类推）。
 */
function chainDepth(volume, byName) {
  let depth = 0;
  let current = volume;
  const seen = new Set();
  while (current && current.origin && !seen.has(current.name)) {
    seen.add(current.name);
    current = byName.get(current.origin);
    depth += 1;
  }
  return depth;
}

/**
 * 规划 thin pool 恢复。
 *
 * @param {object} input
 * @param {object} input.pool
 * @param {number} input.pool.dataSize        数据区总大小
 * @param {number} input.pool.dataUsed        数据区已用
 * @param {number} input.pool.metadataSize    元数据区总大小
 * @param {number} input.pool.metadataUsed    元数据区已用
 * @param {number} [input.pool.extendableData]     数据区可扩展空间
 * @param {number} [input.pool.extendableMetadata] 元数据区可扩展空间
 * @param {object} [input.pool.thresholds]    { data, metadata } 百分比阈值
 * @param {Array}  input.volumes              卷列表（origin / snapshot）
 * @param {number} [input.maxRounds]          最大模拟轮数
 * @param {number} [input.metadataRatio]      每单位数据写入产生的元数据开销
 */
export function planRecovery(input) {
  const {
    pool,
    volumes,
    maxRounds = 10,
    metadataRatio = DEFAULT_METADATA_RATIO,
  } = input;

  const state = {
    dataSize: pool.dataSize,
    dataUsed: pool.dataUsed,
    metaSize: pool.metadataSize,
    metaUsed: pool.metadataUsed,
    extData: pool.extendableData ?? 0,
    extMeta: pool.extendableMetadata ?? 0,
    thresholdData: pool.thresholds?.data ?? 80,
    thresholdMeta: pool.thresholds?.metadata ?? 80,
  };

  const vols = volumes.map((v) => ({
    writeRate: 0,
    removable: false,
    overwritesOrigin: false,
    ...v,
    removed: false,
    merged: false,
    rejected: false,
  }));
  const byName = new Map(vols.map((v) => [v.name, v]));

  const rounds = [];
  const unrecoverable = new Set();

  const metaPct = () => (state.metaUsed / state.metaSize) * 100;
  const dataPct = () => (state.dataUsed / state.dataSize) * 100;
  const metaOver = () => metaPct() >= state.thresholdMeta;
  const dataOver = () => dataPct() >= state.thresholdData;

  const snapshotState = () => ({
    dataUsed: state.dataUsed,
    dataSize: state.dataSize,
    dataPct: Number(dataPct().toFixed(2)),
    metadataUsed: state.metaUsed,
    metadataSize: state.metaSize,
    metadataPct: Number(metaPct().toFixed(2)),
    extendableData: state.extData,
    extendableMetadata: state.extMeta,
  });

  for (let round = 1; round <= maxRounds; round += 1) {
    const operations = [];

    // 1. 应用本轮写入（被拒绝 / 已删除 / 已合并的卷不再写入）。
    let wroteAny = false;
    for (const v of vols) {
      if (v.removed || v.merged || v.rejected) continue;
      const w = v.writeRate;
      if (w <= 0) continue;
      wroteAny = true;
      const dataDelta = Math.min(w, Math.max(0, state.dataSize - state.dataUsed));
      state.dataUsed += dataDelta;
      state.metaUsed = Math.min(state.metaSize, state.metaUsed + w * metadataRatio);
      v.used = (v.used ?? 0) + dataDelta;
      if (dataDelta < w) unrecoverable.add(v.name);
    }

    if (!metaOver() && !dataOver()) {
      rounds.push({ round, operations, ...snapshotState(), stable: true });
      break;
    }

    // 2. 清理：优先删除标记为可清理的快照（最旧的优先），释放数据与元数据。
    const removable = vols
      .filter((v) => v.type === 'snapshot' && v.removable && !v.removed && !v.merged)
      .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
    for (const s of removable) {
      if (!metaOver() && !dataOver()) break;
      state.dataUsed = Math.max(0, state.dataUsed - (s.used ?? 0));
      state.metaUsed = Math.max(0, state.metaUsed - (s.used ?? 0) * metadataRatio);
      s.removed = true;
      operations.push({ action: 'cleanup', volume: s.name, freedData: s.used ?? 0 });
    }

    // 3. 合并：按链深度从靠近 origin 的快照开始合并；
    //    会覆盖 origin 当前数据的快照一律拒绝合并。
    const mergeable = vols
      .filter((v) => v.type === 'snapshot' && !v.removed && !v.merged && v.origin)
      .sort((a, b) => chainDepth(a, byName) - chainDepth(b, byName));
    for (const s of mergeable) {
      if (!metaOver() && !dataOver()) break;
      const origin = byName.get(s.origin);
      if (!origin || origin.removed) {
        operations.push({ action: 'merge-skipped', volume: s.name, reason: 'origin-missing' });
        continue;
      }
      if (s.overwritesOrigin) {
        operations.push({
          action: 'merge-skipped',
          volume: s.name,
          reason: 'would-overwrite-origin',
        });
        continue;
      }
      // 合并只把快照 delta 归并回 origin：thin pool 中数据块共享，
      // 净数据占用不变，但快照的元数据开销被释放。
      state.metaUsed = Math.max(0, state.metaUsed - (s.used ?? 0) * metadataRatio);
      s.merged = true;
      operations.push({ action: 'merge', volume: s.name, into: origin.name });
    }

    // 4. 扩展：metadata 压力优先于 data 压力处理。
    if (metaOver()) {
      if (state.extMeta > 0) {
        state.metaSize += state.extMeta;
        operations.push({ action: 'extend', target: 'metadata', added: state.extMeta });
        state.extMeta = 0;
      } else {
        operations.push({
          action: 'extend-failed',
          target: 'metadata',
          reason: 'no-extendable-space',
        });
      }
    }
    if (dataOver()) {
      if (state.extData > 0) {
        state.dataSize += state.extData;
        operations.push({ action: 'extend', target: 'data', added: state.extData });
        state.extData = 0;
      } else {
        operations.push({
          action: 'extend-failed',
          target: 'data',
          reason: 'no-extendable-space',
        });
      }
    }

    // 5. 拒绝写入：仍超阈值时，按写入速率从高到低拒绝，直到回落或无可拒绝。
    if (metaOver() || dataOver()) {
      const writers = vols
        .filter((v) => !v.removed && !v.merged && !v.rejected && v.writeRate > 0)
        .sort((a, b) => b.writeRate - a.writeRate);
      for (const v of writers) {
        if (!metaOver() && !dataOver()) break;
        v.rejected = true;
        operations.push({ action: 'reject-writes', volume: v.name });
      }
    }

    // 池已写满且仍有卷在写入 → 不可恢复。
    if (state.metaUsed >= state.metaSize || state.dataUsed >= state.dataSize) {
      for (const v of vols) {
        if (!v.removed && !v.merged) unrecoverable.add(v.name);
      }
    }

    rounds.push({ round, operations, ...snapshotState(), stable: false });

    // 没有任何进展（无写入、无操作）则提前结束，避免空转。
    if (!wroteAny && operations.length === 0) break;
  }

  return {
    rounds,
    unrecoverable: [...unrecoverable],
    finalState: snapshotState(),
    volumes: vols.map((v) => ({
      name: v.name,
      type: v.type,
      removed: v.removed,
      merged: v.merged,
      rejected: v.rejected,
    })),
  };
}
