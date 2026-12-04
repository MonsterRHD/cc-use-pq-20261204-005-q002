#!/usr/bin/env node
// q002 成对隔离复核联合任务演练。
// 用 CLI 对一个真实 SQLite 台账办完全程：两侧不同到达时间、分别就绪、第二张票现场核验失败后
// 改约、双就绪后联合启动；主区出现隔离偏差 → 整组结果阻止放行；复核区先清理结算（部分清退），
// 主区观察留审计并按自己的退出/清理依据归还容量；最后审计与完整性校验。
// 运行：npm run pair [DB_PATH]
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hash } from '../policy/values.mjs';
import { observation, finish } from './data.mjs';
import {
  T, pairRoster, mainProposal, reviewProposal, reservePayload, pairPayload, readyPayload,
  startPairPayload, replacePayload, pairResultPayload, DRIFT_IMAGE, MAIN_SET,
  MAIN_ARTIFACT, REVIEW_ARTIFACT, PAIR_ID, MAIN_TICKET, REVIEW_TICKET_1, REVIEW_TICKET_2, MAIN_CASE,
} from './pair-data.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const cliPath = join(repoRoot, 'cli', 'workspace.mjs');
const db = process.argv[2] || join(repoRoot, 'work', 'q002-pair.sqlite');
mkdirSync(dirname(db), { recursive: true });
for (const suffix of ['', '-wal', '-shm']) rmSync(db + suffix, { force: true });

const node = process.execPath;
const transcript = [];
const checkpoints = {};

function runCli(args, input) {
  return spawnSync(node, [cliPath, db, ...args], {
    encoding: 'utf8', input: input === undefined ? undefined : JSON.stringify(input),
  });
}
function parseError(result) {
  const line = result.stderr.trim().split('\n').find((item) => item.startsWith('{'));
  try { return JSON.parse(line); } catch { return { code: 'cli_failed', message: result.stderr.trim() }; }
}
function record(entry) { transcript.push({ step: transcript.length + 1, ...entry }); }

function submit(request, actor, tick, payload) {
  const result = runCli(['submit', actor, T(tick), request, '-'], payload);
  if (result.status !== 0) {
    const error = parseError(result);
    record({ op: payload.kind, request, actor, tick, exit: result.status, error });
    throw new Error(`办理 ${request} 失败：${error.code} ${error.message}`);
  }
  const body = JSON.parse(result.stdout);
  record({ op: payload.kind, request, actor, tick, exit: 0, result: body.result });
  return body.result;
}
function submitFail(request, actor, tick, payload, code) {
  const result = runCli(['submit', actor, T(tick), request, '-'], payload);
  assert.equal(result.status, 1, `${request} 应当被拒绝`);
  const error = parseError(result);
  assert.equal(error.code, code, `${request} 期望 ${code}，实际 ${error.code}：${error.message}`);
  record({ op: payload.kind, request, actor, tick, exit: 1, expectedCode: code, error });
  return error;
}
function query(view, input, tick, actor = 'auditor') {
  const result = runCli(['query', actor, T(tick), '-'], { view, input });
  assert.equal(result.status, 0, `查询 ${view} 失败：${result.stderr}`);
  const output = JSON.parse(result.stdout);
  record({ op: 'query:' + view, actor, tick, exit: 0, input, output });
  return output;
}
function admin(command, actor = 'auditor') {
  const result = runCli([command, actor]);
  assert.equal(result.status, 0, `${command} 失败：${result.stderr}`);
  return JSON.parse(result.stdout);
}

// ── 0. 全站审计员登记成对任务名册（两套镜像、两台主机、两班人员）──────────────
{
  const result = runCli(['init', 'auditor', T(0), 'q02-init', '-'], pairRoster());
  assert.equal(result.status, 0, result.stderr);
  record({ op: 'init', request: 'q02-init', actor: 'auditor', tick: 0, exit: 0,
    result: JSON.parse(result.stdout).result });
}

