"use client";

import { RiAddLine } from "@remixicon/react";
import { M3eButton } from "@m3e/react/button";

export function ApiKeysHero({ onAdd }: { onAdd: () => void }) {
  return (
    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 min-h-[72px]">
      <div className="flex flex-col gap-1.5">
        <h1 className="text-[28px] sm:text-3xl font-black text-text tracking-tight">
          API Keys
        </h1>
        <p className="text-sm text-text-muted">
          Connect AI model providers and manage encrypted credentials. Your keys are never logged.
        </p>
      </div>

      <M3eButton
        variant="filled"
        onClick={onAdd}
        className="shrink-0 h-10 min-w-[116px]"
      >
        <RiAddLine slot="icon" className="w-4 h-4" aria-hidden="true" />
        Add Key
      </M3eButton>
    </div>
  );
}
