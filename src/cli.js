// 命令行入口：读取场景 JSON，输出恢复计划。
// 纯模拟工具，不触碰任何真实 LVM 设备。
import { readFile } from 'node:fs/promises';
import { planRecovery } from './planner.js';

const file = process.argv[2];
if (!file) {
  console.error('用法: node src/cli.js <scenario.json>');
  process.exit(1);
}

const scenario = JSON.parse(await readFile(file, 'utf8'));
const plan = planRecovery(scenario);

for (const round of plan.rounds) {
  console.log(`\n=== 第 ${round.round} 轮 ===`);
  if (round.operations.length === 0) {
    console.log('  (无操作)');
  }
  for (const op of round.operations) {
    console.log(`  ${JSON.stringify(op)}`);
  }
  console.log(
    `  剩余: data ${round.dataUsed}/${round.dataSize} (${round.dataPct}%), ` +
      `metadata ${round.metadataUsed}/${round.metadataSize} (${round.metadataPct}%)`,
  );
}

console.log('\n不可恢复卷:', plan.unrecoverable.length ? plan.unrecoverable.join(', ') : '(无)');
