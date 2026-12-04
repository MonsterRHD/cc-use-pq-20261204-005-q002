# 实验工作区准入台账

实验室值班人审核哪些实验可以借用隔离主机，以及何时可以把容量交给下一个实验。这个离线工具登记人工批准、主机与项目配额、工作区约束、现场观察和清理。实际主机编排、操作者身份确认和原始证据收集由可信操作环境负责。台账读取结构化摘要，不运行实验、联网或接触真实数据。程序中出现的镜像摘要、产物摘要和人员代号均可用合成数据。

使用 Node.js 22.23.4、内置 SQLite 和 SHA-256。通过 `node cli/workspace.mjs --help` 查看命令，用 `npm test` 跑测试、`npm run build` 核语法、`npm run acceptance` 办一次完整的合成实验、`npm run pair` 办一次两边到达时间不同的成对隔离复核联合任务。所有输入时点使用 UTC 毫秒 ISO 格式，结果中的数字时间以 Unix 毫秒表示。JSON 输入可使用文件或 `-`（标准输入）。

## 权限和预约

全站审计员用 `init` 登记 `site`、`projects`、`hosts`、`people`。项目包含 `id`、`title`、`classification`（public 或 controlled）、`limit`（cores、memory、scratch）和 `maxMinutes`。主机含 `id`、`classification`、`capacity`、`erasable` 和获准镜像摘要 `images`。人员有 `id`、`roles`、`projects`、`hosts`。每个项目配置 author、reviewer、operator、observer、custodian、auditor；现场角色绑定主机。名册和台账应由可信人员保管。
`submit` 接受带 `kind` 的业务对象。原编号重试须使用同一身份和同一输入。

| 操作 | 主要字段 | 决定 |
| --- | --- | --- |
| propose | manifest（project、title、image、workingSet、minutes、inputs、resultClass、outputs） | 决定实验方案是否满足项目上限和受控输入要求 |
| decide | plan、fingerprint、decision、until、note | 独立批准具体版本，或退回 |
| reserve | plan、host、start | 在批准时段内同时校验主机和项目容量，签发工作区约束 |
| start | run、profile | 依据现场提交的完整工作区配置重新确认有效资格及容量 |
| cancel | run、note | 由原预约人关闭还未启动的预约 |
| stop-plan | plan、note | 取消待启用，将在用工作区转待停止及清理 |
| restrict-host、clear-host | host 和 reason，或 host、proof（report、runs）、note | 独立办理主机限制与恢复 |
| stop-input、release-input | project、digest、reason，恢复另需 proof | 暂停项目使用指定输入；恢复须有独立依据及旧工作区已结算 |

输入卷只读，字段含 id、digest、class、readOnly。输出项是代号；resultClass 为 summary 或 sealed。受控输入只进已批准的受控项目和可验清理的主机。临时容量按预约窗口校验，已启动工作区未结算期间视为仍占用，即使超过预计结束时间。晚开始不会自动延长预约。

## 现场观察和结算

- `observe` 由其他人员提交 `run`、`number`、`observed`、`profile`（约束摘要）、`event`（snapshot 或 exit）与 `artifacts`（每项包含 id、digest、bytes）。从 1 连续取号。可暂存距连续边界不超过 128 的乱序观察。退出必须最后，只有退出可附结果。锚点可用 `trace` 查询。批量 `observation-file` 指定 run 和 items，一批属于一个工作区及同一观察者，每项省略 kind 和 run。
- `cleanup` 登记 run、evidence（退出摘要）、observed、wipe（complete）及 note。清理人须独立于启动者与退出观察者，且所有观察已连续通过收录。差异需通过 `open-case`（run、summary）及 `resolve-case`（case、evidence、note）办理，差异产物仅留审计线索。由独立复核员用 `close`（run、note）结算。
- `review-result` 针对正常完成的摘要结果，字段为 run、manifest（已结算的排序产物列表的规范 JSON SHA-256）、decision（allow 或 hold）、until、reason。项目人员可查询当前许可的产物摘要。用 `withdraw-result`（run、reason）撤回。输入恢复不自动恢复在停用前出具的旧结果许可。

## 成对隔离复核（联合工作区）

有的实验必须配一个独立复核工作区：两边各用自己的镜像和人员，复核者拿不到原始样本。台账在普通预约之上增加 `pair` 聚合，把分别约好的两张票绑成一个联合任务，消除“第一台已启用、第二台现场核验失败，实验仍显示正常开工且主区持续占用”的漏洞。

名册约束：两侧须落在不同主机、使用不同获准镜像；复核侧方案的输入摘要不得与主区方案的输入摘要有交集（复核只收派生材料）；值班人持有两侧主机的 operator 职责办理编组与联合启动，两侧各自的 operator、observer、custodian、reviewer 互不重叠，且满足既有独立审批与独立清理规则。

