"use client";

import useSWR, { type KeyedMutator } from "swr";

export const NOT_AVAILED_SWR_KEY = "/api/v1/leaves/not-availed";
export const NOT_AVAILED_POLL_INTERVAL = 180_000; // 3 minutes

export type NotAvailedLeave = {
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
  leaveStartAt: string | null;
  leaveEndAt: string | null;
  approvedAt: string | null;
};

const notAvailedFetcher = async (url: string): Promise<NotAvailedLeave[]> => {
  const res = await fetch(url);
  if (!res.ok) {
    const error = await res.json().catch(() => ({ message: "Request failed" }));
    throw new Error(error?.message || `HTTP ${res.status}`);
  }
  const r = await res.json();
  return Array.isArray(r?.data) ? r.data : [];
};

export type UseNotAvailedLeavesOptions = {
  refreshInterval?: number;
  dedupingInterval?: number;
  revalidateOnFocus?: boolean;
};

export function useNotAvailedLeaves(options?: UseNotAvailedLeavesOptions): {
  data: NotAvailedLeave[] | undefined;
  notAvailed: NotAvailedLeave[];
  isLoading: boolean;
  isError: boolean;
  error: Error | undefined;
  mutate: KeyedMutator<NotAvailedLeave[]>;
} {
  const { data, error, isLoading, mutate } = useSWR<NotAvailedLeave[]>(
    NOT_AVAILED_SWR_KEY,
    notAvailedFetcher,
    {
      refreshInterval: options?.refreshInterval ?? NOT_AVAILED_POLL_INTERVAL,
      dedupingInterval: options?.dedupingInterval ?? 30_000,
      revalidateOnFocus: options?.revalidateOnFocus ?? true,
    }
  );

  return {
    data,
    notAvailed: data ?? [],
    isLoading,
    isError: !!error,
    error,
    mutate,
  };
}
