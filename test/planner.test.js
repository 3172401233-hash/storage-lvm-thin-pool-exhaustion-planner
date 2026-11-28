import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planRecovery } from '../src/planner.js';

const basePool = {
  dataSize: 1000,
  dataUsed: 500,
  metadataSize: 100,
  metadataUsed: 50,
  thresholds: { data: 80, metadata: 80 },
};

test('metadata 满时优先于 data 处理', () => {
  const plan = planRecovery({
    pool: {
      ...basePool,
      dataUsed: 850, // data 也超阈值
      metadataUsed: 100, // metadata 已满
      extendableData: 500,
      extendableMetadata: 100,
    },
    volumes: [{ name: 'origin-a', type: 'origin', used: 850, writeRate: 0 }],
    maxRounds: 3,
  });

  const firstRound = plan.rounds[0];
  const extendOps = firstRound.operations.filter((op) => op.action.startsWith('extend'));
  assert.ok(extendOps.length >= 2, 'data 与 metadata 都应触发扩展');
  assert.equal(extendOps[0].target, 'metadata', 'metadata 扩展必须先于 data');
  assert.equal(extendOps[0].action, 'extend');
  assert.equal(extendOps[1].target, 'data');
  assert.equal(firstRound.metadataSize, 200);
  assert.equal(firstRound.dataSize, 1500);
});

test('metadata 满且无扩展空间时通过清理快照释放元数据', () => {
  const plan = planRecovery({
    pool: { ...basePool, metadataUsed: 98 },
    volumes: [
      { name: 'origin-a', type: 'origin', used: 300, writeRate: 0 },
      {
        name: 'snap-old',
        type: 'snapshot',
        origin: 'origin-a',
        used: 400,
        writeRate: 0,
        removable: true,
        createdAt: 1,
      },
    ],
    maxRounds: 3,
  });

  const cleanup = plan.rounds[0].operations.find((op) => op.action === 'cleanup');
  assert.ok(cleanup, '应清理可清理快照');
  assert.equal(cleanup.volume, 'snap-old');
  assert.ok(plan.rounds[0].metadataUsed < 98, '清理后 metadata 占用下降');
});

test('快照链按深度合并且绝不覆盖 origin', () => {
  const plan = planRecovery({
    pool: { ...basePool, metadataUsed: 90 },
    volumes: [
      { name: 'origin-a', type: 'origin', used: 300, writeRate: 0 },
      { name: 'snap-1', type: 'snapshot', origin: 'origin-a', used: 100, writeRate: 0 },
      { name: 'snap-2', type: 'snapshot', origin: 'snap-1', used: 100, writeRate: 0 },
      {
        name: 'snap-danger',
        type: 'snapshot',
        origin: 'origin-a',
        used: 100,
        writeRate: 0,
        overwritesOrigin: true,
      },
    ],
    maxRounds: 3,
  });

  const ops = plan.rounds[0].operations;
  const merges = ops.filter((op) => op.action === 'merge');
  assert.deepEqual(
    merges.map((m) => m.volume),
    ['snap-1', 'snap-2'],
    '靠近 origin 的快照先合并',
  );

  const skipped = ops.find((op) => op.action === 'merge-skipped' && op.volume === 'snap-danger');
  assert.ok(skipped, '会覆盖 origin 的快照必须被拒绝合并');
  assert.equal(skipped.reason, 'would-overwrite-origin');

  const origin = plan.volumes.find((v) => v.name === 'origin-a');
  assert.equal(origin.merged, false);
  assert.equal(origin.removed, false);
});

test('扩展失败时拒绝写入并报告不可恢复卷', () => {
  const plan = planRecovery({
    pool: {
      ...basePool,
      dataUsed: 990,
      metadataUsed: 95,
      extendableData: 0,
      extendableMetadata: 0,
    },
    volumes: [
      { name: 'origin-a', type: 'origin', used: 700, writeRate: 50 },
      {
        name: 'snap-locked',
        type: 'snapshot',
        origin: 'origin-a',
        used: 290,
        writeRate: 20,
        overwritesOrigin: true, // 无法合并
      },
    ],
    maxRounds: 5,
  });

  const allOps = plan.rounds.flatMap((r) => r.operations);
  const failed = allOps.filter((op) => op.action === 'extend-failed');
  assert.ok(failed.some((op) => op.target === 'metadata'), 'metadata 扩展失败应被记录');
  assert.ok(failed.some((op) => op.target === 'data'), 'data 扩展失败应被记录');
  assert.ok(
    allOps.some((op) => op.action === 'reject-writes'),
    '无法恢复时应拒绝写入',
  );
  assert.ok(plan.unrecoverable.length > 0, '应报告不可恢复卷');
  assert.ok(plan.unrecoverable.includes('origin-a'));
});

test('低于阈值时不产生任何恢复操作', () => {
  const plan = planRecovery({
    pool: basePool,
    volumes: [{ name: 'origin-a', type: 'origin', used: 500, writeRate: 0 }],
    maxRounds: 3,
  });
  assert.equal(plan.rounds.length, 1);
  assert.equal(plan.rounds[0].operations.length, 0);
  assert.equal(plan.rounds[0].stable, true);
  assert.deepEqual(plan.unrecoverable, []);
});
