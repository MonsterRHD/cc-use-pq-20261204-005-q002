import { planOf, usablePlan } from './plans.mjs';
import { compatible, runOf } from './runs.mjs';
import { checkCapacity, requireCapacity } from './capacity.mjs';
import { deviations } from '../observations/frames.mjs';
import { verifyProfile } from '../policy/manifest.mjs';
import { hostOf, member } from '../policy/roster.mjs';
import { choose, code, digest, ensure, hash, own, shape, text, time, hour } from '../policy/values.mjs';

export const PAIR_SIDES = ['main', 'review'];

export function pairOf(state, id) {
  const pair = own(state.pairs, code(id, '成对任务'));
  ensure(pair, 'pair_missing', '未知成对工作区任务');
  return pair;
}

export function pairForRun(state, runId) {
  return Object.values(state.pairs ?? {}).find((pair) =>
    PAIR_SIDES.some((side) => pair.members[side].run === runId)) ?? null;
}

function bindings(pair) {
  return PAIR_SIDES.map((side) => ({ side, binding: pair.members[side] }));
}

function memberRuns(state, pair) {
  return bindings(pair).map(({ binding }) => runOf(state, binding.run));
}

function assertSeparation(state, leftRun, rightRun) {
  const leftPlan = planOf(state, leftRun.plan);
  const rightPlan = planOf(state, rightRun.plan);
  ensure(leftRun.host !== rightRun.host, 'pair_host_separation', '主区与复核区须使用各自独立主机');
  ensure(leftPlan.manifest.image !== rightPlan.manifest.image,
    'pair_image_separation', '两边须使用各自获准镜像');
  const leftDigests = new Set(leftPlan.manifest.inputs.map((input) => input.digest));
  const leaked = rightPlan.manifest.inputs.some((input) => leftDigests.has(input.digest));
  ensure(!leaked, 'pair_sample_isolation', '复核侧不得取得主工作区的原始样本摘要');
}

// 值班人把两张分别约好的票登记为一组成对工作区；两侧约束与隔离边界在登记时核一遍。
export function registerPair(state, id, actor, raw, now) {
  shape(raw, ['kind', 'main', 'review', 'note']);
  const pairId = code(id, '成对任务编号');
  ensure(!own(state.pairs, pairId), 'pair_exists', '成对任务编号已登记');
  const main = runOf(state, raw.main);
  const review = runOf(state, raw.review);
  ensure(main.id !== review.id, 'pair_sides_distinct', '主区与复核区必须是两张不同的预约凭据');
  for (const run of [main, review]) {
    member(state, actor, 'operator', run.project, run.host);
    ensure(!run.started && !run.cancelled && !run.closed,
      'pair_run_state', '只能把未启动且有效的预约编入成对任务');
    ensure(!pairForRun(state, run.id), 'pair_run_bound', '工作区已编入另一组成对任务');
  }
  assertSeparation(state, main, review);
  const record = {
    id: pairId, created: now, by: actor, note: text(raw.note, '成对任务说明'),
    members: {
      main: { run: main.id, ready: null, previous: null },
      review: { run: review.id, ready: null, previous: null },
    },
    started: null, result: null, settled: null,
  };
  state.pairs[pairId] = record;
  return {
    id: pairId, status: 'formed',
    members: PAIR_SIDES.map((side) => ({ side, run: record.members[side].run,
      host: runOf(state, record.members[side].run).host })),
  };
}

