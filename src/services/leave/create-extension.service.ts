import { eq } from "drizzle-orm";

import { AUDIT_ACTION } from "@/constants/audit/audit-action";
import { AUDIT_ENTITY_TYPE } from "@/constants/audit/audit-entity-type";
import { LEAVE_APPROVAL_DECISION } from "@/constants/leave/leave-approval-decision";
import { LEAVE_REJECTION_SOURCE } from "@/constants/leave/leave-rejection-source";
import { LEAVE_REQUEST_STATUS } from "@/constants/leave/leave-status";
import { QR_MODE } from "@/constants/leave/qr-mode";
import { QR_STATUS } from "@/constants/movement/qr-status";
import { getQrExpiryFromLeaveEnd } from "@/constants/movement/qr-window";
import { AGGREGATE_TYPE } from "@/constants/outbox/aggregate-types";
import { OUTBOX_EVENT_TYPE } from "@/constants/outbox/event-types";
import { WORKFLOW_STEP_KEY } from "@/constants/workflow/workflow-step-key";
import { leaveApprovalParentDetails } from "@/db";
import { academicGroupRepository } from "@/db/repositories/academics/academic-group.repository";
import { leaveRepository } from "@/db/repositories/leave/leave.repository";
import { leaveApprovalRepository } from "@/db/repositories/leave/leave-approval.repository";
import { leaveExtensionRepository } from "@/db/repositories/leave/leave-extension.repository";
import { leaveRejectionRepository } from "@/db/repositories/leave/leave-rejection.repository";
import { leaveTypeRepository } from "@/db/repositories/leave/leave-type.repository";
import { qrPassRepository } from "@/db/repositories/movement/qr-pass.repository";
import { parentRepository } from "@/db/repositories/parent/parent.repository";
import { studentRepository } from "@/db/repositories/student/student.repository";
import { userRepository } from "@/db/repositories/user/user.repository";
import type { CreateExtensionDto } from "@/dto/leave/create-extension.dto";
import type { CurrentUser } from "@/lib/auth/types";
import { getPublicBaseUrl } from "@/lib/base-url";
import { db } from "@/lib/db";
import { ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import { parseLeaveFormSchema } from "@/lib/leave-form-schema";
import { resolveApprovalSource } from "@/lib/workflows/resolve-approval-source";
import { auditService } from "@/services/audit/audit.service";
import { assertNoConflictingOverlap } from "@/services/leave/overlap-guard.service";
import { validateLeaveSubmittedForm } from "@/services/leave/validate-leave-form.service";
import { outboxService } from "@/services/outbox/outbox.service";
import { policyEngine } from "@/services/policy/policy-engine";
import { assertCanAccessLeave } from "@/services/shared/authorization.service";
import { workflowEngine } from "@/services/workflow/workflow-engine";
import type { PolicyResultSummary } from "@/types/policy/policy-result";

export type CreateExtensionResult = {
  extensionId: string;
  leaveRequestId: string;
  extensionNumber: number;
  requestedEndAt: Date;
  status: string;
};

export async function createExtension(
  leaveRequestId: string,
  dto: CreateExtensionDto,
  currentUser: CurrentUser
): Promise<CreateExtensionResult> {
  const leave = await leaveRepository.findById(leaveRequestId);

  if (!leave) {
    throw new NotFoundError("LeaveRequest");
  }

  // IDOR guard: a STUDENT may only extend their own leave; staff must be
  // within the leave's hostel scope.
  await assertCanAccessLeave(currentUser, leave);

  if (
    leave.status !== LEAVE_REQUEST_STATUS.APPROVED &&
    leave.status !== LEAVE_REQUEST_STATUS.NOT_AVAILED &&
    leave.status !== LEAVE_REQUEST_STATUS.OVERDUE
  ) {
    throw new ConflictError(
      "Can only extend APPROVED, NOT_AVAILED, or OVERDUE leave requests"
    );
  }

  const OVERDUE_EXTENSION_GRACE_MS = 3 * 24 * 60 * 60 * 1000;
  if (
    leave.status === LEAVE_REQUEST_STATUS.OVERDUE &&
    Date.now() > new Date(leave.endAt).getTime() + OVERDUE_EXTENSION_GRACE_MS
  ) {
    throw new ConflictError(
      "Extensions can only be requested within 3 days after the leave end date"
    );
  }

  const leaveType = await leaveTypeRepository.findById(leave.leaveTypeId);

  if (!leaveType || !leaveType.allowExtensions) {
    throw new ValidationError(
      "This leave type does not allow extensions"
    );
  }

  if (!leaveType.defaultWorkflowId) {
    throw new ValidationError("Leave type has no default workflow configured");
  }

  const requestedEnd = new Date(dto.requestedEndAt);
  if (requestedEnd <= leave.endAt) {
    throw new ValidationError(
      "Extension end date must be after current leave end date"
    );
  }

  // Validate submitted form against leave type form schema (B8)
  // An extension inherits the parent leave's submitted form data (destination, etc.),
  // with optional overrides from dto.submittedForm.
  const baseForm =
    typeof leave.submittedForm === "object" && leave.submittedForm !== null
      ? (leave.submittedForm as Record<string, unknown>)
      : {};
  const schema = parseLeaveFormSchema(leaveType.formSchema);
  const allowedKeys = new Set(schema.fields.map((f) => f.key));
  const filteredBaseForm: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(baseForm)) {
    if (allowedKeys.has(key)) {
      filteredBaseForm[key] = value;
    }
  }
  const mergedForm = {
    ...filteredBaseForm,
    ...(dto.submittedForm ?? {}),
  };
  const validatedForm = validateLeaveSubmittedForm(
    leaveType.formSchema,
    Object.keys(mergedForm).length > 0 ? mergedForm : undefined
  );

  // Check existing extensions: block multiple pending extensions & count active (B5)
  const existingExtensions = await leaveExtensionRepository.findByLeaveRequestId(leaveRequestId);
  const hasPendingExtension = existingExtensions.some(
    (ext) => ext.status === LEAVE_REQUEST_STATUS.PENDING
  );
  if (hasPendingExtension) {
    throw new ConflictError(
      "A pending extension already exists for this leave request"
    );
  }

  const activeExtensions = existingExtensions.filter(
    (ext) =>
      ext.status === LEAVE_REQUEST_STATUS.APPROVED ||
      ext.status === LEAVE_REQUEST_STATUS.PENDING
  );
  const extensionCount = activeExtensions.length;

  if (
    leaveType.maxExtensionCount !== null &&
    leaveType.maxExtensionCount !== undefined &&
    extensionCount >= leaveType.maxExtensionCount
  ) {
    throw new ValidationError(
      `Maximum ${leaveType.maxExtensionCount} extensions allowed for this leave type`
    );
  }

  // Get student details for full policy context
  const student = await studentRepository.findById(leave.studentId);
  const user = student ? await userRepository.findById(student.userId) : null;

  let studentBatchYear: number | undefined;
  let studentDepartmentId: string | undefined;

  if (student) {
    const academicGroup = await academicGroupRepository.findById(student.academicGroupId);
    if (academicGroup) {
      studentBatchYear = academicGroup.batchYear;
      studentDepartmentId = academicGroup.departmentId;
    }
  }

  // Evaluate full leave duration: from original start date to requested new end date (B5)
  const originalStart = leave.startAt ? new Date(leave.startAt) : new Date();
  const leaveDurationDays = Math.ceil(
    (requestedEnd.getTime() - originalStart.getTime()) / (1000 * 60 * 60 * 24)
  );

  const policyResult = await policyEngine.evaluate({
    leaveType: {
      id: leaveType.id,
      code: leaveType.code,
      defaultWorkflowId: leaveType.defaultWorkflowId,
      maxExtensionCount: leaveType.maxExtensionCount,
      allowExtensions: leaveType.allowExtensions,
    },
    leaveDurationDays,
    extensionCount,
    studentBatchYear,
    startAt: originalStart,
    endAt: requestedEnd,
    hostelId: user?.hostelId ?? null,
    studentDepartmentId,
    submittedForm: validatedForm,
  });

  const policyResultSummary: PolicyResultSummary = {
    allowed: policyResult.allowed,
    restrictions: policyResult.restrictions,
    requirements: policyResult.requirements,
    failedCount: policyResult.checks.filter((c) => !c.passed).length,
    checks: policyResult.checks,
  };

  if (!policyResult.allowed) {
    await leaveRejectionRepository.create({
      studentId: leave.studentId,
      leaveTypeId: leave.leaveTypeId,
      leaveRequestId,
      rejectionSource: LEAVE_REJECTION_SOURCE.POLICY,
      reason: policyResult.restrictions.join("; "),
      restrictions: policyResult.restrictions,
      startAt: originalStart,
      endAt: requestedEnd,
    });
    throw new ValidationError(
      `Policy restriction: ${policyResult.restrictions.join("; ")}`
    );
  }

  // Store validated workflow ID for use inside transaction
  const defaultWorkflowId: string = leaveType.defaultWorkflowId;

  return await db.transaction(async (tx) => {
    // Lock hierarchy: leave_extensions -> leave_requests -> students.
    // Lock pending extensions first to prevent deadlock with concurrent extension decisions.
    const pendingExtensions =
      await leaveExtensionRepository.lockPendingByLeaveRequestId(leaveRequestId, tx);

    if (pendingExtensions.length > 0) {
      throw new ConflictError("Leave already has a pending extension request");
    }

    const leaveInTx = await leaveRepository.findByIdForUpdate(leaveRequestId, tx);

    if (!leaveInTx) throw new NotFoundError("LeaveRequest");

    if (
      leaveInTx.status !== LEAVE_REQUEST_STATUS.APPROVED &&
      leaveInTx.status !== LEAVE_REQUEST_STATUS.NOT_AVAILED &&
      leaveInTx.status !== LEAVE_REQUEST_STATUS.OVERDUE
    ) {
      throw new ConflictError(
        "Can only extend APPROVED or OVERDUE leave requests"
      );
    }

    if (!leaveType.allowExtensions) {
      throw new ValidationError(
        "This leave type does not allow extensions"
      );
    }

    const extensionNumber =
      await leaveExtensionRepository.getNextExtensionNumber(
        leaveRequestId,
        tx
      );

    // MAX+1 has no gap lock: two concurrent creates compute the same
    // number and the unique index rejects the loser. Translate the opaque
    // 23505 into a 409 so the client retries instead of seeing a 500.
    let createdExtension;
    try {
      createdExtension =
        await leaveExtensionRepository.create(
          {
            leaveRequestId,
            extensionNumber,
            currentEndAt: leaveInTx.endAt,
            requestedEndAt: requestedEnd,
            reason: dto.reason,
            status: LEAVE_REQUEST_STATUS.PENDING,
            submittedForm: Object.keys(validatedForm).length > 0 ? validatedForm : (dto.submittedForm ?? null),
            policyResult: policyResultSummary,
            submittedAt: new Date(),
          },
          tx
        );
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        (error as { code?: unknown }).code === "23505"
      ) {
        throw new ConflictError(
          "An extension with this number was just created. Please retry."
        );
      }
      throw error;
    }

    const { steps: approvalSteps } =
      await workflowEngine.resolve(
        defaultWorkflowId,
        tx
      );

    const firstStep = workflowEngine.getFirstStep(approvalSteps);

    if (firstStep) {
      await leaveExtensionRepository.updateCurrentStep(
        createdExtension.id,
        firstStep.stepKey,
        firstStep.stepOrder,
        tx
      );
    }

    // Resolve parent approval step and POC assignment from original leave
    const parentApprovalStep = approvalSteps.find((s) => s.isParentApproval);
    const pocApprovalStep = approvalSteps.find((s) => s.stepKey === WORKFLOW_STEP_KEY.POC_APPROVAL);

    let parentId: string | null = null;
    let assignedPocId: string | null = null;

    if (parentApprovalStep || pocApprovalStep) {
      const originalApprovals = await leaveApprovalRepository.findByLeaveRequestId(leaveRequestId, tx);
      if (parentApprovalStep) {
        const originalParentApproval = originalApprovals.find((a) => a.stepKey === WORKFLOW_STEP_KEY.PARENT_APPROVAL);
        if (originalParentApproval) {
          const details = await (tx as any)
            .select({ parentId: leaveApprovalParentDetails.parentId })
            .from(leaveApprovalParentDetails)
            .where(eq(leaveApprovalParentDetails.approvalId, originalParentApproval.id))
            .limit(1);
          if (details[0]?.parentId) {
            parentId = details[0].parentId;
          }
        }
        if (!parentId) {
          const primary = await parentRepository.findPrimaryByStudentId(leave.studentId, tx);
          if (primary) {
            parentId = primary.id;
          } else if (typeof parentRepository.findByStudentId === "function") {
            const allParents = await parentRepository.findByStudentId(leave.studentId, tx);
            parentId = allParents[0]?.id ?? null;
          }
        }
      }
      if (pocApprovalStep) {
        const originalPocApproval = originalApprovals.find((a) => a.stepKey === WORKFLOW_STEP_KEY.POC_APPROVAL);
        assignedPocId = originalPocApproval?.assignedApproverUserId ?? originalPocApproval?.approverUserId ?? null;
      }
    }

    const approvalsToCreate = approvalSteps.map((step) => {
      let assignedApproverUserId: string | null = null;
      if (step.stepKey === WORKFLOW_STEP_KEY.POC_APPROVAL) {
        assignedApproverUserId = assignedPocId;
      }

      return {
        leaveExtensionId: createdExtension.id,
        stepKey: step.stepKey,
        stepOrder: step.stepOrder,
        approverRoleId: step.approverRoleId ?? null,
        assignedApproverUserId,
        approverUserId: assignedApproverUserId, // Dual-write for backward-compatible rollbacks
        decision: LEAVE_APPROVAL_DECISION.PENDING,
        approvalSource: resolveApprovalSource(step.approvalMethod ?? null, step.isParentApproval),
      };
    });

    const createdApprovals = await leaveApprovalRepository.createMany(approvalsToCreate, tx);

    const parentApproval = createdApprovals.find((a) => a.stepKey === WORKFLOW_STEP_KEY.PARENT_APPROVAL);
    if (parentApproval && parentId && typeof (tx as any).insert === "function") {
      await (tx as any).insert(leaveApprovalParentDetails).values({
        approvalId: parentApproval.id,
        parentId,
      });
    }

    const stepKeyToApprovalId = new Map<string, string>();
    for (let i = 0; i < createdApprovals.length; i++) {
      stepKeyToApprovalId.set(approvalSteps[i]!.stepKey, createdApprovals[i]!.id);
    }

    await auditService.record(
      AUDIT_ACTION.CREATE,
      AUDIT_ENTITY_TYPE.LEAVE_EXTENSION,
      createdExtension.id,
      currentUser.id,
      {
        leaveRequestId,
        extensionNumber,
        requestedEndAt: requestedEnd.toISOString(),
      },
      tx
    );

    await outboxService.publish({
      eventType: OUTBOX_EVENT_TYPE.LEAVE_EXTENDED,
      aggregateType: AGGREGATE_TYPE.LEAVE_EXTENSION,
      aggregateId: createdExtension.id,
      payload: {
        leaveId: leaveRequestId,
        extensionId: createdExtension.id,
        extensionNumber,
        studentId: leave.studentId,
        pocId: assignedPocId ?? undefined,
      },
    }, tx);

    // Resolve user info for outbox events
    const user = await userRepository.findById(currentUser.id, tx);
    const studentName = user?.fullName ?? "Student";
    const leaveDates = `${leaveInTx.startAt.toLocaleDateString()} - ${leaveInTx.endAt.toLocaleDateString()}`;

    // Post-creation actions: auto-approvals, SMS dispatches, parent approvals
    for (const step of approvalSteps) {
      const method = step.approvalMethod ?? null;

      if (method === "AUTO") {
        const nextStep = workflowEngine.getNextStep(approvalSteps, step.stepOrder);

        if (nextStep) {
          await leaveExtensionRepository.updateCurrentStep(
            createdExtension.id,
            nextStep.stepKey,
            nextStep.stepOrder,
            tx
          );
        } else {
          await leaveExtensionRepository.updateById(
            createdExtension.id,
            {
              status: LEAVE_REQUEST_STATUS.APPROVED,
              approvedAt: new Date(),
              currentStepKey: null,
              currentStepOrder: null,
            },
            tx
          );

          await assertNoConflictingOverlap({
            studentId: leave.studentId,
            startAt: leaveInTx.startAt,
            endAt: requestedEnd,
            qrMode: leaveType.qrMode,
            leaveTypeId: leave.leaveTypeId,
            excludeLeaveRequestId: leaveRequestId,
            dbClient: tx,
          });

          await leaveRepository.updateById(
            leaveRequestId,
            {
              endAt: requestedEnd,
              // An extended OVERDUE leave is authorized again through the new
              // end date; no-op for already-APPROVED leaves.
              status: LEAVE_REQUEST_STATUS.APPROVED,
            },
            tx
          );

          // Contract T14: an extended QR leave's pass window grows with the
          // new end date so the exit/return credential stays usable through
          // the extension period.
          if (leaveType.qrMode && leaveType.qrMode !== QR_MODE.NONE) {
            const pass = await qrPassRepository.findByLeaveRequestId(
              leaveRequestId,
              tx
            );
            if (pass && pass.status === QR_STATUS.ACTIVE) {
              await qrPassRepository.updateExpiresAt(
                pass.id,
                getQrExpiryFromLeaveEnd(requestedEnd),
                tx
              );
            }
          }

          await outboxService.publish({
            eventType: OUTBOX_EVENT_TYPE.LEAVE_EXTENSION_APPROVED,
            aggregateType: AGGREGATE_TYPE.LEAVE_EXTENSION,
            aggregateId: createdExtension.id,
            payload: {
              leaveId: leaveRequestId,
              extensionId: createdExtension.id,
              studentId: leave.studentId,
            },
          }, tx);
        }
        continue;
      }

      if (step.isParentApproval) {
        const approvalId = stepKeyToApprovalId.get(step.stepKey);
        if (!approvalId) continue;

        const baseUrl = getPublicBaseUrl();
        await outboxService.publish({
          eventType: OUTBOX_EVENT_TYPE.PARENT_APPROVAL_REQUIRED,
          aggregateType: AGGREGATE_TYPE.LEAVE_EXTENSION,
          aggregateId: createdExtension.id,
          payload: {
            leaveRequestId,
            leaveExtensionId: createdExtension.id,
            studentId: leave.studentId,
            studentName,
            leaveDates,
            leaveReason: dto.reason,
            baseUrl,
            parentId: parentId ?? undefined,
            approvalStepId: approvalId,
            approvalStepKey: step.stepKey,
          },
          idempotencyKey: `PARENT_APPROVAL_REQUIRED:${approvalId}`,
        }, tx);
      }

      if (method === "SMS_LINK") {
        await outboxService.publish({
          eventType: OUTBOX_EVENT_TYPE.NOTIFICATION_REQUESTED,
          aggregateType: AGGREGATE_TYPE.NOTIFICATION,
          aggregateId: createdExtension.id,
          payload: {
            notificationType: "LEAVE_EXTENSION_REQUESTED",
            leaveRequestId,
            leaveExtensionId: createdExtension.id,
            variables: { studentName, dates: leaveDates, reason: dto.reason },
          },
        }, tx);
      }
    }

    return {
      extensionId: createdExtension.id,
      leaveRequestId,
      extensionNumber,
      requestedEndAt: requestedEnd,
      status: LEAVE_REQUEST_STATUS.PENDING,
    };
  });
}
