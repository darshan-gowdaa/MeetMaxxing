"use client";

import { M3eCard } from "@m3e/react/card";
import { M3Skeleton } from "@/components/atoms/M3Skeleton";

export function ProviderListSkeleton() {
  return (
    <div className="flex flex-col gap-8 w-full">
      <div className="flex flex-col gap-3">
        <M3Skeleton variant="text" className="h-[24px] w-44" />
        <M3Skeleton variant="text" className="h-[16px] w-80 opacity-70" />
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 pt-1">
          {[1, 2, 3, 4, 5, 6].map((i) => (
            <M3eCard
              key={i}
              variant="outlined"
              className="rounded-[24px] block"
              style={{
                ["--m3e-card-shape" as string]: "24px",
                ["--m3e-outlined-card-container-color" as string]: "color-mix(in srgb, var(--primary-container) 6%, var(--surface-container-low))",
                ["--m3e-outlined-card-outline-color" as string]: "var(--border-strong)",
              }}
            >
              <div className="p-5 min-h-[164px] flex flex-col justify-between gap-4">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-center gap-3">
                    <M3Skeleton variant="rounded" className="w-11 h-11 rounded-2xl shrink-0" />
                    <div className="flex flex-col gap-1.5">
                      <M3Skeleton variant="text" className="h-[18px] w-28" />
                      <M3Skeleton variant="text" className="h-[14px] w-20 opacity-70" />
                    </div>
                  </div>
                  <M3Skeleton variant="rounded" className="h-6 w-16 rounded-full shrink-0" />
                </div>
                <div className="flex items-center justify-between gap-2 pt-2">
                  <M3Skeleton variant="rounded" className="h-9 w-28 rounded-full" />
                  <M3Skeleton variant="circular" className="w-9 h-9 shrink-0" />
                </div>
              </div>
            </M3eCard>
          ))}
        </div>
      </div>
    </div>
  );
}

export default ProviderListSkeleton;
