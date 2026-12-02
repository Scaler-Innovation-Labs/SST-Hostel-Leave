import { eq } from "drizzle-orm";

import { AUDIT_ACTION } from "@/constants/audit/audit-action";
import { AUDIT_ENTITY_TYPE } from "@/constants/audit/audit-entity-type";
import { LEAVE_APPROVAL_DECISION } from "@/constants/leave/leave-approval-decision";
import { LEAVE_REQUEST_STATUS } from "@/constants/leave/leave-status";
import { AGGREGATE_TYPE } from "@/constants/outbox/aggregate-types";
import { OUTBOX_EVENT_TYPE } from "@/constants/outbox/event-types";
import { WORKFLOW_STEP_KEY } from "@/constants/workflow/workflow-step-key";
import { auditRepository } from "@/db/repositories/audit/audit.repository";
import { leaveRepository } from "@/db/repositories/leave/leave.repository";
import { leaveApprovalRepository } from "@/db/repositories/leave/leave-approval.repository";
import { leaveExtensionRepository } from "@/db/repositories/leave/leave-extension.repository";
import { leaveParentApprovalRepository } from "@/db/repositories/leave/leave-parent-approval.repository";
import { parentRepository } from "@/db/repositories/parent/parent.repository";
import { studentRepository } from "@/db/repositories/student/student.repository";
import { userRepository } from "@/db/repositories/user/user.repository";
import { leaveApprovalParentDetails, leaveApprovals } from "@/db/schema/leave";
import { ROLES } from "@/lib/auth/roles";
import type { CurrentUser } from "@/lib/auth/types";
import { getPublicBaseUrl } from "@/lib/base-url";
import { transaction } from "@/lib/db/transaction";
import { AuthorizationError, ConflictError, NotFoundError, TooManyRequestsError, ValidationError } from "@/lib/errors";
import { auditService } from "@/services/audit/audit.service";
import { outboxService } from "@/services/outbox/outbox.service";
import { assertCanAccessLeave } from "@/services/shared/authorization.service";

export const STUDENT_MAX_RESEND_COUNT = 3;
export const STUDENT_RESEND_COOLDOWN_MINUTES = [5, 10, 15] as const;

export type ParentResendOption = {
  id: string;
  name: string;
  relationship: string | null;
  phone: string | null;
  isPrimary: boolean;
};

export type StudentResendStatus = {
  resendsUsed: number;
  maxResends: number;
  cooldownMinutes: number | null;
  nextAllowedAt: string | null;
  parents: ParentResendOption[];
};

function isStudentOnlyActor(currentUserOrId: CurrentUser | string): boolean {
  if (typeof currentUserOrId !== "object" || currentUserOrId === null) {
    return false;
  }
  return (
    currentUserOrId.roles.includes(ROLES.STUDENT) &&
    !currentUserOrId.roles.some(
      (r) => r === ROLES.ADMIN || r === ROLES.SUPER_ADMIN || r === ROLES.POC
    )
  );
}

function formatRemainingWait(ms: number): string {
  const totalSeconds = Math.max(1, Math.ceil(ms / 1000));
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  if (mins === 0) return `${secs}s`;
  if (secs === 0) return `${mins}m`;
  return `${mins}m ${secs}s`;
}

async function computeStudentResendQuota(
  approvalId: string,
  approvalCreatedAt: Date,
  tx?: Parameters<Parameters<typeof transaction>[0]>[0]
): Promise<Omit<StudentResendStatus, "parents">> {
  const logs =
    typeof auditRepository?.findByEntity === "function"
      ? await auditRepository.findByEntity(
          AUDIT_ENTITY_TYPE.LEAVE_APPROVAL,
          approvalId,
          tx
        )
      : [];

  const studentResendLogs = logs.filter((log) => {
    const meta = log.metadata as Record<string, unknown> | null;
    return meta?.action === "RESEND_PARENT_APPROVAL" && meta?.actorRole === "STUDENT";
  });

  const resendsUsed = studentResendLogs.length;
  if (resendsUsed >= STUDENT_MAX_RESEND_COUNT) {
    return {
      resendsUsed,
      maxResends: STUDENT_MAX_RESEND_COUNT,
      cooldownMinutes: null,
      nextAllowedAt: null,
    };
  }

  const cooldownMinutes = STUDENT_RESEND_COOLDOWN_MINUTES[resendsUsed] ?? 15;
  const referenceTime = studentResendLogs[0]?.createdAt ?? approvalCreatedAt;
  const nextAllowedAt = new Date(
    new Date(referenceTime).getTime() + cooldownMinutes * 60_000
  );

  return {
    resendsUsed,
    maxResends: STUDENT_MAX_RESEND_COUNT,
    cooldownMinutes,
    nextAllowedAt: nextAllowedAt.toISOString(),
  };
}

