"use client";

import { useState, useEffect, useCallback, useMemo } from "react";
import {
  RiSparklingFill,
  RiKey2Fill,
  RiInformationLine,
  RiAddLine,
  RiCpuLine,
  RiRefreshLine,
  RiErrorWarningLine,
} from "@remixicon/react";
import { ApiKey } from "../../types";
import { BACKEND_URL } from "@/lib/api";
import { useAuth } from "@/lib/auth-context";
import { useSnackbar } from "@/components/providers/SnackbarProvider";
import { M3Select } from "@/components/atoms/M3Select";
import { Md3LoadingIndicator } from "@/components/atoms/Md3Loading";

export interface LiveModel {
  id: string;
  name: string;
  context_window?: number;
}

const PROVIDER_NAMES: Record<string, string> = {
  google: "Google Gemini",
  openai: "OpenAI",
  anthropic: "Anthropic",
  deepseek: "DeepSeek",
  groq: "Groq",
  mistral: "Mistral AI",
  openrouter: "OpenRouter",
  perplexity: "Perplexity",
};

const ALL_SUPPORTED_PROVIDERS = [
  "google",
  "openai",
  "anthropic",
  "deepseek",
  "groq",
  "mistral",
  "openrouter",
  "perplexity",
];

function formatContextWindow(tokens?: number): string | undefined {
  if (!tokens || !Number.isFinite(tokens) || tokens <= 0) return undefined;
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M context`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}k context`;
  }
  return `${tokens} tokens`;
}

