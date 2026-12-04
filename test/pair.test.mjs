import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Ledger } from '../storage/ledger.mjs';
import { query } from '../report/queries.mjs';
import { hash } from '../policy/values.mjs';
import { observation, finish } from '../examples/data.mjs';
import {
  T, pairRoster, mainProposal, reviewProposal, reservePayload, pairPayload, readyPayload,
  startPairPayload, replacePayload, pairResultPayload, DRIFT_IMAGE, MAIN_SET,
  MAIN_ARTIFACT, REVIEW_ARTIFACT, MAIN_IMAGE, REVIEW_IMAGE, SAMPLE_DIGEST,
  PAIR_ID, MAIN_TICKET, REVIEW_TICKET_1, MAIN_CASE,
} from '../examples/pair-data.mjs';

const cliRunner = fileURLToPath(new URL('../examples/pair-joint.mjs', import.meta.url));
const HOST_CAPACITY = { cores: 4, memory: 4096, scratch: 8192 };

function session(file = ':memory:', roster = pairRoster()) {
  const ledger = new Ledger(file);
  const call = (request, actor, tick, input) =>
    ledger.record({ request, actor, at: T(tick), input }).result;
  const fail = (request, actor, tick, input, code) =>
    assert.throws(() => call(request, actor, tick, input), (error) => error.code === code);
  const read = (view, input, tick, actor = 'auditor') =>
    ledger.transaction(() => query(ledger.read(), actor, { view, input }, T(tick)));
  call('q02-init', 'auditor', 0, { kind: 'init', roster });
  return { ledger, call, fail, read };
}

function approvePlans(f) {
  const mainPlan = f.call('jmain', 'joint-author', 1, mainProposal());
  const reviewPlan = f.call('jreview', 'joint-author', 2, reviewProposal());
  f.call('jmain-ok', 'joint-reviewer', 3, {
    kind: 'decide', plan: 'jmain', fingerprint: mainPlan.fingerprint,
    decision: 'approve', until: T(180), note: '主方案核准',
  });
  f.call('jreview-ok', 'joint-reviewer', 4, {
    kind: 'decide', plan: 'jreview', fingerprint: reviewPlan.fingerprint,
    decision: 'approve', until: T(180), note: '复核方案核准',
  });
  return { mainPlan, reviewPlan };
}

// 登记 + 分别就绪 + 联合启动的标准前置；breach=true 时主区第二条观察制造隔离偏差。
function provision(f, { breach = false } = {}) {
  approvePlans(f);
  const mainTicket = f.call(MAIN_TICKET, 'main-op', 5, reservePayload('jmain', 'main-host', 10));
  const reviewTicket = f.call(REVIEW_TICKET_1, 'review-op', 6, reservePayload('jreview', 'review-host', 14));
  f.call(PAIR_ID, 'duty', 7, pairPayload(MAIN_TICKET, REVIEW_TICKET_1, '成对任务'));
  f.call('main-ready', 'main-op', 10, readyPayload(PAIR_ID, 'main', mainTicket.profile));
  f.call('review-ready', 'review-op', 14, readyPayload(PAIR_ID, 'review', reviewTicket.profile));
  const started = f.call('pair-start-go', 'duty', 15, startPairPayload(PAIR_ID, '双就绪启动'));
  f.call('m-obs-1', 'main-obs', 16, observation(mainTicket, 1, 16));
  f.call('r-obs-1', 'review-obs', 17, observation(reviewTicket, 1, 17));
  if (breach) {
    const driftDigest = hash({ ...mainTicket.profile, image: DRIFT_IMAGE });
    const applied = f.call('m-obs-2-drift', 'main-obs', 19,
      observation(mainTicket, 2, 19, { profile: driftDigest }));
    assert.deepEqual(applied.added[0].reasons, ['profile_changed']);
  }
  return { mainTicket, reviewTicket, started };
}