| 操作 | 主要字段 | 决定 |
| --- | --- | --- |
| `pair` | 请求号即 pair 编号；main、review、note | 把两张未启动的有效票登记为一组；校验经办人两侧职责、跨主机、跨镜像与输入隔离，且每张票只能属于一组 |
| `pair-ready` | pair、side（`main`/`review`）、profile | 每侧到场后按现场提交的完整工作区配置重新核验获准约束（逐字段摘要一致）、批准时段与容量，单独登记就绪；不启用工作区 |
| `pair-start` | pair、note | 联合启动闸门：两侧均有就绪记录、仍在各自预约窗口、方案批准有效且容量满足时，同时启用两张票；否则 `pair_not_ready` |
| `pair-replace` | pair、side、run、note | 某侧现场核验失败或窗口失配需重约时，把新票绑回同组（旧票应先 `cancel`），并清空该侧就绪；隔离约束对新票重新校验 |
| `pair-result` | pair、manifest、decision（`allow`/`hold`）、until、reason | 两侧都按各自退出与清理依据结算后办理整组结论；manifest 是两侧已结算排序产物清单（含 side/run 出处）的规范 JSON SHA-256 |

闸门与结算规则：

- 属于尚未 `pair-start` 的成对任务的票，调用普通 `start` 会被 `pair_gated` 拒绝；联合任务只有 `pair-start` 一个启动点，且必须两侧就绪。
- `pair-ready` 的 profile 与预约签发的约束不一致时返回 `profile_mismatch`，不留下就绪记录；这就是第二台未通过现场核验时的系统信号，值班人据此走重约而不是开工。
- 任一侧开始后出现已收录观察差异（例如约束摘要漂移的 `profile_changed` 隔离偏差）、未闭合 case、主机限制，或结算 outcome 不是 `complete`，整组 `allow` 返回 `pair_release_blocked`；此时只能登记 `hold`。整组 `hold` 之后，任一成员的单独 `review-result` 会被 `pair_result_held` 拒绝，不能绕过整组闸门放行侧别结果；整组 `allow` 后各侧仍可按既有流程发布自己的摘要。
- 容量按每张工作区自己的退出、清理与 `close` 依据归还：run 未 `close` 前即使退出并清理也仍计占用。复核区先清理结算只归还复核主机容量，不会释放主区仍占用的资源——这就是“部分清退”，可用 `host` 视图和 `pair` 视图的 `members.*.capacityReturned/occupied` 核对。
- 主区已经收录的观察（包括带裁决原因的差异帧）、`open-case`/`resolve-case` 证据与 `close` 结论全部留在流水和物化状态中供审计；held 结算不带出产物句柄，差异产物仅留审计线索。

`query` 的 `pair` 视图输入 `{pair}`，返回 `phase`（coordination/operating/settled）、`signal` 与 `coordination`：

- `wait`：两张票仍有效，但有侧未到达或未确认就绪——可以继续等待，`waitingFor` 给出侧别、原因（awaiting_arrival/awaiting_readiness）和到达时点；
- `rebook`：某侧票已取消、窗口过期、主机受限，或就绪后窗口/容量不再满足——需要 `cancel` 旧票、`reserve` 新票并 `pair-replace`；
- `start`：两侧都按获准约束就绪且当前窗口与容量校验通过——可以正式 `pair-start`。

启动后视图转为 `blocked`/`ready_for_group_review`，结算后为 `released`/`held`，并附 `release.blockers`、整组 manifest 与两侧成员明细。用 `as-known` 可在任意日志位置重放该视图，复现“复核区已清退、主区仍占用”的历史时点。

`npm run pair` 运行 `examples/pair-joint.mjs`：用 `examples/pair-data.mjs` 的合成名册办一次两边到达时间不同的联合任务（主区 T10 到、复核首票 T14 到场但镜像核验失败 → 注销改约 T20 → 双就绪启动），随后主区出现隔离偏差、复核区先清理结算、主区观察留审计并 held 结算，最终整组 hold 且旁路放行被拒。默认台账在 `work/q002-pair.sqlite`，逐操作与全部观察点记录在 `work/q002-pair-transcript.json`；也可 `node examples/pair-joint.mjs /path/to/db.sqlite` 指定库。成对行为的单元与 CLI 演练测试在 `test/pair.test.mjs`。

## 查询和保存

`query` 输入 `{view,input}`。支持 plan、run、runs、host、observations、case、trace、preview、calendar、input-impact、result、utilization、cleanup-queue 和 pair。preview 校验特定预约窗口，calendar 比较可用主机的下一个候选窗口。这两个视图不占用容量。根据项目权限，在 run、observations、trace 和 cleanup-queue 可区分缺失观察、退出、待清理及待结算。`pair` 视图给出成对任务的 wait/rebook/start 协调信号、两侧实时占用与整组放行阻断，详见下节。
`as-known` 从明确日志位置重放过去的数据，`log` 分页列出处，`verify-state` 核业务引用的完整性。`audit` 重放批准、预约、观察和清理等操作，并校验流水摘要与物化状态。日志完整时可以用 `rebuild` 恢复物化状态。`archive` 保存受限大小的日志前缀；`restore` 仅写空库，且须用另行保管的检查点 `{position,head}` 核验。摘要可信范围依赖隔离存储和独立保存的检查点。
