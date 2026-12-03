import type { InferInsertModel, InferSelectModel } from "drizzle-orm";
import { and, asc, eq, gte, inArray, isNotNull, isNull, lte, ne, or, sql } from "drizzle-orm";

import { LEAVE_REQUEST_STATUS } from "@/constants/leave/leave-status";
import { QR_STATUS } from "@/constants/movement/qr-status";
import type { QrType } from "@/constants/movement/qr-type";
import { hostels, leaveRequests, leaveTypes, qrPasses, students, users } from "@/db";
import { buildNotHasActivePendingExtensionCondition, isOverdueInIstCondition } from "@/db/repositories/leave/leave-extension.repository";
import { db } from "@/lib/db";

export type QrPass = InferSelectModel<typeof qrPasses>;
export type NewQrPass = InferInsertModel<typeof qrPasses>;

type QrPassDbClient = Pick<typeof db, "insert" | "select" | "update">;

export const qrPassRepository = {
	async create(
		input: NewQrPass,
		dbClient: QrPassDbClient = db
	): Promise<QrPass> {
		const rows = await dbClient
			.insert(qrPasses)
			.values(input)
			.returning();

		return rows[0]!;
	},

	async regenerate(
		id: string,
		input: {
			tokenHash: string;
			qrType: QrType;
			validFrom?: Date | null;
			expiresAt: Date | null;
			/** Encrypted pass token envelope — replaces the old one (only used to repair/re-issue passes). */
			tokenEnc?: string;
		},
		dbClient: QrPassDbClient = db
	): Promise<QrPass> {
		const setData: Partial<NewQrPass> = {
			tokenHash: input.tokenHash,
			qrType: input.qrType,
			status: QR_STATUS.ACTIVE,
			validFrom: input.validFrom ?? null,
			expiresAt: input.expiresAt,
			generatedAt: new Date(),
			firstScanAt: null,
			closedAt: null,
			invalidatedAt: null,
		};

		if (input.tokenEnc !== undefined) {
			setData.tokenEnc = input.tokenEnc;
		}

		const rows = await dbClient
			.update(qrPasses)
			.set(setData)
			.where(eq(qrPasses.id, id))
			.returning();

		return rows[0]!;
	},

	async rotateToken(
		id: string,
		input: {
			tokenHash: string;
			tokenEnc: string;
		},
		dbClient: QrPassDbClient = db
	): Promise<QrPass> {
		const rows = await dbClient
			.update(qrPasses)
			.set({
				tokenHash: input.tokenHash,
				tokenEnc: input.tokenEnc,
				generatedAt: new Date(),
			})
			.where(eq(qrPasses.id, id))
			.returning();

		return rows[0]!;
	},

	async findById(
		id: string,
		dbClient: Pick<typeof db, "select"> = db
	): Promise<QrPass | null> {
		const rows = await dbClient
			.select()
			.from(qrPasses)
			.where(eq(qrPasses.id, id))
			.limit(1);

		return rows[0] ?? null;
	},

	async findByLeaveRequestId(
		leaveRequestId: string,
		dbClient: Pick<typeof db, "select"> = db
	): Promise<QrPass | null> {
		const rows = await dbClient
			.select()
			.from(qrPasses)
			.where(eq(qrPasses.leaveRequestId, leaveRequestId))
			.limit(1);

		return rows[0] ?? null;
	},

	async findByStudentId(
		studentId: string,
		dbClient: Pick<typeof db, "select"> = db
	): Promise<QrPass[]> {
		const rows = await dbClient
			.select()
			.from(qrPasses)
			.where(eq(qrPasses.studentId, studentId));

		return rows;
	},

	async findByTokenHash(
		tokenHash: string,
		dbClient: Pick<typeof db, "select"> = db
	): Promise<QrPass | null> {
		const rows = await dbClient
			.select()
			.from(qrPasses)
			.where(eq(qrPasses.tokenHash, tokenHash))
			.limit(1);

		return rows[0] ?? null;
	},



	async updateStatus(
		id: string,
		status: QrPass["status"],
		dbClient: Pick<typeof db, "update"> = db
	): Promise<QrPass | null> {
		const rows = await dbClient
			.update(qrPasses)
			.set({ status })
			.where(eq(qrPasses.id, id))
			.returning();

		return rows[0] ?? null;
	},

	/**
	 * Contract T14: an extended leave's QR window grows with the new end
	 * date (valid_from stays at the original startAt).
	 */
	async updateExpiresAt(
		id: string,
		expiresAt: Date,
		dbClient: Pick<typeof db, "update"> = db
	): Promise<QrPass | null> {
		const rows = await dbClient
			.update(qrPasses)
			.set({ expiresAt })
			.where(eq(qrPasses.id, id))
			.returning();

		return rows[0] ?? null;
	},

  /**
   * Guarded first-scan transition: succeeds only from ACTIVE with no prior
   * scan. Returns null when a concurrent scan/invalidate won the race —
   * callers must treat null as a conflict, never as success. The guard
   * (not just the in-tx re-read) is what serializes simultaneous taps.
   */
  async markAsFirstScanned(
    id: string,
    dbClient: Pick<typeof db, "update"> = db
  ): Promise<QrPass | null> {
    const rows = await dbClient
      .update(qrPasses)
      .set({
        firstScanAt: new Date(),
      })
      .where(
        and(
          eq(qrPasses.id, id),
          eq(qrPasses.status, QR_STATUS.ACTIVE),
          isNull(qrPasses.firstScanAt),
          isNull(qrPasses.closedAt)
        )
      )
      .returning();

    return rows[0] ?? null;
  },

  /**
   * Guarded close transition: succeeds only from ACTIVE. Concurrent
   * close/invalidate yields null — scan paths throw, idempotent manual
   * paths may ignore it.
   */
  async markAsClosed(
    id: string,
    dbClient: Pick<typeof db, "update"> = db
  ): Promise<QrPass | null> {
    const rows = await dbClient
      .update(qrPasses)
      .set({
        closedAt: new Date(),
        status: QR_STATUS.USED,
      })
      .where(
        and(
          eq(qrPasses.id, id),
          eq(qrPasses.status, QR_STATUS.ACTIVE),
          isNull(qrPasses.closedAt)
        )
      )
      .returning();

    return rows[0] ?? null;
  },

  /**
   * Closes an unclosed QR pass regardless of whether its status is ACTIVE or
   * EXPIRED (used by manual return when an overdue pass has expired).
   */
  async forceMarkAsClosed(
    id: string,
    dbClient: Pick<typeof db, "update"> = db
  ): Promise<QrPass | null> {
    const rows = await dbClient
      .update(qrPasses)
      .set({
        closedAt: new Date(),
        status: QR_STATUS.USED,
      })
      .where(and(eq(qrPasses.id, id), isNull(qrPasses.closedAt)))
      .returning();

    return rows[0] ?? null;
  },

  /**
   * Reset firstScanAt for recurring passes after an intermediate daily return,
   * so the next day can initiate a new exit scan while the pass remains ACTIVE.
   */
  async resetFirstScan(
    id: string,
    dbClient: Pick<typeof db, "update"> = db
  ): Promise<QrPass | null> {
    const rows = await dbClient
      .update(qrPasses)
      .set({
        firstScanAt: null,
      })
      .where(
        and(
          eq(qrPasses.id, id),
          eq(qrPasses.status, QR_STATUS.ACTIVE),
          isNull(qrPasses.closedAt)
        )
      )
      .returning();

    return rows[0] ?? null;
  },

	/**
	 * Guarded invalidation for a credential that has never opened a movement
	 * session. Returns null when a concurrent exit consumed it first — the
	 * caller must not report revocation or write audit/outbox state in that
	 * case (the student is now outside on a live session).
	 */
	async invalidate(
		id: string,
		dbClient: Pick<typeof db, "update"> = db
	): Promise<QrPass | null> {
		const rows = await dbClient
			.update(qrPasses)
			.set({
				invalidatedAt: new Date(),
				status: QR_STATUS.INVALIDATED,
			})
			.where(
				and(
					eq(qrPasses.id, id),
					eq(qrPasses.status, QR_STATUS.ACTIVE),
					isNull(qrPasses.firstScanAt)
				)
			)
			.returning();

		return rows[0] ?? null;
  },

	/**
	 * Guarded retirement for the cleanup job: only a never-scanned ACTIVE pass
	 * may become EXPIRED. Without the firstScanAt guard, a cleanup pass racing
	 * an exit could expire the credential after the student left, stranding
	 * the return scan.
	 */
	async expireIfUnused(
		id: string,
		dbClient: Pick<typeof db, "update"> = db
	): Promise<QrPass | null> {
		const rows = await dbClient
			.update(qrPasses)
			.set({ status: QR_STATUS.EXPIRED })
			.where(
				and(
					eq(qrPasses.id, id),
					eq(qrPasses.status, QR_STATUS.ACTIVE),
					isNull(qrPasses.firstScanAt)
				)
			)
			.returning();

		return rows[0] ?? null;
	},

  async findExpired(
    before: Date,
    dbClient: Pick<typeof db, "select"> = db,
    limit?: number
  ): Promise<QrPass[]> {
    const query = dbClient
      .select()
      .from(qrPasses)
      .where(
        and(
          eq(qrPasses.status, QR_STATUS.ACTIVE),
          lte(qrPasses.expiresAt, before),
          // Contract: an open session's return QR must stay alive so an
          // overdue student can still check back in. Only retire passes that
          // were never used for exit.
          isNull(qrPasses.firstScanAt)
        )
      );

    const rows = limit ? await query.limit(limit) : await query;

    return rows;
  },

  /**
   * Contract §2: an open movement session is derived from the pass itself —
   * firstScanAt IS NOT NULL AND closedAt IS NULL (credential still ACTIVE).
   * At most one may exist per student: EXIT is gated on there being none
   * (T4), RETURN must target it, and manual return closes it (T9).
   */
  async findOpenSessionPassForStudent(
    studentId: string,
    dbClient: Pick<typeof db, "select"> = db
  ): Promise<QrPass | null> {
    const rows = await dbClient
      .select()
      .from(qrPasses)
      .where(
        and(
          eq(qrPasses.studentId, studentId),
          eq(qrPasses.status, QR_STATUS.ACTIVE),
          isNotNull(qrPasses.firstScanAt),
          isNull(qrPasses.closedAt)
        )
      )
      .limit(1);

    return rows[0] ?? null;
  },

  /**
   * Contract §2/§7 invariant: at most one currently usable-for-exit movement
   * QR per student. "Usable for exit" = ACTIVE + never first-scanned + inside
   * its window (valid_from <= now <= expires_at). Null window bounds are
   * treated as unconstrained (legacy rows). Future approved leaves hold ACTIVE
   * passes OUTSIDE their window — they do not count as usable.
   */
  async findUsableExitPassForStudent(
    studentId: string,
    excludePassId: string | null | undefined,
    now: Date,
    dbClient: Pick<typeof db, "select"> = db
  ): Promise<QrPass | null> {
    const conditions: ReturnType<typeof and>[] = [
      eq(qrPasses.studentId, studentId),
      eq(qrPasses.status, QR_STATUS.ACTIVE),
      isNull(qrPasses.firstScanAt),
      or(isNull(qrPasses.validFrom), lte(qrPasses.validFrom, now)),
      or(isNull(qrPasses.expiresAt), gte(qrPasses.expiresAt, now)),
    ];

    // Only exclude an id when one exists: `id <> ''` is invalid uuid input
    // (Postgres 22P02) and would 500 the whole generate call on the normal
    // first-pass path where there is nothing to exclude.
    if (excludePassId) {
      conditions.push(ne(qrPasses.id, excludePassId));
    }

    const rows = await dbClient
      .select()
      .from(qrPasses)
      .where(and(...conditions))
      .limit(1);

    return rows[0] ?? null;
  },

  /**
   * Overdue returns: the student checked out (pass first-scanned) but never
   * checked back in (pass not closed) and the leave duration has ended.
   * Scoped to the given hostels for staff roles.
   */
  async findOverdueReturns(
    opts: { hostelIds?: string[]; limit?: number; offset?: number } = {},
    dbClient: Pick<typeof db, "select"> = db
  ): Promise<
    Array<{
      id: string;
      leaveRequestId: string;
      studentId: string;
      qrType: string;
      status: string;
      firstScanAt: Date | null;
      closedAt: Date | null;
      generatedAt: Date;
      expiresAt: Date | null;
      studentName: string | null;
      studentRollNumber: string | null;
      roomNumber: string | null;
      hostelId: string | null;
      hostelName: string | null;
      leaveTypeName: string | null;
      requestNumber: string | null;
      leaveStartAt: Date | null;
      leaveEndAt: Date | null;
    }>
  > {
    const now = new Date();
    const conditions: ReturnType<typeof and>[] = [
      or(isNotNull(qrPasses.firstScanAt), eq(qrPasses.qrType, "LEAVE_RETURN")),
      inArray(leaveRequests.status, [
        LEAVE_REQUEST_STATUS.APPROVED,
        LEAVE_REQUEST_STATUS.OVERDUE,
      ]),
      isNull(qrPasses.closedAt),
      isOverdueInIstCondition(leaveRequests.endAt, now),
      buildNotHasActivePendingExtensionCondition(dbClient, now),
    ];
    if (opts.hostelIds?.length) {
      conditions.push(inArray(users.hostelId, opts.hostelIds));
    }

    // Explicit columns only: credential columns (token_enc) are never
    // selected into bulk read-models.
    const rows = await dbClient
      .select({
        id: qrPasses.id,
        leaveRequestId: qrPasses.leaveRequestId,
        studentId: qrPasses.studentId,
        qrType: qrPasses.qrType,
        status: qrPasses.status,
        firstScanAt: qrPasses.firstScanAt,
        closedAt: qrPasses.closedAt,
        generatedAt: qrPasses.generatedAt,
        expiresAt: qrPasses.expiresAt,
        studentName: users.fullName,
        studentRollNumber: students.rollNumber,
        roomNumber: students.roomNumber,
        hostelId: users.hostelId,
        hostelName: hostels.name,
        leaveTypeName: leaveTypes.name,
        requestNumber: leaveRequests.requestNumber,
        leaveStartAt: leaveRequests.startAt,
        leaveEndAt: leaveRequests.endAt,
      })
      .from(qrPasses)
      .leftJoin(leaveRequests, eq(qrPasses.leaveRequestId, leaveRequests.id))
      .leftJoin(leaveTypes, eq(leaveRequests.leaveTypeId, leaveTypes.id))
      .leftJoin(students, eq(qrPasses.studentId, students.id))
      .leftJoin(users, eq(students.userId, users.id))
      .leftJoin(hostels, eq(users.hostelId, hostels.id))
      .where(and(...conditions))
      .orderBy(asc(leaveRequests.endAt))
      .limit(opts.limit ?? 200)
      .offset(opts.offset ?? 0);

    return rows;
  },

  /**
   * Count of overdue returns — same predicate as findOverdueReturns but
   * selects only COUNT(*) and skips name/type/hostel joins. Powers the
   * sidebar badge, which polls far more often than the list page loads.
   */
  async countOverdueReturns(
    opts: { hostelIds?: string[] } = {},
    dbClient: Pick<typeof db, "select"> = db
  ): Promise<number> {
    const now = new Date();
    const conditions: ReturnType<typeof and>[] = [
      or(isNotNull(qrPasses.firstScanAt), eq(qrPasses.qrType, "LEAVE_RETURN")),
      inArray(leaveRequests.status, [
        LEAVE_REQUEST_STATUS.APPROVED,
        LEAVE_REQUEST_STATUS.OVERDUE,
      ]),
      isNull(qrPasses.closedAt),
      isOverdueInIstCondition(leaveRequests.endAt, now),
      buildNotHasActivePendingExtensionCondition(dbClient, now),
    ];
    if (opts.hostelIds?.length) {
      conditions.push(inArray(users.hostelId, opts.hostelIds));
    }

    const result = await dbClient
      .select({ count: sql<number>`count(*)` })
      .from(qrPasses)
      .leftJoin(leaveRequests, eq(qrPasses.leaveRequestId, leaveRequests.id))
      .leftJoin(students, eq(qrPasses.studentId, students.id))
      .leftJoin(users, eq(students.userId, users.id))
      .where(and(...conditions));

    return Number(result[0]?.count ?? 0);
  },

  async countActive(
    hostelIds?: string[],
    dbClient: Pick<typeof db, "select"> = db
  ): Promise<number> {
    const conditions: ReturnType<typeof and>[] = [eq(qrPasses.status, QR_STATUS.ACTIVE)];
    if (hostelIds?.length) {
      conditions.push(inArray(users.hostelId, hostelIds));
      const result = await dbClient
        .select({ count: sql<number>`count(*)` })
        .from(qrPasses)
        .leftJoin(leaveRequests, eq(qrPasses.leaveRequestId, leaveRequests.id))
        .leftJoin(students, eq(leaveRequests.studentId, students.id))
        .leftJoin(users, eq(students.userId, users.id))
        .where(and(...conditions));
      return Number(result[0]?.count ?? 0);
    }

    const result = await dbClient
      .select({ count: sql<number>`count(*)` })
      .from(qrPasses)
      .where(and(...conditions));
    return Number(result[0]?.count ?? 0);
  },

  async countAll(
    hostelIds?: string[],
    dbClient: Pick<typeof db, "select"> = db,
    startDate?: Date,
    endDate?: Date
  ): Promise<number> {
    const conditions: ReturnType<typeof and>[] = [];
    if (startDate) {
      conditions.push(gte(qrPasses.generatedAt, startDate));
    }
    if (endDate) {
      conditions.push(lte(qrPasses.generatedAt, endDate));
    }

    if (hostelIds?.length) {
      conditions.push(inArray(users.hostelId, hostelIds));
      const result = await dbClient
        .select({ count: sql<number>`count(*)` })
        .from(qrPasses)
        .leftJoin(leaveRequests, eq(qrPasses.leaveRequestId, leaveRequests.id))
        .leftJoin(students, eq(leaveRequests.studentId, students.id))
        .leftJoin(users, eq(students.userId, users.id))
        .where(and(...conditions));
      return Number(result[0]?.count ?? 0);
    }

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;
    const result = await dbClient
      .select({ count: sql<number>`count(*)` })
      .from(qrPasses)
      .where(whereClause);
    return Number(result[0]?.count ?? 0);
  },
};

export default qrPassRepository;
