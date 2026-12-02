import { leaveRepository } from "@/db/repositories/leave/leave.repository";
import type { CurrentUser } from "@/lib/auth/types";
import {
  getScopedHostelIds,
  isStaffScopeRestricted,
} from "@/services/shared/authorization.service";

/**
 * Leaves in NOT_AVAILED status: the leave was approved and its window started,
 * but the student stayed in the hostel without checking out. HOSTEL-scoped
 * staff see only their own hostels' students.
 */
export async function listNotAvailedLeaves(currentUser: CurrentUser) {
  const hostelIds = isStaffScopeRestricted(currentUser)
    ? getScopedHostelIds(currentUser)
    : undefined;

  return leaveRepository.findNotAvailedLeaves({ hostelIds, limit: 200 });
}