export function ModelSelection({
  keys,
  onAddKey,
}: {
  keys: ApiKey[];
  onAddKey?: () => void;
}) {
  const { session } = useAuth();
  const token = session?.access_token;
  const { showMessage } = useSnackbar();
  const API_URL = BACKEND_URL;

  const [mode, setMode] = useState<"manual" | "smart">("manual");
  const [modelId, setModelId] = useState("");
  const [selectedProvider, setSelectedProvider] = useState<string>("");

  // Live models fetched strictly from each provider's API endpoint
  const [dynamicModels, setDynamicModels] = useState<Record<string, LiveModel[]>>({});
  const [modelErrors, setModelErrors] = useState<Record<string, string>>({});
  const [loadingModels, setLoadingModels] = useState(false);

  // Pick initial connected provider when keys load and nothing is chosen yet
  useEffect(() => {
    if (selectedProvider) return;
    const active = keys.find((k) => k.status !== "invalid");
    if (active) {
      setSelectedProvider(active.provider_id);
    } else if (keys.length > 0) {
      setSelectedProvider(keys[0].provider_id);
    } else {
      setSelectedProvider("google");
    }
  }, [keys, selectedProvider]);

  // Fetch saved user preferences when auth token is available
  useEffect(() => {
    if (!token) return;
    fetch(`${API_URL}/api-keys/model-preferences`, {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then((res) => {
        if (!res.ok) throw new Error("Failed to fetch model preferences");
        return res.json();
      })
      .then((data) => {
        setMode(data.mode || "manual");
        if (data.model_id) {
          setModelId(data.model_id);
        }
        const matchedKey = data.provider_credential_id
          ? keys.find((k) => k.id === data.provider_credential_id)
          : null;
        if (matchedKey?.provider_id) {
          setSelectedProvider(matchedKey.provider_id);
        } else if (
          data.resolved_provider &&
          data.resolved_provider !== "default" &&
          ALL_SUPPORTED_PROVIDERS.includes(data.resolved_provider)
        ) {
          setSelectedProvider(data.resolved_provider);
        }
      })
      .catch(() => {});
  }, [token, API_URL, keys]);

  // Dynamic model fetching strictly from GET /api-keys/{provider_id}/models
  const fetchProviderModels = useCallback(
    async (providerId: string) => {
      if (!token || !providerId) return;
      const hasKey = keys.some(
        (k) => k.provider_id === providerId && k.status !== "invalid"
      );
      if (!hasKey) return;

      setLoadingModels(true);
      setModelErrors((prev) => {
        const next = { ...prev };
        delete next[providerId];
        return next;
      });
      try {
        const res = await fetch(`${API_URL}/api-keys/${providerId}/models`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(
            data.detail || `Failed to fetch live models (HTTP ${res.status})`
          );
        }
        const rawList = Array.isArray(data)
          ? data
          : data.models || data.available_models || data.data || [];
        const parsed: LiveModel[] = rawList
          .map((item: unknown): LiveModel | null => {
            if (typeof item === "string") {
              return item ? { id: item, name: item } : null;
            }
            if (item && typeof item === "object") {
              const obj = item as {
                id?: string;
                name?: string;
                context_window?: number;
              };
              const id = (obj.id || obj.name || "").trim();
              if (!id) return null;
              return {
                id,
                name: (obj.name || id).trim(),
                context_window:
                  typeof obj.context_window === "number"
                    ? obj.context_window
                    : undefined,
              };
            }
            return null;
          })
          .filter((m: LiveModel | null): m is LiveModel => Boolean(m));

        setDynamicModels((prev) => ({ ...prev, [providerId]: parsed }));
      } catch (err: unknown) {
        const msg =
          err instanceof Error
            ? err.message
            : "Could not reach provider models endpoint";
        setModelErrors((prev) => ({ ...prev, [providerId]: msg }));
        setDynamicModels((prev) => {
          const next = { ...prev };
          delete next[providerId];
          return next;
        });
      } finally {
        setLoadingModels(false);
      }
    },
    [token, keys, API_URL]
  );

  // Trigger live model fetch whenever selectedProvider or keys change
  useEffect(() => {
    if (selectedProvider && token) {
      fetchProviderModels(selectedProvider);
    }
  }, [selectedProvider, token, fetchProviderModels]);

  const activeKeyForSelectedProvider = useMemo(
    () =>
      keys.find(
        (k) =>
          k.provider_id === selectedProvider &&
          k.is_default_for_provider &&
          k.status !== "invalid"
      ) ||
      keys.find((k) => k.provider_id === selectedProvider && k.status !== "invalid") ||
      null,
    [keys, selectedProvider]
  );

  // Save model selection preferences back to backend
  const updatePrefs = async (updates: {
    mode?: "manual" | "smart";
    model_id?: string;
    provider_credential_id?: string | null;
  }) => {
    if (updates.mode) setMode(updates.mode);
    if (updates.model_id !== undefined) setModelId(updates.model_id);

    if (!token) return;
    try {
      const res = await fetch(`${API_URL}/api-keys/model-preferences`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(updates),
      });
      if (res.ok) {
        showMessage("Preferences saved", { variant: "success" });
      } else {
        const err = await res.json().catch(() => ({}));
        showMessage(err.detail || "Failed to save preferences", { variant: "error" });
      }
    } catch {
      showMessage("Failed to save preferences", { variant: "error" });
    }
  };

  const isSmart = mode === "smart";
  const hasKeys = keys.length > 0;
  const hasKeyForSelectedProvider = Boolean(activeKeyForSelectedProvider);

  const availableModelsForProvider = useMemo(
    () => dynamicModels[selectedProvider] || [],
    [dynamicModels, selectedProvider]
  );

  const currentFetchError = modelErrors[selectedProvider];

  const activeModel = useMemo(
    () => availableModelsForProvider.find((m) => m.id === modelId) || null,
    [availableModelsForProvider, modelId]
  );

  return (
    <section className="relative z-20 bg-surface-container/35 border border-border/80 rounded-[32px] p-6 sm:p-8 shadow-sm backdrop-blur-sm transition-all duration-300">
      {/* clipped ambient glow wrapper so dropdowns inside section are never clipped */}
      <div className="absolute inset-0 rounded-[32px] overflow-hidden pointer-events-none">
        <div className="absolute -top-16 -right-16 w-52 h-52 bg-primary/10 rounded-full blur-[60px]" />
      </div>

      {/* header bar with title and active status chip */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-6 relative z-10">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-[18px] bg-primary-container/40 text-primary flex items-center justify-center shrink-0 shadow-xs">
            <RiCpuLine className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-xl sm:text-2xl font-bold text-text tracking-tight leading-snug">
              Intelligence &amp; Routing
            </h2>
            <p className="text-[13px] sm:text-[14px] text-text-muted">
              Configure how AI models power live meetings and queries.
            </p>
          </div>
        </div>

        {/* tonal status chip showing current active engine */}
        <div className="shrink-0 self-start sm:self-auto">
          {isSmart ? (
            <div className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full text-xs font-bold bg-primary-container text-on-primary-container border border-primary/25 shadow-xs transition-all">
              <RiSparklingFill className="w-3.5 h-3.5" />
              <span>Active: MeetMaxxing AI</span>
            </div>
          ) : (
            <div className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full text-xs font-bold bg-warning-container text-on-warning-container border border-warning/30 shadow-xs transition-all">
              <RiKey2Fill className="w-3.5 h-3.5" />
              <span className="truncate max-w-[180px]">
                Active: {modelId ? `BYOK (${modelId})` : "BYOK"}
              </span>
            </div>
          )}
        </div>
      </div>

      {/* segmented routing mode selection cards */}
      <div className="flex flex-col gap-3 relative z-10 mb-6">
        <label className="text-[11px] font-bold uppercase tracking-wider text-text-muted">
          Routing Mode
        </label>
        <div
          className="grid grid-cols-1 sm:grid-cols-2 gap-3.5"
          role="radiogroup"
          aria-label="Routing Mode"
        >
          {/* app default option */}
          <button
            type="button"
            onClick={() => updatePrefs({ mode: "smart" })}
            className={`relative flex items-start gap-4 p-4 sm:p-5 rounded-[24px] border-2 text-left cursor-pointer transition-all duration-300 active:scale-[0.98] ${
              isSmart
                ? "bg-primary-container/20 border-primary text-text shadow-sm ring-2 ring-primary/20"
                : "bg-surface hover:bg-surface-container/60 border-border/60 text-text-muted hover:border-border"
            }`}
          >
            <div
              className={`w-11 h-11 rounded-[16px] flex items-center justify-center shrink-0 transition-colors ${
                isSmart
                  ? "bg-primary text-on-primary shadow-xs"
                  : "bg-surface-container-highest text-text-muted"
              }`}
            >
              <RiSparklingFill className="w-5 h-5" />
            </div>
            <div className="flex-1 min-w-0 pr-6">
              <div className="flex items-center gap-2 mb-1">
                <span className="font-bold text-[15px] text-text">App default</span>
                <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-primary-container/60 text-on-primary-container uppercase tracking-wide">
                  Zero Config
                </span>
              </div>
              <p className="text-[13px] text-text-muted leading-relaxed">
                Automated multi-model failover cluster. No keys needed.
              </p>
            </div>
            <div
              className={`w-5 h-5 rounded-full flex items-center justify-center shrink-0 mt-0.5 border-2 transition-all ${
                isSmart ? "border-primary bg-primary" : "border-text-muted/40 bg-transparent"
              }`}
            >
              {isSmart && <div className="w-2 h-2 rounded-full bg-on-primary" />}
            </div>
          </button>

          {/* user byok option */}
          <button
            type="button"
            onClick={() => updatePrefs({ mode: "manual" })}
            className={`relative flex items-start gap-4 p-4 sm:p-5 rounded-[24px] border-2 text-left cursor-pointer transition-all duration-300 active:scale-[0.98] ${
              !isSmart
                ? "bg-warning-container/30 border-warning text-text shadow-sm ring-2 ring-warning/20"
                : "bg-surface hover:bg-surface-container/60 border-border/60 text-text-muted hover:border-border"
            }`}
          >
            <div
              className={`w-11 h-11 rounded-[16px] flex items-center justify-center shrink-0 transition-colors ${
                !isSmart
                  ? "bg-warning text-on-warning shadow-xs"
                  : "bg-surface-container-highest text-text-muted"
              }`}
            >
              <RiKey2Fill className="w-5 h-5" />
            </div>
            <div className="flex-1 min-w-0 pr-6">
              <div className="flex items-center gap-2 mb-1">
                <span className="font-bold text-[15px] text-text">Use my keys (BYOK)</span>
                <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-warning-container text-on-warning-container uppercase tracking-wide">
                  Custom
                </span>
              </div>
              <p className="text-[13px] text-text-muted leading-relaxed">
                Direct inference via your connected providers with encrypted keys.
              </p>
            </div>
            <div
              className={`w-5 h-5 rounded-full flex items-center justify-center shrink-0 mt-0.5 border-2 transition-all ${
                !isSmart ? "border-warning bg-warning" : "border-text-muted/40 bg-transparent"
              }`}
            >
              {!isSmart && <div className="w-2 h-2 rounded-full bg-on-warning" />}
            </div>
          </button>
        </div>
      </div>

      {/* conditional active model selector or smart mode note */}
      <div className="relative z-10 pt-4 border-t border-border/60">
        {isSmart ? (
          <div className="flex items-center gap-3.5 p-4 rounded-[22px] bg-primary-container/20 border border-primary/20 text-text transition-all">
            <div className="w-8 h-8 rounded-full bg-primary/10 text-primary flex items-center justify-center shrink-0">
              <RiInformationLine className="w-4 h-4" />
            </div>
            <p className="text-[13px] text-text leading-relaxed">
              Standard models are automatically routed by MeetMaxxing with failover. To route
              queries directly through your own model choice, switch to{" "}
              <strong className="font-semibold text-primary">Use my keys</strong>.
            </p>
          </div>
        ) : !hasKeys ? (
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 p-4 sm:p-5 rounded-[22px] bg-warning-container/30 border border-warning/30 text-text transition-all">
            <div className="flex items-center gap-3">
              <div className="w-8 h-8 rounded-full bg-warning-container text-warning flex items-center justify-center shrink-0">
                <RiInformationLine className="w-4 h-4" />
              </div>
              <div className="text-[13px] leading-relaxed">
                <span className="font-bold text-text">No API keys connected.</span> Connect an API
                provider key below to fetch available models and configure BYOK routing.
              </div>
            </div>
            {onAddKey && (
              <button
                type="button"
                onClick={onAddKey}
                className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-full bg-warning hover:brightness-110 text-on-warning text-xs font-bold transition-all shrink-0 active:scale-[0.98]"
              >
                <RiAddLine className="w-4 h-4" /> Connect Key
              </button>
            )}
          </div>
        ) : (
          <div className="flex flex-col gap-4">
            {/* Provider selection tabs */}
            <div>
              <div className="flex items-center justify-between mb-2">
                <label className="text-[11px] font-bold uppercase tracking-wider text-text-muted">
                  Provider
                </label>
                <span className="text-[12px] text-primary font-medium">
                  {keys.length} key{keys.length > 1 ? "s" : ""} connected
                </span>
              </div>
              <div className="flex items-center gap-1.5 overflow-x-auto pb-1 scrollbar-none">
                {ALL_SUPPORTED_PROVIDERS.map((pId) => {
                  const hasKey = keys.some(
                    (k) => k.provider_id === pId && k.status !== "invalid"
                  );
                  const isSelected = selectedProvider === pId;

                  return (
                    <button
                      key={pId}
                      type="button"
                      onClick={() => setSelectedProvider(pId)}
                      className={`px-3 py-1.5 rounded-full text-xs font-semibold shrink-0 transition-all flex items-center gap-1.5 border ${
                        isSelected
                          ? "bg-primary text-on-primary border-primary shadow-xs"
                          : hasKey
                          ? "bg-surface-container-high/60 border-border/80 text-text hover:bg-surface-container-highest"
                          : "bg-surface/40 border-border/40 text-text-muted hover:text-text"
                      }`}
                    >
                      <span>{PROVIDER_NAMES[pId] || pId}</span>
                      {hasKey && (
                        <span
                          className={`w-1.5 h-1.5 rounded-full ${
                            isSelected ? "bg-on-primary" : "bg-success"
                          }`}
                        />
                      )}
                    </button>
                  );
                })}
              </div>
            </div>

            {!hasKeyForSelectedProvider ? (
              <div className="flex items-center justify-between gap-3 p-3.5 rounded-2xl bg-surface2/60 border border-border/80 text-xs">
                <div className="flex items-center gap-2 text-text-muted">
                  <RiInformationLine className="w-4 h-4 text-warning shrink-0" />
                  <span>
                    No active key connected for{" "}
                    <strong>{PROVIDER_NAMES[selectedProvider] || selectedProvider}</strong>. Connect
                    a key below to fetch available models from this endpoint.
                  </span>
                </div>
                {onAddKey && (
                  <button
                    type="button"
                    onClick={onAddKey}
                    className="inline-flex items-center gap-1 text-xs font-bold text-primary hover:underline shrink-0"
                  >
                    Connect key
                  </button>
                )}
              </div>
            ) : (
              <>
                {loadingModels && (
                  <div className="flex items-center gap-2 p-3 rounded-2xl bg-surface2/40 border border-border/40 text-xs text-text-muted">
                    <Md3LoadingIndicator size="sm" className="text-primary" />
                    <span>
                      Fetching available models from{" "}
                      {PROVIDER_NAMES[selectedProvider] || selectedProvider} endpoint...
                    </span>
                  </div>
                )}

                {!loadingModels && currentFetchError && (
                  <div className="flex items-center justify-between gap-3 p-3 rounded-2xl bg-risk/10 border border-risk/30 text-xs text-risk">
                    <div className="flex items-center gap-2 min-w-0">
                      <RiErrorWarningLine className="w-4 h-4 shrink-0" />
                      <span className="truncate">{currentFetchError}</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => fetchProviderModels(selectedProvider)}
                      className="inline-flex items-center gap-1 font-bold underline shrink-0"
                    >
                      Retry
                    </button>
                  </div>
                )}

                {/* Model select dropdown */}
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between max-w-xl">
                    <label
                      htmlFor="model-select"
                      className="text-[11px] font-bold uppercase tracking-wider text-text-muted"
                    >
                      Preferred Model (BYOK)
                    </label>
                    <button
                      type="button"
                      onClick={() => fetchProviderModels(selectedProvider)}
                      disabled={loadingModels}
                      className="inline-flex items-center gap-1 text-[11px] font-semibold text-primary hover:underline disabled:opacity-50"
                      title="Refresh models from provider API"
                    >
                      {loadingModels ? (
                        <Md3LoadingIndicator size="xs" className="text-primary" />
                      ) : (
                        <RiRefreshLine className="w-3.5 h-3.5" />
                      )}
                      <span>Refresh</span>
                    </button>
                  </div>

                  <div className="relative max-w-xl">
                    <M3Select
                      id="model-select"
                      value={modelId}
                      disabled={loadingModels || availableModelsForProvider.length === 0}
                      onChange={(val) =>
                        updatePrefs({
                          model_id: String(val),
                          provider_credential_id: activeKeyForSelectedProvider?.id || null,
                        })
                      }
                      placeholder={
                        loadingModels
                          ? "Loading models..."
                          : availableModelsForProvider.length === 0
                          ? "No models returned by endpoint"
                          : "Choose an available model"
                      }
                      leadingIcon={RiCpuLine}
                      options={availableModelsForProvider.map((m) => {
                        const ctx = formatContextWindow(m.context_window);
                        const descParts = [
                          m.name !== m.id ? m.id : null,
                          ctx,
                        ].filter(Boolean);
                        return {
                          value: m.id,
                          label: m.name || m.id,
                          description: descParts.length > 0 ? descParts.join(" • ") : undefined,
                        };
                      })}
                    />
                  </div>
                </div>

                {/* Real endpoint metadata for currently active model */}
                {(activeModel || modelId) && (
                  <div className="flex flex-wrap items-center gap-2 pt-1 text-xs">
                    <span className="px-2.5 py-1 rounded-full bg-surface-container-highest border border-border/80 font-mono text-[11px] text-text">
                      {activeModel?.id || modelId}
                    </span>
                    {activeModel?.context_window && (
                      <span className="px-2.5 py-1 rounded-full bg-primary/10 border border-primary/20 text-[11px] font-semibold text-primary">
                        {formatContextWindow(activeModel.context_window)}
                      </span>
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
