import { ACTOR_TYPE, AUDIT_TRIGGER, systemActor } from "@/constants/audit/actor";
import { AUDIT_ACTION } from "@/constants/audit/audit-action";
import { AUDIT_ENTITY_TYPE } from "@/constants/audit/audit-entity-type";
import { LEAVE_APPROVAL_SOURCE } from "@/constants/leave/approval-source";
import type { LeaveApprovalDecision } from "@/constants/leave/leave-approval-decision";
import { LEAVE_APPROVAL_DECISION } from "@/constants/leave/leave-approval-decision";
import { LEAVE_REQUEST_STATUS } from "@/constants/leave/leave-status";
import { AGGREGATE_TYPE } from "@/constants/outbox/aggregate-types";
import { OUTBOX_EVENT_TYPE } from "@/constants/outbox/event-types";
import { GENERIC_PARENT_TOKEN_ERROR_MESSAGE } from "@/constants/parent/parent-approval";
import { leaveApprovals } from "@/db";
import { leaveRepository } from "@/db/repositories/leave/leave.repository";
import { leaveApprovalRepository } from "@/db/repositories/leave/leave-approval.repository";
import { leaveExtensionRepository } from "@/db/repositories/leave/leave-extension.repository";
import { leaveParentApprovalRepository } from "@/db/repositories/leave/leave-parent-approval.repository";
import type { ParentDecisionDto } from "@/dto/parent/parent-decision.dto";
import { sha256 } from "@/lib/crypto";
import { type DbClient, transaction } from "@/lib/db/transaction";
import {
  ConflictError,
  NotFoundError,
  ValidationError,
} from "@/lib/errors";
import { logger } from "@/lib/logger";
import { auditService } from "@/services/audit/audit.service";
import { expireSingleExtension } from "@/services/leave/expire-extension.service";
import { expireSingleLeave } from "@/services/leave/expire-leave.service";
import { assertNoConflictingOverlap } from "@/services/leave/overlap-guard.service";
import {
  extendQrPassWindow,
  issueQrPassForApprovedLeave,
} from "@/services/leave/qr-pass-lifecycle.service";
import { assertApprovalIsAtCurrentStep } from "@/services/leave/shared-approval.service";
import { outboxService } from "@/services/outbox/outbox.service";
import { activateWorkflowStep } from "@/services/workflow/workflow-activation.service";

export type ParentDecisionResult = {
  approvalId: string;
  decision: string;
};

