"use client";

import { RiAddLine } from "@remixicon/react";
import { M3eButton } from "@m3e/react/button";
import { M3eHeading } from "@m3e/react/heading";

export function ApiKeysHero({ onAdd }: { onAdd: () => void }) {
  return (
    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 min-h-[68px]">
      <div className="flex flex-col gap-1">
        <M3eHeading variant="headline" size="small" level={1} className="text-text font-medium">
          API Keys
        </M3eHeading>
        <p className="text-sm text-text-muted">
          Connect AI providers and manage encrypted credentials
        </p>
      </div>

      <M3eButton
        variant="filled"
        size="small"
        onClick={onAdd}
        className="shrink-0 min-w-[120px]"
      >
        <RiAddLine slot="icon" className="w-4 h-4" aria-hidden="true" />
        Add key
      </M3eButton>
    </div>
  );
}
