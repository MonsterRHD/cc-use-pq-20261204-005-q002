// 成对隔离复核任务的合成名册与材料。
// 主工作区持有原始受控样本；独立复核工作区只拿到派生复核包，两边镜像、主机、人员全部不同。
export const T = (tick) => new Date(Date.UTC(2026, 11, 4, 1, tick)).toISOString();

export const MAIN_IMAGE = 'a'.repeat(64);   // 主工作区获准镜像
export const REVIEW_IMAGE = 'e'.repeat(64); // 复核工作区获准镜像（与主区不同）
export const DRIFT_IMAGE = '9'.repeat(64);  // 现场漂移出的未获准镜像摘要

export const SAMPLE_DIGEST = 'b'.repeat(64);      // 原始样本（仅主区输入）
export const REVIEW_PACK_DIGEST = 'f'.repeat(64); // 派生复核包（仅复核区输入，摘要不同）

export const MAIN_ARTIFACT = { id: 'main-result', digest: 'c'.repeat(64), bytes: 2048 };
export const REVIEW_ARTIFACT = { id: 'review-summary', digest: 'd'.repeat(64), bytes: 96 };

export const MAIN_SET = { cores: 2, memory: 1024, scratch: 2048 };
export const REVIEW_SET = { cores: 1, memory: 512, scratch: 1024 };
const HOST_CAPACITY = { cores: 4, memory: 4096, scratch: 8192 };

export const PAIR_ID = 'joint-pair';
export const MAIN_PLAN = 'jmain';
export const REVIEW_PLAN = 'jreview';
export const MAIN_TICKET = 'main-ticket';
export const REVIEW_TICKET_1 = 'review-ticket-1';
export const REVIEW_TICKET_2 = 'review-ticket-2';
export const MAIN_CASE = 'main-isolation-case';

export function pairRoster() {
  return {
    site: 'paired-regional-lab',
    projects: [
      { id: 'joint', title: '成对隔离复核实验', classification: 'controlled',
        limit: { cores: 8, memory: 8192, scratch: 16384 }, maxMinutes: 60 },
    ],
    hosts: [
      { id: 'main-host', classification: 'controlled', erasable: true,
        capacity: HOST_CAPACITY, images: [MAIN_IMAGE] },
      { id: 'review-host', classification: 'controlled', erasable: true,
        capacity: HOST_CAPACITY, images: [REVIEW_IMAGE] },
    ],
    people: [
      { id: 'joint-author', roles: ['author'], projects: ['joint'], hosts: [] },
      { id: 'joint-reviewer', roles: ['reviewer'], projects: ['joint'], hosts: [] },
      // 值班人：持有两侧主机的操作职责，负责登记成对任务、查看协调信号、宣布联合启动。
      { id: 'duty', roles: ['operator', 'observer'], projects: ['joint'],
        hosts: ['main-host', 'review-host'] },
      // 主工作区自有人员
      { id: 'main-op', roles: ['operator'], projects: ['joint'], hosts: ['main-host'] },
      { id: 'main-obs', roles: ['observer'], projects: ['joint'], hosts: ['main-host'] },
      { id: 'main-keep', roles: ['custodian'], projects: ['joint'], hosts: ['main-host'] },
      // 独立复核工作区自有人员（与主区无重叠）
      { id: 'review-op', roles: ['operator'], projects: ['joint'], hosts: ['review-host'] },
      { id: 'review-obs', roles: ['observer'], projects: ['joint'], hosts: ['review-host'] },
      { id: 'review-keep', roles: ['custodian'], projects: ['joint'], hosts: ['review-host'] },
      { id: 'auditor', roles: ['auditor'], projects: ['joint'], hosts: [] },
    ],
  };
}

export function mainProposal(over = {}) {
  return { kind: 'propose', manifest: {
    project: 'joint',
    title: '主工作区：原始样本的合成比对实验',
    image: MAIN_IMAGE,
    workingSet: MAIN_SET,
    minutes: 40,
    inputs: [{ id: 'original-sample', digest: SAMPLE_DIGEST, class: 'controlled', readOnly: true }],
    resultClass: 'sealed',
    outputs: ['main-result'],
    ...over,
  } };
}

export function reviewProposal(over = {}) {
  return { kind: 'propose', manifest: {
    project: 'joint',
    title: '独立复核工作区：派生复核包复算',
    image: REVIEW_IMAGE,
    workingSet: REVIEW_SET,
    minutes: 30,
    inputs: [{ id: 'review-pack', digest: REVIEW_PACK_DIGEST, class: 'public', readOnly: true }],
    resultClass: 'summary',
    outputs: ['review-summary'],
    ...over,
  } };
}

export const reservePayload = (plan, host, startTick) =>
  ({ kind: 'reserve', plan, host, start: T(startTick) });

export const pairPayload = (mainRun, reviewRun, note) =>
  ({ kind: 'pair', main: mainRun, review: reviewRun, note });

export const readyPayload = (pair, side, profile) =>
  ({ kind: 'pair-ready', pair, side, profile });

export const startPairPayload = (pair, note) =>
  ({ kind: 'pair-start', pair, note });

export const replacePayload = (pair, side, run, note) =>
  ({ kind: 'pair-replace', pair, side, run, note });

export const pairResultPayload = (pair, manifest, decision, untilTick, reason) =>
  ({ kind: 'pair-result', pair, manifest, decision, until: T(untilTick), reason });
