"use client";

import {
  AlertTriangle,
  CheckCheck,
  CheckCircle2,
  Clock,
  FileText,
  ThumbsDown,
  TimerOff,
  XCircle,
} from "lucide-react";

import { AnalyticsAreaChart } from "@/components/analytics/AreaChart";
import { AnalyticsBarChart } from "@/components/analytics/BarChart";
import { LeaveTypePieChart } from "@/components/analytics/LeaveTypePieChart";
import { MultiSeriesBarChart, type SeriesDef } from "@/components/analytics/MultiSeriesBarChart";
import { ErrorState } from "@/components/shared/ErrorState";
import { InfoCard } from "@/components/shared/InfoCard";
import { LoadingState } from "@/components/shared/LoadingState";
import { CHART } from "@/design-system/sst";
import type { AnalyticsPeriod } from "@/dto/analytics/analytics-period.dto";
import type { LeaveAnalytics, StatusTrendPoint } from "@/dto/analytics/leave-analytics.dto";
import { useLeaveAnalytics } from "@/features/analytics/hooks/use-analytics";

const STATUS_SERIES: SeriesDef[] = [
  { key: "PENDING", label: "Pending", color: CHART.warning },
  { key: "APPROVED", label: "Approved", color: CHART.success },
  { key: "NOT_AVAILED", label: "Not Availed", color: CHART.info },
  { key: "COMPLETED", label: "Completed", color: CHART.accent },
  { key: "OVERDUE", label: "Overdue", color: CHART.info },
  { key: "REJECTED", label: "Rejected", color: CHART.danger },
  { key: "EXPIRED", label: "Expired", color: CHART.axis },
  { key: "CANCELLED", label: "Cancelled", color: CHART.muted },
];

function pivotStatusTrend(rows: StatusTrendPoint[]): Array<Record<string, string | number>> {
  const byDate = new Map<string, Record<string, string | number>>();
  for (const row of rows) {
    const existing = byDate.get(row.date) ?? { date: row.date };
    existing[row.status] = (typeof existing[row.status] === "number" ? existing[row.status] : 0) as number + row.count;
    byDate.set(row.date, existing);
  }
  return [...byDate.values()];
}

type LeavesTabProps = {
  period: AnalyticsPeriod;
  startDate?: string;
  endDate?: string;
};

export function LeavesTab({ period, startDate, endDate }: LeavesTabProps) {
  const { data, isLoading, isError, mutate } = useLeaveAnalytics(period, startDate, endDate);

  if (isLoading && !data) return <LoadingState count={6} />;
  if (isError && !data) return <ErrorState message="Failed to load leave analytics" onRetry={() => mutate()} />;

  const d = data as LeaveAnalytics;

  const avgHours =
    d.averageApprovalHours != null
      ? d.averageApprovalHours >= 1
        ? `${Math.round(d.averageApprovalHours * 10) / 10}h`
        : `${Math.round(d.averageApprovalHours * 60)}m`
      : "—";

  return (
    <div className="space-y-8">
      <section className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <InfoCard label="Total Leaves" value={d.totalLeaves} icon={<FileText className="h-4 w-4" />} tone="accent" />
        <InfoCard label="Approved" value={d.approved} icon={<CheckCircle2 className="h-4 w-4" />} tone="success" />
        <InfoCard label="Completed" value={d.completed} icon={<CheckCheck className="h-4 w-4" />} tone="accent" />
        <InfoCard label="Pending" value={d.pending} icon={<Clock className="h-4 w-4" />} tone="warning" />
      </section>

      <section className="grid gap-4 sm:grid-cols-2 lg:grid-cols-6">
        <InfoCard label="Not Availed" value={d.notAvailed ?? 0} icon={<Clock className="h-4 w-4" />} tone="warning" />
        <InfoCard label="Rejected" value={d.rejected} icon={<ThumbsDown className="h-4 w-4" />} tone="danger" />
        <InfoCard label="Expired" value={d.expired} icon={<TimerOff className="h-4 w-4" />} tone="warning" />
        <InfoCard label="Cancelled" value={d.cancelled} icon={<XCircle className="h-4 w-4" />} />
        <InfoCard label="Overdue" value={d.overdue} icon={<AlertTriangle className="h-4 w-4" />} tone="danger" />
        <InfoCard label="Avg Approval Time" value={avgHours} icon={<Clock className="h-4 w-4" />} tone="success" />
      </section>

      <AnalyticsAreaChart
        title="Leaves Created Trend"
        description="Daily leave submissions over the selected period."
        data={d.leaveTrend.map((point) => ({ date: point.date, value: point.value }))}
        color={CHART.accent}
      />

      <MultiSeriesBarChart
        title="Leaves by Status"
        description="Daily submissions split by current status."
        data={pivotStatusTrend(d.statusTrend)}
        series={STATUS_SERIES}
        stacked
      />

      <div className="grid gap-6 lg:grid-cols-2">
        <LeaveTypePieChart title="Leave Type Breakdown" data={d.byLeaveType} />
        <AnalyticsBarChart title="Leaves by Hostel" description="Leave submissions across hostels." data={d.byHostel} />
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <AnalyticsBarChart title="Leaves by Department" description="Leave submissions across departments." data={d.byDepartment} />
        <AnalyticsBarChart title="Leave Duration Distribution" description="Approved leaves grouped by length in days." data={d.durationDistribution} />
      </div>
    </div>
  );
}

export default LeavesTab;
