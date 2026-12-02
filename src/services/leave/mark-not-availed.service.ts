import type { ActingRef } from "@/constants/audit/actor";
import { AUDIT_ACTION } from "@/constants/audit/audit-action";
import { AUDIT_ENTITY_TYPE } from "@/constants/audit/audit-entity-type";
import { leaveRepository } from "@/db/repositories/leave/leave.repository";
import { transaction } from "@/lib/db/transaction";
import { canTransition, getNextState, LEAVE_ACTION } from "@/lib/workflows/leave-state-machine";
import { auditService } from "@/services/audit/audit.service";

export type MarkNotAvailedBatchResult = {
  total: number;
  marked: number;
  skipped: number;
  errors: string[];
};

const BATCH_SIZE = 100;

/**
 * Transitions APPROVED leaves whose window has started (startAt <= now <= endAt)
 * to NOT_AVAILED when the student has not checked out yet. Once endAt passes,
 * expireOverdueLeaves transitions NOT_AVAILED -> EXPIRED.
 */
export async function markNotAvailedLeaves(
  currentUser: ActingRef
): Promise<MarkNotAvailedBatchResult> {
  const now = new Date();
  const result: MarkNotAvailedBatchResult = {
    total: 0,
    marked: 0,
    skipped: 0,
    errors: [],
  };

  while (true) {
    const candidates = await leaveRepository.findNotAvailedCandidates(now, undefined, BATCH_SIZE);
    if (candidates.length === 0) break;

    result.total += candidates.length;

    for (const leave of candidates) {
      try {
        if (!canTransition(leave.status, LEAVE_ACTION.MARK_NOT_AVAILED)) {
          result.skipped++;
          continue;
        }

        await transaction(async (tx) => {
          const leaveInTx = await leaveRepository.findByIdForUpdate(leave.id, tx);
          if (!leaveInTx || !canTransition(leaveInTx.status, LEAVE_ACTION.MARK_NOT_AVAILED)) {
            result.skipped++;
            return;
          }

          const nextState = getNextState(leaveInTx.status, LEAVE_ACTION.MARK_NOT_AVAILED);
          await leaveRepository.updateById(leave.id, { status: nextState }, tx);

          await auditService.record(
            AUDIT_ACTION.UPDATE,
            AUDIT_ENTITY_TYPE.LEAVE_REQUEST,
            leave.id,
            currentUser,
            {
              oldStatus: leaveInTx.status,
              newStatus: nextState,
              reason: "Student staying in hostel after leave start time",
            },
            tx
          );

          result.marked++;
        });
      } catch (error) {
        result.errors.push(
          `Failed to mark not-availed ${leave.id}: ${error instanceof Error ? error.message : "Unknown error"}`
        );
      }
    }

    if (candidates.length < BATCH_SIZE) break;
  }

  return result;
}