async function enforceStudentResendLimit(
  approvalId: string,
  approvalCreatedAt: Date,
  tx: Parameters<Parameters<typeof transaction>[0]>[0]
): Promise<void> {
  const quota = await computeStudentResendQuota(approvalId, approvalCreatedAt, tx);

  if (quota.resendsUsed >= quota.maxResends) {
    throw new TooManyRequestsError(
      `Maximum limit of ${quota.maxResends} SMS resends reached. Please contact your hostel warden.`,
      0
    );
  }

  if (quota.nextAllowedAt) {
    const remainingMs = new Date(quota.nextAllowedAt).getTime() - Date.now();
    if (remainingMs > 0) {
      throw new TooManyRequestsError(
        `Please wait ${formatRemainingWait(remainingMs)} before resending the parent approval SMS.`,
        Math.max(1, Math.ceil(remainingMs / 1000))
      );
    }
  }
}

async function resolveTargetParentId(
  studentId: string,
  requestedParentId: string | undefined,
  existingParentId: string | null | undefined,
  tx: Parameters<Parameters<typeof transaction>[0]>[0]
): Promise<string | undefined> {
  if (!requestedParentId) {
    return existingParentId ?? undefined;
  }

  const selectedParent = await parentRepository.findById(requestedParentId, tx);
  if (!selectedParent || selectedParent.studentId !== studentId) {
    throw new NotFoundError("Parent");
  }
  if (!selectedParent.phone || selectedParent.phone.trim().length === 0) {
    throw new ValidationError("Selected parent has no phone number");
  }
  return selectedParent.id;
}

export async function resendParentApproval(
  leaveId: string,
  currentUserOrId: CurrentUser | string,
  requestedParentId?: string
): Promise<{ success: boolean; message: string }> {
  const actorUserId =
    typeof currentUserOrId === "string" ? currentUserOrId : currentUserOrId.id;

  return await transaction(async (tx) => {
    const leave = await leaveRepository.findByIdForUpdate(leaveId, tx);

    if (!leave) {
      throw new NotFoundError("LeaveRequest");
    }

    // IDOR / ABAC guard: a student may only resend parent approval for their
    // own leave; staff must be within the leave's hostel scope.
    if (typeof currentUserOrId === "object" && currentUserOrId !== null) {
      await assertCanAccessLeave(currentUserOrId, leave);
    } else {
      const student = await studentRepository.findByUserId(currentUserOrId);
      if (student && student.id !== leave.studentId) {
        throw new AuthorizationError("Cannot resend parent approval for another student's leave");
      }
    }

    if (leave.status !== LEAVE_REQUEST_STATUS.PENDING) {
      throw new ConflictError(`Cannot resend parent approval for leave in ${leave.status} status`);
    }

    const pendingApprovals = await leaveApprovalRepository.findByEntityAndDecision(
      leaveId,
      leaveApprovals.leaveRequestId,
      LEAVE_APPROVAL_DECISION.PENDING,
      tx
    );

    const currentApproval = pendingApprovals.find(
      (a) => a.stepOrder === leave.currentStepOrder || a.stepKey === WORKFLOW_STEP_KEY.PARENT_APPROVAL
    );

    if (
      !currentApproval ||
      (currentApproval.stepKey !== WORKFLOW_STEP_KEY.PARENT_APPROVAL &&
        (currentApproval.metadata as Record<string, unknown> | null)?.isParentApproval !== true)
    ) {
      throw new ConflictError("Parent approval is not currently pending for this leave");
    }

    const parentApprovalWithDetails = await leaveParentApprovalRepository.findById(
      currentApproval.id,
      tx
    );

    const isStudent = isStudentOnlyActor(currentUserOrId);
    if (isStudent) {
      await enforceStudentResendLimit(
        currentApproval.id,
        currentApproval.createdAt,
        tx
      );
    }

    const parentId = await resolveTargetParentId(
      leave.studentId,
      requestedParentId,
      parentApprovalWithDetails?.parentDetails?.parentId,
      tx
    );

    const student = await studentRepository.findById(leave.studentId, tx);
    const user = student?.userId ? await userRepository.findById(student.userId, tx) : null;
    const studentName = user?.fullName ?? "Student";
    const leaveDates = `${new Date(leave.startAt).toLocaleDateString()} - ${new Date(leave.endAt).toLocaleDateString()}`;

    // Reset token so generateParentApproval mints a fresh token
    if (typeof (tx as any).update === "function" && parentApprovalWithDetails?.parentDetails) {
      await (tx as any)
        .update(leaveApprovalParentDetails)
        .set({
          ...(parentId ? { parentId } : {}),
          tokenHash: null,
          tokenExpiresAt: null,
        })
        .where(eq(leaveApprovalParentDetails.approvalId, currentApproval.id));
    }

    const baseUrl = getPublicBaseUrl();

    await outboxService.publish(
      {
        eventType: OUTBOX_EVENT_TYPE.PARENT_APPROVAL_REQUIRED,
        aggregateType: AGGREGATE_TYPE.LEAVE_REQUEST,
        aggregateId: leave.id,
        payload: {
          leaveRequestId: leave.id,
          studentId: leave.studentId,
          studentName,
          leaveDates,
          leaveReason: leave.reason,
          baseUrl,
          approvalStepId: currentApproval.id,
          approvalStepKey: currentApproval.stepKey,
          parentId: parentId ?? undefined,
        },
        idempotencyKey: `PARENT_APPROVAL_REQUIRED:${currentApproval.id}:resend:${Date.now()}`,
      },
      tx
    );

    await auditService.record(
      AUDIT_ACTION.UPDATE,
      AUDIT_ENTITY_TYPE.LEAVE_APPROVAL,
      currentApproval.id,
      actorUserId,
      {
        action: "RESEND_PARENT_APPROVAL",
        actorRole: isStudent ? "STUDENT" : "STAFF",
        leaveId: leave.id,
      },
      tx
    );

    return {
      success: true,
      message: "Parent approval link resent successfully",
    };
  });
}

