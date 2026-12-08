"use client";

import { useState } from "react";
import { RiAddLine, RiQuestionLine, RiPlugLine, RiPulseLine } from "@remixicon/react";
import { M3eCard } from "@m3e/react/card";
import { M3eButton } from "@m3e/react/button";
import { M3eIconButton } from "@m3e/react/icon-button";
import { Provider, ApiKey } from "../../types";
import { ApiKeyBadge } from "../molecules/ApiKeyBadge";
import { Md3LoadingIndicator } from "@/components/atoms/Md3Loading";

const PROVIDER_DOMAINS: Record<string, string> = {
  openai: "openai.com",
  anthropic: "anthropic.com",
  google: "gemini.google.com",
  mistral: "mistral.ai",
  deepseek: "deepseek.com",
  perplexity: "perplexity.ai",
  groq: "groq.com",
  openrouter: "openrouter.ai",
};

function ProviderGlyph({
  provider,
  domain,
}: {
  provider: Provider;
  domain?: string;
}) {
  const [imgError, setImgError] = useState(false);

  return (
    <div className="w-10 h-10 rounded-xl bg-primary-container/35 border border-primary/20 flex items-center justify-center overflow-hidden shrink-0">
      {domain && !imgError ? (
        /* eslint-disable-next-line @next/next/no-img-element */
        <img
          src={`https://www.google.com/s2/favicons?domain=${domain}&sz=128`}
          alt={provider.name}
          width={22}
          height={22}
          className="rounded-sm object-contain"
          onError={() => setImgError(true)}
        />
      ) : (
        <RiPlugLine className="w-4 h-4 text-text-muted" aria-hidden="true" />
      )}
    </div>
  );
}

export function ProviderCard({
  provider,
  apiKeys,
  layout = "row",
  onAdd,
  onCheck,
  onDelete,
  onHelp,
}: {
  provider: Provider;
  apiKeys: ApiKey[];
  layout?: "row" | "grid";
  onAdd: () => void;
  onCheck: (id: string) => void;
  onDelete: (id: string) => void;
  onHelp: () => void;
}) {
  const domain = PROVIDER_DOMAINS[provider.id];
  const isFree = provider.pricing === "Free Tier";
  const activeKey = apiKeys.find((k) => k.is_default_for_provider) || apiKeys[0];
  const isChecking = apiKeys.some((k) => k.status === "unchecked");

  if (layout === "grid") {
    return (
      <M3eCard
        variant="outlined"
        className="rounded-[20px] h-full block"
        style={{
          ["--m3e-card-shape" as string]: "20px",
          ["--m3e-outlined-card-container-color" as string]: "color-mix(in srgb, var(--primary-container) 10%, var(--surface-container-low))",
          ["--m3e-outlined-card-outline-color" as string]: "var(--border-strong)",
        }}
      >
        <div className="p-5 min-h-[164px] h-full flex flex-col justify-between gap-4">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <ProviderGlyph provider={provider} domain={domain} />
              <div className="flex flex-col min-w-0 gap-0.5">
                <h3 className="font-medium text-[15px] text-text truncate">
                  {provider.name}
                </h3>
                <span className="text-xs text-text-muted truncate">
                  {domain || "Custom endpoint"}
                </span>
              </div>
            </div>

            <span
              className={`inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-medium shrink-0 border ${
                isFree
                  ? "bg-success-container/50 text-on-success-container border-success/20"
                  : "bg-surface-container text-text-muted border-outline-variant/40"
              }`}
            >
              {isFree ? "Free tier" : provider.pricing || "BYOK"}
            </span>
          </div>

          <div className="flex items-center justify-between gap-2">
            <M3eButton
              variant="tonal"
              size="small"
              onClick={onAdd}
              className="min-w-[104px]"
            >
              <RiAddLine slot="icon" className="w-4 h-4" aria-hidden="true" />
              Connect
            </M3eButton>

            <M3eIconButton
              size="small"
              onClick={onHelp}
              aria-label={`${provider.name} setup guide`}
              title="Setup guide"
            >
              <RiQuestionLine className="w-4 h-4 text-text-muted" aria-hidden="true" />
            </M3eIconButton>
          </div>
        </div>
      </M3eCard>
    );
  }

  return (
    <div className="p-5 sm:p-6 min-h-[88px] flex flex-col md:grid md:grid-cols-[232px_1fr_auto] md:items-center gap-4 md:gap-6 hover:bg-surface-container/50 transition-colors">
      {/* Column 1: Leading Avatar & Title */}
      <div className="flex items-center gap-3.5 min-w-0">
        <ProviderGlyph provider={provider} domain={domain} />
        <div className="flex flex-col gap-0.5 min-w-0">
          <h3 className="font-medium text-[15px] text-text truncate">
            {provider.name}
          </h3>
          <span className="text-xs text-text-muted">
            {isFree ? "Free tier available" : provider.pricing || "Pay per use"}
          </span>
        </div>
      </div>

      {/* Column 2: Connected Key Chips */}
      <div className="flex items-center gap-2 flex-wrap min-h-[36px]">
        {apiKeys.map((key) => (
          <ApiKeyBadge key={key.id} apiKey={key} onCheck={onCheck} onDelete={onDelete} />
        ))}
      </div>

      {/* Column 3: Fixed-width M3E Trailing Actions (zero CLS on state switch) */}
      <div className="flex items-center justify-end w-full md:w-auto gap-2 shrink-0">
        {apiKeys.length > 0 && activeKey && (
          <M3eButton
            variant="outlined"
            size="small"
            onClick={() => onCheck(activeKey.id)}
            disabled={isChecking}
            aria-label={`Ping connection for ${provider.name}`}
            className="min-w-[116px]"
            title="Test connection and measure latency"
          >
            {isChecking ? (
              <>
                <Md3LoadingIndicator slot="icon" size="xs" className="text-primary" />
                <span>Testing</span>
              </>
            ) : (
              <>
                <RiPulseLine slot="icon" className="w-4 h-4 text-primary" aria-hidden="true" />
                <span className="tabular-nums">
                  Ping
                  {activeKey.latency_ms !== undefined && activeKey.latency_ms !== null
                    ? ` · ${activeKey.latency_ms}ms`
                    : ""}
                </span>
              </>
            )}
          </M3eButton>
        )}

        <M3eButton
          variant="tonal"
          size="small"
          onClick={onAdd}
          className="min-w-[84px]"
        >
          <RiAddLine slot="icon" className="w-4 h-4" aria-hidden="true" />
          Add
        </M3eButton>

        <M3eIconButton
          size="small"
          onClick={onHelp}
          aria-label={`${provider.name} setup docs`}
          title="Setup docs"
        >
          <RiQuestionLine className="w-4 h-4 text-text-muted" aria-hidden="true" />
        </M3eIconButton>
      </div>
    </div>
  );
}
