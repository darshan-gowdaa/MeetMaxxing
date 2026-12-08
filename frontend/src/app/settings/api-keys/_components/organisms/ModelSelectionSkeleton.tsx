"use client";

import { M3eCard } from "@m3e/react/card";
import { M3eDivider } from "@m3e/react/divider";
import { M3Skeleton } from "@/components/atoms/M3Skeleton";

export function ModelSelectionSkeleton() {
  return (
    <M3eCard
      variant="filled"
      className="rounded-[24px] w-full block border border-border-strong/60"
      style={{
        ["--m3e-filled-card-container-color" as string]: "color-mix(in srgb, var(--primary-container) 12%, var(--surface-container-low))",
        ["--m3e-card-shape" as string]: "24px",
      }}
    >
      <div className="p-6 sm:p-8 flex flex-col gap-6 min-h-[560px]">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 min-h-[52px]">
          <div className="flex items-center gap-3.5">
            <M3Skeleton variant="rounded" className="w-11 h-11 rounded-[16px] shrink-0" />
            <div className="flex flex-col gap-2">
              <M3Skeleton variant="text" className="w-48 h-6" />
              <M3Skeleton variant="text" className="w-64 h-4 opacity-70" />
            </div>
          </div>
          <M3Skeleton variant="rounded" className="w-44 h-9 rounded-full shrink-0" />
        </div>

        <div className="flex flex-col gap-3">
          <M3Skeleton variant="text" className="w-28 h-3.5 opacity-60" />
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <M3Skeleton variant="card" className="h-[112px] rounded-[24px] border border-outline-variant/15" />
            <M3Skeleton variant="card" className="h-[112px] rounded-[24px] border border-outline-variant/15" />
          </div>
        </div>

        <M3eDivider />

        <div className="grid grid-cols-1 lg:grid-cols-[1.35fr_1fr] gap-5">
          <M3Skeleton variant="rounded" className="h-[148px] rounded-[22px]" />
          <M3Skeleton variant="rounded" className="h-[148px] rounded-[22px]" />
        </div>
      </div>
    </M3eCard>
  );
}

export default ModelSelectionSkeleton;