// Single-token entry point. The historical 3-arg overload that took a
// caller-supplied approvalId (and skipped token verification entirely) was
// removed — it was a latent authorization bypass reachable only from the
// dead inbound-SMS service. Every decision must authenticate via the raw
// token hash.
export async function parentApproveDecision(
  rawToken: string,
  dto: ParentDecisionDto
): Promise<ParentDecisionResult> {
  if (!rawToken || typeof rawToken !== "string" || !rawToken.trim()) {
    logger.warn("Parent approval decision failed: malformed token", {});
    throw new ValidationError(GENERIC_PARENT_TOKEN_ERROR_MESSAGE);
  }

  const tokenHash = await sha256(rawToken.trim());

  const initialCheck =
    await leaveParentApprovalRepository.findByParentApprovalToken(tokenHash);

  if (
    initialCheck?.parentDetails?.tokenExpiresAt &&
    new Date(initialCheck.parentDetails.tokenExpiresAt) < new Date()
  ) {
    if (
      initialCheck.decision === LEAVE_APPROVAL_DECISION.PENDING &&
      !initialCheck.actedAt
    ) {
      if (initialCheck.leaveRequestId) {
        try {
          await expireSingleLeave(
            initialCheck.leaveRequestId,
            systemActor("parent-link-expired")
          );
        } catch (error) {
          logger.warn("Failed to expire leave on expired parent decision attempt", {
            leaveRequestId: initialCheck.leaveRequestId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      } else if (initialCheck.leaveExtensionId) {
        try {
          await expireSingleExtension(
            initialCheck.leaveExtensionId,
            systemActor("parent-link-expired")
          );
        } catch (error) {
          logger.warn(
            "Failed to expire extension on expired parent decision attempt",
            {
              leaveExtensionId: initialCheck.leaveExtensionId,
              error: error instanceof Error ? error.message : String(error),
            }
          );
        }
      }
    }
    logger.warn("Parent approval decision failed: link expired", {
      approvalId: initialCheck.id,
    });
    throw new ValidationError(GENERIC_PARENT_TOKEN_ERROR_MESSAGE);
  }

  return await transaction(async (tx) => {
    const approvalBase =
      await leaveParentApprovalRepository.findByParentApprovalToken(tokenHash, tx);

    // Oracle hardening: invalid / expired / already-responded links all
    // surface the SAME generic message. The real state is logged server-side
    // (approval id only — never the raw token) for support triage.
    // ValidationError carries the message verbatim, keeping all failure states
    // byte-identical to the caller and preventing token-enumeration probing.
    if (!approvalBase) {
      logger.warn("Parent approval decision failed: unknown token hash", {});
      throw new ValidationError(GENERIC_PARENT_TOKEN_ERROR_MESSAGE);
    }

    if (
      approvalBase.parentDetails?.tokenExpiresAt &&
      new Date(approvalBase.parentDetails.tokenExpiresAt) < new Date()
    ) {
      logger.warn("Parent approval decision failed: link expired", {
        approvalId: approvalBase.id,
      });
      throw new ValidationError(GENERIC_PARENT_TOKEN_ERROR_MESSAGE);
    }

    if (approvalBase.decision !== LEAVE_APPROVAL_DECISION.PENDING) {
      logger.warn("Parent approval decision failed: already processed", {
        approvalId: approvalBase.id,
      });
      throw new ValidationError(GENERIC_PARENT_TOKEN_ERROR_MESSAGE);
    }

    const isExtension = !!approvalBase.leaveExtensionId;

    const approvalSource = dto.source ?? LEAVE_APPROVAL_SOURCE.PORTAL;
    const updatedApproval =
      await leaveParentApprovalRepository.updateParentDecision(
        approvalBase.id,
        dto.decision as LeaveApprovalDecision,
        dto.comments,
        tx,
        approvalSource
      );

    if (!updatedApproval) {
      logger.warn("Parent approval decision failed: already processed concurrently", {
        approvalId: approvalBase.id,
      });
      throw new ValidationError(GENERIC_PARENT_TOKEN_ERROR_MESSAGE);
    }

    await auditService.record(
      dto.decision === LEAVE_APPROVAL_DECISION.APPROVED
        ? AUDIT_ACTION.APPROVE
        : AUDIT_ACTION.REJECT,
      AUDIT_ENTITY_TYPE.LEAVE_APPROVAL,
      approvalBase.id,
      null,
      {
        // Off-platform actor: a parent deciding through the approval link.
        // There is no user id to store, so the descriptor says who it was.
        actorType: ACTOR_TYPE.PARENT,
        trigger: approvalSource === LEAVE_APPROVAL_SOURCE.SMS ? AUDIT_TRIGGER.SMS : AUDIT_TRIGGER.PORTAL,
        leaveRequestId: approvalBase.leaveRequestId,
        leaveExtensionId: approvalBase.leaveExtensionId,
        comments: dto.comments,
        approvalSource,
      },
      tx
    );

    const approval = approvalBase as ApprovalForDecision;

    if (isExtension) {
      return await handleExtensionDecision(approval, dto, tx);
    }

    return await handleLeaveDecision(approval, dto, tx);
  });
}

type ApprovalForDecision = NonNullable<Awaited<ReturnType<typeof leaveParentApprovalRepository.findByParentApprovalToken>>>;

async function handleLeaveDecision(
  approval: ApprovalForDecision,
  dto: ParentDecisionDto,
  tx: DbClient
): Promise<ParentDecisionResult> {
  // Serialize with staff approve/override on the leave row: without the
  // lock, a concurrent staff decision could interleave — both txs see a
  // PENDING approval, both advance state, last-writer-wins silently.
  const lockedLeave = await leaveRepository.findByIdForUpdate(
    approval.leaveRequestId!,
    tx
  );

  if (!lockedLeave) {
    throw new NotFoundError("LeaveRequest");
  }

  if (lockedLeave.status !== LEAVE_REQUEST_STATUS.PENDING) {
    throw new ConflictError(
      `Leave request is no longer pending (status: ${lockedLeave.status})`
    );
  }

  assertApprovalIsAtCurrentStep(
    approval,
    lockedLeave.currentStepKey,
    lockedLeave.currentStepOrder,
  );

  if (dto.decision === LEAVE_APPROVAL_DECISION.REJECTED) {
    await leaveRepository.updateById(
      approval.leaveRequestId!,
      {
        status: LEAVE_REQUEST_STATUS.REJECTED,
        rejectedAt: new Date(),
        currentStepKey: null,
        currentStepOrder: null,
      },
      tx
    );

    const remainingPending =
      await leaveApprovalRepository.findByEntityAndDecision(
        approval.leaveRequestId!,
        leaveApprovals.leaveRequestId,
        LEAVE_APPROVAL_DECISION.PENDING,
        tx
      );
    for (const rem of remainingPending) {
      await leaveApprovalRepository.updateDecisionById(
        rem.id,
        LEAVE_APPROVAL_DECISION.CANCELLED,
        null,
        undefined,
        new Date(),
        tx
      );
    }

      await outboxService.publish({
        eventType: OUTBOX_EVENT_TYPE.LEAVE_REJECTED,
        aggregateType: AGGREGATE_TYPE.LEAVE_REQUEST,
        aggregateId: approval.leaveRequestId!,
        payload: {
          leaveRequestId: approval.leaveRequestId,
          rejectedBy: "PARENT",
          comments: dto.comments ?? "",
        },
      }, tx);
  } else {
    const next =
      await leaveApprovalRepository.findNextByEntityAndDecision(
        approval.leaveRequestId!,
        leaveApprovals.leaveRequestId,
        approval.stepOrder,
        LEAVE_APPROVAL_DECISION.PENDING,
        tx
      );

    if (next) {
      await leaveRepository.updateCurrentStep(
        approval.leaveRequestId!,
        next.stepKey,
        next.stepOrder,
        tx
      );

      const leaveInTx = await leaveRepository.findById(
        approval.leaveRequestId!,
        tx
      );

      if (leaveInTx) {
        await activateWorkflowStep({
          leave: leaveInTx,
          step: next,
          dbClient: tx,
        });
      }
    } else {
      await assertNoConflictingOverlap({
        studentId: lockedLeave.studentId,
        startAt: new Date(lockedLeave.startAt),
        endAt: new Date(lockedLeave.endAt),
        leaveTypeId: lockedLeave.leaveTypeId,
        excludeLeaveRequestId: lockedLeave.id,
        dbClient: tx,
      });

      await leaveRepository.updateById(
        approval.leaveRequestId!,
        {
          status: LEAVE_REQUEST_STATUS.APPROVED,
          approvedAt: new Date(),
          currentStepKey: null,
          currentStepOrder: null,
        },
        tx
      );

      await auditService.record(
        AUDIT_ACTION.UPDATE,
        AUDIT_ENTITY_TYPE.LEAVE_REQUEST,
        approval.leaveRequestId!,
        null,
        {
          actorType: ACTOR_TYPE.PARENT,
          trigger: AUDIT_TRIGGER.SMS,
          oldStatus: LEAVE_REQUEST_STATUS.PENDING,
          newStatus: LEAVE_REQUEST_STATUS.APPROVED,
        },
        tx
      );

      // A parent decision can be the terminal approval step. It must issue
      // the same usable gate pass as a staff terminal approval.
      await issueQrPassForApprovedLeave(lockedLeave, tx);

      const approvedLeave = await leaveRepository.findById(
        approval.leaveRequestId!,
        tx
      );

      await outboxService.publish({
        eventType: OUTBOX_EVENT_TYPE.LEAVE_APPROVED,
        aggregateType: AGGREGATE_TYPE.LEAVE_REQUEST,
        aggregateId: approval.leaveRequestId!,
        payload: {
          leaveRequestId: approval.leaveRequestId,
          studentId: approvedLeave?.studentId,
          comments: dto.comments ?? "",
        },
      }, tx);

      // Contract T2: approval never mutates the student's physical location.
      // The leave is an authorization; movement changes only happen at scan /
      // manual-return time.
    }
  }

  return {
    approvalId: approval.id,
    decision: dto.decision,
  };
}

async function handleExtensionDecision(
  approval: NonNullable<Awaited<ReturnType<typeof leaveParentApprovalRepository.findByParentApprovalToken>>>,
  dto: ParentDecisionDto,
  tx: DbClient
): Promise<ParentDecisionResult> {
  const extensionId = approval.leaveExtensionId!;

  // Same serialization as the leave path: lock the extension row and
  // require it still be actionable before writing a decision outcome.
  const lockedExtension = await leaveExtensionRepository.findByIdForUpdate(
    extensionId,
    tx
  );

  if (!lockedExtension) {
    throw new NotFoundError("LeaveExtension");
  }

  // The extension row is the source of truth for the parent leave, not the
  // token join, which may omit the relation for older approvals.
  const leaveRequestId = lockedExtension.leaveRequestId;

  if (lockedExtension.status !== LEAVE_REQUEST_STATUS.PENDING) {
    throw new ConflictError(
      `Leave extension is no longer pending (status: ${lockedExtension.status})`
    );
  }

  // The extension may only be decided while its parent leave is still live.
  // Otherwise an old parent link can re-approve a cancelled/completed leave.
  const parentLeave = await leaveRepository.findByIdForUpdate(
    leaveRequestId,
    tx,
  );

  if (!parentLeave) {
    throw new NotFoundError("LeaveRequest");
  }

  if (
    parentLeave.status !== LEAVE_REQUEST_STATUS.APPROVED &&
    parentLeave.status !== LEAVE_REQUEST_STATUS.NOT_AVAILED &&
    parentLeave.status !== LEAVE_REQUEST_STATUS.OVERDUE
  ) {
    throw new ConflictError(
      `Cannot decide an extension for a leave in ${parentLeave.status} status`,
    );
  }

  assertApprovalIsAtCurrentStep(
    approval,
    lockedExtension.currentStepKey,
    lockedExtension.currentStepOrder,
  );

  if (dto.decision === LEAVE_APPROVAL_DECISION.REJECTED) {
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

    const remainingPending =
      await leaveApprovalRepository.findByEntityAndDecision(
        extensionId,
        leaveApprovals.leaveExtensionId,
        LEAVE_APPROVAL_DECISION.PENDING,
        tx
      );
    for (const rem of remainingPending) {
      await leaveApprovalRepository.updateDecisionById(
        rem.id,
        LEAVE_APPROVAL_DECISION.CANCELLED,
        null,
        undefined,
        new Date(),
        tx
      );
    }

    await outboxService.publish({
      eventType: OUTBOX_EVENT_TYPE.LEAVE_EXTENSION_REJECTED,
      aggregateType: AGGREGATE_TYPE.LEAVE_EXTENSION,
      aggregateId: extensionId,
      payload: {
        leaveId: leaveRequestId,
        extensionId,
        decision: LEAVE_APPROVAL_DECISION.REJECTED,
        rejectedBy: "PARENT",
        comments: dto.comments ?? "",
        reason: dto.comments ?? "",
      },
    }, tx);
  } else {
    const next =
      await leaveApprovalRepository.findNextByEntityAndDecision(
        extensionId,
        leaveApprovals.leaveExtensionId,
        approval.stepOrder,
        LEAVE_APPROVAL_DECISION.PENDING,
        tx
      );

    if (next) {
      await leaveExtensionRepository.updateCurrentStep(
        extensionId,
        next.stepKey,
        next.stepOrder,
        tx
      );

      // A later workflow step is now current (e.g. admin review after parent
      // approval). Publish the step-current event so the approval queue Slack
      // alerts fire — without it no notification reaches the next approver.
      await outboxService.publish({
        eventType: OUTBOX_EVENT_TYPE.LEAVE_APPROVAL_REQUIRED,
        aggregateType: AGGREGATE_TYPE.LEAVE_EXTENSION,
        aggregateId: extensionId,
        payload: {
          leaveId: leaveRequestId,
          extensionId,
          stepKey: next.stepKey,
          stepOrder: next.stepOrder,
        },
      }, tx);
    } else {
      const extension = await leaveExtensionRepository.findByIdWithLeave(extensionId, tx);

      if (!extension) throw new NotFoundError("LeaveExtension");

      await leaveExtensionRepository.updateById(
        extensionId,
        {
          status: LEAVE_REQUEST_STATUS.APPROVED,
          approvedAt: new Date(),
          currentStepKey: null,
          currentStepOrder: null,
        },
        tx
      );

      const isCompleted =
        extension.leaveRequest?.status === LEAVE_REQUEST_STATUS.COMPLETED;

      await leaveRepository.updateById(
        leaveRequestId,
        {
          endAt: extension.requestedEndAt,
          // An extended OVERDUE leave is authorized again through the new
          // end date; no-op for already-APPROVED leaves. For COMPLETED leaves,
          // the leave remains COMPLETED.
          status: isCompleted
            ? LEAVE_REQUEST_STATUS.COMPLETED
            : LEAVE_REQUEST_STATUS.APPROVED,
        },
        tx
      );

      // Contract T14: the pass window must track the extended end date.
      if (!isCompleted) {
        await extendQrPassWindow(
          leaveRequestId,
          extension.requestedEndAt,
          tx
        );
      }

      await auditService.record(
        AUDIT_ACTION.UPDATE,
        AUDIT_ENTITY_TYPE.LEAVE_REQUEST,
        leaveRequestId,
        null,
        {
          actorType: ACTOR_TYPE.PARENT,
          trigger: AUDIT_TRIGGER.SMS,
          extensionId,
          oldEndAt: extension.currentEndAt.toISOString(),
          newEndAt: extension.requestedEndAt.toISOString(),
        },
        tx
      );

      await outboxService.publish({
        eventType: OUTBOX_EVENT_TYPE.LEAVE_EXTENSION_APPROVED,
        aggregateType: AGGREGATE_TYPE.LEAVE_EXTENSION,
        aggregateId: extensionId,
        payload: {
          leaveId: leaveRequestId,
          extensionId,
          studentId: extension.leaveRequest?.studentId,
        },
      }, tx);
    }
  }

  return {
    approvalId: approval.id,
    decision: dto.decision,
  };
}