// ── 1–4. 两个独立方案分别报批：主方案用受控原始样本（封存结果），复核方案用派生包（摘要）
const mainPlan = submit('jmain', 'joint-author', 1, mainProposal());
const reviewPlan = submit('jreview', 'joint-author', 2, reviewProposal());
assert.equal(mainPlan.id, 'jmain');
assert.equal(reviewPlan.id, 'jreview');
submit('jmain-approve', 'joint-reviewer', 3, {
  kind: 'decide', plan: 'jmain', fingerprint: mainPlan.fingerprint, decision: 'approve',
  until: T(180), note: '核准主实验：受控原始样本仅进主区，结果封存',
});
submit('jreview-approve', 'joint-reviewer', 4, {
  kind: 'decide', plan: 'jreview', fingerprint: reviewPlan.fingerprint, decision: 'approve',
  until: T(180), note: '核准独立复核：仅使用派生复核包，不得接触原始样本',
});

// ── 5–7. 分别约两张票，到达时间不同；值班人在台账登记成对任务
const mainTicket = submit(MAIN_TICKET, 'main-op', 5, reservePayload('jmain', 'main-host', 10));
const reviewTicket1 = submit(REVIEW_TICKET_1, 'review-op', 6, reservePayload('jreview', 'review-host', 14));
const pairFormed = submit(PAIR_ID, 'duty', 7,
  pairPayload(MAIN_TICKET, REVIEW_TICKET_1, '值班人办理成对工作区：主区 T10 先到，复核区 T14 后到'));
assert.equal(pairFormed.status, 'formed');
assert.deepEqual(pairFormed.members.map((m) => [m.side, m.host]),
  [['main', 'main-host'], ['review', 'review-host']]);

// ── 8. 两方向都未到达：信号应为“继续等待”
checkpoints.waitBeforeArrival = query('pair', { pair: PAIR_ID }, 8, 'duty');
assert.equal(checkpoints.waitBeforeArrival.coordination.value, 'wait');
assert.deepEqual(checkpoints.waitBeforeArrival.coordination.waitingFor
  .map((item) => item.side).sort(), ['main', 'review']);

// ── 10. 主区先到场，按获准约束完成现场核验并单独确认就绪
const mainReady = submit('main-ready', 'main-op', 10, readyPayload(PAIR_ID, 'main', mainTicket.profile));
assert.equal(mainReady.status, 'waiting');
assert.equal(mainReady.bothReady, false);

// ── 11. 值班人看到：主区已就绪，复核区仍在路上 → 继续等待
checkpoints.waitMainReady = query('pair', { pair: PAIR_ID }, 11, 'duty');
assert.equal(checkpoints.waitMainReady.coordination.value, 'wait');
assert.deepEqual(checkpoints.waitMainReady.coordination.waitingFor.map((item) => item.side), ['review']);

// ── 14. 复核区第一张票到场，但现场核验发现镜像/约束不符 → 拒绝就绪（旧流程此刻会误判开工）
const badReviewProfile = { ...reviewTicket1.profile, image: DRIFT_IMAGE };
submitFail('review1-ready-bad', 'review-op', 14,
  readyPayload(PAIR_ID, 'review', badReviewProfile), 'profile_mismatch');

// ── 15–16. 注销核验失败的票；值班人视图给出“需要重约”
submit('review1-cancel', 'review-op', 15, {
  kind: 'cancel', run: REVIEW_TICKET_1,
  note: '现场核验未通过：运行镜像摘要与获准复核镜像不符，注销该票并改约',
});
checkpoints.rebook = query('pair', { pair: PAIR_ID }, 16, 'duty');
assert.equal(checkpoints.rebook.coordination.value, 'rebook');
assert.equal(checkpoints.rebook.coordination.reasons[0].side, 'review');
assert.equal(checkpoints.rebook.coordination.reasons[0].code, 'ticket_cancelled');

