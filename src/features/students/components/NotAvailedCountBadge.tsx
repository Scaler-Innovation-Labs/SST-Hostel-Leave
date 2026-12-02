"use client";

import { CountBadge } from "@/components/shared/CountBadge";
import { useNavBadges } from "@/hooks/use-badges";

/**
 * Live count of NOT_AVAILED leaves (students whose leave was approved but who
 * stayed in the hostel without checking out), shown on the Not Availed nav
 * item. Scoped to the current user's hostels by the API.
 */
export function NotAvailedCountBadge({ className }: { className?: string }) {
  const { notAvailedCount } = useNavBadges();

  return <CountBadge count={notAvailedCount} tone="warning" className={className} />;
}
