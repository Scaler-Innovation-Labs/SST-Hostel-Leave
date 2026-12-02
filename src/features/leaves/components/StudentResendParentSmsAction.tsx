"use client";

import { Send } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import useSWR from "swr";

import { ResendParentSmsDialog } from "@/components/shared/ResendParentSmsDialog";
import { Button } from "@/design-system/sst";
import {
  getExtensionParentResendStatus,
  resendExtensionParentApproval,
} from "@/lib/api/extension-api";
import {
  getLeaveParentResendStatus,
  resendParentApproval,
  type StudentParentResendStatus,
} from "@/lib/api/leave-api";

type StudentResendParentSmsActionProps = {
  kind: "leave" | "extension";
  entityId: string;
  onResent?: () => Promise<void> | void;
};

function formatCountdown(ms: number): string {
  const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  if (mins === 0) return `${secs}s`;
  return `${mins}m ${String(secs).padStart(2, "0")}s`;
}

export function StudentResendParentSmsAction({
  kind,
  entityId,
  onResent,
}: StudentResendParentSmsActionProps) {
  const [dialogOpen, setDialogOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const swrKey = `/api/v1/${kind === "leave" ? "leaves" : "extensions"}/${entityId}/resend-parent-approval`;

  const { data, mutate } = useSWR<StudentParentResendStatus>(
    swrKey,
    () =>
      kind === "leave"
        ? getLeaveParentResendStatus(entityId)
        : getExtensionParentResendStatus(entityId),
    { revalidateOnFocus: true }
  );

  const nextAllowedMs = data?.nextAllowedAt
    ? new Date(data.nextAllowedAt).getTime()
    : null;
  const remainingMs = nextAllowedMs !== null ? Math.max(0, nextAllowedMs - now) : 0;
  const inCooldown = remainingMs > 0;

  useEffect(() => {
    if (!inCooldown) return;
    const timer = setInterval(() => {
      setNow(Date.now());
    }, 1000);
    return () => clearInterval(timer);
  }, [inCooldown]);

  if (!data) {
    return null;
  }

  const resendsRemaining = Math.max(0, data.maxResends - data.resendsUsed);
  const limitReached = resendsRemaining === 0;
  const disabled = sending || limitReached || inCooldown;

  async function handleConfirm(parentId?: string) {
    setSending(true);
    try {
      const result =
        kind === "leave"
          ? await resendParentApproval(entityId, parentId)
          : await resendExtensionParentApproval(entityId, parentId);
      toast.success(result.message || "Parent approval SMS resent");
      setDialogOpen(false);
      setNow(Date.now());
      await mutate();
      await onResent?.();
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Failed to resend parent approval SMS"
      );
      await mutate();
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="mt-3 flex flex-wrap items-center gap-3">
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={disabled}
        onClick={() => setDialogOpen(true)}
      >
        <Send className="h-3.5 w-3.5" aria-hidden />
        {limitReached
          ? "Resend limit reached"
          : inCooldown
            ? `Resend in ${formatCountdown(remainingMs)}`
            : "Resend SMS"}
      </Button>

      <span className="text-caption text-ink/70">
        {limitReached
          ? `Used all ${data.maxResends} resends. Contact your warden if needed.`
          : inCooldown
            ? `${resendsRemaining} of ${data.maxResends} resends left · ${data.cooldownMinutes}m cooldown`
            : `${resendsRemaining} of ${data.maxResends} resends left`}
      </span>

      <ResendParentSmsDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        parents={data.parents}
        loading={sending}
        onConfirm={handleConfirm}
      />
    </div>
  );
}
