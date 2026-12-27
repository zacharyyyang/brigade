// A delivered needs_parent report is still open until the parent actually answers it.
// Key the check to that delivery, not a phrase in the parent's final message.
import type { Prisma } from './db.js'

type Client = Pick<Prisma.TransactionClient, '$queryRaw' | 'wakeup'>
export const DECISION_PREFIX = 'parent-decision:'
type Delivery = { reportId: string; childId: string; teammateId: string; zeroTools: boolean }
const decisionId = (d: Delivery) => DECISION_PREFIX + (d.zeroTools ? 'receipt:' : '') + d.reportId

async function stillWaiting(db: Client, parent: string, end: number, self: string | null) {
  // This exact report must be the only input to the completed turn. Only inspect
  // indexed event headers; never replay the report body as an instruction.
  const rows = await db.$queryRaw<Delivery[]>`
    WITH input AS (
      SELECT seq, data FROM "SessionEvent"
      WHERE "sessionId" = ${parent} AND seq < ${end} AND type = 'message.user'
      ORDER BY seq DESC LIMIT 1
    )
    SELECT original.id AS "reportId", c.id AS "childId", w."teammateId",
      (done.data->>'toolCalls' = '0' AND NOT EXISTS (
        SELECT FROM "SessionEvent" a WHERE a."sessionId" = p.id AND a.seq > i.seq
        AND a.seq < ${end} AND a.type IN ('tool.started','tool.finished'))) AS "zeroTools"
    FROM input i
    JOIN "Wakeup" w ON w.id = substr(i.data->>'messageId', 8)
      AND 'wakeup-' || w.id = i.data->>'messageId'
      AND w."sessionId" = ${parent} AND w.kind = 'report' AND w.status = 'fired'
    JOIN "Wakeup" original ON original.id = CASE
      WHEN starts_with(w.id, ${DECISION_PREFIX})
        THEN substr(w.id, length(${DECISION_PREFIX}::text) + 1) ELSE w.id END
      AND original."sessionId" = w."sessionId" AND original."teammateId" = w."teammateId"
      AND original.kind = 'report' AND original.status = 'fired'
    JOIN "Session" p ON p.id = w."sessionId"
    JOIN "Session" c ON c."parentId" = p.id AND c."workspaceId" = p."workspaceId"
      AND c.origin = 'child' AND c."reportDeliveredAt" IS NOT NULL
      AND original."sourceId" = concat('report:', c.id, ':',
        (extract(epoch FROM c."reportDeliveredAt") * 1000)::bigint)
    JOIN "SessionEvent" done ON done."sessionId" = p.id AND done.seq = ${end}
    JOIN "ThreadTeammate" seat ON seat."sessionId" = p.id AND seat."teammateId" = w."teammateId"
    JOIN "Teammate" recipient ON recipient.id = seat."teammateId"
    JOIN "Teammate" author ON author.id = c."teammateId"
    WHERE c.report->>'status' = 'needs_parent'
      AND (w.id = original.id OR (w.id = ${DECISION_PREFIX}::text || original.id
        AND starts_with(w."sourceId", w.id || ':') AND done.data->>'toolCalls' = '0'
        AND NOT EXISTS (SELECT FROM "SessionEvent" a WHERE a."sessionId" = p.id
          AND a.seq > i.seq AND a.seq < ${end} AND a.type IN ('tool.started','tool.finished'))))
      AND NOT EXISTS (
        SELECT FROM "SessionEvent" prev WHERE prev."sessionId" = p.id
          AND prev.seq < i.seq AND prev.type IN ('message.user','turn.started','message.queued')
          AND prev.seq > coalesce((SELECT max(e.seq) FROM "SessionEvent" e
            WHERE e."sessionId" = p.id AND e.seq < i.seq AND e.type IN ('turn.completed','error')), 0)
          AND (prev.type <> 'message.queued' OR prev.data->>'messageId' IS DISTINCT FROM i.data->>'messageId'))
      AND p.origin = 'member' AND p."parentId" IS NULL AND p."playbookRunId" IS NULL
      AND p."chiefDecisionId" IS NULL AND p."chiefPassId" IS NULL AND p."lastSeq" >= ${end}
      AND p.status = 'idle' AND c.status = 'idle' AND NOT p.side AND NOT c.side
      AND p."archivedAt" IS NULL AND c."archivedAt" IS NULL
      AND p."doneAt" IS NULL AND c."doneAt" IS NULL
      AND p."controlledByMemberId" IS NULL AND c."controlledByMemberId" IS NULL
      AND p.move IS NULL AND c.move IS NULL
      AND recipient."archivedAt" IS NULL AND author."archivedAt" IS NULL
      AND p."choicesSeq" IS NULL AND c."choicesSeq" IS NULL
      AND NOT EXISTS (SELECT FROM "SessionEvent" later WHERE later."sessionId" = c.id
        AND later.seq > c."lastSeq" AND later.type NOT IN ('usage.updated','message.suggested'))
      AND i.data->>'memberId' IS NULL AND i.data->>'side' IS NULL
      AND i.data->>'steered' IS DISTINCT FROM 'true' AND i.data->>'waiting' IS DISTINCT FROM 'true'
      AND done.type = 'turn.completed' AND done.data->>'finishReason' = 'stop'
      AND done.data->>'waiting' IS DISTINCT FROM 'true'
      AND coalesce(done.data->>'toolErrors', '0') = '0'
      AND coalesce(done.data->>'teammateId', w."teammateId") = w."teammateId"
      AND (SELECT count(*) FROM "SessionEvent" e WHERE e."sessionId" = p.id
        AND e.seq > i.seq AND e.seq < ${end} AND e.type = 'turn.started'
        AND coalesce(e.data->>'teammateId',p."teammateId") = w."teammateId") = 1
      AND NOT EXISTS (
        SELECT FROM "SessionEvent" e WHERE e."sessionId" = p.id AND e.seq > i.seq
          AND e.seq <> ${end} AND (e.type NOT IN
            ('turn.started','message.delta','message.done','tool.started','tool.finished','raw','usage.updated','message.suggested')
            OR (e.seq > ${end} AND e.type NOT IN ('usage.updated','message.suggested'))
            OR (e.type = 'turn.started' AND coalesce(e.data->>'teammateId',p."teammateId") <> w."teammateId")
            OR (e.type IN ('tool.started','tool.finished') AND
              (coalesce(e.data->>'toolName','') NOT IN ('read','read_child','list_children','grep','glob','read_file')
               OR e.data->>'isError' = 'true'))))
      AND NOT EXISTS (SELECT FROM "Ticket" WHERE "sessionId" IN (p.id,c.id) AND status = 'open')
      AND NOT EXISTS (SELECT FROM "Goal" WHERE "sessionId" IN (p.id,c.id)
        AND status IN ('proposed','active','paused'))
      AND NOT EXISTS (SELECT FROM "Wakeup" WHERE "sessionId" IN (p.id,c.id)
        AND status = 'pending' AND id IS DISTINCT FROM ${self}::text)
      AND NOT EXISTS (SELECT FROM "RunnerCommand" WHERE "sessionId" IN (p.id,c.id)
        AND status = 'pending' AND id IS DISTINCT FROM ('wakeup:' || ${self}::text)
        AND type IN ('thread.prompt','thread.takeover','thread.handback','thread.interrupt'))
  `
  return rows[0]
}