export async function resendExtensionParentApproval(
  extensionId: string,
  currentUserOrId: CurrentUser | string,
  requestedParentId?: string
): Promise<{ success: boolean; message: string }> {
  const actorUserId =
    typeof currentUserOrId === "string" ? currentUserOrId : currentUserOrId.id;

  return await transaction(async (tx) => {
    const extension = await leaveExtensionRepository.findByIdForUpdate(extensionId, tx);

    if (!extension) {
      throw new NotFoundError("LeaveExtension");
    }

    const leave = await leaveRepository.findByIdForUpdate(extension.leaveRequestId, tx);

    if (!leave) {
      throw new NotFoundError("LeaveRequest");
    }

    // IDOR / ABAC guard: a student may only resend for their own extension; staff within scope
    if (typeof currentUserOrId === "object" && currentUserOrId !== null) {
      await assertCanAccessLeave(currentUserOrId, leave);
    } else {
      const student = await studentRepository.findByUserId(currentUserOrId);
      if (student && student.id !== leave.studentId) {
        throw new AuthorizationError("Cannot resend parent approval for another student's leave");
      }
    }

    if (extension.status !== LEAVE_REQUEST_STATUS.PENDING) {
      throw new ConflictError(`Cannot resend parent approval for extension in ${extension.status} status`);
    }

    const pendingApprovals = await leaveApprovalRepository.findByEntityAndDecision(
      extensionId,
      leaveApprovals.leaveExtensionId,
      LEAVE_APPROVAL_DECISION.PENDING,
      tx
    );

    const currentApproval = pendingApprovals.find(
      (a) => a.stepOrder === extension.currentStepOrder || a.stepKey === WORKFLOW_STEP_KEY.PARENT_APPROVAL
    );

    if (
      !currentApproval ||
      (currentApproval.stepKey !== WORKFLOW_STEP_KEY.PARENT_APPROVAL &&
        (currentApproval.metadata as Record<string, unknown> | null)?.isParentApproval !== true)
    ) {
      throw new ConflictError("Parent approval is not currently pending for this extension");
    }

    const parentApprovalWithDetails = await leaveParentApprovalRepository.findById(
      currentApproval.id,
      tx
    );

    const isStudent = isStudentOnlyActor(currentUserOrId);
    if (isStudent) {
      await enforceStudentResendLimit(
        currentApproval.id,
        currentApproval.createdAt,
        tx
      );
    }

    const parentId = await resolveTargetParentId(
      leave.studentId,
      requestedParentId,
      parentApprovalWithDetails?.parentDetails?.parentId,
      tx
    );

    const student = await studentRepository.findById(leave.studentId, tx);
    const user = student?.userId ? await userRepository.findById(student.userId, tx) : null;
    const studentName = user?.fullName ?? "Student";
    const leaveDates = `${new Date(extension.currentEndAt).toLocaleDateString()} - ${new Date(extension.requestedEndAt).toLocaleDateString()}`;

    // Reset token so generateParentApproval mints a fresh token
    if (typeof (tx as any).update === "function" && parentApprovalWithDetails?.parentDetails) {
      await (tx as any)
        .update(leaveApprovalParentDetails)
        .set({
          ...(parentId ? { parentId } : {}),
          tokenHash: null,
          tokenExpiresAt: null,
        })
        .where(eq(leaveApprovalParentDetails.approvalId, currentApproval.id));
    }

    const baseUrl = getPublicBaseUrl();

    await outboxService.publish(
      {
        eventType: OUTBOX_EVENT_TYPE.PARENT_APPROVAL_REQUIRED,
        aggregateType: AGGREGATE_TYPE.LEAVE_EXTENSION,
        aggregateId: extension.id,
        payload: {
          leaveRequestId: leave.id,
          leaveExtensionId: extension.id,
          studentId: leave.studentId,
          studentName,
          leaveDates,
          leaveReason: extension.reason,
          baseUrl,
          approvalStepId: currentApproval.id,
          approvalStepKey: currentApproval.stepKey,
          parentId: parentId ?? undefined,
        },
        idempotencyKey: `PARENT_APPROVAL_REQUIRED:${currentApproval.id}:resend:${Date.now()}`,
      },
      tx
    );

    await auditService.record(
      AUDIT_ACTION.UPDATE,
      AUDIT_ENTITY_TYPE.LEAVE_APPROVAL,
      currentApproval.id,
      actorUserId,
      {
        action: "RESEND_PARENT_APPROVAL",
        actorRole: isStudent ? "STUDENT" : "STAFF",
        leaveExtensionId: extension.id,
        leaveId: leave.id,
      },
      tx
    );

    return {
      success: true,
      message: "Parent approval link resent successfully",
    };
  });
}

