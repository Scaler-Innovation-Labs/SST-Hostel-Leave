import { LEAVE_REQUEST_STATUS, type LeaveRequestStatus } from "@/constants/leave/leave-status";
import { staffMetricsRepository } from "@/db/repositories/dashboard/staff-metrics.repository";
import { leaveRepository } from "@/db/repositories/leave/leave.repository";
import { leaveApprovalRepository } from "@/db/repositories/leave/leave-approval.repository";
import { leaveApprovalAnalyticsRepository } from "@/db/repositories/leave/leave-approval-analytics.repository";
import { movementEventRepository } from "@/db/repositories/movement/movement-event.repository";
import { qrPassRepository } from "@/db/repositories/movement/qr-pass.repository";
import { studentRepository } from "@/db/repositories/student/student.repository";
import type { AnalyticsPeriod } from "@/dto/analytics/analytics-period.dto";
import type { Activity, ApprovalStep, DashboardStats, StaffDashboardStats, StudentDashboardStats } from "@/dto/dashboard/dashboard-stats.dto";
import { ROLES } from "@/lib/auth/roles";
import type { CurrentUser } from "@/lib/auth/types";
import { AuthorizationError, NotFoundError } from "@/lib/errors";
import { resolveAnalyticsRange } from "@/services/analytics/analytics-scope.service";
import { getScopedHostelIds, isStaffScopeRestricted } from "@/services/shared/authorization.service";

function fillDateRange(startDate: Date, endDate: Date, data: Array<{ date: string; count: number }>): Array<{ date: string; value: number }> {
  const map = new Map(data.map((d) => [d.date, d.count]));
  const result: Array<{ date: string; value: number }> = [];
  const current = new Date(startDate);
  while (current <= endDate) {
    const dateStr = current.toISOString().slice(0, 10);
    result.push({ date: dateStr, value: map.get(dateStr) ?? 0 });
    current.setDate(current.getDate() + 1);
  }
  return result;
}

export async function getDashboardStats(
  currentUser: CurrentUser,
  status?: LeaveRequestStatus,
  period?: AnalyticsPeriod,
  customStartDate?: string | Date,
  customEndDate?: string | Date
): Promise<DashboardStats> {
  const isStudent = currentUser.roles.includes(ROLES.STUDENT);

  if (isStudent) {
    return getStudentStats(currentUser.id);
  }

  // Staff stats are sensitive (system-wide pending approvals, overdue counts,
  // per-hostel breakdowns). Only staff roles may read them — a GUARD (or any
  // future non-staff role) must not fall through to the staff path.
  const isStaff = currentUser.roles.some(
    (role) =>
      role === ROLES.ADMIN ||
      role === ROLES.POC ||
      role === ROLES.SUPER_ADMIN
  );
  if (!isStaff) {
    throw new AuthorizationError(
      "Only staff can access dashboard statistics"
    );
  }

  return getStaffStats(currentUser, status, period, customStartDate, customEndDate);
}

const STEP_LABELS: Record<string, string> = {
  PARENT_APPROVAL: "Parent",
  POC_APPROVAL: "POC",
  ADMIN_APPROVAL: "Admin",
  AUTO_APPROVAL: "Auto",
  NOTIFICATION: "Notification",
  QR_EXIT: "QR Exit",
  QR_RETURN: "QR Return",
  COMPLETE: "Complete",
};

const ACTIVITY_LABELS: Record<string, string> = {
  LEAVE_APPROVED: "Leave approved",
  EXIT_HOSTEL: "Left hostel",
  ENTER_HOSTEL: "Returned to hostel",
  AUTO_OVERDUE: "Marked overdue",
  MANUAL_RETURN: "Manual return",
  MANUAL_CHECKOUT: "Manual checkout",
  SECURITY_OVERRIDE: "Security override",
  QR_INVALIDATED: "QR invalidated",
  LEAVE_SUBMITTED: "Leave submitted",
  LEAVE_REJECTED: "Leave rejected",
  LEAVE_CANCELLED: "Leave cancelled",
  LEAVE_COMPLETED: "Leave completed",
  QR_GENERATED: "QR generated",
};

