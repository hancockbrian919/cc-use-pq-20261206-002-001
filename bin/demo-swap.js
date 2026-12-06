import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { submit } from '../console/client.js';
import { localDocument } from '../console/files.js';
import { frame } from '../console/frame.js';
import { syncPlayer } from '../console/player.js';
import { credentials, provision } from '../console/provision.js';
import { listen } from '../gateway/http.js';
import { createService, service } from '../gateway/service.js';
import { directory } from '../protocol/directory.js';
import { digest, stable } from '../protocol/value.js';

// 巡讲字幕安全网关：关联字幕成组调位 —— 本地合成字幕端到端演练。
// 故事线：
//   1. 两句已批准字幕 opening / closing 分别占据早、晚时段；两台播放器在不同同步位置核对原节目。
//   2. 先用现有逐条方式尝试把 opening 挪进 closing 时段 -> 与已发布 closing 重叠，审核拒绝。
//   3. 提交第一次成组调位 swap-one（绑定两份旧批准内容与互换时段），准备期间节目照常可播。
//   4. 准备期间 opening 的文字更正经独立审核生效 -> swap-one 绑定失效（不再适用），
//      带旧摘要强制生效被网关拒绝，审核人将其记录为 rejected。
//   5. 无关句子 interlude 的独立发布全程可用。
//   6. 第二次调位 swap-two 以“当时真实稿件”（含更正的 opening 修订）为依赖完成审核并整体原子生效。
//   7. 两台不同游标位置的播放器分别以增量组变更/收敛快照核对：原节目 -> 失效调位未触达播放器 -> 最终互换结果。

const ROOM = 'main-stage';
const DURATION_MS = 120_000;
const EARLY = { startMs: 2_000, endMs: 6_000 };
const LATE = { startMs: 9_000, endMs: 13_000 };
const EXTRA = { startMs: 15_000, endMs: 17_000 };

const ID = {
  writer: 'writer-lin', reviewer: 'reviewer-zhou', operator: 'operator-chen',
  playerA: 'player-a', playerB: 'player-b',
};
const NAME = { writer: 'lin-editor', reviewer: 'zhou-reviewer', operator: 'chen-operator',
  playerA: 'screen-a', playerB: 'screen-b' };

const outDir = process.argv[2] ?? mkdtempSync(join(tmpdir(), 'tour-swap-demo-'));
mkdirSync(outDir, { recursive: true, mode: 0o700 });
const materials = join(outDir, 'materials');
const database = join(outDir, 'gateway.db');
const stateA = join(outDir, 'player-a-state.json');
const stateB = join(outDir, 'player-b-state.json');

const startedAt = new Date().toISOString();
const checks = [];
const timeline = [];
function note(stage, text) {
  const line = `[${stage}] ${text}`;
  timeline.push({ stage, text, at: new Date().toISOString() });
  process.stdout.write(line + '\n');
}
function check(name, condition, detail) {
  assert.ok(condition, name + (detail ? ' :: ' + stable(detail) : ''));
  checks.push({ name, ok: true, ...(detail === undefined ? {} : { detail }) });
  process.stdout.write(`  ✓ ${name}\n`);
}
async function expectRejection(promise, code, label) {
  try {
    await promise;
  } catch (error) {
    check(label, error.code === code, { expected: code, actual: error.code, message: error.message });
    return error;
  }
  throw new assert.AssertionError({ message: `${label}: expected rejection ${code}` });
}

const planTime = Date.now();
const plan = {
  version: 1,
  service: 'tour-swap-demo',
  rooms: [{ id: ROOM, durationMs: DURATION_MS, retention: 64 }],
  principals: Object.entries(NAME).map(([roleKey, name]) => ({
    id: ID[roleKey], name,
    grants: [{ room: ROOM, role: roleKey === 'writer' ? 'writer' : roleKey === 'reviewer' ? 'reviewer'
      : roleKey === 'operator' ? 'operator' : 'player', from: planTime - 1000, until: planTime + 3_600_000 }],
  })),
};