async function mapParentsForResend(studentId: string): Promise<ParentResendOption[]> {
  const parents = await parentRepository.findByStudentId(studentId);
  return parents.map((p) => ({
    id: p.id,
    name: p.name,
    relationship: p.relationship ?? null,
    phone: p.phone ?? null,
    isPrimary: Boolean(p.isPrimary),
  }));
}

export async function getLeaveParentResendStatus(
  leaveId: string,
  currentUser: CurrentUser
): Promise<StudentResendStatus> {
  const leave = await leaveRepository.findById(leaveId);
  if (!leave) {
    throw new NotFoundError("LeaveRequest");
  }
  await assertCanAccessLeave(currentUser, leave);

  const pendingApprovals = await leaveApprovalRepository.findByEntityAndDecision(
    leaveId,
    leaveApprovals.leaveRequestId,
    LEAVE_APPROVAL_DECISION.PENDING
  );

  const currentApproval = pendingApprovals.find(
    (a) =>
      a.stepOrder === leave.currentStepOrder ||
      a.stepKey === WORKFLOW_STEP_KEY.PARENT_APPROVAL
  );

  if (
    !currentApproval ||
    (currentApproval.stepKey !== WORKFLOW_STEP_KEY.PARENT_APPROVAL &&
      (currentApproval.metadata as Record<string, unknown> | null)?.isParentApproval !== true)
  ) {
    return {
      resendsUsed: 0,
      maxResends: STUDENT_MAX_RESEND_COUNT,
      cooldownMinutes: null,
      nextAllowedAt: null,
      parents: [],
    };
  }

  const [quota, parents] = await Promise.all([
    computeStudentResendQuota(currentApproval.id, currentApproval.createdAt),
    mapParentsForResend(leave.studentId),
  ]);

  return { ...quota, parents };
}

export async function getExtensionParentResendStatus(
  extensionId: string,
  currentUser: CurrentUser
): Promise<StudentResendStatus> {
  const extension = await leaveExtensionRepository.findById(extensionId);
  if (!extension) {
    throw new NotFoundError("LeaveExtension");
  }
  const leave = await leaveRepository.findById(extension.leaveRequestId);
  if (!leave) {
    throw new NotFoundError("LeaveRequest");
  }
  await assertCanAccessLeave(currentUser, leave);

  const pendingApprovals = await leaveApprovalRepository.findByEntityAndDecision(
    extensionId,
    leaveApprovals.leaveExtensionId,
    LEAVE_APPROVAL_DECISION.PENDING
  );

  const currentApproval = pendingApprovals.find(
    (a) =>
      a.stepOrder === extension.currentStepOrder ||
      a.stepKey === WORKFLOW_STEP_KEY.PARENT_APPROVAL
  );

  if (
    !currentApproval ||
    (currentApproval.stepKey !== WORKFLOW_STEP_KEY.PARENT_APPROVAL &&
      (currentApproval.metadata as Record<string, unknown> | null)?.isParentApproval !== true)
  ) {
    return {
      resendsUsed: 0,
      maxResends: STUDENT_MAX_RESEND_COUNT,
      cooldownMinutes: null,
      nextAllowedAt: null,
      parents: [],
    };
  }

  const [quota, parents] = await Promise.all([
    computeStudentResendQuota(currentApproval.id, currentApproval.createdAt),
    mapParentsForResend(leave.studentId),
  ]);

  return { ...quota, parents };
}