// ── 17–19. 复核区改约 T20 窗口，值班人把新票绑回同一组任务；尚未到点 → 仍可等待
const reviewTicket2 = submit(REVIEW_TICKET_2, 'review-op', 17, reservePayload('jreview', 'review-host', 20));
submit('pair-rebind-review', 'duty', 18,
  replacePayload(PAIR_ID, 'review', REVIEW_TICKET_2, '第一复核票现场核验失败，改约 T20 窗口并重新绑定成对任务'));
checkpoints.waitRebooked = query('pair', { pair: PAIR_ID }, 19, 'duty');
assert.equal(checkpoints.waitRebooked.coordination.value, 'wait');
assert.equal(checkpoints.waitRebooked.coordination.waitingFor[0].side, 'review');

// ── 20–22. 复核新票现场核验通过、两侧就绪；视图给出“可以正式启动”；值班人宣布联合作业开始
const reviewReady = submit('review2-ready', 'review-op', 20,
  readyPayload(PAIR_ID, 'review', reviewTicket2.profile));
assert.equal(reviewReady.status, 'ready');
assert.equal(reviewReady.bothReady, true);
checkpoints.startSignal = query('pair', { pair: PAIR_ID }, 21, 'duty');
assert.equal(checkpoints.startSignal.coordination.value, 'start');

// 联合启动前，任一单票的独立 start 旁路必须被成对闸门拦住（旧流程的“第一台先启用”漏洞）
submitFail('main-standalone-bypass', 'main-op', 21,
  { kind: 'start', run: MAIN_TICKET, profile: mainTicket.profile }, 'pair_gated');

// ── 22. 值班人宣布联合作业开始，两张票在同一闸门下同时启用
const jointStart = submit('pair-start-go', 'duty', 22,
  startPairPayload(PAIR_ID, '两侧均按获准约束就绪，宣布联合作业开始'));
assert.equal(jointStart.status, 'running');
assert.deepEqual(jointStart.members.map((m) => m.run).sort(), [MAIN_TICKET, REVIEW_TICKET_2]);

// ── 23–26. 两侧各自连续观察；主区第二条观察携带漂移后的约束摘要 → 隔离偏差留痕
submit('m-obs-1', 'main-obs', 23, observation(mainTicket, 1, 23));
submit('r-obs-1', 'review-obs', 24, observation(reviewTicket2, 1, 24));
const driftDigest = hash({ ...mainTicket.profile, image: DRIFT_IMAGE });
const driftFrame = submit('m-obs-2-drift', 'main-obs', 26,
  observation(mainTicket, 2, 26, { profile: driftDigest }));
assert.deepEqual(driftFrame.added[0].reasons, ['profile_changed']);

// ── 28–31. 复核区正常退出 → 独立保管人清理 → 独立复核员结算（先完成的一侧）
submit('r-exit-2', 'review-obs', 28, finish(reviewTicket2, 2, 28, [REVIEW_ARTIFACT]));
checkpoints.reviewTrace = query('trace', { run: REVIEW_TICKET_2 }, 29);
assert.ok(checkpoints.reviewTrace.verifiedExit);
submit('r-clean', 'review-keep', 30, {
  kind: 'cleanup', run: REVIEW_TICKET_2, evidence: checkpoints.reviewTrace.verifiedExit,
  observed: T(30), wipe: 'complete', note: '复核区完整擦除，退出观察人与清理人独立',
});
const reviewClose = submit('r-close', 'joint-reviewer', 31,
  { kind: 'close', run: REVIEW_TICKET_2, note: '复核侧观察连续、清理依据齐备，结算正常完成' });
assert.equal(reviewClose.status, 'complete');

