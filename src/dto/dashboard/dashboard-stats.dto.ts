export type ApprovalStep = {
  stepKey: string;
  stepOrder: number;
  decision: string;
  label: string;
  actedAt: string | null;
};

export type Activity = {
  type: string;
  description: string;
  timestamp: string;
};

export type StudentDashboardStats = {
  pendingLeaves: number;
  approvedLeaves: number;
  activeLeave: {
    id: string;
    leaveType: string;
    startAt: string;
    endAt: string;
    status: string;
    qrMode?: "NONE" | "EXIT_ONLY" | "RETURN_ONLY" | "BOTH" | "DAILY_RECURRING";
  } | null;
  /** Earliest APPROVED leave that starts in the future (contract §6). */
  upcomingLeave: {
    id: string;
    leaveType: string;
    startAt: string;
    endAt: string;
    status: string;
    qrMode?: "NONE" | "EXIT_ONLY" | "RETURN_ONLY" | "BOTH" | "DAILY_RECURRING";
  } | null;
  currentLocation: string;
  /**
   * The ACTIVE pass of the current leave. The QR renders server-side via
   * /api/v1/qr/{passId}/image — no credential material is exposed here.
   */
  activeQr: {
    passId: string;
    expiresAt: string;
  } | null;
  approvalProgress: ApprovalStep[] | null;
  recentActivity: Activity[];
};

export type TimeSeriesPoint = {
  date: string;
  value: number;
};

export type StaffDashboardStats = {
  totalStudents: number;
  activeStudents: number;
  inHostel?: number;
  studentsOnLeave: number;
  pendingApprovals: number;
  pendingExtensions: number;
  overdueStudents: number;
  studentsOutside: number;
  totalUsers: number;
  totalLeaves: number;
  approvedLeaves: number;
  notAvailedLeaves?: number;
  rejectedLeaves: number;
  expiredLeaves: number;
  completedLeaves: number;
  cancelledLeaves: number;
  overdueLeaves?: number;
  recentApprovalsCount: number;
  averageApprovalHours: number | null;
  activeQrPasses: number;
  movementEvents: number;
  leaveTypeBreakdown: Array<{
    name: string;
    count: number;
    color?: string | null;
  }>;
  leavesLast7Days: TimeSeriesPoint[];
  leavesLast30Days: TimeSeriesPoint[];
  approvalsLast7Days: TimeSeriesPoint[];
};

export type DashboardStats = StudentDashboardStats | StaffDashboardStats;