test('pair registration enforces scoped actors, sample isolation and separate hosts', (t) => {
  const f = session();
  t.after(() => f.ledger.close());
  approvePlans(f);
  const mainTicket = f.call(MAIN_TICKET, 'main-op', 5, reservePayload('jmain', 'main-host', 10));
  const reviewTicket = f.call(REVIEW_TICKET_1, 'review-op', 6, reservePayload('jreview', 'review-host', 14));

  // 只有单侧主机职责的操作员不能登记跨两侧的成对任务
  f.fail('pair-by-main-op', 'main-op', 7,
    pairPayload(MAIN_TICKET, REVIEW_TICKET_1, '越权登记'), 'scope');

  // 复核侧若引用主区原始样本摘要，登记时即被隔离边界拒绝（此时两张票均未编组）
  const leakPlan = f.call('jleak', 'joint-author', 8, mainProposal({
    title: '违规复核方案', image: REVIEW_IMAGE,
    inputs: [{ id: 'original-sample', digest: SAMPLE_DIGEST, class: 'controlled', readOnly: true }],
    resultClass: 'sealed', outputs: ['leak'],
  }));
  f.call('jleak-ok', 'joint-reviewer', 9, {
    kind: 'decide', plan: 'jleak', fingerprint: leakPlan.fingerprint,
    decision: 'approve', until: T(180), note: '核准',
  });
  f.call('leak-ticket', 'review-op', 10, reservePayload('jleak', 'review-host', 12));
  f.fail('pair-leak', 'duty', 11,
    pairPayload(MAIN_TICKET, 'leak-ticket', '复核侧接触原始样本'), 'pair_sample_isolation');

  // 正常登记后，同一张票不能再编入另一组
  const formed = f.call(PAIR_ID, 'duty', 12, pairPayload(MAIN_TICKET, REVIEW_TICKET_1, '登记'));
  assert.equal(formed.status, 'formed');
  f.fail('pair-duplicate', 'duty', 13,
    pairPayload(MAIN_TICKET, REVIEW_TICKET_1, '重复编组'), 'pair_run_bound');
  assert.equal(f.read('pair', { pair: PAIR_ID }, 14, 'duty').phase, 'coordination');
});

test('pair registration rejects two sides sharing one host even with separate images', (t) => {
  const roster = pairRoster();
  roster.hosts = [{ id: 'shared-host', classification: 'controlled', erasable: true,
    capacity: HOST_CAPACITY, images: [MAIN_IMAGE, REVIEW_IMAGE] }];
  roster.people = roster.people.map((person) => ({
    ...person, hosts: person.hosts.length ? ['shared-host'] : [],
  }));
  const f = session(':memory:', roster);
  t.after(() => f.ledger.close());
  approvePlans(f);
  f.call(MAIN_TICKET, 'main-op', 5, reservePayload('jmain', 'shared-host', 10));
  f.call(REVIEW_TICKET_1, 'review-op', 6, reservePayload('jreview', 'shared-host', 14));
  f.fail('pair-shared-host', 'duty', 7,
    pairPayload(MAIN_TICKET, REVIEW_TICKET_1, '同主机配对'), 'pair_host_separation');
});

