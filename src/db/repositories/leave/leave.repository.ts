import type { InferInsertModel, InferSelectModel } from "drizzle-orm";
import { and, asc, desc, eq, exists, gt, gte, ilike, inArray, isNotNull, isNull, lt, lte, ne, notExists, or, sql } from "drizzle-orm";

import { LEAVE_APPROVAL_DECISION } from "@/constants/leave/leave-approval-decision";
import { LEAVE_REQUEST_STATUS } from "@/constants/leave/leave-status";
import { QR_MODE } from "@/constants/leave/qr-mode";
import { hostels, leaveApprovalParentDetails, leaveApprovals, leaveExtensions, leaveRequests, leaveTypes, qrPasses, students, users } from "@/db";
import { startOfDayIst } from "@/lib/date-utils";
import { db } from "@/lib/db";
import { PersistenceError } from "@/lib/errors";

import { buildNotHasActivePendingExtensionCondition, isOverdueInIstCondition } from "./leave-extension.repository";

type LeaveDbClient = Pick<typeof db, "insert" | "select" | "update">;

export type LeaveRequest = InferSelectModel<typeof leaveRequests>;
export type NewLeaveRequest = InferInsertModel<
	typeof leaveRequests
>;

export type LeaveWithRelations = {
  leave: LeaveRequest;
  student: typeof students.$inferSelect | null;
  user: typeof users.$inferSelect | null;
  leaveType: typeof leaveTypes.$inferSelect | null;
  hostel?: typeof hostels.$inferSelect | null;
};

export type OverlappingLeave = {
  leave: LeaveRequest;
  leaveType: typeof leaveTypes.$inferSelect | null;
};

import type { LeaveRequestStatus } from "@/constants/leave/leave-status";

export type LeaveFilters = {
  studentId?: string;
  status?: LeaveRequestStatus | string;
  statuses?: LeaveRequestStatus[];
  leaveTypeId?: string;
  hostelId?: string;
  startDate?: Date;
  endDate?: Date;
  search?: string;
  /** Restrict to students whose user belongs to one of these hostels. */
  hostelIds?: string[];
  page: number;
  limit: number;
  sortBy?: string;
  sortOrder?: "asc" | "desc";
};

