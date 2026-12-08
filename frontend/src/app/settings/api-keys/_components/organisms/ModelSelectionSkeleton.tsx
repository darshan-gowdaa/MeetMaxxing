"use client";

import { M3eCard } from "@m3e/react/card";
import { M3eDivider } from "@m3e/react/divider";
import { M3Skeleton } from "@/components/atoms/M3Skeleton";

export function ModelSelectionSkeleton() {
  return (
    <M3eCard
      variant="filled"
      className="rounded-[28px] p-6 sm:p-8 flex flex-col gap-6 min-h-[348px]"
      style={{
        ["--m3e-card-container-color" as string]: "var(--surface-container-low)",
        ["--m3e-card-shape" as string]: "28px",
      }}
    >
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 min-h-[52px]">
        <div className="flex items-center gap-3">
          <M3Skeleton variant="rounded" className="w-10 h-10 rounded-[18px] shrink-0" />
          <div className="flex flex-col gap-2">
            <M3Skeleton variant="text" className="w-48 h-6" />
            <M3Skeleton variant="text" className="w-64 h-4 opacity-70" />
          </div>
        </div>
        <M3Skeleton variant="rounded" className="w-44 h-8 rounded-full shrink-0" />
      </div>

      <div className="flex flex-col gap-3">
        <M3Skeleton variant="text" className="w-28 h-3.5 opacity-60" />
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
          <M3Skeleton variant="card" className="h-[104px] rounded-[24px] border border-outline-variant/15" />
          <M3Skeleton variant="card" className="h-[104px] rounded-[24px] border border-outline-variant/15" />
        </div>
      </div>

      <M3eDivider />

      <div className="min-h-[84px] flex flex-col justify-center gap-3">
        <div className="flex gap-2">
          <M3Skeleton variant="rounded" className="w-28 h-8 rounded-lg" />
          <M3Skeleton variant="rounded" className="w-20 h-8 rounded-lg" />
          <M3Skeleton variant="rounded" className="w-24 h-8 rounded-lg" />
        </div>
        <M3Skeleton variant="rounded" className="h-12 max-w-xl rounded-2xl" />
      </div>
    </M3eCard>
  );
}

export default ModelSelectionSkeleton;