async function getStudentStats(userId: string): Promise<StudentDashboardStats> {
  const student = await studentRepository.findByUserId(userId);

  if (!student) {
    throw new NotFoundError("Student");
  }

  const [pendingLeavesResult, approvedLeavesResult, notAvailedLeavesResult] = await Promise.all([
    leaveRepository.findByFilters({
      studentId: student.id,
      status: LEAVE_REQUEST_STATUS.PENDING,
      page: 1,
      limit: 1,
    }),
    leaveRepository.findByFilters({
      studentId: student.id,
      status: LEAVE_REQUEST_STATUS.APPROVED,
      page: 1,
      limit: 100,
    }),
    leaveRepository.findByFilters({
      studentId: student.id,
      status: LEAVE_REQUEST_STATUS.NOT_AVAILED,
      page: 1,
      limit: 100,
    }),
  ]);

  const latestMovement = await movementEventRepository.findLatestByStudentId(student.id);

  const qrPassesList = await qrPassRepository.findByStudentId(student.id);
  const approvedLeavesList = [
    ...approvedLeavesResult.items,
    ...notAvailedLeavesResult.items,
  ];
  const now = new Date();

  // Contract §5: current leave resolution order — the leave owning the open
  // movement session (student physically outside/overdue on it), else the
  // APPROVED leave whose window contains now. NEVER "most recently approved".
  const openSessionPass = qrPassesList.find(
    (q) => q.firstScanAt && !q.closedAt
  );
  let sessionLeave = openSessionPass
    ? (approvedLeavesList.find((l) => l.leave.id === openSessionPass.leaveRequestId) ?? null)
    : null;
  // Contract T7/T8: an open movement session whose leave transitioned to OVERDUE
  // must still resolve as the student's active leave so they can scan back in.
  if (openSessionPass && !sessionLeave) {
    const overdueLeavesResult = await leaveRepository.findByFilters({
      studentId: student.id,
      status: LEAVE_REQUEST_STATUS.OVERDUE,
      page: 1,
      limit: 20,
    });
    sessionLeave =
      overdueLeavesResult.items.find(
        (l) => l.leave.id === openSessionPass.leaveRequestId
      ) ?? null;
  }
  const activeLeave =
    sessionLeave ??
    approvedLeavesList.find(
      (l) => l.leave.startAt <= now && now <= l.leave.endAt
    ) ??
    null;

  // Contract §6: next upcoming = earliest APPROVED leave starting in the future.
  const upcomingLeave =
    approvedLeavesList
      .filter((l) => l.leave.startAt > now)
      .sort((a, b) => a.leave.startAt.getTime() - b.leave.startAt.getTime())[0] ??
    null;

  // Contract §7 / T8: the QR shown is the ACTIVE pass of the CURRENT leave only.
  // An open movement session (firstScanAt set, closedAt null) stays usable for
  // RETURN even past expiresAt (overdue return).
  const activeQr = activeLeave
    ? (qrPassesList.find(
        (q) =>
          q.status === "ACTIVE" &&
          q.leaveRequestId === activeLeave.leave.id &&
          ((q.firstScanAt && !q.closedAt) || !q.expiresAt || q.expiresAt > now)
      ) ?? null)
    : null;

  const pendingLeave = pendingLeavesResult.items[0] ?? null;
  const targetLeave = activeLeave ?? pendingLeave;
  const approvalProgress: ApprovalStep[] | null = targetLeave
    ? await loadApprovalProgress(targetLeave.leave.id)
    : null;

  const [recentMovements] = await Promise.all([
    movementEventRepository.findByFilters({
      studentId: student.id,
      page: 1,
      limit: 5,
    }),
  ]);

  const recentActivity: Activity[] = recentMovements.items.map((m) => ({
    type: m.eventType,
    description: ACTIVITY_LABELS[m.eventType] ?? m.eventType.toLowerCase().replace(/_/g, " "),
    timestamp: m.occurredAt.toISOString(),
  }));

  return {
    pendingLeaves: pendingLeavesResult.total,
    approvedLeaves: approvedLeavesResult.total,
    activeLeave: activeLeave
      ? {
          id: activeLeave.leave.id,
          leaveType: activeLeave.leaveType?.name ?? "Unknown",
          startAt: activeLeave.leave.startAt.toISOString(),
          endAt: activeLeave.leave.endAt.toISOString(),
          status: activeLeave.leave.status,
          qrMode: (activeLeave.leaveType?.qrMode ?? "BOTH") as "NONE" | "EXIT_ONLY" | "RETURN_ONLY" | "BOTH",
        }
      : null,
    currentLocation: latestMovement?.toState ?? student.currentLocationState ?? "UNKNOWN",
    upcomingLeave: upcomingLeave
      ? {
          id: upcomingLeave.leave.id,
          leaveType: upcomingLeave.leaveType?.name ?? "Unknown",
          startAt: upcomingLeave.leave.startAt.toISOString(),
          endAt: upcomingLeave.leave.endAt.toISOString(),
          status: upcomingLeave.leave.status,
          qrMode: (upcomingLeave.leaveType?.qrMode ?? "BOTH") as "NONE" | "EXIT_ONLY" | "RETURN_ONLY" | "BOTH",
        }
      : null,
    activeQr: activeQr
      ? {
          passId: activeQr.id,
          expiresAt: activeQr.expiresAt?.toISOString() ?? "",
        }
      : null,
    approvalProgress,
    recentActivity,
  };
}

