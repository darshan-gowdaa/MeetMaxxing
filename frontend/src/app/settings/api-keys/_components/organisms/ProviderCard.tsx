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
  size = "md",
}: {
  provider: Provider;
  domain?: string;
  size?: "sm" | "md";
}) {
  const [imgError, setImgError] = useState(false);
  const boxCls = size === "sm" ? "w-11 h-11 rounded-2xl" : "w-12 h-12 rounded-full";
  const imgSize = size === "sm" ? 24 : 28;

  return (
    <div
      className={`${boxCls} bg-surface-container-lowest border border-outline-variant/20 flex items-center justify-center overflow-hidden shrink-0 shadow-xs`}
    >
      {domain && !imgError ? (
        /* eslint-disable-next-line @next/next/no-img-element */
        <img
          src={`https://www.google.com/s2/favicons?domain=${domain}&sz=128`}
          alt={provider.name}
          width={imgSize}
          height={imgSize}
          className="rounded-md object-contain"
          onError={() => setImgError(true)}
        />
      ) : (
        <div className="w-full h-full bg-primary-container flex items-center justify-center text-on-primary-container">
          <RiPlugLine className="w-5 h-5" aria-hidden="true" />
        </div>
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
        className="rounded-[24px] p-5 min-h-[156px] h-full flex flex-col justify-between gap-4 transition-colors"
        style={{
          ["--m3e-card-shape" as string]: "24px",
          ["--m3e-card-container-color" as string]: "var(--surface-container-low)",
          ["--m3e-card-outline-color" as string]: "var(--outline-variant)",
        }}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <ProviderGlyph provider={provider} domain={domain} size="sm" />
            <div className="flex flex-col min-w-0">
              <h3 className="font-bold text-[15px] text-text tracking-tight truncate">
                {provider.name}
              </h3>
              <span className="text-xs text-text-muted truncate">
                {domain || "Custom endpoint"}
              </span>
            </div>
          </div>

          <span
            className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-semibold shrink-0 border ${
              isFree
                ? "bg-success-container/60 text-on-success-container border-success/25"
                : "bg-surface-container-high text-text-muted border-outline-variant/40"
            }`}
          >
            {isFree ? "Free Tier" : provider.pricing || "BYOK"}
          </span>
        </div>

        <div className="flex items-center justify-between gap-2 pt-1">
          <M3eButton
            variant="tonal"
            size="small"
            onClick={onAdd}
            className="h-9 min-w-[108px]"
          >
            <RiAddLine slot="icon" className="w-4 h-4" aria-hidden="true" />
            Connect
          </M3eButton>

          <M3eIconButton
            size="small"
            onClick={onHelp}
            aria-label={`${provider.name} setup docs`}
            title="Setup guide"
          >
            <RiQuestionLine className="w-4 h-4 text-text-muted" aria-hidden="true" />
          </M3eIconButton>
        </div>
      </M3eCard>
    );
  }

  return (
    <div className="p-4 sm:p-5 min-h-[84px] flex flex-col md:grid md:grid-cols-[240px_1fr_auto] md:items-center gap-4 md:gap-6 hover:bg-surface-container/60 transition-colors">
      {/* Column 1: Leading Avatar & Title */}
      <div className="flex items-center gap-4 min-w-0">
        <ProviderGlyph provider={provider} domain={domain} size="md" />
        <div className="flex flex-col gap-1 min-w-0">
          <h3 className="font-bold text-[16px] text-text tracking-tight truncate">
            {provider.name}
          </h3>
          <span
            className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold w-fit border ${
              isFree
                ? "bg-success-container/60 text-on-success-container border-success/25"
                : "bg-surface-container-high text-text-muted border-outline-variant/40"
            }`}
          >
            {isFree ? "Free Tier" : provider.pricing}
          </span>
        </div>
      </div>

      {/* Column 2: Connected Key Chips */}
      <div className="flex items-center gap-2.5 flex-wrap min-h-[36px]">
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
            className="h-9 min-w-[112px]"
            title="Test connection and check latency"
          >
            {isChecking ? (
              <>
                <Md3LoadingIndicator slot="icon" size="xs" className="text-primary" />
                <span>Testing...</span>
              </>
            ) : (
              <>
                <RiPulseLine slot="icon" className="w-4 h-4 text-primary" aria-hidden="true" />
                <span>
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
          className="h-9 min-w-[84px]"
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
          <RiQuestionLine className="w-5 h-5 text-text-muted" aria-hidden="true" />
        </M3eIconButton>
      </div>
    </div>
  );
}