test('readiness is per side and the joint gate yields wait / rebook / start signals', (t) => {
  const f = session();
  t.after(() => f.ledger.close());
  approvePlans(f);
  const mainTicket = f.call(MAIN_TICKET, 'main-op', 5, reservePayload('jmain', 'main-host', 10));
  const reviewTicket1 = f.call(REVIEW_TICKET_1, 'review-op', 6, reservePayload('jreview', 'review-host', 14));
  f.call(PAIR_ID, 'duty', 7, pairPayload(MAIN_TICKET, REVIEW_TICKET_1, '成对'));

  let view = f.read('pair', { pair: PAIR_ID }, 8, 'duty');
  assert.equal(view.coordination.value, 'wait');
  assert.deepEqual(view.coordination.waitingFor.map((w) => w.side).sort(), ['main', 'review']);

  // 两侧未就绪时禁止联合启动
  f.fail('pair-start-early', 'duty', 9, startPairPayload(PAIR_ID, '提前启动'), 'pair_not_ready');
  // 主票即使已到窗口，也不能绕过闸门单独 start
  f.fail('main-standalone', 'main-op', 10,
    { kind: 'start', run: MAIN_TICKET, profile: mainTicket.profile }, 'pair_gated');

  const mainReady = f.call('main-ready', 'main-op', 10,
    readyPayload(PAIR_ID, 'main', mainTicket.profile));
  assert.equal(mainReady.bothReady, false);
  view = f.read('pair', { pair: PAIR_ID }, 11, 'duty');
  assert.equal(view.coordination.value, 'wait');
  assert.deepEqual(view.coordination.waitingFor,
    [{ side: 'review', reason: 'awaiting_arrival', arrival: Date.parse(T(14)) }]);

  // 复核首票现场核验失败（镜像约束不符），就绪不成立
  const badProfile = { ...reviewTicket1.profile, image: DRIFT_IMAGE };
  f.fail('review1-bad-ready', 'review-op', 14,
    readyPayload(PAIR_ID, 'review', badProfile), 'profile_mismatch');
  // 注销失败票 → 视图要求重约
  f.call('review1-cancel', 'review-op', 15,
    { kind: 'cancel', run: REVIEW_TICKET_1, note: '核验失败改约' });
  view = f.read('pair', { pair: PAIR_ID }, 16, 'duty');
  assert.equal(view.coordination.value, 'rebook');
  assert.equal(view.coordination.reasons[0].code, 'ticket_cancelled');

  // 改约新票并绑回同一组；未到点仍可等待
  const reviewTicket2 = f.call('review-ticket-2', 'review-op', 17,
    reservePayload('jreview', 'review-host', 20));
  f.call('pair-rebind', 'duty', 18,
    replacePayload(PAIR_ID, 'review', 'review-ticket-2', '改约 T20'));
  view = f.read('pair', { pair: PAIR_ID }, 19, 'duty');
  assert.equal(view.coordination.value, 'wait');
  assert.equal(view.coordination.waitingFor[0].side, 'review');
  assert.equal(view.members.review.run, 'review-ticket-2');
  assert.equal(view.members.review.ready, null);

  f.call('review2-ready', 'review-op', 20,
    readyPayload(PAIR_ID, 'review', reviewTicket2.profile));
  view = f.read('pair', { pair: PAIR_ID }, 21, 'duty');
  assert.equal(view.coordination.value, 'start');
  const started = f.call('pair-start', 'duty', 22, startPairPayload(PAIR_ID, '双就绪启动'));
  assert.equal(started.status, 'running');
  const state = f.ledger.read();
  assert.equal(state.runs[MAIN_TICKET].started.by, 'duty');
  assert.equal(state.runs['review-ticket-2'].started.by, 'duty');
  // 已启动后不能重复宣布
  f.fail('pair-start-again', 'duty', 23, startPairPayload(PAIR_ID, '重复'), 'pair_phase');
});