export async function scheduleParentDecision(
  tx: Prisma.TransactionClient,
  sessionId: string,
  seq: number,
) {
  const delivery = await stillWaiting(tx, sessionId, seq, null)
  if (!delivery) return null
  const { childId, teammateId } = delivery
  // One review and one distinct no-tool receipt check per original report.
  // A receipt check never matches the input join, even on an empty response.
  const id = decisionId(delivery)
  const thread = await tx.session.findUniqueOrThrow({
    where: { id: sessionId },
    select: { organizationId: true, workspaceId: true },
  })
  const { count } = await tx.wakeup.createMany({
    skipDuplicates: true,
    data: {
      ...thread,
      id,
      sessionId,
      teammateId,
      kind: 'report',
      wakeAt: new Date(),
      sourceId: id + ':' + seq,
      note: delivery.zeroTools
        ? [
            'Brigade 执行核验：上一回合工具调用为 0，原子线程仍为 needs_parent，没有收到任何裁定。请直接使用工具，勿先发进度说明。',
            '原子线程 threadId = ' +
              childId +
              '。在原授权内，用 message_thread 向这个线程传达具体裁定和必要修改。需要核实才先 read_child。工具未加载时用 ToolSearch 查找 message_thread。不要新开线程。',
            '缺少的是给执行者的具体内容，包括要改什么、如何验证以及哪些边界不动。设计未通过就只要求修改设计，禁止自行放行代码。返修照常提供 rework。',
            '此核验不授予新权限。若有停工、拒绝、预算、审批、在途工作或真实阻碍，禁止重派，明确报告依据、影响和下一步。只有实际工具回执能证明已发出。最终只汇报回执或具体阻碍，不得把将要发送写成已处理。',
          ].join('\n')
        : [
            'Brigade checked the previous turn. An open needs_parent report still needs your decision.',
            'Use read_child on threadId ' +
              childId +
              ' and compare the report with the original assignment and current instructions.',
            'If still open and authorized, answer that same child now with message_thread and that threadId. Give the concrete decision, required corrections, evidence and verification. Include rework for a new attempt.',
            'Do not merely announce a decision. Check the tool receipt and state what you actually sent or why you stopped.',
            'This check grants no permission. Respect holds, refusals, approvals, safety and budgets. Never duplicate work, bypass a refusal or restart stopped work. If a real member decision is missing, ask only for that decision.',
          ].join(' '),
    },
  })
  return count ? id : null
}

// A queued check is withdrawn on later input or changes in either thread.
// Validate both at fire time and under the command outbox's per-thread lock.
export async function decisionMayGo(db: Client, sessionId: string, id: string, queued = false) {
  const w = await db.wakeup.findFirst({
    where: {
      id,
      sessionId,
      kind: 'report',
      status: queued ? { in: ['pending', 'fired'] } : 'pending',
    },
    select: { sourceId: true, teammateId: true },
  })
  if (!w) return false
  const seq = Number(w.sourceId?.slice(id.length + 1))
  if (!Number.isSafeInteger(seq) || seq < 1 || w.sourceId !== id + ':' + seq)
    throw new Error('Invalid parent decision wake-up source')
  const open = await stillWaiting(db, sessionId, seq, id)
  if (open && id === decisionId(open) && open.teammateId === w.teammateId) return true
  await db.wakeup.updateMany({
    where: { id, sessionId, status: 'pending' },
    data: { status: 'cancelled' },
  })
  return false
}
