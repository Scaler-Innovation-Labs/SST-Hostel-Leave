import { AUDIT_ACTION } from "@/constants/audit/audit-action";
import { AUDIT_ENTITY_TYPE } from "@/constants/audit/audit-entity-type";
import { LEAVE_APPROVAL_DECISION } from "@/constants/leave/leave-approval-decision";
import { LEAVE_REQUEST_STATUS } from "@/constants/leave/leave-status";
import { AGGREGATE_TYPE } from "@/constants/outbox/aggregate-types";
import { OUTBOX_EVENT_TYPE } from "@/constants/outbox/event-types";
import { WORKFLOW_STEP_KEY } from "@/constants/workflow/workflow-step-key";
import { leaveApprovals } from "@/db";
import { leaveRepository } from "@/db/repositories/leave/leave.repository";
import { leaveApprovalRepository } from "@/db/repositories/leave/leave-approval.repository";
import { leaveExtensionRepository } from "@/db/repositories/leave/leave-extension.repository";
import type { ApproveLeaveDto } from "@/dto/leave/approve-leave.dto";
import { requireRejectionAuthorization } from "@/lib/auth/authorization";
import { ROLES } from "@/lib/auth/roles";
import type { CurrentUser } from "@/lib/auth/types";
import { db } from "@/lib/db";
import { ConflictError, NotFoundError } from "@/lib/errors";
import { auditService } from "@/services/audit/audit.service";
import {
  selectCurrentPendingApproval,
  updateApprovalAndAudit,
} from "@/services/leave/shared-approval.service";
import { outboxService } from "@/services/outbox/outbox.service";
import { assertCanAccessLeave } from "@/services/shared/authorization.service";

export type RejectExtensionResult = {
  extensionId: string;
  leaveRequestId: string;
  decision: string;
  stepKey: null;
  stepOrder: null;
  newStatus: string;
};

export async function rejectExtension(
  extensionId: string,
  dto: ApproveLeaveDto,
  currentUser: CurrentUser
): Promise<RejectExtensionResult> {
  const extension = await leaveExtensionRepository.findById(extensionId);

  if (!extension) throw new NotFoundError("LeaveExtension");

  if (extension.status !== LEAVE_REQUEST_STATUS.PENDING) {
    throw new ConflictError("Extension is not in a state that can be rejected");
  }

  return await db.transaction(async (tx) => {
    const extensionInTx =
      await leaveExtensionRepository.findByIdForUpdate(extensionId, tx);

    if (!extensionInTx) throw new NotFoundError("LeaveExtension");

    const leave = await leaveRepository.findByIdForUpdate(
      extensionInTx.leaveRequestId,
      tx,
    );
    if (!leave) throw new NotFoundError("LeaveRequest");
    await assertCanAccessLeave(currentUser, leave);

    if (extensionInTx.status !== LEAVE_REQUEST_STATUS.PENDING) {
      throw new ConflictError("Extension is not in a state that can be rejected");
    }

    if (
      leave.status !== LEAVE_REQUEST_STATUS.APPROVED &&
      leave.status !== LEAVE_REQUEST_STATUS.NOT_AVAILED &&
      leave.status !== LEAVE_REQUEST_STATUS.OVERDUE &&
      leave.status !== LEAVE_REQUEST_STATUS.COMPLETED
    ) {
      throw new ConflictError(
        `Cannot reject an extension for a leave in ${leave.status} status`,
      );
    }

    const pending =
      await leaveApprovalRepository.findByEntityAndDecision(
        extensionId,
        leaveApprovals.leaveExtensionId,
        LEAVE_APPROVAL_DECISION.PENDING,
        tx
      );

    if (pending.length === 0) {
      throw new ConflictError("No pending approval");
    }

    const current = selectCurrentPendingApproval(
      pending,
      extensionInTx.currentStepKey,
      extensionInTx.currentStepOrder,
    );

    const isAdmin =
      currentUser.roles.includes(ROLES.SUPER_ADMIN) ||
      currentUser.roles.includes(ROLES.ADMIN);

    let stepToReject = current;
    if (isAdmin && current.stepKey === WORKFLOW_STEP_KEY.PARENT_APPROVAL) {
      const adminStep = pending.find(
        (s) => s.stepKey !== WORKFLOW_STEP_KEY.PARENT_APPROVAL,
      );
      if (adminStep) {
        stepToReject = adminStep;
      }
    }

    requireRejectionAuthorization(stepToReject, currentUser);

    await updateApprovalAndAudit(
      stepToReject,
      LEAVE_APPROVAL_DECISION.REJECTED,
      currentUser.id,
      dto.comments,
      AUDIT_ACTION.REJECT,
      AUDIT_ENTITY_TYPE.LEAVE_EXTENSION,
      {
        leaveExtensionId: extensionId,
        comments: dto.comments,
      },
      tx,
      dto.rejectionCategory
    );

    const otherPending = pending.filter((s) => s.id !== stepToReject.id);
    for (const other of otherPending) {
      await leaveApprovalRepository.updateDecisionById(
        other.id,
        LEAVE_APPROVAL_DECISION.CANCELLED,
        currentUser.id,
        undefined,
        new Date(),
        tx
      );
    }

    await leaveExtensionRepository.updateById(
      extensionId,
      {
        status: LEAVE_REQUEST_STATUS.REJECTED,
        rejectedAt: new Date(),
        currentStepKey: null,
        currentStepOrder: null,
      },
      tx
    );

    await auditService.record(
      AUDIT_ACTION.UPDATE,
      AUDIT_ENTITY_TYPE.LEAVE_EXTENSION,
      extensionId,
      currentUser.id,
      {
        oldStatus: LEAVE_REQUEST_STATUS.PENDING,
        newStatus: LEAVE_REQUEST_STATUS.REJECTED,
        rejectedAt: new Date().toISOString(),
      },
      tx
    );

    await outboxService.publish({
      eventType: OUTBOX_EVENT_TYPE.LEAVE_EXTENSION_REJECTED,
      aggregateType: AGGREGATE_TYPE.LEAVE_EXTENSION,
      aggregateId: extensionId,
      payload: {
        leaveId: extensionInTx.leaveRequestId,
        extensionId,
        decision: LEAVE_APPROVAL_DECISION.REJECTED,
        comments: dto.comments ?? "",
        reason: dto.comments ?? "",
        rejectionCategory: dto.rejectionCategory,
      },
    }, tx);

    return {
      extensionId,
      leaveRequestId: extensionInTx.leaveRequestId,
      decision: LEAVE_APPROVAL_DECISION.REJECTED,
      stepKey: null,
      stepOrder: null,
      newStatus: LEAVE_REQUEST_STATUS.REJECTED,
    };
  });
}