test('post-start isolation deviation blocks the group while each side returns capacity independently', (t) => {
  const f = session();
  t.after(() => f.ledger.close());
  const { mainTicket, reviewTicket } = provision(f, { breach: true });

  // 复核侧干净完成：退出 → 清理 → 结算（先清退的一侧）
  f.call('r-exit', 'review-obs', 20, finish(reviewTicket, 2, 20, [REVIEW_ARTIFACT]));
  const reviewTrace = f.read('trace', { run: REVIEW_TICKET_1 }, 21);
  f.call('r-clean', 'review-keep', 22, {
    kind: 'cleanup', run: REVIEW_TICKET_1, evidence: reviewTrace.verifiedExit,
    observed: T(22), wipe: 'complete', note: '复核区擦除',
  });
  const reviewClose = f.call('r-close', 'joint-reviewer', 23,
    { kind: 'close', run: REVIEW_TICKET_1, note: '复核侧完成' });
  assert.equal(reviewClose.status, 'complete');

  // 部分清退：复核主机容量归零，主主机仍按 MAIN_SET 占用
  const reviewHost = f.read('host', { host: 'review-host' }, 24);
  const mainHost = f.read('host', { host: 'main-host' }, 24);
  assert.deepEqual(reviewHost.totals, { cores: 0, memory: 0, scratch: 0 });
  assert.deepEqual(reviewHost.rows, []);
  assert.deepEqual(mainHost.totals, MAIN_SET);
  assert.equal(mainHost.rows[0].id, MAIN_TICKET);
  const partial = f.read('pair', { pair: PAIR_ID }, 24);
  assert.equal(partial.signal, 'blocked');
  assert.equal(partial.members.review.capacityReturned, true);
  assert.equal(partial.members.main.capacityReturned, false);
  assert.equal(partial.members.main.deviations, 1);

  // 主区已出现的漂移观察留在台账中可供审计
  const devs = f.read('observations', { run: MAIN_TICKET, deviationsOnly: true }, 24);
  assert.equal(devs.items[0].sequence, 2);
  assert.deepEqual(devs.items[0].verdict.reasons, ['profile_changed']);

  // 主区按自己的退出/清理依据收尾，差异立案、处置留审计后 held 结算
  f.call('m-exit', 'main-obs', 25, finish(mainTicket, 3, 25, [MAIN_ARTIFACT]));
  const mainTrace = f.read('trace', { run: MAIN_TICKET }, 26);
  f.call('m-clean', 'main-keep', 27, {
    kind: 'cleanup', run: MAIN_TICKET, evidence: mainTrace.verifiedExit,
    observed: T(27), wipe: 'complete', note: '主区擦除，观察留审计',
  });
  f.call(MAIN_CASE, 'joint-reviewer', 28, {
    kind: 'open-case', run: MAIN_TICKET, summary: '隔离偏差：约束摘要漂移',
  });
  f.fail('m-close-early', 'joint-reviewer', 29,
    { kind: 'close', run: MAIN_TICKET, note: '未处置' }, 'deviation_open');
  f.call('case-resolve', 'joint-reviewer', 30, {
    kind: 'resolve-case', case: MAIN_CASE, evidence: mainTrace.verifiedExit,
    note: '保留审计线索',
  });
  const mainClose = f.call('m-close', 'joint-reviewer', 31,
    { kind: 'close', run: MAIN_TICKET, note: 'held 结算' });
  assert.equal(mainClose.status, 'held');
  assert.deepEqual(mainClose.artifacts, []);

  // 主区容量此刻才归还；复核先清理并没有释放主区资源
  assert.deepEqual(f.read('host', { host: 'main-host' }, 32).totals,
    { cores: 0, memory: 0, scratch: 0 });

  const pending = f.read('pair', { pair: PAIR_ID }, 32);
  assert.equal(pending.release.eligible, false);
  assert.ok(pending.release.blockers.some((b) => b.side === 'main' && b.code === 'side_held'));
  const manifest = pending.release.manifest;

  // 整组 allow 被闸门拒绝；错误摘要先被绑定校验拦下
  f.fail('pair-allow-bad-manifest', 'joint-reviewer', 33,
    pairResultPayload(PAIR_ID, '0'.repeat(64), 'allow', 120, '坏摘要'), 'pair_manifest');
  f.fail('pair-allow-blocked', 'joint-reviewer', 34,
    pairResultPayload(PAIR_ID, manifest, 'allow', 120, '强行放行'), 'pair_release_blocked');
  const hold = f.call('pair-hold', 'joint-reviewer', 35,
    pairResultPayload(PAIR_ID, manifest, 'hold', 120, '整组阻断'));
  assert.equal(hold.status, 'held');

  // 整组 hold 后，干净的复核侧也不能单独发布结果
  f.fail('review-result-bypass', 'joint-reviewer', 36, {
    kind: 'review-result', run: REVIEW_TICKET_1, manifest: hash([REVIEW_ARTIFACT]),
    decision: 'allow', until: T(120), reason: '旁路',
  }, 'pair_result_held');

  const final = f.read('pair', { pair: PAIR_ID }, 37);
  assert.equal(final.phase, 'settled');
  assert.equal(final.signal, 'held');
  assert.equal(final.result.decision, 'hold');
  const reviewResult = f.read('result', { run: REVIEW_TICKET_1 }, 37, 'joint-author');
  assert.equal(reviewResult.status, 'awaiting_review');
  assert.equal(reviewResult.pairDecision, 'hold');
  assert.equal(f.read('result', { run: MAIN_TICKET }, 37, 'auditor').status, 'audit_only');

  const caseView = f.read('case', { case: MAIN_CASE }, 37);
  assert.equal(caseView.closed.evidence.length, 1);
  assert.equal(caseView.closed.released, false);
  assert.equal(f.ledger.audit('auditor').status, 'verified');
});