// 每一侧到场后按完整现场配置重新核验获准约束，单独登记“准备就绪”；不启动工作区。
export function confirmReady(state, actor, raw, now) {
  shape(raw, ['kind', 'pair', 'side', 'profile']);
  const pair = pairOf(state, raw.pair);
  const side = choose(raw.side, PAIR_SIDES, '成对侧别');
  const binding = pair.members[side];
  const run = runOf(state, binding.run);
  member(state, actor, 'operator', run.project, run.host);
  ensure(!pair.started && !pair.result, 'pair_phase', '联合任务已启动或已结算，不能再确认就绪');
  ensure(!binding.ready, 'pair_ready_exists', '该侧已确认就绪；凭据变更请办理 pair-replace');
  ensure(!run.cancelled && !run.closed && !run.started, 'pair_run_state', '该侧凭据已失效');
  ensure(now >= run.start && now < run.end, 'pair_arrival_window', '该侧尚未到达预约窗口或窗口已过');
  const task = planOf(state, run.plan);
  const host = hostOf(state, run.host);
  ensure(usablePlan(task, now, run.end), 'approval_ended', '方案批准已停止或超出批准时段');
  compatible(state, task, host);
  verifyProfile(raw.profile, run.profile);
  requireCapacity(checkCapacity(state, task, host, now, run.end, now, run.id));
  binding.ready = { at: now, by: actor, proof: run.proof };
  const bothReady = PAIR_SIDES.every((item) => pair.members[item].ready);
  return { pair: pair.id, side, run: run.id, status: bothReady ? 'ready' : 'waiting',
    readyAt: now, bothReady };
}

// 联合启动闸门：两侧都按获准约束就绪后，值班人才能一次宣布联合作业开始，同时启用两张票。
export function startPair(state, actor, raw, now) {
  shape(raw, ['kind', 'pair', 'note']);
  const pair = pairOf(state, raw.pair);
  for (const { binding } of bindings(pair)) {
    const run = runOf(state, binding.run);
    member(state, actor, 'operator', run.project, run.host);
  }
  ensure(!pair.started && !pair.result, 'pair_phase', '联合任务已经宣布启动');
  const missing = PAIR_SIDES.filter((side) => !pair.members[side].ready);
  ensure(!missing.length, 'pair_not_ready',
    '两侧均按获准约束就绪前不能宣布联合作业开始；尚未就绪：' + missing.join(','));
  for (const side of PAIR_SIDES) {
    const run = runOf(state, pair.members[side].run);
    ensure(!run.cancelled && !run.closed && !run.started, 'pair_run_state', side + ' 侧凭据不可用');
    ensure(now >= run.start && now < run.end, 'pair_window', side + ' 侧不在有效预约窗口');
    const task = planOf(state, run.plan);
    const host = hostOf(state, run.host);
    ensure(usablePlan(task, now, run.end), 'approval_ended', side + ' 侧方案批准已失效');
    compatible(state, task, host);
    requireCapacity(checkCapacity(state, task, host, now, run.end, now, run.id));
    run.started = { at: now, by: actor };
  }
  pair.started = { at: now, by: actor, note: text(raw.note, '联合启动说明') };
  return { id: pair.id, status: 'running', started: now,
    members: PAIR_SIDES.map((side) => ({ side, run: pair.members[side].run, started: now })) };
}

// 某侧现场核验失败或窗口失配后改约：把新票绑回同一组任务，该侧就绪状态清空。
export function replaceMember(state, actor, raw, now) {
  shape(raw, ['kind', 'pair', 'side', 'run', 'note']);
  const pair = pairOf(state, raw.pair);
  const side = choose(raw.side, PAIR_SIDES, '成对侧别');
  ensure(!pair.started && !pair.result, 'pair_phase', '联合任务已启动，不能更换侧别凭据');
  const next = runOf(state, raw.run);
  member(state, actor, 'operator', next.project, next.host);
  const current = pair.members[side];
  ensure(next.id !== current.run, 'pair_replace_same', '改约凭据必须是另一张预约');
  ensure(!next.started && !next.cancelled && !next.closed, 'pair_run_state', '新凭据须为未启动的有效预约');
  ensure(!pairForRun(state, next.id), 'pair_run_bound', '新工作区已编入其他成对任务');
  const otherSide = side === 'main' ? 'review' : 'main';
  const otherRun = runOf(state, pair.members[otherSide].run);
  assertSeparation(state, side === 'main' ? next : otherRun, side === 'main' ? otherRun : next);
  current.previous = current.run;
  current.run = next.id;
  current.ready = null;
  return { pair: pair.id, side, run: next.id, previous: current.previous, status: 'rebound' };
}

