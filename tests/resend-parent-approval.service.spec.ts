import { describe, it, expect, vi, beforeEach } from "vitest";
import { resendExtensionParentApproval, resendParentApproval } from "@/services/parent/resend-parent-approval.service";
import { LEAVE_APPROVAL_DECISION } from "@/constants/leave/leave-approval-decision";
import { LEAVE_REQUEST_STATUS } from "@/constants/leave/leave-status";
import { WORKFLOW_STEP_KEY } from "@/constants/workflow/workflow-step-key";
import { ROLES } from "@/lib/auth/roles";
import { ConflictError, NotFoundError, TooManyRequestsError, ValidationError } from "@/lib/errors";

vi.mock("@/lib/db", () => {
  const fakeTx = {
    update: vi.fn().mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([]),
      }),
    }),
  };
  return {
    db: {
      transaction: vi.fn(async (cb) => cb(fakeTx)),
    },
  };
});

const mockLeaveFindById = vi.fn();
vi.mock("@/db/repositories/leave/leave.repository", () => ({
  leaveRepository: {
    findById: (...args: any[]) => mockLeaveFindById(...args),
    findByIdForUpdate: (...args: any[]) => mockLeaveFindById(...args),
  },
}));

const mockExtFindById = vi.fn();
vi.mock("@/db/repositories/leave/leave-extension.repository", () => ({
  leaveExtensionRepository: {
    findById: (...args: any[]) => mockExtFindById(...args),
    findByIdForUpdate: (...args: any[]) => mockExtFindById(...args),
  },
}));

const mockApprovalFindByEntityAndDecision = vi.fn();
vi.mock("@/db/repositories/leave/leave-approval.repository", () => ({
  leaveApprovalRepository: {
    findByEntityAndDecision: (...args: any[]) => mockApprovalFindByEntityAndDecision(...args),
  },
}));

const mockParentApprovalFindById = vi.fn();
vi.mock("@/db/repositories/leave/leave-parent-approval.repository", () => ({
  leaveParentApprovalRepository: {
    findById: (...args: any[]) => mockParentApprovalFindById(...args),
  },
}));

vi.mock("@/db/repositories/student/student.repository", () => ({
  studentRepository: {
    findById: vi.fn().mockResolvedValue({ id: "S1", userId: "U1" }),
    findByUserId: vi.fn().mockResolvedValue({ id: "S1" }),
  },
}));

vi.mock("@/db/repositories/user/user.repository", () => ({
  userRepository: {
    findById: vi.fn().mockResolvedValue({ id: "U1", fullName: "Test Student" }),
  },
}));

const mockParentFindById = vi.fn();
vi.mock("@/db/repositories/parent/parent.repository", () => ({
  parentRepository: {
    findById: (...args: any[]) => mockParentFindById(...args),
  },
}));

const mockOutboxPublish = vi.fn();
vi.mock("@/services/outbox/outbox.service", () => ({
  outboxService: {
    publish: (...args: any[]) => mockOutboxPublish(...args),
  },
}));

const mockAuditFindByEntity = vi.fn().mockResolvedValue([]);
vi.mock("@/db/repositories/audit/audit.repository", () => ({
  auditRepository: {
    findByEntity: (...args: any[]) => mockAuditFindByEntity(...args),
  },
}));

const mockAuditRecord = vi.fn();
vi.mock("@/services/audit/audit.service", () => ({
  auditService: {
    record: (...args: any[]) => mockAuditRecord(...args),
  },
}));