test('a fully clean pair can release the group and then publish the review side summary', (t) => {
  const f = session();
  t.after(() => f.ledger.close());
  const { mainTicket, reviewTicket } = provision(f);

  f.call('m-exit', 'main-obs', 18, finish(mainTicket, 2, 18, [MAIN_ARTIFACT]));
  f.call('r-exit', 'review-obs', 19, finish(reviewTicket, 2, 19, [REVIEW_ARTIFACT]));
  const mainTrace = f.read('trace', { run: MAIN_TICKET }, 20);
  const reviewTrace = f.read('trace', { run: REVIEW_TICKET_1 }, 21);
  f.call('m-clean', 'main-keep', 22, {
    kind: 'cleanup', run: MAIN_TICKET, evidence: mainTrace.verifiedExit,
    observed: T(22), wipe: 'complete', note: '主区清理',
  });
  f.call('r-clean', 'review-keep', 23, {
    kind: 'cleanup', run: REVIEW_TICKET_1, evidence: reviewTrace.verifiedExit,
    observed: T(23), wipe: 'complete', note: '复核区清理',
  });
  assert.equal(f.call('m-close', 'joint-reviewer', 24,
    { kind: 'close', run: MAIN_TICKET, note: '主区完成' }).status, 'complete');
  assert.equal(f.call('r-close', 'joint-reviewer', 25,
    { kind: 'close', run: REVIEW_TICKET_1, note: '复核区完成' }).status, 'complete');

  const pending = f.read('pair', { pair: PAIR_ID }, 26);
  assert.equal(pending.release.eligible, true);
  assert.deepEqual(pending.release.blockers, []);
  const manifest = pending.release.manifest;
  const released = f.call('pair-allow', 'joint-reviewer', 27,
    pairResultPayload(PAIR_ID, manifest, 'allow', 120, '两侧正常，整组放行'));
  assert.equal(released.status, 'released');

  // 整组 allow 后，复核侧摘要仍可按既有独立复核流程发布
  f.call('review-publish', 'joint-reviewer', 28, {
    kind: 'review-result', run: REVIEW_TICKET_1, manifest: hash([REVIEW_ARTIFACT]),
    decision: 'allow', until: T(120), reason: '复核摘要可查看',
  });
  const view = f.read('result', { run: REVIEW_TICKET_1 }, 29, 'joint-author');
  assert.equal(view.status, 'available');
  assert.deepEqual(view.items, [REVIEW_ARTIFACT]);
  assert.equal(view.pairDecision, 'allow');
  assert.equal(f.ledger.audit('auditor').status, 'verified');
});

test('the staged-arrival CLI scenario script completes and records partial eviction and group hold', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'q002-pair-cli-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const db = join(folder, 'pair.sqlite');
  const result = spawnSync(process.execPath, [cliRunner, db], { encoding: 'utf8', timeout: 120000 });
  assert.equal(result.status, 0, result.stderr);
  const summaryLine = result.stdout.trim().split('\n').find((line) => line.startsWith('{"scenario"'));
  const summary = JSON.parse(summaryLine);
  assert.deepEqual(summary.waitSignals, ['wait', 'wait', 'wait']);
  assert.equal(summary.rebookSignal, 'rebook');
  assert.equal(summary.startSignal, 'start');
  assert.equal(summary.failedFieldVerification, 'profile_mismatch');
  assert.deepEqual(summary.partialEviction.reviewHostTotalsAt32,
    { cores: 0, memory: 0, scratch: 0 });
  assert.deepEqual(summary.partialEviction.mainHostTotalsAt32, MAIN_SET);
  assert.equal(summary.groupOutcome, 'held');
  assert.equal(summary.bypassBlocked, 'pair_result_held');
  assert.equal(summary.integrity, 'consistent');
  assert.ok(summary.auditThrough >= 20);
  const transcript = JSON.parse(readFileSync(join(folder, 'q002-pair-transcript.json'), 'utf8'));
  assert.equal(transcript.checkpoints.pairFinal.result.decision, 'hold');
  assert.equal(transcript.checkpoints.pairPartial.members.main.deviations, 1);
  assert.equal(transcript.events.some((event) => event.expectedCode === 'pair_gated'), true);
  assert.equal(transcript.events.some((event) => event.expectedCode === 'profile_mismatch'), true);
});