async function loadApprovalProgress(leaveRequestId: string): Promise<ApprovalStep[]> {
  const approvals = await leaveApprovalRepository.findByLeaveRequestId(leaveRequestId);
  return approvals.map((a) => ({
    stepKey: a.stepKey,
    stepOrder: a.stepOrder,
    decision: a.decision,
    label: STEP_LABELS[a.stepKey] ?? a.stepKey.toLowerCase().replace(/_/g, " "),
    actedAt: a.actedAt?.toISOString() ?? null,
  }));
}

async function getStaffStats(
  currentUser: CurrentUser,
  status?: LeaveRequestStatus,
  period: AnalyticsPeriod = "30d",
  customStartDate?: string | Date,
  customEndDate?: string | Date
): Promise<StaffDashboardStats> {
  const { startDate, endDate, isBounded } = resolveAnalyticsRange(
    period,
    customStartDate,
    customEndDate
  );

  // HOSTEL-scoped staff see only stats for their hostels; no scopes = ALL.
  const hostelIds =
    isStaffScopeRestricted(currentUser) ? getScopedHostelIds(currentUser) : undefined;

  const rangeStart = isBounded ? startDate : undefined;
  const rangeEnd = isBounded ? endDate : undefined;

  const [
    pendingStats,
    locationAndUserStats,
    leaveStats,
    recentApprovalsCount,
    leaveTypeBreakdown,
    averageApprovalTime,
    activeQrCount,
    movementEventCount,
    leavesRaw,
    approvalsRaw,
  ] = await Promise.all([
    leaveApprovalAnalyticsRepository.countPendingStats({ hostelIds }),
    staffMetricsRepository.getLocationAndUserStats(hostelIds),
    leaveRepository.countStatusStats(hostelIds, undefined, rangeStart, rangeEnd),
    leaveApprovalAnalyticsRepository.countRecent(startDate, hostelIds, undefined, rangeEnd),
    leaveRepository.countByLeaveType(hostelIds, status, undefined, rangeStart, rangeEnd),
    leaveApprovalAnalyticsRepository.averageApprovalTime(startDate, hostelIds, undefined, rangeEnd),
    qrPassRepository.countActive(hostelIds),
    movementEventRepository.countRecent(startDate, hostelIds, undefined, rangeEnd),
    leaveRepository.countByDateRange(startDate, endDate, status, hostelIds),
    leaveApprovalAnalyticsRepository.countByDateRange(startDate, endDate, hostelIds),
  ]);

  const leavesTrend = isBounded
    ? fillDateRange(startDate, endDate, leavesRaw)
    : leavesRaw.map((r) => ({ date: r.date, value: r.count }));

  const approvalsTrend = isBounded
    ? fillDateRange(startDate, endDate, approvalsRaw)
    : approvalsRaw.map((r) => ({ date: r.date, value: r.count }));

  return {
    totalStudents: locationAndUserStats.total,
    activeStudents: locationAndUserStats.active,
    inHostel: locationAndUserStats.inHostel,
    studentsOnLeave: locationAndUserStats.outsideHostel,
    pendingApprovals: pendingStats.pendingLeaves,
    pendingExtensions: pendingStats.pendingExtensions,
    overdueStudents: locationAndUserStats.overdue,
    studentsOutside: locationAndUserStats.outsideHostel,
    totalUsers: locationAndUserStats.totalUsers,
    totalLeaves: leaveStats.total,
    approvedLeaves: leaveStats.approved,
    notAvailedLeaves: leaveStats.notAvailed ?? 0,
    rejectedLeaves: leaveStats.rejected,
    expiredLeaves: leaveStats.expired,
    completedLeaves: leaveStats.completed,
    cancelledLeaves: leaveStats.cancelled,
    overdueLeaves: leaveStats.overdue ?? 0,
    recentApprovalsCount,
    averageApprovalHours: averageApprovalTime,
    activeQrPasses: activeQrCount,
    movementEvents: movementEventCount,
    leaveTypeBreakdown,
    leavesLast7Days: leavesTrend,
    leavesLast30Days: leavesTrend,
    approvalsLast7Days: approvalsTrend,
  };
}