note('provision', `在 ${outDir} 生成独立密钥与公共目录`);
const issued = provision(plan, materials);
const directoryDocument = localDocument(join(materials, issued.publicFile));
const trust = directory(directoryDocument);
const room = trust.rooms.get(ROOM);
const keys = Object.fromEntries(issued.issued.map(record => [
  record.principal, credentials(localDocument(join(materials, record.filename), { private: true }), trust),
]));

createService(database, directoryDocument);
const api = service(database);
const server = await listen(api);
const url = server.url;
note('gateway', `真实回环网关已启动：${url}（目录摘要 ${trust.digest.slice(0, 16)}…）`);

let operationCounter = 0;
const op = prefix => `demo-${prefix}-${++operationCounter}`;
async function call(principal, action, operation, payload) {
  const response = await submit(url, keys[principal], ROOM, action, operation, payload);
  return response.result;
}
const draft = (label, body) => call(ID.writer, 'draft', op('draft-' + label), body);
const review = (label, entry, decision = 'publish', actor = ID.reviewer) =>
  call(actor, 'decide', op('decide-' + label), { ...entry, decision });
const submitMove = (label, body) => call(ID.writer, 'move', op('move-' + label), body);
const viewMove = id => call(ID.reviewer, 'movement', op('view-' + id), { movement: id });
const listMove = (status = 'any') => call(ID.reviewer, 'movements', op('list-' + status),
  { status, after: null, limit: 32 });
const decideMove = (label, entry, decision) =>
  call(ID.reviewer, 'move-decide', op('move-decide-' + label),
    { movement: entry.movement, digest: entry.digest, decision });
const verifyLedger = head => call(ID.operator, 'verify', op('verify'), { head });
const delivery = (after, limit = 32) => call(ID.operator, 'delivery', op('delivery'), { after, limit });
const auditPage = (after, limit = 64) => call(ID.operator, 'audit', op('audit'), { after, limit });
const sync = async (player, stateFile, label) =>
  syncPlayer(stateFile, url, keys[player], room, op('sync-' + label));
const frameAt = (state, position) => frame(state, room, position);
const cursorToken = (sequence) => digest(['tour-captions.playback.v1', trust.digest, ROOM, sequence]);

const report = {
  title: '关联字幕成组调位 · 本地合成字幕两次调位演练',
  startedAt, finishedAt: null, outDir, url, directoryDigest: trust.digest,
  landmarks: {}, timeline, checks,
};