describe("resend-parent-approval service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const superAdmin = {
    id: "ADMIN_1",
    role: ROLES.SUPER_ADMIN,
    roles: [ROLES.SUPER_ADMIN],
    email: "admin@scaler.com",
    fullName: "Admin",
  };

  it("successfully resends parent approval for a pending leave", async () => {
    mockLeaveFindById.mockResolvedValue({
      id: "LR1",
      studentId: "S1",
      status: LEAVE_REQUEST_STATUS.PENDING,
      startAt: new Date().toISOString(),
      endAt: new Date().toISOString(),
    });

    mockApprovalFindByEntityAndDecision.mockResolvedValue([
      {
        id: "AP1",
        stepKey: WORKFLOW_STEP_KEY.PARENT_APPROVAL,
        stepOrder: 1,
      },
    ]);

    mockParentApprovalFindById.mockResolvedValue({
      id: "AP1",
      parentDetails: {
        parentId: "P1",
        tokenHash: "hash123",
      },
    });

    const res = await resendParentApproval("LR1", superAdmin as any);

    expect(res.success).toBe(true);
    expect(mockOutboxPublish).toHaveBeenCalledTimes(1);
    expect(mockAuditRecord).toHaveBeenCalledTimes(1);
  });

  it("successfully resends parent approval for a pending extension", async () => {
    mockExtFindById.mockResolvedValue({
      id: "EXT1",
      leaveRequestId: "LR1",
      status: LEAVE_REQUEST_STATUS.PENDING,
      currentStepOrder: 1,
      reason: "Delayed tickets",
      currentEndAt: new Date().toISOString(),
      requestedEndAt: new Date().toISOString(),
    });

    mockLeaveFindById.mockResolvedValue({
      id: "LR1",
      studentId: "S1",
    });

    mockApprovalFindByEntityAndDecision.mockResolvedValue([
      {
        id: "AP_EXT1",
        stepKey: WORKFLOW_STEP_KEY.PARENT_APPROVAL,
        stepOrder: 1,
      },
    ]);

    mockParentApprovalFindById.mockResolvedValue({
      id: "AP_EXT1",
      parentDetails: {
        parentId: "P1",
        tokenHash: "hash123",
      },
    });

    const res = await resendExtensionParentApproval("EXT1", superAdmin as any);

    expect(res.success).toBe(true);
    expect(mockOutboxPublish).toHaveBeenCalledTimes(1);
    expect(mockAuditRecord).toHaveBeenCalledTimes(1);
  });

  it("throws ConflictError if extension parent step is not pending", async () => {
    mockExtFindById.mockResolvedValue({
      id: "EXT1",
      leaveRequestId: "LR1",
      status: LEAVE_REQUEST_STATUS.APPROVED,
    });

    await expect(
      resendExtensionParentApproval("EXT1", superAdmin as any)
    ).rejects.toThrow(ConflictError);
  });

  it("resends to a specifically selected parent of the same student", async () => {
    mockLeaveFindById.mockResolvedValue({
      id: "LR1",
      studentId: "S1",
      status: LEAVE_REQUEST_STATUS.PENDING,
      startAt: new Date().toISOString(),
      endAt: new Date().toISOString(),
    });
    mockApprovalFindByEntityAndDecision.mockResolvedValue([
      { id: "AP1", stepKey: WORKFLOW_STEP_KEY.PARENT_APPROVAL, stepOrder: 1 },
    ]);
    mockParentApprovalFindById.mockResolvedValue({
      id: "AP1",
      parentDetails: { parentId: "P1", tokenHash: "hash123" },
    });
    mockParentFindById.mockResolvedValue({
      id: "P2",
      studentId: "S1",
      phone: "9890212511",
    });

    const res = await resendParentApproval("LR1", superAdmin as any, "P2");

    expect(res.success).toBe(true);
    expect(mockOutboxPublish).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({ parentId: "P2" }),
      }),
      expect.anything()
    );
  });

  it("throws NotFoundError when selected parent belongs to a different student", async () => {
    mockLeaveFindById.mockResolvedValue({
      id: "LR1",
      studentId: "S1",
      status: LEAVE_REQUEST_STATUS.PENDING,
      startAt: new Date().toISOString(),
      endAt: new Date().toISOString(),
    });
    mockApprovalFindByEntityAndDecision.mockResolvedValue([
      { id: "AP1", stepKey: WORKFLOW_STEP_KEY.PARENT_APPROVAL, stepOrder: 1 },
    ]);
    mockParentApprovalFindById.mockResolvedValue({
      id: "AP1",
      parentDetails: { parentId: "P1", tokenHash: "hash123" },
    });
    mockParentFindById.mockResolvedValue({
      id: "P_OTHER",
      studentId: "S_OTHER",
      phone: "9999999999",
    });

    await expect(
      resendParentApproval("LR1", superAdmin as any, "P_OTHER")
    ).rejects.toThrow(NotFoundError);
  });

  it("throws ValidationError when selected parent has no phone number", async () => {
    mockLeaveFindById.mockResolvedValue({
      id: "LR1",
      studentId: "S1",
      status: LEAVE_REQUEST_STATUS.PENDING,
      startAt: new Date().toISOString(),
      endAt: new Date().toISOString(),
    });
    mockApprovalFindByEntityAndDecision.mockResolvedValue([
      { id: "AP1", stepKey: WORKFLOW_STEP_KEY.PARENT_APPROVAL, stepOrder: 1 },
    ]);
    mockParentApprovalFindById.mockResolvedValue({
      id: "AP1",
      parentDetails: { parentId: "P1", tokenHash: "hash123" },
    });
    mockParentFindById.mockResolvedValue({
      id: "P2",
      studentId: "S1",
      phone: "",
    });

    await expect(
      resendParentApproval("LR1", superAdmin as any, "P2")
    ).rejects.toThrow(ValidationError);
  });

  it("enforces 5m -> 10m -> 15m cooldowns and 3-resend max for students", async () => {
    const studentUser = { id: "U1", roles: [ROLES.STUDENT], roleScopes: [] };
    const now = Date.now();
    mockLeaveFindById.mockResolvedValue({
      id: "LR1",
      studentId: "S1",
      status: LEAVE_REQUEST_STATUS.PENDING,
      startAt: new Date(now).toISOString(),
      endAt: new Date(now + 86_400_000).toISOString(),
    });
    mockParentApprovalFindById.mockResolvedValue({
      id: "AP1",
      parentDetails: { parentId: "P1", tokenHash: "hash123" },
    });

    // 1st resend within 5 mins of approval creation -> blocked
    mockApprovalFindByEntityAndDecision.mockResolvedValue([
      { id: "AP1", stepKey: WORKFLOW_STEP_KEY.PARENT_APPROVAL, stepOrder: 1, createdAt: new Date(now - 2 * 60_000) },
    ]);
    mockAuditFindByEntity.mockResolvedValue([]);
    await expect(
      resendParentApproval("LR1", studentUser as any)
    ).rejects.toThrow(TooManyRequestsError);

    // 1st resend after 5 mins -> allowed
    mockApprovalFindByEntityAndDecision.mockResolvedValue([
      { id: "AP1", stepKey: WORKFLOW_STEP_KEY.PARENT_APPROVAL, stepOrder: 1, createdAt: new Date(now - 6 * 60_000) },
    ]);
    await expect(
      resendParentApproval("LR1", studentUser as any)
    ).resolves.toMatchObject({ success: true });

    // 2nd resend within 10 mins of 1st resend -> blocked
    mockAuditFindByEntity.mockResolvedValue([
      { createdAt: new Date(now - 7 * 60_000), metadata: { action: "RESEND_PARENT_APPROVAL", actorRole: "STUDENT" } },
    ]);
    await expect(
      resendParentApproval("LR1", studentUser as any)
    ).rejects.toThrow(TooManyRequestsError);

    // 3rd resend within 15 mins of 2nd resend -> blocked
    mockAuditFindByEntity.mockResolvedValue([
      { createdAt: new Date(now - 12 * 60_000), metadata: { action: "RESEND_PARENT_APPROVAL", actorRole: "STUDENT" } },
      { createdAt: new Date(now - 30 * 60_000), metadata: { action: "RESEND_PARENT_APPROVAL", actorRole: "STUDENT" } },
    ]);
    await expect(
      resendParentApproval("LR1", studentUser as any)
    ).rejects.toThrow(TooManyRequestsError);

    // 4th resend (3 already used) -> blocked
    mockAuditFindByEntity.mockResolvedValue([
      { createdAt: new Date(now - 60 * 60_000), metadata: { action: "RESEND_PARENT_APPROVAL", actorRole: "STUDENT" } },
      { createdAt: new Date(now - 90 * 60_000), metadata: { action: "RESEND_PARENT_APPROVAL", actorRole: "STUDENT" } },
      { createdAt: new Date(now - 120 * 60_000), metadata: { action: "RESEND_PARENT_APPROVAL", actorRole: "STUDENT" } },
    ]);
    await expect(
      resendParentApproval("LR1", studentUser as any)
    ).rejects.toThrow(TooManyRequestsError);
  });
});
