import { coordinationSignal, evaluatePairRelease, pairOf } from '../admission/pairs.mjs';
import { runOf } from '../admission/runs.mjs';
import { auditor, member } from '../policy/roster.mjs';
import { code, own, shape } from '../policy/values.mjs';

// 成对任务视图：值班人据此判断当前应继续等待、改约还是正式启动；
// 启动后则展示两侧实时状态、部分清退与整组放行阻断情况。
export function pairView(state, actor, raw, at) {
  shape(raw, ['pair']);
  const pair = pairOf(state, raw.pair);
  const who = own(state.roster.people, code(actor));
  if (who?.roles.includes('auditor')) {
    auditor(state, actor);
  } else {
    // 值班协调人需持有两侧主机的操作职责，才能看到整组信号。
    for (const side of ['main', 'review']) {
      const run = runOf(state, pair.members[side].run);
      member(state, actor, 'operator', run.project, run.host);
    }
  }
  const release = evaluatePairRelease(state, pair, at);
  const coordination = pair.started ? null : coordinationSignal(state, pair, at);
  const phase = pair.result ? 'settled' : pair.started ? 'operating' : 'coordination';
  const signal = phase === 'coordination'
    ? coordination.value
    : phase === 'settled'
      ? (pair.result.decision === 'allow' ? 'released' : 'held')
      : release.eligible ? 'ready_for_group_review' : 'blocked';
  return {
    pair: pair.id,
    phase,
    signal,
    created: pair.created,
    by: pair.by,
    note: pair.note,
    started: pair.started,
    coordination,
    release: {
      eligible: release.eligible,
      status: pair.result ? pair.result.decision
        : release.eligible ? 'ready_for_review' : 'blocked',
      blockers: release.blockers,
      manifest: release.manifest,
      artifacts: release.artifacts,
    },
    members: release.members,
    result: pair.result ?? null,
    settled: pair.settled ?? null,
    at,
  };
}