export type PaginatedResult<T> = {
  items: T[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
};

export const leaveRepository = {
	async create(
		input: NewLeaveRequest,
		dbClient: LeaveDbClient = db
	): Promise<LeaveRequest> {
		const rows = await dbClient
			.insert(leaveRequests)
			.values(input)
			.returning();

		return rows[0]!;
	},

	async nextRequestNumber(
		dbClient: Pick<typeof db, "execute"> = db
	): Promise<string> {
		const result = await dbClient.execute(
			sql`SELECT nextval('leave_request_number_seq') AS value`
		);
		const row = (result.rows as Array<{ value: string | number }>)[0];

		if (!row) {
			throw new PersistenceError(
				"leave_request_number_seq returned no value"
			);
		}

		return `LR-${row.value}`;
	},

	async findById(id: string, dbClient: Pick<typeof db, "select"> = db): Promise<LeaveRequest | null> {
		const rows = await dbClient
			.select()
			.from(leaveRequests)
			.where(eq(leaveRequests.id, id))
			.limit(1);

		return rows[0] ?? null;
	},

	async findByIdForUpdate(id: string, dbClient: Pick<typeof db, "select"> = db): Promise<LeaveRequest | null> {
		const rows = await dbClient
			.select()
			.from(leaveRequests)
			.where(eq(leaveRequests.id, id))
			.limit(1)
			.for("update");

		return rows[0] ?? null;
	},

	async findOverlappingLeaves(
		studentId: string,
		startAt: Date,
		endAt: Date,
		options: {
			dbClient?: Pick<typeof db, "select">;
			excludeLeaveRequestId?: string;
		} = {}
	): Promise<OverlappingLeave[]> {
		const { dbClient = db, excludeLeaveRequestId } = options;

		const rows = await dbClient
			.select({ leave: leaveRequests, leaveType: leaveTypes })
			.from(leaveRequests)
			.innerJoin(leaveTypes, eq(leaveRequests.leaveTypeId, leaveTypes.id))
			.where(
				and(
					eq(leaveRequests.studentId, studentId),
					inArray(leaveRequests.status, [
						LEAVE_REQUEST_STATUS.PENDING,
						LEAVE_REQUEST_STATUS.APPROVED,
						LEAVE_REQUEST_STATUS.NOT_AVAILED,
						LEAVE_REQUEST_STATUS.OVERDUE,
					]),
					gte(leaveRequests.endAt, startAt),
					lte(leaveRequests.startAt, endAt),
					...(excludeLeaveRequestId
						? [ne(leaveRequests.id, excludeLeaveRequestId)]
						: [])
				)
			)
			.orderBy(leaveRequests.startAt);

		return rows;
	},

	async updateById(
  id: string,
  values: Partial<NewLeaveRequest>,
  dbClient: Pick<typeof db, "update"> = db
): Promise<LeaveRequest | null> {
  const rows = await dbClient
    .update(leaveRequests)
    .set(values)
    .where(
      eq(leaveRequests.id, id)
    )
    .returning();

  return rows[0] ?? null;
},
	async updateCurrentStep(
		id: string,
		currentStepKey: string | null,
		currentStepOrder: number | null,
		dbClient: Pick<typeof db, "update"> = db
	): Promise<LeaveRequest | null> {
		const rows = await dbClient
			.update(leaveRequests)
			.set({ currentStepKey, currentStepOrder })
			.where(eq(leaveRequests.id, id))
			.returning();

		return rows[0] ?? null;
	},

	async findLeavesWithExpiredParentApproval(
		before: Date = new Date(),
		dbClient: Pick<typeof db, "select"> = db,
		limit?: number
	): Promise<LeaveRequest[]> {
		const query = dbClient
			.select()
			.from(leaveRequests)
			.where(
				and(
					eq(leaveRequests.status, LEAVE_REQUEST_STATUS.PENDING),
					exists(
						dbClient
							.select({ id: leaveApprovals.id })
							.from(leaveApprovals)
							.innerJoin(
								leaveApprovalParentDetails,
								eq(leaveApprovalParentDetails.approvalId, leaveApprovals.id)
							)
							.where(
								and(
									eq(leaveApprovals.leaveRequestId, leaveRequests.id),
									eq(leaveApprovals.decision, LEAVE_APPROVAL_DECISION.PENDING),
									isNull(leaveApprovals.actedAt),
									isNotNull(leaveApprovalParentDetails.tokenExpiresAt),
									gt(
										leaveApprovalParentDetails.tokenExpiresAt,
										new Date("2020-01-01")
									),
									lte(leaveApprovalParentDetails.tokenExpiresAt, before)
								)
							)
					)
				)
			)
			.orderBy(leaveRequests.createdAt);

		const rows = limit ? await query.limit(limit) : await query;

		return rows;
	},

	async hasExpiredParentApproval(
		leaveId: string,
		before: Date = new Date(),
		dbClient: Pick<typeof db, "select"> = db
	): Promise<boolean> {
		const rows = await dbClient
			.select({ id: leaveRequests.id })
			.from(leaveRequests)
			.where(
				and(
					eq(leaveRequests.id, leaveId),
					eq(leaveRequests.status, LEAVE_REQUEST_STATUS.PENDING),
					exists(
						dbClient
							.select({ id: leaveApprovals.id })
							.from(leaveApprovals)
							.innerJoin(
								leaveApprovalParentDetails,
								eq(leaveApprovalParentDetails.approvalId, leaveApprovals.id)
							)
							.where(
								and(
									eq(leaveApprovals.leaveRequestId, leaveRequests.id),
									eq(leaveApprovals.decision, LEAVE_APPROVAL_DECISION.PENDING),
									isNull(leaveApprovals.actedAt),
									isNotNull(leaveApprovalParentDetails.tokenExpiresAt),
									gt(
										leaveApprovalParentDetails.tokenExpiresAt,
										new Date("2020-01-01")
									),
									lte(leaveApprovalParentDetails.tokenExpiresAt, before)
								)
							)
					)
				)
			)
			.limit(1);

		return rows.length > 0;
	},

	async findExpiredLeaves(
		before: Date,
		dbClient: Pick<typeof db, "select"> = db,
		limit?: number
	): Promise<LeaveRequest[]> {
		const query = dbClient
			.select()
			.from(leaveRequests)
			.innerJoin(leaveTypes, eq(leaveRequests.leaveTypeId, leaveTypes.id))
			.leftJoin(qrPasses, eq(qrPasses.leaveRequestId, leaveRequests.id))
			.where(
				and(
					or(
						eq(leaveRequests.status, LEAVE_REQUEST_STATUS.APPROVED),
						eq(leaveRequests.status, LEAVE_REQUEST_STATUS.NOT_AVAILED),
						eq(leaveRequests.status, LEAVE_REQUEST_STATUS.PENDING)
					),
					lt(leaveRequests.endAt, startOfDayIst(before)),
					isNull(leaveRequests.actualReturnAt),
					// EXPIRED = approved/not-availed but never checked out (or pending past endAt).
					// Exclude non-QR leaves (auto-COMPLETE, T16) and APPROVED RETURN_ONLY /
					// LATE_ENTRY leaves (those go to OVERDUE instead if not scanned).
					ne(leaveTypes.qrMode, QR_MODE.NONE),
					or(
						eq(leaveRequests.status, LEAVE_REQUEST_STATUS.PENDING),
						and(
							ne(leaveTypes.qrMode, QR_MODE.RETURN_ONLY),
							ne(leaveTypes.code, "LATE_ENTRY"),
							ne(leaveTypes.code, "LATE_STAY_COLLEGE")
						)
					),
					isNull(qrPasses.firstScanAt)
				)
			)
			.orderBy(leaveRequests.endAt);

		const rows = limit ? await query.limit(limit) : await query;

		return rows.map((row) => row.leave_requests);
	},

	/**
	 * Contract T16: APPROVED non-QR leaves have no movement to reconcile, so
	 * once their window ends they auto-COMPLETE (EXPIRED is the wrong end
	 * state). A leave with a PENDING extension is excluded — the extension
	 * may still be approved to widen the window.
	 */
async findAutoCompleteDueNonQrLeaves(
		before: Date,
		dbClient: Pick<typeof db, "select"> = db,
		limit?: number
	): Promise<LeaveRequest[]> {
		const query = dbClient
			.select()
			.from(leaveRequests)
			.innerJoin(leaveTypes, eq(leaveRequests.leaveTypeId, leaveTypes.id))
			.where(
				and(
					eq(leaveRequests.status, LEAVE_REQUEST_STATUS.APPROVED),
					isOverdueInIstCondition(leaveRequests.endAt, before),
					isNull(leaveRequests.actualReturnAt),
					eq(leaveTypes.qrMode, QR_MODE.NONE),
					notExists(
						dbClient
							.select()
							.from(leaveExtensions)
							.where(
								and(
									eq(leaveExtensions.leaveRequestId, leaveRequests.id),
									eq(leaveExtensions.status, LEAVE_REQUEST_STATUS.PENDING)
								)
							)
					)
				)
			)
			.orderBy(leaveRequests.endAt);

		const rows = limit ? await query.limit(limit) : await query;

		return rows.map((row) => row.leave_requests);
	},

	async findOverdueLeaves(
		before: Date,
		dbClient: Pick<typeof db, "select"> = db,
		limit?: number
	): Promise<LeaveRequest[]> {
		const query = dbClient
			.select()
			.from(leaveRequests)
			.innerJoin(leaveTypes, eq(leaveRequests.leaveTypeId, leaveTypes.id))
			.innerJoin(students, eq(leaveRequests.studentId, students.id))
			.innerJoin(qrPasses, eq(qrPasses.leaveRequestId, leaveRequests.id))
			.where(
				and(
					eq(leaveRequests.status, LEAVE_REQUEST_STATUS.APPROVED),
					isOverdueInIstCondition(leaveRequests.endAt, before),
					isNull(leaveRequests.actualReturnAt),
					ne(students.currentLocationState, "IN_HOSTEL"),
					// OVERDUE = checked out for this leave (QR first-scanned) OR
					// RETURN_ONLY / LATE_ENTRY (already outside hostel on approval),
					// and not returned (pass not closed) after endAt passed in IST.
					or(
						isNotNull(qrPasses.firstScanAt),
						eq(leaveTypes.qrMode, QR_MODE.RETURN_ONLY),
						eq(leaveTypes.code, "LATE_ENTRY"),
						eq(leaveTypes.code, "LATE_STAY_COLLEGE")
					),
					isNull(qrPasses.closedAt),
					// A student with an active pending extension cannot go to overdue
					// until it is rejected or its parent link has expired.
					buildNotHasActivePendingExtensionCondition(dbClient, before)
				)
			)
			.orderBy(leaveRequests.endAt);

		const rows = limit ? await query.limit(limit) : await query;

		return rows.map((row) => row.leave_requests);
	},

	async findNotAvailedCandidates(
		asOf: Date,
		dbClient: Pick<typeof db, "select"> = db,
		limit?: number
	): Promise<LeaveRequest[]> {
		const query = dbClient
			.select()
			.from(leaveRequests)
			.innerJoin(leaveTypes, eq(leaveRequests.leaveTypeId, leaveTypes.id))
			.innerJoin(students, eq(leaveRequests.studentId, students.id))
			.leftJoin(qrPasses, eq(qrPasses.leaveRequestId, leaveRequests.id))
			.where(
				and(
					eq(leaveRequests.status, LEAVE_REQUEST_STATUS.APPROVED),
					lte(leaveRequests.startAt, asOf),
					gte(leaveRequests.endAt, asOf),
					isNull(leaveRequests.actualReturnAt),
					isNull(qrPasses.firstScanAt),
					eq(students.currentLocationState, "IN_HOSTEL"),
					ne(leaveTypes.qrMode, QR_MODE.NONE),
					ne(leaveTypes.qrMode, QR_MODE.RETURN_ONLY),
					ne(leaveTypes.qrMode, QR_MODE.DAILY_RECURRING),
					ne(leaveTypes.code, "LATE_ENTRY"),
					ne(leaveTypes.code, "LATE_STAY_COLLEGE")
				)
			)
			.orderBy(leaveRequests.startAt);

		const rows = limit ? await query.limit(limit) : await query;

		return rows.map((row) => row.leave_requests);
	},

  async findByFilters(
    filters: LeaveFilters,
    dbClient: Pick<typeof db, "select"> = db
  ): Promise<PaginatedResult<LeaveWithRelations>> {
    const conditions: ReturnType<typeof and>[] = [];

    if (filters.studentId) {
      conditions.push(eq(leaveRequests.studentId, filters.studentId));
    }
    if (filters.statuses && filters.statuses.length > 0) {
      conditions.push(inArray(leaveRequests.status, filters.statuses));
    } else if (filters.status) {
      const raw = String(filters.status);
      if (raw.includes(",")) {
        const list = raw.split(",").map((s) => s.trim()) as LeaveRequestStatus[];
        conditions.push(inArray(leaveRequests.status, list));
      } else {
        conditions.push(eq(leaveRequests.status, filters.status as LeaveRequestStatus));
      }
    }
    if (filters.leaveTypeId) {
      conditions.push(eq(leaveRequests.leaveTypeId, filters.leaveTypeId));
    }
    if (filters.hostelId) {
      conditions.push(eq(leaveRequests.hostelId, filters.hostelId));
    }
    if (filters.startDate) {
      conditions.push(gte(leaveRequests.startAt, filters.startDate));
    }
    if (filters.endDate) {
      conditions.push(lte(leaveRequests.endAt, filters.endDate));
    }
    if (filters.search) {
      const searchPattern = `%${filters.search}%`;
      conditions.push(
        or(
          ilike(leaveRequests.requestNumber, searchPattern),
          ilike(users.fullName, searchPattern),
          ilike(students.rollNumber, searchPattern)
        )
      );
    }
    if (filters.hostelIds?.length) {
      conditions.push(inArray(leaveRequests.hostelId, filters.hostelIds));
    }

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const countQuery = dbClient
      .select({ count: sql<number>`count(*)` })
      .from(leaveRequests);

    const countResult = filters.search
      ? await countQuery
          .leftJoin(students, eq(leaveRequests.studentId, students.id))
          .leftJoin(users, eq(students.userId, users.id))
          .where(whereClause)
      : await countQuery.where(whereClause);

    const total = Number(countResult[0]?.count ?? 0);
    const totalPages = Math.ceil(total / filters.limit);

    const orderByColumn =
      filters.sortBy === "startAt" ? leaveRequests.startAt :
      filters.sortBy === "endAt" ? leaveRequests.endAt :
      filters.sortBy === "status" ? leaveRequests.status :
      filters.sortBy === "requestNumber" ? leaveRequests.requestNumber :
      leaveRequests.createdAt;
    const orderByDirection = filters.sortOrder === "asc" ? asc : desc;

    const rows = await dbClient
      .select({
        leave: leaveRequests,
        student: students,
        user: users,
        leaveType: leaveTypes,
        hostel: hostels,
      })
      .from(leaveRequests)
      .leftJoin(students, eq(leaveRequests.studentId, students.id))
      .leftJoin(users, eq(students.userId, users.id))
      .leftJoin(leaveTypes, eq(leaveRequests.leaveTypeId, leaveTypes.id))
      .leftJoin(hostels, eq(leaveRequests.hostelId, hostels.id))
      .where(whereClause)
      .orderBy(orderByDirection(orderByColumn))
      .limit(filters.limit)
      .offset((filters.page - 1) * filters.limit);

    return {
      items: rows.map((row) => ({
        leave: row.leave,
        student: row.student?.id ? row.student : null,
        user: row.user?.id ? { ...row.user, clerkId: null } : null,
        leaveType: row.leaveType?.id ? { ...row.leaveType, formSchema: null as any } : null,
        hostel: row.hostel?.id ? row.hostel : null,
      })),
      total,
      page: filters.page,
      limit: filters.limit,
      totalPages,
    };
  },

  async findByIdWithRelations(
    id: string,
    dbClient: Pick<typeof db, "select"> = db
  ): Promise<LeaveWithRelations | null> {
    const rows = await dbClient
      .select()
      .from(leaveRequests)
      .leftJoin(students, eq(leaveRequests.studentId, students.id))
      .leftJoin(users, eq(students.userId, users.id))
      .leftJoin(leaveTypes, eq(leaveRequests.leaveTypeId, leaveTypes.id))
      .leftJoin(hostels, eq(leaveRequests.hostelId, hostels.id))
      .where(eq(leaveRequests.id, id))
      .limit(1);

    if (rows.length === 0) return null;

    const row = rows[0]!;
    return {
      leave: row.leave_requests,
      student: row.students ?? null,
      user: row.users ? { ...row.users, clerkId: null } : null,
      leaveType: row.leave_types ?? null,
      hostel: row.hostels ?? null,
    };
  },

  async countByLeaveType(
    hostelIds?: string[],
    status?: LeaveRequestStatus,
    dbClient: Pick<typeof db, "select"> = db,
    startDate?: Date,
    endDate?: Date
  ): Promise<Array<{ name: string; count: number; color: string | null }>> {
    const conditions: ReturnType<typeof and>[] = [];
    if (status) {
      conditions.push(eq(leaveRequests.status, status));
    }
    if (startDate) {
      conditions.push(gte(leaveRequests.createdAt, startDate));
    }
    if (endDate) {
      conditions.push(lte(leaveRequests.createdAt, endDate));
    }
    if (hostelIds?.length) {
      conditions.push(inArray(leaveRequests.hostelId, hostelIds));
      const rows = await dbClient
        .select({
          name: leaveTypes.name,
          count: sql<number>`count(*)`,
          uiConfig: leaveTypes.uiConfig,
        })
        .from(leaveRequests)
        .innerJoin(leaveTypes, eq(leaveRequests.leaveTypeId, leaveTypes.id))
        .leftJoin(students, eq(leaveRequests.studentId, students.id))
        .leftJoin(users, eq(students.userId, users.id))
        .where(and(...conditions))
        .groupBy(leaveTypes.id, leaveTypes.name, leaveTypes.uiConfig);

      return rows.map((row) => {
        const uiConfig = row.uiConfig as { color?: string } | null;
        return {
          name: row.name,
          count: Number(row.count ?? 0),
          color: typeof uiConfig?.color === "string" ? uiConfig.color : null,
        };
      });
    }

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;
    const rows = await dbClient
      .select({
        name: leaveTypes.name,
        count: sql<number>`count(*)`,
        uiConfig: leaveTypes.uiConfig,
      })
      .from(leaveRequests)
      .innerJoin(leaveTypes, eq(leaveRequests.leaveTypeId, leaveTypes.id))
      .where(whereClause)
      .groupBy(leaveTypes.id, leaveTypes.name, leaveTypes.uiConfig);

    return rows.map((row) => {
      const uiConfig = row.uiConfig as { color?: string } | null;
      return {
        name: row.name,
        count: Number(row.count ?? 0),
        color: typeof uiConfig?.color === "string" ? uiConfig.color : null,
      };
    });
  },

  async countByStatus(
    status: LeaveRequestStatus,
    hostelIds?: string[],
    dbClient: Pick<typeof db, "select"> = db
  ): Promise<number> {
    const conditions: ReturnType<typeof and>[] = [eq(leaveRequests.status, status)];
    if (hostelIds?.length) {
      conditions.push(inArray(leaveRequests.hostelId, hostelIds));
      const result = await dbClient
        .select({ count: sql<number>`count(*)` })
        .from(leaveRequests)
        .leftJoin(students, eq(leaveRequests.studentId, students.id))
        .leftJoin(users, eq(students.userId, users.id))
        .where(and(...conditions));
      return Number(result[0]?.count ?? 0);
    }

    const result = await dbClient
      .select({ count: sql<number>`count(*)` })
      .from(leaveRequests)
      .where(and(...conditions));
    return Number(result[0]?.count ?? 0);
  },

  async countByDateRange(
    startDate: Date,
    endDate: Date,
    status?: LeaveRequestStatus,
    hostelIds?: string[],
    dbClient: Pick<typeof db, "select"> = db
  ): Promise<Array<{ date: string; count: number }>> {
    const conditions = [
      gte(leaveRequests.createdAt, startDate),
      lte(leaveRequests.createdAt, endDate),
    ];
    if (status) {
      conditions.push(eq(leaveRequests.status, status));
    }
    if (hostelIds?.length) {
      conditions.push(inArray(leaveRequests.hostelId, hostelIds));
      const rows = await dbClient
        .select({
          date: sql<string>`DATE(${leaveRequests.createdAt})`,
          count: sql<number>`count(*)`,
        })
        .from(leaveRequests)
        .leftJoin(students, eq(leaveRequests.studentId, students.id))
        .leftJoin(users, eq(students.userId, users.id))
        .where(and(...conditions))
        .groupBy(sql`DATE(${leaveRequests.createdAt})`)
        .orderBy(sql`DATE(${leaveRequests.createdAt})`);

      return rows.map((row) => ({ date: row.date, count: Number(row.count ?? 0) }));
    }

    const rows = await dbClient
      .select({
        date: sql<string>`DATE(${leaveRequests.createdAt})`,
        count: sql<number>`count(*)`,
      })
      .from(leaveRequests)
      .where(and(...conditions))
      .groupBy(sql`DATE(${leaveRequests.createdAt})`)
      .orderBy(sql`DATE(${leaveRequests.createdAt})`);

    return rows.map((row) => ({ date: row.date, count: Number(row.count ?? 0) }));
  },

  async countAll(
    hostelIds?: string[],
    dbClient: Pick<typeof db, "select"> = db,
    startDate?: Date,
    endDate?: Date
  ): Promise<number> {
    const conditions: ReturnType<typeof and>[] = [];
    if (hostelIds?.length) {
      conditions.push(inArray(leaveRequests.hostelId, hostelIds));
    }
    if (startDate) {
      conditions.push(gte(leaveRequests.createdAt, startDate));
    }
    if (endDate) {
      conditions.push(lte(leaveRequests.createdAt, endDate));
    }
    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const result = await dbClient
      .select({ count: sql<number>`count(*)` })
      .from(leaveRequests)
      .where(whereClause);
    return Number(result[0]?.count ?? 0);
  },
  async countStatusStats(
    hostelIds?: string[],
    dbClient: Pick<typeof db, "select"> = db,
    startDate?: Date,
    endDate?: Date
  ): Promise<{
    total: number;
    approved: number;
    notAvailed: number;
    rejected: number;
    expired: number;
    completed: number;
    cancelled: number;
    overdue: number;
  }> {
    const conditions: ReturnType<typeof and>[] = [];
    if (hostelIds?.length) {
      conditions.push(inArray(leaveRequests.hostelId, hostelIds));
    }
    if (startDate) {
      conditions.push(gte(leaveRequests.createdAt, startDate));
    }
    if (endDate) {
      conditions.push(lte(leaveRequests.createdAt, endDate));
    }

    const query = dbClient
      .select({
        total: sql<number>`count(*)`,
        approved: sql<number>`count(*) filter (where ${leaveRequests.status} = ${LEAVE_REQUEST_STATUS.APPROVED})`,
        notAvailed: sql<number>`count(*) filter (where ${leaveRequests.status} = ${LEAVE_REQUEST_STATUS.NOT_AVAILED})`,
        rejected: sql<number>`count(*) filter (where ${leaveRequests.status} = ${LEAVE_REQUEST_STATUS.REJECTED})`,
        expired: sql<number>`count(*) filter (where ${leaveRequests.status} = ${LEAVE_REQUEST_STATUS.EXPIRED})`,
        completed: sql<number>`count(*) filter (where ${leaveRequests.status} = ${LEAVE_REQUEST_STATUS.COMPLETED})`,
        cancelled: sql<number>`count(*) filter (where ${leaveRequests.status} = ${LEAVE_REQUEST_STATUS.CANCELLED})`,
        overdue: sql<number>`count(*) filter (where ${leaveRequests.status} = ${LEAVE_REQUEST_STATUS.OVERDUE})`,
      })
      .from(leaveRequests);

    const result = conditions.length > 0
      ? await query.where(and(...conditions))
      : await query;

    const row = result[0];
    return {
      total: Number(row?.total ?? 0),
      approved: Number(row?.approved ?? 0),
      notAvailed: Number(row?.notAvailed ?? 0),
      rejected: Number(row?.rejected ?? 0),
      expired: Number(row?.expired ?? 0),
      completed: Number(row?.completed ?? 0),
      cancelled: Number(row?.cancelled ?? 0),
      overdue: Number(row?.overdue ?? 0),
    };
  },

  /**
   * Approved leaves where the student stayed in the hostel (NOT_AVAILED),
   * scoped to the given hostels for staff roles.
   */
  async findNotAvailedLeaves(
    opts: { hostelIds?: string[]; limit?: number; offset?: number } = {},
    dbClient: Pick<typeof db, "select"> = db
  ): Promise<
    Array<{
      id: string;
      studentId: string;
      status: string;
      studentName: string | null;
      studentRollNumber: string | null;
      roomNumber: string | null;
      hostelId: string | null;
      hostelName: string | null;
      leaveTypeId: string;
      leaveTypeName: string | null;
      requestNumber: string | null;
      leaveStartAt: Date | null;
      leaveEndAt: Date | null;
      approvedAt: Date | null;
    }>
  > {
    const conditions: ReturnType<typeof and>[] = [
      eq(leaveRequests.status, LEAVE_REQUEST_STATUS.NOT_AVAILED),
    ];
    if (opts.hostelIds?.length) {
      conditions.push(inArray(users.hostelId, opts.hostelIds));
    }

    return dbClient
      .select({
        id: leaveRequests.id,
        studentId: leaveRequests.studentId,
        status: leaveRequests.status,
        studentName: users.fullName,
        studentRollNumber: students.rollNumber,
        roomNumber: students.roomNumber,
        hostelId: users.hostelId,
        hostelName: hostels.name,
        leaveTypeId: leaveRequests.leaveTypeId,
        leaveTypeName: leaveTypes.name,
        requestNumber: leaveRequests.requestNumber,
        leaveStartAt: leaveRequests.startAt,
        leaveEndAt: leaveRequests.endAt,
        approvedAt: leaveRequests.approvedAt,
      })
      .from(leaveRequests)
      .leftJoin(leaveTypes, eq(leaveRequests.leaveTypeId, leaveTypes.id))
      .leftJoin(students, eq(leaveRequests.studentId, students.id))
      .leftJoin(users, eq(students.userId, users.id))
      .leftJoin(hostels, eq(users.hostelId, hostels.id))
      .where(and(...conditions))
      .orderBy(asc(leaveRequests.startAt))
      .limit(opts.limit ?? 200)
      .offset(opts.offset ?? 0);
  },

  /**
   * Lightweight count of NOT_AVAILED leaves for nav badges, scoped to the
   * given hostels when provided.
   */
  async countNotAvailedLeaves(
    opts: { hostelIds?: string[] } = {},
    dbClient: Pick<typeof db, "select"> = db
  ): Promise<number> {
    const conditions: ReturnType<typeof and>[] = [
      eq(leaveRequests.status, LEAVE_REQUEST_STATUS.NOT_AVAILED),
    ];
    if (opts.hostelIds?.length) {
      conditions.push(inArray(users.hostelId, opts.hostelIds));
    }

    const base = dbClient
      .select({ count: sql<number>`count(*)` })
      .from(leaveRequests);

    const rows = opts.hostelIds?.length
      ? await base
          .leftJoin(students, eq(leaveRequests.studentId, students.id))
          .leftJoin(users, eq(students.userId, users.id))
          .where(and(...conditions))
      : await base.where(and(...conditions));

    return Number(rows[0]?.count ?? 0);
  },
};

export default leaveRepository;