// ── 32. 部分清退观察点：复核主机容量已归还，主主机仍被主工作区占用；整组信号阻断
checkpoints.hostReviewPartial = query('host', { host: 'review-host' }, 32);
checkpoints.hostMainPartial = query('host', { host: 'main-host' }, 32);
checkpoints.pairPartial = query('pair', { pair: PAIR_ID }, 32);
checkpoints.mainDeviations = query('observations', { run: MAIN_TICKET, deviationsOnly: true }, 32);
assert.deepEqual(checkpoints.hostReviewPartial.totals, { cores: 0, memory: 0, scratch: 0 });
assert.deepEqual(checkpoints.hostReviewPartial.rows, []);
assert.deepEqual(checkpoints.hostMainPartial.totals, MAIN_SET);
assert.equal(checkpoints.hostMainPartial.rows[0].id, MAIN_TICKET);
assert.equal(checkpoints.hostMainPartial.rows[0].status, 'occupied');
assert.equal(checkpoints.pairPartial.signal, 'blocked');
assert.equal(checkpoints.pairPartial.members.review.capacityReturned, true);
assert.equal(checkpoints.pairPartial.members.main.capacityReturned, false);
assert.equal(checkpoints.pairPartial.members.main.deviations, 1);
assert.deepEqual(checkpoints.pairPartial.members.main.reasons, ['profile_changed']);
assert.equal(checkpoints.mainDeviations.items[0].sequence, 2);
assert.deepEqual(checkpoints.mainDeviations.items[0].verdict.reasons, ['profile_changed']);

// ── 34–36. 主区按自己的依据退出并清理；已出现的观察（含漂移帧）全程保留
submit('m-exit-3', 'main-obs', 34, finish(mainTicket, 3, 34, [MAIN_ARTIFACT]));
checkpoints.mainTrace = query('trace', { run: MAIN_TICKET }, 35);
assert.ok(checkpoints.mainTrace.verifiedExit);
submit('m-clean', 'main-keep', 36, {
  kind: 'cleanup', run: MAIN_TICKET, evidence: checkpoints.mainTrace.verifiedExit,
  observed: T(36), wipe: 'complete', note: '主区完整擦除；漂移观察与差异产物线索留审计',
});

// ── 37–40. 差异立案 → 未处置前禁止结算 → 独立复核员处置留审计 → 主区按 held 结算并归还主主机容量
submit(MAIN_CASE, 'joint-reviewer', 37, {
  kind: 'open-case', run: MAIN_TICKET,
  summary: '主工作区第二条现场观察的约束摘要与获准镜像不符，判定隔离偏差，证据仅留审计',
});
submitFail('m-close-early', 'joint-reviewer', 38,
  { kind: 'close', run: MAIN_TICKET, note: '试图在差异未处置时结算' }, 'deviation_open');
submit('main-case-resolve', 'joint-reviewer', 39, {
  kind: 'resolve-case', case: MAIN_CASE, evidence: checkpoints.mainTrace.verifiedExit,
  note: '漂移帧、序号与证据链一并保留为审计线索，不产生放行摘要',
});
const mainClose = submit('m-close', 'joint-reviewer', 40,
  { kind: 'close', run: MAIN_TICKET, note: '主区存在已核隔离偏差，结算为 held，容量按清理依据归还' });
assert.equal(mainClose.status, 'held');
assert.deepEqual(mainClose.artifacts, []);

// ── 41. 两侧容量均已各自归还；整组放行条件仍不满足（主侧 held）
checkpoints.hostMainFinal = query('host', { host: 'main-host' }, 41);
checkpoints.hostReviewFinal = query('host', { host: 'review-host' }, 41);
checkpoints.pairPending = query('pair', { pair: PAIR_ID }, 41);
assert.deepEqual(checkpoints.hostMainFinal.totals, { cores: 0, memory: 0, scratch: 0 });
assert.deepEqual(checkpoints.hostReviewFinal.totals, { cores: 0, memory: 0, scratch: 0 });
assert.equal(checkpoints.pairPending.release.eligible, false);
assert.ok(checkpoints.pairPending.release.blockers
  .some((item) => item.side === 'main' && item.code === 'side_held'));
const groupManifest = checkpoints.pairPending.release.manifest;
assert.match(groupManifest, /^[a-f0-9]{64}$/);

// ── 42–43. 整组放行被闸门拒绝；值班复核员登记整组 hold，整组结果确定阻断
submitFail('pair-allow-blocked', 'joint-reviewer', 42,
  pairResultPayload(PAIR_ID, groupManifest, 'allow', 120, '试图放行整组结果'),
  'pair_release_blocked');
