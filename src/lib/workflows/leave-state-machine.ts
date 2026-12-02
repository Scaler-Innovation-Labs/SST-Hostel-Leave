import { LEAVE_REQUEST_STATUS, type LeaveRequestStatus } from "@/constants/leave/leave-status";
import { ConflictError } from "@/lib/errors";

export const LEAVE_ACTION = {
  APPROVE: "APPROVE",
  REJECT: "REJECT",
  CANCEL: "CANCEL",
  COMPLETE: "COMPLETE",
  EXPIRE: "EXPIRE",
  MARK_OVERDUE: "MARK_OVERDUE",
  MARK_NOT_AVAILED: "MARK_NOT_AVAILED",
  AVAIL: "AVAIL",
  EXTEND: "EXTEND",
} as const;

export type LeaveAction = typeof LEAVE_ACTION[keyof typeof LEAVE_ACTION];

export const LEAVE_TRANSITIONS: Record<string, string[]> = {
  PENDING: [
    "EXPIRE",
    "APPROVE",
    "REJECT",
    "CANCEL",
  ],

  APPROVED: [
    "COMPLETE",
    "EXPIRE",
    "MARK_OVERDUE",
    "MARK_NOT_AVAILED",
    "EXTEND",
    "CANCEL",
  ],

  NOT_AVAILED: [
    "AVAIL",
    "COMPLETE",
    "EXPIRE",
    "EXTEND",
    "CANCEL",
  ],

  REJECTED: [],

  CANCELLED: [],

  OVERDUE: [
    "COMPLETE",
    "EXTEND",
  ],

  COMPLETED: [],

  EXPIRED: [],
};

export function canTransition(
  currentStatus: string,
  action: LeaveAction
): boolean {
  return LEAVE_TRANSITIONS[currentStatus]?.includes(action) ?? false;
}

export function getNextState(
  currentStatus: string,
  action: LeaveAction
): LeaveRequestStatus {
  if (!canTransition(currentStatus, action)) {
    throw new ConflictError(`Invalid state transition: Cannot perform ${action} from ${currentStatus}`);
  }

  const transitionMap: Record<string, Partial<Record<LeaveAction, LeaveRequestStatus>>> = {
    PENDING: {
      EXPIRE: LEAVE_REQUEST_STATUS.EXPIRED,
      APPROVE: LEAVE_REQUEST_STATUS.APPROVED,
      REJECT: LEAVE_REQUEST_STATUS.REJECTED,
      CANCEL: LEAVE_REQUEST_STATUS.CANCELLED,
    },
    APPROVED: {
      COMPLETE: LEAVE_REQUEST_STATUS.COMPLETED,
      EXPIRE: LEAVE_REQUEST_STATUS.EXPIRED,
      MARK_OVERDUE: LEAVE_REQUEST_STATUS.OVERDUE,
      MARK_NOT_AVAILED: LEAVE_REQUEST_STATUS.NOT_AVAILED,
      CANCEL: LEAVE_REQUEST_STATUS.CANCELLED,
      EXTEND: LEAVE_REQUEST_STATUS.APPROVED,
    },
    NOT_AVAILED: {
      AVAIL: LEAVE_REQUEST_STATUS.APPROVED,
      COMPLETE: LEAVE_REQUEST_STATUS.COMPLETED,
      EXPIRE: LEAVE_REQUEST_STATUS.EXPIRED,
      CANCEL: LEAVE_REQUEST_STATUS.CANCELLED,
      EXTEND: LEAVE_REQUEST_STATUS.NOT_AVAILED,
    },
    OVERDUE: {
      COMPLETE: LEAVE_REQUEST_STATUS.COMPLETED,
      EXTEND: LEAVE_REQUEST_STATUS.OVERDUE,
    }
  };

  const nextStatus = transitionMap[currentStatus]?.[action];
  
  if (!nextStatus) {
    throw new ConflictError(`State mapping missing for ${currentStatus} + ${action}`);
  }

  return nextStatus;
}
