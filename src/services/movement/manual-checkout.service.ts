import { LEAVE_REQUEST_STATUS } from "@/constants/leave/leave-status";
import { MOVEMENT_EVENT } from "@/constants/movement/movement-event";
import { MOVEMENT_METHOD } from "@/constants/movement/movement-method";
import { MOVEMENT_STATE } from "@/constants/movement/movement-state";
import { QR_STATUS } from "@/constants/movement/qr-status";
import { leaveRepository } from "@/db/repositories/leave/leave.repository";
import { qrPassRepository } from "@/db/repositories/movement/qr-pass.repository";
import { studentRepository } from "@/db/repositories/student/student.repository";
import type { CurrentUser } from "@/lib/auth/types";
import { transaction } from "@/lib/db/transaction";
import { ConflictError, NotFoundError } from "@/lib/errors";
import { assertCanAccessStudent } from "@/services/shared/authorization.service";

import { recordMovement } from "./record-movement.service";

export type ManualCheckoutInput = {
  studentId: string;
  leaveRequestId?: string;
  currentUser: CurrentUser;
  reason?: string;
};

export type ManualCheckoutResult = {
  movementEventId: string;
  studentId: string;
  newState: string;
};

export async function manualCheckout(
  input: ManualCheckoutInput
): Promise<ManualCheckoutResult> {
  const student = await studentRepository.findById(input.studentId);

  if (!student) {
    throw new NotFoundError("Student");
  }

  // Hostel-scope guard: a scoped ADMIN must only mutate students in their
  // own hostel; SUPER_ADMIN is unrestricted.
  await assertCanAccessStudent(input.currentUser, input.studentId);

  if (input.leaveRequestId) {
    const leave = await leaveRepository.findById(input.leaveRequestId);
    if (!leave || leave.studentId !== input.studentId) {
      throw new NotFoundError("Approved leave");
    }
    if (
      leave.status !== LEAVE_REQUEST_STATUS.APPROVED &&
      leave.status !== LEAVE_REQUEST_STATUS.NOT_AVAILED
    ) {
      throw new ConflictError("Leave is not approved for checkout");
    }
  }

  const currentState = student.currentLocationState;

  if (currentState !== MOVEMENT_STATE.IN_HOSTEL) {
    throw new ConflictError(
      `Cannot perform manual checkout from state: ${currentState}`
    );
  }

  return await transaction(async (tx) => {
    let qrPassId: string | undefined;

    if (input.leaveRequestId) {
      const activePass = await qrPassRepository.findByLeaveRequestId(
        input.leaveRequestId,
        tx
      );
      if (activePass && activePass.status === QR_STATUS.ACTIVE) {
        qrPassId = activePass.id;
        if (!activePass.firstScanAt) {
          await qrPassRepository.markAsFirstScanned(activePass.id, tx);
        }
      }
      const leaveInTx = await leaveRepository.findByIdForUpdate(input.leaveRequestId, tx);
      if (leaveInTx && leaveInTx.status === LEAVE_REQUEST_STATUS.NOT_AVAILED) {
        await leaveRepository.updateById(
          leaveInTx.id,
          { status: LEAVE_REQUEST_STATUS.APPROVED },
          tx
        );
      }
    }

    const movementEvent = await recordMovement({
      studentId: input.studentId,
      leaveRequestId: input.leaveRequestId,
      qrPassId,
      fromState: currentState,
      toState: MOVEMENT_STATE.OUTSIDE_HOSTEL,
      eventType: MOVEMENT_EVENT.MANUAL_CHECKOUT,
      movementMethod: MOVEMENT_METHOD.MANUAL,
      recordedBy: input.currentUser.id,
      isManualOverride: true,
      overrideReason: input.reason,
      dbClient: tx,
    });

    return {
      movementEventId: movementEvent.id,
      studentId: input.studentId,
      newState: MOVEMENT_STATE.OUTSIDE_HOSTEL,
    };
  });
}