const groupHold = submit('pair-hold', 'joint-reviewer', 43,
  pairResultPayload(PAIR_ID, groupManifest, 'hold', 120,
    '主侧隔离偏差已立案并留审计，按整组约束阻止联合结果放行'));
assert.equal(groupHold.status, 'held');
assert.equal(groupHold.decision, 'hold');

// ── 44. 即使复核侧自身已正常完成，也不能绕过整组 hold 单独发布其摘要
submitFail('review-result-bypass', 'joint-reviewer', 44, {
  kind: 'review-result', run: REVIEW_TICKET_2, manifest: hash([REVIEW_ARTIFACT]),
  decision: 'allow', until: T(120), reason: '试图单独放行干净的复核侧结果',
}, 'pair_result_held');

// ── 45. 通过现有台账观察面做最终核对 + 完整性与流水审计
checkpoints.pairFinal = query('pair', { pair: PAIR_ID }, 45);
checkpoints.resultReview = query('result', { run: REVIEW_TICKET_2 }, 45, 'joint-author');
checkpoints.resultMain = query('result', { run: MAIN_TICKET }, 45, 'auditor');
checkpoints.traceMainFinal = query('trace', { run: MAIN_TICKET }, 45);
checkpoints.traceReviewFinal = query('trace', { run: REVIEW_TICKET_2 }, 45);
const integrity = admin('verify-state');
const audit = admin('audit');
assert.equal(checkpoints.pairFinal.phase, 'settled');
assert.equal(checkpoints.pairFinal.signal, 'held');
assert.equal(checkpoints.pairFinal.result.decision, 'hold');
assert.equal(checkpoints.pairFinal.members.main.closed.outcome, 'held');
assert.equal(checkpoints.pairFinal.members.review.closed.outcome, 'complete');
assert.equal(checkpoints.resultReview.status, 'awaiting_review');
assert.equal(checkpoints.resultReview.pairDecision, 'hold');
assert.equal(checkpoints.resultMain.status, 'audit_only');
assert.equal(checkpoints.traceMainFinal.pair, PAIR_ID);
assert.ok(checkpoints.traceMainFinal.timeline.some((event) => event.kind === 'case_closed'));
assert.ok(checkpoints.traceMainFinal.timeline.some((event) => event.kind === 'closed' && event.outcome === 'held'));
assert.ok(checkpoints.traceReviewFinal.timeline.some((event) => event.kind === 'closed' && event.outcome === 'complete'));
assert.equal(integrity.status, 'consistent', JSON.stringify(integrity.issues));
assert.equal(audit.status, 'verified');

const summary = {
  scenario: 'q002-paired-workspaces',
  db,
  waitSignals: [8, 11, 19].map((tick) => checkpoints[
    { 8: 'waitBeforeArrival', 11: 'waitMainReady', 19: 'waitRebooked' }[tick]
  ].coordination.value),
  rebookSignal: checkpoints.rebook.coordination.value,
  startSignal: checkpoints.startSignal.coordination.value,
  failedFieldVerification: 'profile_mismatch',
  partialEviction: {
    reviewHostTotalsAt32: checkpoints.hostReviewPartial.totals,
    mainHostTotalsAt32: checkpoints.hostMainPartial.totals,
  },
  groupOutcome: groupHold.status,
  bypassBlocked: 'pair_result_held',
  integrity: integrity.status,
  auditThrough: audit.through,
};
const report = {
  scenario: 'q002-paired-workspaces',
  ranAt: new Date().toISOString(),
  db,
  summary,
  checkpoints,
  events: transcript,
  integrity,
  audit,
};
const transcriptPath = join(dirname(db), 'q002-pair-transcript.json');
writeFileSync(transcriptPath, JSON.stringify(report, null, 2));
console.log(JSON.stringify(summary));
console.log(`成对任务演练记录：${transcriptPath}（${transcript.length} 条台账操作/查询）`);