try {
  // ── 1. 两份已批准内容与原始节目 ────────────────────────────────────────────
  note('seed', '提交并独立批准两句合成字幕：opening（早段）与 closing（晚段）');
  const openingOriginal = {
    cue: 'opening', base: 0, startMs: EARLY.startMs, endMs: EARLY.endMs,
    text: '合成开场：欢迎各位来到巡讲现场',
  };
  const closingOriginal = {
    cue: 'closing', base: 0, startMs: LATE.startMs, endMs: LATE.endMs,
    text: '合成收场：感谢各位耐心聆听',
  };
  const openingDraft = await draft('opening', openingOriginal);
  const openingApproval = await review('opening', openingDraft);
  check('opening 经独立审核发布（序列 1）', openingApproval.sequence === 1, openingApproval);
  const closingDraft = await draft('closing', closingOriginal);
  const closingApproval = await review('closing', closingDraft);
  check('closing 经独立审核发布（序列 2）', closingApproval.sequence === 2, closingApproval);

  const playerAOriginal = await sync(ID.playerA, stateA, 'a-original');
  check('播放器 A 首次同步为 replace 全量快照，游标 2',
    playerAOriginal.mode === 'replace' && playerAOriginal.cursor.after === 2, playerAOriginal.cursor);
  const originalFramesA = {
    at3000: frameAt(playerAOriginal, 3000).caption?.cue ?? null,
    at7000: frameAt(playerAOriginal, 7000).caption ?? null,
    at11000: frameAt(playerAOriginal, 11000).caption?.cue ?? null,
    at11000Text: frameAt(playerAOriginal, 11000).caption?.text ?? null,
  };
  check('原节目 A 台：3s 是 opening，7s 空档，11s 是 closing',
    originalFramesA.at3000 === 'opening' && originalFramesA.at7000 === null &&
    originalFramesA.at11000 === 'closing', originalFramesA);
  report.landmarks.originalProgramme = {
    description: '调位前的原节目（播放器 A 游标 2）',
    captions: playerAOriginal.captions.map(c => ({ cue: c.cue, revision: c.revision, startMs: c.startMs, endMs: c.endMs, text: c.text })),
    frames: originalFramesA,
  };
  process.stdout.write(`  原节目帧核对: 3000ms→${originalFramesA.at3000}；7000ms→${originalFramesA.at7000}；11000ms→${originalFramesA.at11000}（${originalFramesA.at11000Text}）\n`);

  // ── 2. 现有逐条方式的死路：先改一句必然重叠 ─────────────────────────────────
  note('old-way', '按现有方式先把 opening 改到 closing 的时段（新修订 rev2，待审）');
  const naiveDraft = await draft('naive-move-opening', {
    cue: 'opening', base: openingDraft.revision, startMs: LATE.startMs, endMs: LATE.endMs,
    text: openingOriginal.text,
  });
  const readiness = await call(ID.reviewer, 'readiness', op('readiness-naive'),
    { cue: 'opening', revision: naiveDraft.revision });
  check('审核 readiness 明确报出与 closing 的时段重叠',
    readiness.overlaps.some(item => item.cue === 'closing'), readiness.overlaps);
  await expectRejection(
    review('naive-overlap', naiveDraft, 'publish'),
    'overlap', '旧方式单句改时段被整体重叠校验拒绝（无法直接发布）');
  const naiveReject = await review('naive-close', naiveDraft, 'reject');
  check('审核人将这条走不通的逐条草稿记为 reject', naiveReject.decision === 'reject', naiveReject);
  check('旧方式失败后播放序列仍为 2，当前节目未受影响',
    (await call(ID.playerA, 'playback', op('poll-after-naive'), { after: null, token: null })).cursor.after === 2);

  // ── 3. 第一次成组调位：绑定两份已批准内容与互换时段，仅准备 ─────────────────
  note('move-1', '提交第一次成组调位 swap-one：依赖 opening rev1 / closing rev1，目标时段互换');
  const swapOnePlan = {
    movement: 'swap-one',
    items: [
      { cue: 'opening', revision: openingDraft.revision, digest: openingDraft.digest,
        startMs: LATE.startMs, endMs: LATE.endMs },
      { cue: 'closing', revision: closingDraft.revision, digest: closingDraft.digest,
        startMs: EARLY.startMs, endMs: EARLY.endMs },
    ],
  };
  const swapOne = await submitMove('one', swapOnePlan);
  check('swap-one 进入 prepared 并返回计划摘要',
    swapOne.movement === 'swap-one' && /^[0-9a-f]{64}$/u.test(swapOne.digest), swapOne);
  const swapOneView = await viewMove('swap-one');
  const depOpening = swapOneView.items.find(item => item.cue === 'opening');
  const depClosing = swapOneView.items.find(item => item.cue === 'closing');
  check('审核视图核清 opening 依赖：已批准 rev1+摘要+正文+原时段 → 目标晚段',
    depOpening.bound.revision === 1 && depOpening.bound.digest === openingDraft.digest &&
    depOpening.bound.text === openingOriginal.text &&
    depOpening.bound.startMs === EARLY.startMs && depOpening.bound.endMs === EARLY.endMs &&
    depOpening.target.startMs === LATE.startMs && depOpening.target.endMs === LATE.endMs &&
    depOpening.bindingCurrent === true, depOpening);
  check('审核视图核清 closing 依赖：已批准 rev1+摘要+正文+原晚段 → 目标早段',
    depClosing.bound.revision === 1 && depClosing.bound.digest === closingDraft.digest &&
    depClosing.bound.text === closingOriginal.text &&
    depClosing.bound.startMs === LATE.startMs && depClosing.bound.endMs === LATE.endMs &&
    depClosing.target.startMs === EARLY.startMs && depClosing.target.endMs === EARLY.endMs,
    depClosing);
  check('新组合整体校验合格（互换后时段集合不变）', swapOneView.combination.valid === true);
  const queuePrepared = await listMove('prepared');
  check('审核待办列表可见 swap-one', queuePrepared.items.some(item => item.movement === 'swap-one'),
    queuePrepared.items.map(item => item.movement));
  const liveDuringPrepare = await call(ID.playerA, 'playback', op('poll-prepare'), { after: null, token: null });
  check('准备期间当前节目继续可播：快照仍是原两句、序列 2',
    liveDuringPrepare.cursor.after === 2 &&
    liveDuringPrepare.captions.map(c => c.cue).join(',') === 'opening,closing',
    liveDuringPrepare.captions.map(c => [c.cue, c.startMs, c.endMs]));

  // 播放器 B 在更正生效前先完成首次同步（与 A 不同的设备/状态文件），拿到原节目。
  const playerBOriginal = await sync(ID.playerB, stateB, 'b-original');
  check('播放器 B 首次同步为 replace 全量快照，游标 2',
    playerBOriginal.mode === 'replace' && playerBOriginal.cursor.after === 2);

  // ── 4. 准备期间：一处相关文字更正经独立审核生效 ────────────────────────────
  note('correction', '排演文字更正：opening rev3（基于被驳回的 rev2），仍占早段、正文更正');
  const correctedDraft = await draft('opening-correction', {
    cue: 'opening', base: naiveDraft.revision, startMs: EARLY.startMs, endMs: EARLY.endMs,
    text: '合成开场：欢迎各位亲临本次巡讲',
  });
  const correctionApproval = await review('opening-correction', correctedDraft);
  check('更正经独立审核发布（序列 3），没有丢掉任何既有修订链',
    correctionApproval.sequence === 3 && correctedDraft.revision === 3, correctionApproval);
  const correctedLive = await call(ID.playerA, 'playback', op('poll-correction'), { after: null, token: null });
  check('网关当前快照已含更正正文（早段）',
    correctedLive.captions[0].text === '合成开场：欢迎各位亲临本次巡讲' &&
    correctedLive.captions[0].revision === 3, correctedLive.captions[0]);

  const staleView = await viewMove('swap-one');
  check('swap-one 被核为 stale：opening 绑定的 rev1 已被生效更正 rev3 取代',
    staleView.effectiveStatus === 'stale' &&
    staleView.items.find(i => i.cue === 'opening').bindingCurrent === false &&
    staleView.items.find(i => i.cue === 'opening').supersededRevision === 3,
    staleView.items.map(i => ({ cue: i.cue, eff: staleView.effectiveStatus, current: i.supersededRevision })));
  const staleQueue = await listMove('stale');
  check('调位待办的 stale 页列出不再适用的 swap-one',
    staleQueue.items.some(item => item.movement === 'swap-one'), staleQueue.items.map(i => i.movement));

  // 播放器 B 此刻再次同步（游标 2 → 收敛到序列 3），核对“更正后的原时段节目”。
  const playerBInterim = await sync(ID.playerB, stateB, 'b-corrected');
  const interimFramesB = {
    at4000: frameAt(playerBInterim, 4000).caption?.text ?? null,
    at11000: frameAt(playerBInterim, 11000).caption?.cue ?? null,
  };
  check('播放器 B 增量追上更正：4s 显示更正后开场（仍在早段），11s 仍是 closing',
    playerBInterim.mode === 'apply' && playerBInterim.cursor.after === 3 &&
    interimFramesB.at4000 === '合成开场：欢迎各位亲临本次巡讲' &&
    interimFramesB.at11000 === 'closing', interimFramesB);

  note('move-1-stale', '尝试用 swap-one 的旧计划摘要直接发布 -> 网关在事务内重验绑定并拒绝');
  await expectRejection(
    decideMove('one-force', swapOne, 'publish'),
    'movement-stale', '旧调位不能覆盖已生效更正（movement-stale）');
  const rejectOne = await decideMove('one-close', swapOne, 'reject');
  check('审核人将不再适用的 swap-one 正式驳回留痕',
    rejectOne.decision === 'reject' && rejectOne.sequence === null, rejectOne);
  const rejectedView = await viewMove('swap-one');
  check('swap-one 终态为 rejected，且从未产生播放位置',
    rejectedView.status === 'rejected' && rejectedView.sequence === null);
  report.landmarks.staleMovement = {
    movement: 'swap-one',
    boundContents: swapOnePlan.items.map(i => ({ cue: i.cue, revision: i.revision, digest: i.digest,
      targetStartMs: i.startMs, targetEndMs: i.endMs })),
    supersededBy: { cue: 'opening', revision: correctedDraft.revision, digest: correctedDraft.digest,
      text: '合成开场：欢迎各位亲临本次巡讲', sequence: correctionApproval.sequence },
    forcedPublishCode: 'movement-stale',
    decision: rejectOne,
    reviewerView: { effectiveStatus: staleView.effectiveStatus },
  };

  // ── 5. 无关句子的独立发布仍然可用 ───────────────────────────────────────────
  note('unrelated', '发布无关句子 interlude（15s 段），不经过调位组');
  const interludeDraft = await draft('interlude', {
    cue: 'interlude', base: 0, startMs: EXTRA.startMs, endMs: EXTRA.endMs,
    text: '插播提示：请保管好随身物品',
  });
  const interludeApproval = await review('interlude', interludeDraft);
  check('无关句子 interlude 独立审核发布成功（序列 4）', interludeApproval.sequence === 4, interludeApproval);

  // 播放器 B 同步到序列 4（不同游标位置：4），保存“调位前真实稿件”快照。
  const playerBPreSwap = await sync(ID.playerB, stateB, 'b-pre-swap');
  check('播放器 B 游标推进到 4，快照含更正 opening / closing / interlude 且时段未互换',
    playerBPreSwap.cursor.after === 4 &&
    playerBPreSwap.captions.map(c => [c.cue, c.startMs, c.endMs]).join('|') ===
      `opening,${EARLY.startMs},${EARLY.endMs}|closing,${LATE.startMs},${LATE.endMs}|interlude,${EXTRA.startMs},${EXTRA.endMs}`,
    playerBPreSwap.captions.map(c => [c.cue, c.startMs, c.endMs]));
  report.landmarks.beforeSecondMove = {
    playerB: { cursor: playerBPreSwap.cursor,
      captions: playerBPreSwap.captions.map(c => ({ cue: c.cue, revision: c.revision, startMs: c.startMs, endMs: c.endMs, text: c.text })) },
  };

  // ── 6. 第二次调位：用当时真实稿件（含更正）完成成组互换 ─────────────────────
  note('move-2', '提交第二次成组调位 swap-two：opening 绑定生效更正 rev3，closing 仍为 rev1');
  const swapTwoPlan = {
    movement: 'swap-two',
    items: [
      { cue: 'opening', revision: correctedDraft.revision, digest: correctedDraft.digest,
        startMs: LATE.startMs, endMs: LATE.endMs },
      { cue: 'closing', revision: closingDraft.revision, digest: closingDraft.digest,
        startMs: EARLY.startMs, endMs: EARLY.endMs },
    ],
  };
  const swapTwo = await submitMove('two', swapTwoPlan);
  const swapTwoView = await viewMove('swap-two');
  check('swap-two 绑定的是当时真实稿件：opening rev3 更正正文、closing rev1',
    swapTwoView.items.find(i => i.cue === 'opening').bound.revision === 3 &&
    swapTwoView.items.find(i => i.cue === 'opening').bound.text === '合成开场：欢迎各位亲临本次巡讲' &&
    swapTwoView.items.find(i => i.cue === 'closing').bound.revision === 1 &&
    swapTwoView.combination.valid === true, swapTwoView.items.map(i => ({ cue: i.cue, rev: i.bound.revision })));

  // 审核前先取播放器 B 旧游标（4）对应的原始增量响应，证明组变更在单序列内携带两句。
  const rawGroupDelta = await call(ID.playerB, 'playback', op('raw-group-b'), playerBPreSwap.cursor);
  check('生效前 B 的游标 4 尚无新变更（head=4）', rawGroupDelta.mode === 'apply' &&
    rawGroupDelta.cursor.after === 4 && rawGroupDelta.changes.length === 0, rawGroupDelta);

  note('move-2-approve', '审核人批准 swap-two：网关在一个写事务内整体重验并原子生效');
  const applied = await decideMove('two-approve', swapTwo, 'publish');
  check('swap-two 整体生效：只推进一个播放序列 5，组内两句同时得到新修订',
    applied.sequence === 5 && applied.items.length === 2, applied);
  const appliedOpening = applied.items.find(i => i.cue === 'opening');
  const appliedClosing = applied.items.find(i => i.cue === 'closing');
  check('opening 派生 rev4：保留更正正文、落到晚段；basedOn=rev3（更正未被丢弃）',
    appliedOpening.revision === 4 && appliedOpening.basedOn === 3 &&
    appliedOpening.startMs === LATE.startMs && appliedOpening.endMs === LATE.endMs, appliedOpening);
  check('closing 派生 rev2：原正文落到早段',
    appliedClosing.revision === 2 && appliedClosing.basedOn === 1 &&
    appliedClosing.startMs === EARLY.startMs && appliedClosing.endMs === EARLY.endMs, appliedClosing);

  // 从 B 的游标 4 直接取增量：必须是单条 group 变更、同一序列 5、同时包含两句。
  const groupDelta = await call(ID.playerB, 'playback', op('group-delta-b'), playerBPreSwap.cursor);
  check('B 的增量为单条原子 group（sequence=5，items 同时含 opening+closing），播放器无法拆成两个画面',
    groupDelta.mode === 'apply' && groupDelta.cursor.after === 5 &&
    groupDelta.changes.length === 1 && groupDelta.changes[0].movement === 'swap-two' &&
    groupDelta.changes[0].sequence === 5 &&
    groupDelta.changes[0].items.map(i => i.cue).join(',') === 'opening,closing',
    groupDelta.changes);

  // ── 7. 两台播放器分别完成同步并核对最终整体结果 ─────────────────────────────
  const playerAFinal = await sync(ID.playerA, stateA, 'a-after-swap');
  check('播放器 A 从游标 2 一次同步跨过更正/插播/调位，apply 成功且本地快照有序',
    playerAFinal.mode === 'apply' && playerAFinal.cursor.after === 5 &&
    playerAFinal.captions.map(c => [c.cue, c.startMs, c.endMs]).join('|') ===
      `closing,${EARLY.startMs},${EARLY.endMs}|opening,${LATE.startMs},${LATE.endMs}|interlude,${EXTRA.startMs},${EXTRA.endMs}`,
    playerAFinal.captions.map(c => [c.cue, c.startMs, c.endMs]));
  const framesAFinal = {
    at4000: frameAt(playerAFinal, 4000),
    at11000: frameAt(playerAFinal, 11000),
    at16000: frameAt(playerAFinal, 16000),
    at6000: frameAt(playerAFinal, 6000),
  };
  check('A 台最终帧：4s 已是 closing（早段），11s 是更正后的 opening（晚段），16s interlude，6s 整换场',
    framesAFinal.at4000.caption?.cue === 'closing' &&
    framesAFinal.at4000.caption?.text === closingOriginal.text &&
    framesAFinal.at11000.caption?.cue === 'opening' &&
    framesAFinal.at11000.caption?.text === '合成开场：欢迎各位亲临本次巡讲' &&
    framesAFinal.at16000.caption?.cue === 'interlude' &&
    framesAFinal.at6000.caption === null,
    Object.fromEntries(Object.entries(framesAFinal).map(([k, v]) => [k, v.caption ? { cue: v.caption.cue, text: v.caption.text } : null])));

  const playerBFinal = await sync(ID.playerB, stateB, 'b-after-swap');
  check('播放器 B 从游标 4 经单组增量原子切换到互换结果',
    playerBFinal.mode === 'apply' && playerBFinal.cursor.after === 5 &&
    playerBFinal.captions.map(c => [c.cue, c.revision, c.startMs, c.endMs]).join('|') ===
      `closing,2,${EARLY.startMs},${EARLY.endMs}|opening,4,${LATE.startMs},${LATE.endMs}|interlude,1,${EXTRA.startMs},${EXTRA.endMs}`,
    playerBFinal.captions.map(c => [c.cue, c.revision, c.startMs, c.endMs]));
  const framesBFinal = {
    at4000: frameAt(playerBFinal, 4000),
    at11000: frameAt(playerBFinal, 11000),
  };
  check('B 台最终帧与 A 台一致：两句已整体互换且更正保留',
    framesBFinal.at4000.caption?.cue === 'closing' &&
    framesBFinal.at11000.caption?.cue === 'opening' &&
    framesBFinal.at11000.caption?.text === '合成开场：欢迎各位亲临本次巡讲');

  // 落盘的本机播放快照是原子替换后的完整组合（状态文件为私有 0600）。
  const savedA = localDocument(stateA, { private: true });
  const savedB = localDocument(stateB, { private: true });
  check('两台播放器的状态文件均落盘为游标 5 的最终组合，且不含任何重叠',
    savedA.cursor.after === 5 && savedB.cursor.after === 5 &&
    savedA.captions.length === 3 && savedB.captions.length === 3);

  // 全新重连播放器走 replace 全量快照，拿到的也是整体合格的新组合。
  const reconnect = await call(ID.playerA, 'playback', op('reconnect-snapshot'), { after: null, token: null });
  check('重连播放器 replace 快照即最终互换组合（不会拿到半成品）',
    reconnect.mode === 'replace' && reconnect.reason === 'initial' && reconnect.cursor.after === 5 &&
    reconnect.captions.map(c => c.cue).join(',') === 'closing,opening,interlude',
    reconnect.captions.map(c => [c.cue, c.startMs, c.endMs]));

  // ── 8. 账本、审核记录与交付活动核对 ─────────────────────────────────────────
  const ledger = await verifyLedger(null);
  check('operator verify 全量账本哈希链与投影一致：sequence=5、movements=2、editions=7、reviews=7',
    ledger.sequence === 5 && ledger.movements === 2 && ledger.editions === 7 && ledger.reviews === 7,
    { sequence: ledger.sequence, movements: ledger.movements, editions: ledger.editions, reviews: ledger.reviews, head: ledger.head });
  const anchored = await verifyLedger(ledger.head);
  check('以独立账本末端摘要锚定复验通过', stable(anchored) === stable(ledger));

  const activity = await delivery(0, 16);
  check('delivery 活动序列 1..5 连续，第 5 位是 swap-two 的 movement 组事件',
    activity.head === 5 && activity.events.length === 5 &&
    activity.events.map(e => e.action).join(',') === 'published,published,published,published,movement' &&
    activity.events[4].movement === 'swap-two' &&
    activity.events[4].items.map(i => i.cue).join(',') === 'opening,closing',
    activity.events.map(e => ({ seq: e.sequence, action: e.action, movement: e.movement ?? null })));

  const audit1 = await auditPage(0, 64);
  const events = audit1.events;
  const submitted = events.filter(e => e.event === 'movement-submitted').map(e => e.reference);
  const rejected = events.filter(e => e.event === 'movement-rejected').map(e => e.reference);
  const approved = events.filter(e => e.event === 'movement-approved').map(e => ({ ref: e.reference, seq: e.details.sequence }));
  check('审计链包含两次调位提交、swap-one 驳回、swap-two 整体生效',
    submitted.includes('swap-one') && submitted.includes('swap-two') &&
    rejected.includes('swap-one') &&
    approved.some(e => e.ref === 'swap-two' && e.seq === 5),
    { submitted, rejected, approved });
  check('审计记录不含字幕正文（运动/决定记录只有摘要与修订）',
    !stable(audit1).includes('欢迎各位亲临') && !stable(audit1).includes('感谢各位耐心聆听'));

  report.landmarks.finalResult = {
    movement: 'swap-two', sequence: applied.sequence,
    appliedItems: applied.items,
    playerAFrames: Object.fromEntries(Object.entries(framesAFinal).map(([k, v]) =>
      [k, v.caption ? { cue: v.caption.cue, revision: v.caption.revision, text: v.caption.text } : null])),
    playerBFrames: Object.fromEntries(Object.entries(framesBFinal).map(([k, v]) =>
      [k, v.caption ? { cue: v.caption.cue, revision: v.caption.revision, text: v.caption.text } : null])),
    ledger: { sequence: ledger.sequence, movements: ledger.movements, editions: ledger.editions, reviews: ledger.reviews, head: ledger.head },
    delivery: activity.events.map(e => ({ sequence: e.sequence, action: e.action, movement: e.movement ?? null })),
    audit: { submitted, rejected, approved },
  };
  report.players = {
    a: { stateFile: stateA, original: originalFramesA, finalCursor: playerAFinal.cursor.after },
    b: { stateFile: stateB, interimFrames: interimFramesB, preSwapCursor: playerBPreSwap.cursor.after, finalCursor: playerBFinal.cursor.after },
  };

  report.finishedAt = new Date().toISOString();
  writeFileSync(join(outDir, 'demo-report.json'), stable(report) + '\n', { mode: 0o600 });
  process.stdout.write('\n================ 演练核对结论 ================\n');
  process.stdout.write(`检查项 ${checks.length} 全部通过；报告已写入 ${join(outDir, 'demo-report.json')}\n`);
  process.stdout.write('核对的三个里程碑：\n');
  process.stdout.write('  1) 原节目：A 台游标2 帧 3s=opening / 7s=空 / 11s=closing（原时段）。\n');
  process.stdout.write('  2) 不再适用的调位：swap-one 绑定 opening rev1+closing rev1；准备期间 opening 更正 rev3 生效，\n');
  process.stdout.write('     旧计划强制发布被 movement-stale 拒绝，审核驳回留痕；更正与 interlude 均未丢失。\n');
  process.stdout.write('  3) 整体生效：swap-two 以真实稿件（opening rev3）为依赖，单序列 5 原子派生 opening rev4(晚段,更正文)\n');
  process.stdout.write('     与 closing rev2(早段)；A(游标2) 与 B(游标4) 两台播放器均经单组变更一次切到互换组合，\n');
  process.stdout.write('     帧核对 4s=closing、11s=更正后 opening、16s=interlude；账本 verify 全部一致。\n');
} catch (error) {
  report.finishedAt = new Date().toISOString();
  report.failed = { code: error.code ?? 'failure', message: error.message, stack: error.stack };
  try { writeFileSync(join(outDir, 'demo-report.json'), stable(report) + '\n', { mode: 0o600 }); } catch { /* report best effort */ }
  process.stderr.write('\n演练失败：' + stable({ code: error.code ?? 'failure', message: error.message }) + '\n');
  if (error.stack) process.stderr.write(error.stack + '\n');
  process.exitCode = 1;
} finally {
  await server.close();
  api.close();
}
