"use client";

import {
  ArrowRight,
  Building2,
  Calendar,
  Clock,
  Search,
  UserCheck,
  X,
} from "lucide-react";
import Link from "next/link";
import { useMemo, useState } from "react";

import { EmptyState } from "@/components/shared/EmptyState";
import { ErrorState } from "@/components/shared/ErrorState";
import { HostelFilter } from "@/components/shared/HostelFilter";
import { InfoCard } from "@/components/shared/InfoCard";
import { LoadingState } from "@/components/shared/LoadingState";
import { PageHeader } from "@/components/shared/PageHeader";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Avatar } from "@/design-system/sst";
import { useLeaveTypes } from "@/features/leaves/hooks/use-leaves";
import { useHostels } from "@/hooks/use-hostels";
import { useNotAvailedLeaves } from "@/hooks/use-not-availed-leaves";
import { formatDateTime } from "@/lib/date-utils";

type NotAvailedLeavesPageProps = {
  /** Base path to a student's detail page, e.g. "/admin/students". */
  detailBasePath: string;
};

type SortOption = "start_asc" | "start_desc" | "name_asc";
const ALL_LEAVE_TYPES_VALUE = "__all__";

/**
 * Students whose leave was approved and whose leave window has started, but
 * who are still in the hostel without checking out (status = NOT_AVAILED).
 * Scoped to the current user's hostels by the API.
 */
