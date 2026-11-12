import type React from "react";
import { useTranslation } from "react-i18next";

interface PendingJobsBadgeProps {
  count: number;
  visible: boolean;
  align?: "left" | "right" | "center";
}

/**
 * "N processing" count shown above the dictation pill while earlier
 * recordings are still being transcribed. Purely informational, so it never
 * takes pointer events.
 */
export function PendingJobsBadge({
  count,
  visible,
  align = "center",
}: PendingJobsBadgeProps): React.JSX.Element | null {
  const { t } = useTranslation();
  if (!visible || count <= 0) return null;

  const alignClass =
    align === "right" ? "right-0" : align === "left" ? "left-0" : "left-1/2 -translate-x-1/2";

  return (
    <div
      role="status"
      aria-live="polite"
      className={`pointer-events-none absolute bottom-full ${alignClass} mb-2 px-1.5 py-1 text-[10px] text-popover-foreground bg-popover border border-border rounded-full z-10 shadow-lg whitespace-nowrap`}
    >
      {t("app.mic.pendingJobs", { n: count })}
    </div>
  );
}