// 整组已结算产物：按侧别与产物代号排序的规范清单，作为整组结果摘要的绑定对象。
export function pairArtifactList(state, pair) {
  const rows = [];
  for (const side of PAIR_SIDES) {
    const run = runOf(state, pair.members[side].run);
    for (const artifact of run.closed?.artifacts ?? []) {
      rows.push({ side, run: run.id, id: artifact.id, digest: artifact.digest, bytes: artifact.bytes });
    }
  }
  return rows.sort((a, b) => (a.run < b.run ? -1 : a.run > b.run ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export function pairManifestOf(state, pair) {
  return hash(pairArtifactList(state, pair));
}

function liteStatus(run, at) {
  if (run.closed) return run.closed.outcome;
  if (run.cancelled) return 'cancelled';
  if (!run.started) return run.end <= at ? 'expired' : 'reserved';
  if (run.cleanup) return 'awaiting_close';
  if (run.stopRequested !== null) return 'stop_requested';
  if (run.end <= at) return 'overdue';
  return 'running';
}

// 实时评估整组放行条件；任何一侧的差异、未结算、主机限制都构成阻断项。
export function evaluatePairRelease(state, pair, at) {
  const blockers = [];
  const members = {};
  for (const side of PAIR_SIDES) {
    const run = runOf(state, pair.members[side].run);
    const devs = deviations(run);
    const frozen = own(state.frozenHosts, run.host) ?? null;
    const incident = run.case ? own(state.cases, run.case) : null;
    const reasons = [...new Set(devs.flatMap((frame) => frame.verdict?.reasons ?? []))];
    members[side] = {
      side, run: run.id, host: run.host, project: run.project,
      status: liteStatus(run, at),
      ready: pair.members[side].ready ? { ...pair.members[side].ready } : null,
      closed: run.closed ? { at: run.closed.at, by: run.closed.by, outcome: run.closed.outcome } : null,
      cleanup: run.cleanup ? { at: run.cleanup.at, by: run.cleanup.by } : null,
      deviations: devs.length, reasons, case: run.case,
      caseClosed: incident?.closed ? true : false,
      hostRestricted: frozen ? { at: frozen.at, reason: frozen.reason } : null,
      occupied: run.closed || run.cancelled ? null : { ...run.resources },
      capacityReturned: Boolean(run.closed),
    };
    if (!run.closed) blockers.push({ side, code: 'not_closed' });
    else if (run.closed.outcome !== 'complete') blockers.push({ side, code: 'side_' + run.closed.outcome });
    if (devs.length && !(incident?.closed)) blockers.push({ side, code: 'deviation_open' });
    if (frozen) blockers.push({ side, code: 'host_restricted' });
  }
  return { eligible: Boolean(pair.started) && blockers.length === 0, blockers,
    manifest: pairManifestOf(state, pair), artifacts: pairArtifactList(state, pair), members };
}

// 独立整组复核：allow 必须两侧均正常结算且无未处置差异；hold 是被隔离偏差阻断后的整组结论。
export function reviewPairResult(state, id, actor, raw, now) {
  shape(raw, ['kind', 'pair', 'manifest', 'decision', 'until', 'reason']);
  const pair = pairOf(state, raw.pair);
  const runs = memberRuns(state, pair);
  for (const run of runs) member(state, actor, 'reviewer', run.project);
  for (const run of runs) {
    const task = planOf(state, run.plan);
    ensure(actor !== task.author && actor !== run.operator,
      'pair_result_independence', '整组复核须由独立于两侧作者与办理人的复核员办理');
  }
  ensure(pair.started && !pair.result, 'pair_result_state', '仅已联合启动且未出具整组结论的任务可复核');
  ensure(runs.every((run) => run.closed), 'pair_not_settled', '两侧均须按各自退出与清理依据结算后才能出具整组结论');
  ensure(['allow', 'hold'].includes(raw.decision), 'decision', '未知整组决议');
  ensure(digest(raw.manifest) === pairManifestOf(state, pair),
    'pair_manifest', '整组产物摘要未绑定两侧已结算的排序产物清单');
  const until = time(raw.until);
  ensure(until > now && until <= now + 24 * hour, 'result_window', '整组结果可查看窗口不得超过 24 小时');
  const release = evaluatePairRelease(state, pair, now);
  if (raw.decision === 'allow') {
    ensure(release.eligible, 'pair_release_blocked',
      '任一侧存在隔离偏差、异常结算或未完成清理，整组结果不得放行：' +
      release.blockers.map((item) => item.side + ':' + item.code).join(','));
  }
  pair.result = { id, by: actor, at: now, decision: raw.decision, manifest: raw.manifest,
    until, reason: text(raw.reason, '整组复核意见'), withdrawal: null };
  pair.settled = { at: now, by: actor, decision: raw.decision };
  return { id, pair: pair.id, status: raw.decision === 'allow' ? 'released' : 'held',
    decision: raw.decision, manifest: raw.manifest,
    blockers: release.blockers.map((item) => item.code) };
}

// 供查询视图使用：协调阶段给出 wait / rebook / start 三态信号。
export function coordinationSignal(state, pair, at) {
  const waitingFor = [];
  const rebook = [];
  const rows = [];
  for (const side of PAIR_SIDES) {
    const binding = pair.members[side];
    const run = runOf(state, binding.run);
    const row = { side, run: run.id, start: run.start, end: run.end,
      ready: binding.ready ? { at: binding.ready.at, by: binding.ready.by } : null };
    rows.push(row);
    if (run.cancelled) {
      rebook.push({ side, code: 'ticket_cancelled', reason: run.cancelled.reason });
      continue;
    }
    if (own(state.frozenHosts, run.host)) {
      rebook.push({ side, code: 'host_restricted' });
      continue;
    }
    if (at >= run.end) {
      rebook.push({ side, code: 'window_expired' });
      continue;
    }
    if (!binding.ready) {
      waitingFor.push({ side, reason: at < run.start ? 'awaiting_arrival' : 'awaiting_readiness',
        arrival: run.start });
    }
  }
  if (rebook.length) return { value: 'rebook', reasons: rebook, waitingFor, members: rows };
  const readyCount = PAIR_SIDES.filter((side) => pair.members[side].ready).length;
  if (readyCount === PAIR_SIDES.length) {
    const gateIssues = [];
    for (const side of PAIR_SIDES) {
      const run = runOf(state, pair.members[side].run);
      if (at < run.start || at >= run.end) gateIssues.push({ side, code: 'pair_window' });
      const task = planOf(state, run.plan);
      const host = hostOf(state, run.host);
      if (!usablePlan(task, at, run.end)) gateIssues.push({ side, code: 'approval_invalid' });
      const capacity = checkCapacity(state, task, host, at, run.end, at, run.id);
      if (!capacity.host.available) {
        gateIssues.push({ side, code: 'host_capacity', fields: capacity.host.first?.fields ?? [] });
      }
      if (!capacity.project.available) {
        gateIssues.push({ side, code: 'project_capacity', fields: capacity.project.first?.fields ?? [] });
      }
    }
    if (gateIssues.length) return { value: 'rebook', reasons: gateIssues, waitingFor: [], members: rows };
    return { value: 'start', reasons: [], waitingFor: [], members: rows };
  }
  return { value: 'wait', reasons: [], waitingFor, readyCount, members: rows };
}