export function NotAvailedLeavesPage({ detailBasePath }: NotAvailedLeavesPageProps) {
  const [search, setSearch] = useState("");
  const [hostelId, setHostelId] = useState("");
  const [leaveTypeId, setLeaveTypeId] = useState("");
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [sortBy, setSortBy] = useState<SortOption>("start_asc");

  const { data, error, isLoading, mutate } = useNotAvailedLeaves();
  const { hostels } = useHostels();
  const { leaveTypes } = useLeaveTypes();

  const notAvailed = useMemo(() => {
    const items = Array.isArray(data) ? data : [];
    const q = search.trim().toLowerCase();
    const fromMs = fromDate ? new Date(`${fromDate}T00:00:00`).getTime() : null;
    const toMs = toDate ? new Date(`${toDate}T23:59:59.999`).getTime() : null;

    const filtered = items.filter((r) => {
      if (hostelId && r.hostelId !== hostelId) return false;
      if (leaveTypeId && r.leaveTypeId !== leaveTypeId) return false;
      if (fromMs !== null && r.leaveEndAt) {
        if (new Date(r.leaveEndAt).getTime() < fromMs) return false;
      }
      if (toMs !== null && r.leaveStartAt) {
        if (new Date(r.leaveStartAt).getTime() > toMs) return false;
      }
      if (!q) return true;
      return (
        (r.studentName ?? "").toLowerCase().includes(q) ||
        (r.studentRollNumber ?? "").toLowerCase().includes(q) ||
        (r.requestNumber ?? "").toLowerCase().includes(q) ||
        (r.roomNumber ?? "").toLowerCase().includes(q)
      );
    });

    return [...filtered].sort((a, b) => {
      if (sortBy === "name_asc") {
        return (a.studentName ?? "").localeCompare(b.studentName ?? "");
      }
      const aTime = a.leaveStartAt ? new Date(a.leaveStartAt).getTime() : 0;
      const bTime = b.leaveStartAt ? new Date(b.leaveStartAt).getTime() : 0;
      return sortBy === "start_desc" ? bTime - aTime : aTime - bTime;
    });
  }, [data, search, hostelId, leaveTypeId, fromDate, toDate, sortBy]);

  const hasActiveFilters =
    search !== "" ||
    hostelId !== "" ||
    leaveTypeId !== "" ||
    fromDate !== "" ||
    toDate !== "" ||
    sortBy !== "start_asc";

  if (error) {
    return (
      <ErrorState
        message={error?.message ?? "Failed to load not availed leaves"}
        onRetry={() => mutate()}
      />
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Not Availed"
        description="Students whose leave was approved but who stayed in the hostel without checking out."
      />

      {/* Summary */}
      <section className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <InfoCard
          label="Not Availed Leaves"
          value={notAvailed.length}
          icon={<UserCheck className="h-4 w-4" />}
          tone="warning"
        />
      </section>

      {/* Filters */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:flex-wrap">
        <div className="relative flex-1 sm:min-w-[220px] sm:max-w-sm">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
          <Input
            placeholder="Search by name, roll, room, or request ID..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="h-9 pl-9"
          />
          {search && (
            <button
              type="button"
              onClick={() => setSearch("")}
              className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted hover:text-ink"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>

        <HostelFilter value={hostelId} hostels={hostels} onChange={setHostelId} />

        <Select
          value={leaveTypeId || ALL_LEAVE_TYPES_VALUE}
          onValueChange={(v) => setLeaveTypeId(v === ALL_LEAVE_TYPES_VALUE ? "" : v)}
        >
          <SelectTrigger className="h-9 w-[190px]">
            <SelectValue placeholder="All leave types" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL_LEAVE_TYPES_VALUE}>All leave types</SelectItem>
            {leaveTypes.map((lt) => (
              <SelectItem key={lt.id} value={lt.id}>
                {lt.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <div className="flex items-center gap-2">
          <Input
            type="date"
            aria-label="From date"
            title="Leave window from date"
            value={fromDate}
            onChange={(e) => setFromDate(e.target.value)}
            className="h-9 w-[150px]"
          />
          <span className="text-caption text-muted">to</span>
          <Input
            type="date"
            aria-label="To date"
            title="Leave window to date"
            value={toDate}
            onChange={(e) => setToDate(e.target.value)}
            className="h-9 w-[150px]"
          />
        </div>

        <Select value={sortBy} onValueChange={(v) => setSortBy(v as SortOption)}>
          <SelectTrigger className="h-9 w-[170px]">
            <SelectValue placeholder="Sort by" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="start_asc">Start: Earliest first</SelectItem>
            <SelectItem value="start_desc">Start: Latest first</SelectItem>
            <SelectItem value="name_asc">Name: A to Z</SelectItem>
          </SelectContent>
        </Select>

        {hasActiveFilters && (
          <Button
            variant="ghost"
            size="sm"
            className="text-muted"
            onClick={() => {
              setSearch("");
              setHostelId("");
              setLeaveTypeId("");
              setFromDate("");
              setToDate("");
              setSortBy("start_asc");
            }}
          >
            Reset
          </Button>
        )}
      </div>

      {/* Result count */}
      <div className="flex items-center gap-2 text-caption text-muted">
        <Clock className="h-3.5 w-3.5 text-warning" />
        <span>
          <span className="font-medium text-ink">{notAvailed.length}</span> not availed leave
          {notAvailed.length !== 1 ? "s" : ""}
          {hasActiveFilters && <span> (filtered)</span>}
        </span>
      </div>

      {isLoading ? (
        <LoadingState count={4} />
      ) : notAvailed.length === 0 ? (
        <EmptyState
          title={hasActiveFilters ? "No not-availed leaves found" : "All caught up"}
          description={
            hasActiveFilters
              ? "No students match your search or filters."
              : "No students are currently staying in the hostel on an un-availed approved leave."
          }
        />
      ) : (
        <div className="divide-y divide-border rounded-xl border border-border">
          {notAvailed.map((row) => (
            <Link
              key={row.id}
              href={`${detailBasePath}/${row.studentId}`}
              className="group flex items-center gap-4 px-5 py-4 transition-colors hover:bg-surface-sunken/50"
            >
              <Avatar name={row.studentName} size="md" />

              {/* Main content */}
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="truncate text-body font-semibold">
                    {row.studentName ?? "—"}
                  </span>
                  <span className="inline-flex shrink-0 items-center rounded-full bg-warning-light px-2.5 py-0.5 text-micro font-medium text-warning">
                    Still in hostel
                  </span>
                </div>
                <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-caption text-muted">
                  <span className="font-mono">{row.studentRollNumber ?? "—"}</span>
                  {row.roomNumber && <span>Room {row.roomNumber}</span>}
                  {row.hostelName && (
                    <span className="inline-flex items-center gap-1">
                      <Building2 className="h-3 w-3" />
                      {row.hostelName}
                    </span>
                  )}
                  {row.leaveTypeName && (
                    <span className="inline-flex items-center gap-1">
                      <Calendar className="h-3 w-3" />
                      {row.leaveTypeName}
                    </span>
                  )}
                  <span className="font-mono">{row.requestNumber ?? "—"}</span>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-caption text-muted">
                  <span>
                    Leave: {row.leaveStartAt ? formatDateTime(row.leaveStartAt) : "—"} →{" "}
                    {row.leaveEndAt ? formatDateTime(row.leaveEndAt) : "—"}
                  </span>
                </div>
              </div>

              <ArrowRight className="h-4 w-4 shrink-0 text-muted opacity-0 transition-all group-hover:translate-x-0.5 group-hover:opacity-100" />
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}
