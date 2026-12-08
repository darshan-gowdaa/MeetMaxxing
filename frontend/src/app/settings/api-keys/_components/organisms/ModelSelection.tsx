"use client";

import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import {
  RiSparklingFill,
  RiKey2Fill,
  RiInformationLine,
  RiAddLine,
  RiCpuLine,
  RiRefreshLine,
  RiErrorWarningLine,
} from "@remixicon/react";
import { ApiKey, DiscoveredModel, Provider } from "../../types";
import { authFetch } from "@/lib/api";
import { broadcastExtensionKeySync, toUserError } from "@/lib/errors";
import { useAuth } from "@/lib/auth-context";
import { useSnackbar } from "@/components/providers/SnackbarProvider";
import { M3eCard } from "@m3e/react/card";
import { M3eButton } from "@m3e/react/button";
import { M3eDivider } from "@m3e/react/divider";
import { M3eFilterChip, M3eFilterChipSet } from "@m3e/react/chips";
import { M3Select } from "@/components/atoms/M3Select";
import { Md3LoadingIndicator } from "@/components/atoms/Md3Loading";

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
  providers = [],
  onAddKey,
}: {
  keys: ApiKey[];
  providers?: Provider[];
  onAddKey?: () => void;
}) {
  const { session } = useAuth();
  const userId = session?.user?.id || null;
  const { showMessage } = useSnackbar();

  const providerTabs = useMemo(() => {
    if (providers.length > 0) {
      return providers.filter((p) => p.id !== "custom").map((p) => p.id);
    }
    return Array.from(new Set(keys.map((k) => k.provider_id).filter(Boolean)));
  }, [providers, keys]);

  const getProviderName = useCallback(
    (pid: string) =>
      providers.find((p) => p.id === pid)?.name || PROVIDER_NAMES[pid] || pid,
    [providers]
  );

  const [mode, setMode] = useState<"manual" | "smart">("manual");
  const [modelId, setModelId] = useState("");
  const [selectedProvider, setSelectedProvider] = useState<string>("");

  const [dynamicModels, setDynamicModels] = useState<Record<string, DiscoveredModel[]>>({});
  const [loadingModels, setLoadingModels] = useState(false);
  const [modelFetchError, setModelFetchError] = useState<string>("");

  const modelsAbortRef = useRef<AbortController | null>(null);
  const modelsReqSeqRef = useRef(0);
  const keysRef = useRef(keys);
  keysRef.current = keys;

  // Pick initial connected provider once when keys arrive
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

  // Fetch saved preferences once per signed-in user (never overwrite tab on key list refresh)
  useEffect(() => {
    if (!userId) return;
    const ctrl = new AbortController();
    authFetch("/api-keys/model-preferences", { signal: ctrl.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!data || ctrl.signal.aborted) return;
        setMode(data.mode || "manual");
        if (data.model_id) setModelId(data.model_id);
        const matchedKey = data.provider_credential_id
          ? keysRef.current.find((k) => k.id === data.provider_credential_id)
          : null;
        if (matchedKey?.provider_id) {
          setSelectedProvider(matchedKey.provider_id);
        } else if (
          data.resolved_provider &&
          data.resolved_provider !== "default" &&
          (providerTabs.includes(data.resolved_provider) || ALL_SUPPORTED_PROVIDERS.includes(data.resolved_provider))
        ) {
          setSelectedProvider(data.resolved_provider);
        }
      })
      .catch(() => {});
    return () => ctrl.abort();
  }, [userId, providerTabs]);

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

  // Trigger model fetch when selected key identity changes, not during temporary status checks
  const activeKeySig = activeKeyForSelectedProvider
    ? activeKeyForSelectedProvider.id
    : "none";

  // Fetch + ping live callable models ranked by intelligence for the active provider
  const fetchProviderModels = useCallback(
    async (providerId: string, refresh = false) => {
      if (!userId || !providerId) {
        setLoadingModels(false);
        return;
      }
      const hasKey = keysRef.current.some(
        (k) => k.provider_id === providerId && k.status !== "invalid"
      );
      if (!hasKey) {
        modelsAbortRef.current?.abort();
        setModelFetchError("");
        setLoadingModels(false);
        return;
      }

      modelsAbortRef.current?.abort();
      const ctrl = new AbortController();
      modelsAbortRef.current = ctrl;
      const seq = ++modelsReqSeqRef.current;
      let timedOut = false;
      const timeoutId = setTimeout(() => {
        timedOut = true;
        ctrl.abort();
      }, 26000);

      setLoadingModels(true);
      setModelFetchError("");
      try {
        const qs = refresh ? "?verify=true&refresh=true" : "?verify=true";
        const res = await authFetch(`/api-keys/${providerId}/models${qs}`, {
          signal: ctrl.signal,
        });
        if ((ctrl.signal.aborted && !timedOut) || seq !== modelsReqSeqRef.current) return;
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(
            toUserError(
              { status: res.status, detail: data.detail },
              "Couldn't test available models right now."
            )
          );
        }
        const rawList = Array.isArray(data) ? data : data.models || [];
        const parsed: DiscoveredModel[] = rawList
          .map((item: unknown): DiscoveredModel | null => {
            if (typeof item === "string") {
              return item ? { id: item, name: item } : null;
            }
            if (item && typeof item === "object") {
              const obj = item as DiscoveredModel;
              const id = (obj.id || obj.name || "").trim();
              if (!id) return null;
              return {
                ...obj,
                id,
                name: (obj.name || id).trim(),
              };
            }
            return null;
          })
          .filter((m: DiscoveredModel | null): m is DiscoveredModel => Boolean(m));

        setDynamicModels((prev) => ({ ...prev, [providerId]: parsed }));
        if (parsed.length === 0) {
          setModelFetchError(
            "No working models responded to the connection test for this key."
          );
        }
      } catch (err: unknown) {
        if ((ctrl.signal.aborted && !timedOut) || seq !== modelsReqSeqRef.current) return;
        const msg = timedOut
          ? "Verification timed out. Click Ping & Refresh to try again."
          : toUserError(
              err,
              "Couldn't verify live models from this provider right now."
            );
        setModelFetchError(msg);
        showMessage(msg, {
          variant: "error",
          action: {
            label: "Retry",
            onClick: () => void fetchProviderModels(providerId, true),
          },
        });
      } finally {
        clearTimeout(timeoutId);
        if (seq === modelsReqSeqRef.current) {
          setLoadingModels(false);
        }
      }
    },
    [userId, showMessage]
  );

  useEffect(() => {
    if (selectedProvider && userId && activeKeySig !== "none") {
      void fetchProviderModels(selectedProvider);
    } else {
      setLoadingModels(false);
    }
    return () => {
      modelsAbortRef.current?.abort();
    };
  }, [selectedProvider, userId, activeKeySig, fetchProviderModels]);

  const hasAnyUsableKey = useMemo(
    () => keys.some((k) => k.status !== "invalid"),
    [keys]
  );

  // Persist routing preference & notify browser extension instantaneously
  const updatePrefs = useCallback(
    async (
      updates: {
        mode?: "manual" | "smart";
        model_id?: string;
        provider_credential_id?: string | null;
      },
      silent = false
    ) => {
      const prevMode = mode;
      const prevModelId = modelId;
      if (updates.mode) setMode(updates.mode);
      if (updates.model_id !== undefined) setModelId(updates.model_id);

      if (!userId) return;
      try {
        const res = await authFetch("/api-keys/model-preferences", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(updates),
        });
        if (res.ok) {
          broadcastExtensionKeySync({ action: "preferences_updated", ...updates });
          if (!silent) showMessage("Preferences saved", { variant: "success" });
        } else {
          setMode(prevMode);
          setModelId(prevModelId);
          if (!silent) {
            const err = await res.json().catch(() => ({}));
            showMessage(
              toUserError({ status: res.status, detail: err.detail }, "Couldn't save your preference."),
              { variant: "error" }
            );
          }
        }
      } catch (e) {
        setMode(prevMode);
        setModelId(prevModelId);
        if (!silent) {
          showMessage(toUserError(e, "Couldn't save your preference."), { variant: "error" });
        }
      }
    },
    [mode, modelId, userId, showMessage]
  );

  // Auto-bind top verified chat model when Custom Key mode has an empty/obsolete/mismatched model
  useEffect(() => {
    if (mode !== "manual" || !activeKeyForSelectedProvider || loadingModels) return;
    const models = dynamicModels[selectedProvider];
    if (!models || models.length === 0) return;
    const isStillValid = Boolean(modelId && models.some((m) => m.id === modelId));
    if (!isStillValid) {
      const topModel = models[0].id;
      void updatePrefs(
        {
          mode: "manual",
          model_id: topModel,
          provider_credential_id: activeKeyForSelectedProvider.id,
        },
        true
      );
    }
  }, [mode, selectedProvider, activeKeyForSelectedProvider, dynamicModels, loadingModels, modelId, updatePrefs]);

  const isSmart = mode === "smart";
  const hasKeyForSelectedProvider = Boolean(activeKeyForSelectedProvider);

  const availableModelsForProvider = useMemo(
    () => dynamicModels[selectedProvider] || [],
    [dynamicModels, selectedProvider]
  );

  const activeModel = useMemo(
    () => availableModelsForProvider.find((m) => m.id === modelId) || null,
    [availableModelsForProvider, modelId]
  );

  return (
    <M3eCard
      variant="filled"
      className="relative z-20 rounded-[28px] p-6 sm:p-8 min-h-[348px]"
      style={{
        ["--m3e-card-shape" as string]: "28px",
        ["--m3e-card-container-color" as string]: "var(--surface-container-low)",
      }}
    >
      {/* Header bar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-6 min-h-[52px]">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-[18px] bg-primary-container text-on-primary-container flex items-center justify-center shrink-0">
            <RiCpuLine className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-xl sm:text-2xl font-bold text-text tracking-tight leading-snug">
              AI Routing &amp; Models
            </h2>
            <p className="text-[13px] sm:text-[14px] text-text-muted">
              Choose standard automatic routing or connect your own provider key.
            </p>
          </div>
        </div>

        <div className="shrink-0 self-start sm:self-auto h-8 flex items-center">
          {isSmart ? (
            <div className="inline-flex items-center gap-1.5 px-3.5 h-8 rounded-full text-xs font-bold bg-primary-container text-on-primary-container border border-primary/25">
              <RiSparklingFill className="w-3.5 h-3.5" />
              <span>Active: MeetMaxxing AI</span>
            </div>
          ) : !hasAnyUsableKey ? (
            <div className="inline-flex items-center gap-1.5 px-3.5 h-8 rounded-full text-xs font-bold bg-risk-container text-on-risk-container border border-risk/30">
              <RiErrorWarningLine className="w-3.5 h-3.5" />
              <span>Key Needed</span>
            </div>
          ) : (
            <div className="inline-flex items-center gap-1.5 px-3.5 h-8 rounded-full text-xs font-bold bg-warning-container text-on-warning-container border border-warning/30">
              <RiKey2Fill className="w-3.5 h-3.5" />
              <span className="truncate max-w-[190px]">
                Active: {modelId ? `Custom (${activeModel?.name || modelId})` : "Custom Key"}
              </span>
            </div>
          )}
        </div>
      </div>

      {/* Mode cards */}
      <div className="flex flex-col gap-3 relative z-10 mb-6">
        <label className="text-[11px] font-bold uppercase tracking-wider text-text-muted">
          Routing Mode
        </label>
        <div
          className="grid grid-cols-1 sm:grid-cols-2 gap-3.5"
          role="radiogroup"
          aria-label="Routing Mode"
        >
          <button
            type="button"
            onClick={() => void updatePrefs({ mode: "smart" })}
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
                <span className="font-bold text-[15px] text-text">Automatic</span>
                <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-primary-container/60 text-on-primary-container uppercase tracking-wide">
                  Zero Setup
                </span>
              </div>
              <p className="text-[13px] text-text-muted leading-relaxed">
                Uses MeetMaxxing&apos;s built-in multi-model failover automatically.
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

          <button
            type="button"
            onClick={() => void updatePrefs({ mode: "manual" })}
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
                <span className="font-bold text-[15px] text-text">Use my own key</span>
                <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-warning-container text-on-warning-container uppercase tracking-wide">
                  Custom
                </span>
              </div>
              <p className="text-[13px] text-text-muted leading-relaxed">
                Route requests directly through your own encrypted provider keys.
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

      {/* Model selection or M3 missing-key prompt */}
      <div className="relative z-10 pt-4 border-t border-border/60">
        {isSmart ? (
          <div className="flex items-center gap-3.5 p-4 rounded-[22px] bg-primary-container/20 border border-primary/20 text-text transition-all">
            <div className="w-8 h-8 rounded-full bg-primary/10 text-primary flex items-center justify-center shrink-0">
              <RiInformationLine className="w-4 h-4" />
            </div>
            <p className="text-[13px] text-text leading-relaxed">
              MeetMaxxing automatically selects healthy models with failover. To run on your own
              account and pick a specific model, switch to{" "}
              <strong className="font-semibold text-primary">Use my own key</strong>.
            </p>
          </div>
        ) : !hasAnyUsableKey ? (
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 p-5 rounded-[24px] bg-warning-container/40 border border-warning/40 text-text transition-all">
            <div className="flex items-start gap-3">
              <div className="w-9 h-9 rounded-2xl bg-warning/20 text-warning flex items-center justify-center shrink-0 mt-0.5">
                <RiErrorWarningLine className="w-5 h-5" />
              </div>
              <div className="text-[13px] leading-relaxed">
                <p className="font-bold text-text mb-0.5">
                  Action needed: Configure a provider key
                </p>
                <p className="text-text-muted">
                  Custom key routing is active, but no working key is connected yet. Add a key
                  below or switch back to Automatic routing so your meetings continue without
                  interruption.
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0 flex-wrap">
              <button
                type="button"
                onClick={() => void updatePrefs({ mode: "smart" })}
                className="inline-flex items-center justify-center px-4 py-2 rounded-full border border-border bg-surface hover:bg-surface-container text-text text-xs font-semibold transition-all active:scale-[0.98]"
              >
                Use Automatic
              </button>
              {onAddKey && (
                <button
                  type="button"
                  onClick={onAddKey}
                  className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-full bg-warning hover:brightness-110 text-on-warning text-xs font-bold transition-all active:scale-[0.98]"
                >
                  <RiAddLine className="w-4 h-4" /> Configure Key
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-4">
            {/* Provider selection tabs (M3E FilterChipSet) */}
            <div>
              <div className="flex items-center justify-between mb-2">
                <label className="text-[11px] font-bold uppercase tracking-wider text-text-muted">
                  Provider
                </label>
                <span className="text-[12px] text-primary font-medium">
                  {keys.length} key{keys.length > 1 ? "s" : ""} connected
                </span>
              </div>
              <M3eFilterChipSet className="min-h-[36px] flex flex-wrap gap-1.5">
                {(providerTabs.length > 0 ? providerTabs : ALL_SUPPORTED_PROVIDERS).map((pId) => {
                  const hasKey = keys.some(
                    (k) => k.provider_id === pId && k.status !== "invalid"
                  );
                  const isSelected = selectedProvider === pId;

                  return (
                    <M3eFilterChip
                      key={pId}
                      variant="outlined"
                      selected={isSelected}
                      onClick={() => setSelectedProvider(pId)}
                      className="h-8"
                    >
                      <span>{getProviderName(pId)}</span>
                      {hasKey && (
                        <span
                          slot="trailing-icon"
                          className={`w-1.5 h-1.5 rounded-full ${
                            isSelected ? "bg-primary" : "bg-success"
                          }`}
                        />
                      )}
                    </M3eFilterChip>
                  );
                })}
              </M3eFilterChipSet>
            </div>

            <M3eDivider />

            {!hasKeyForSelectedProvider ? (
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-4 rounded-[20px] bg-surface-container border border-outline-variant/40 text-xs min-h-[84px]">
                <div className="flex items-center gap-2.5 text-text-muted">
                  <RiInformationLine className="w-4 h-4 text-warning shrink-0" />
                  <span>
                    No key connected for <strong>{getProviderName(selectedProvider)}</strong> yet. Add
                    one below to verify and rank live models.
                  </span>
                </div>
                {onAddKey && (
                  <M3eButton variant="tonal" size="small" onClick={onAddKey} className="h-9 shrink-0">
                    <RiAddLine slot="icon" className="w-4 h-4" />
                    Configure key
                  </M3eButton>
                )}
              </div>
            ) : (
              <div className="flex flex-col gap-2 min-h-[132px]">
                {/* Reserved fixed-height status strip (0px CLS when loading or error toggles) */}
                <div className="min-h-[24px] flex items-center justify-between gap-3">
                  {loadingModels ? (
                    <p className="text-xs text-text-muted">
                      Checking live {getProviderName(selectedProvider)} model availability...
                    </p>
                  ) : modelFetchError ? (
                    <div className="flex items-center justify-between gap-3 w-full text-xs text-risk">
                      <span className="truncate">{modelFetchError}</span>
                      {onAddKey && (
                        <button
                          type="button"
                          onClick={onAddKey}
                          className="text-xs font-bold text-primary hover:underline shrink-0"
                        >
                          Re-verify key
                        </button>
                      )}
                    </div>
                  ) : (
                    <span className="text-xs text-text-muted">
                      {availableModelsForProvider.length} verified model
                      {availableModelsForProvider.length === 1 ? "" : "s"} sorted by intelligence
                    </span>
                  )}
                </div>

                {/* Model dropdown sorted highest intelligence first */}
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between max-w-xl h-8">
                    <label
                      htmlFor="model-select"
                      className="text-[11px] font-bold uppercase tracking-wider text-text-muted"
                    >
                      Preferred Model (Ranked by Intelligence)
                    </label>
                    <M3eButton
                      variant="text"
                      size="extra-small"
                      onClick={() => void fetchProviderModels(selectedProvider, true)}
                      disabled={loadingModels}
                      className="h-8 min-w-[128px]"
                      title="Ping all available models to verify working ones"
                    >
                      {loadingModels ? (
                        <Md3LoadingIndicator slot="icon" size="xs" className="text-primary" />
                      ) : (
                        <RiRefreshLine slot="icon" className="w-3.5 h-3.5" />
                      )}
                      <span>{loadingModels ? "Refreshing..." : "Ping & Refresh"}</span>
                    </M3eButton>
                  </div>

                  <div className="relative max-w-xl min-h-[48px]">
                    <M3Select
                      id="model-select"
                      value={modelId}
                      disabled={loadingModels || availableModelsForProvider.length === 0}
                      onChange={(val) =>
                        void updatePrefs({
                          model_id: String(val),
                          provider_credential_id: activeKeyForSelectedProvider?.id || null,
                        })
                      }
                      placeholder={
                        loadingModels
                          ? "Pinging models..."
                          : availableModelsForProvider.length === 0
                          ? "No verified working models"
                          : "Choose a verified model"
                      }
                      leadingIcon={RiCpuLine}
                      options={availableModelsForProvider.map((m) => {
                        const ctx = formatContextWindow(m.context_window);
                        const lat = typeof m.latency_ms === "number" ? `${m.latency_ms}ms` : null;
                        const descParts = [
                          m.intelligence_tier || null,
                          m.name !== m.id ? m.id : null,
                          ctx,
                          lat,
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

                {/* Reserved metadata strip (zero vertical shift when model resolves) */}
                <div className="flex flex-wrap items-center gap-2 pt-1 text-xs min-h-[30px]">
                  {(activeModel || modelId) && (
                    <>
                      <span className="px-2.5 py-0.5 rounded-full bg-surface-container-highest border border-outline-variant/40 font-mono text-[11px] text-text">
                        {activeModel?.id || modelId}
                      </span>
                      {activeModel?.intelligence_tier && (
                        <span className="px-2.5 py-0.5 rounded-full bg-tertiary-container text-on-tertiary-container text-[11px] font-semibold">
                          {activeModel.intelligence_tier}
                        </span>
                      )}
                      {activeModel?.context_window && (
                        <span className="px-2.5 py-0.5 rounded-full bg-primary/10 border border-primary/20 text-[11px] font-semibold text-primary">
                          {formatContextWindow(activeModel.context_window)}
                        </span>
                      )}
                      {typeof activeModel?.latency_ms === "number" && (
                        <span className="px-2.5 py-0.5 rounded-full bg-success/10 border border-success/20 text-[11px] font-semibold text-success">
                          {activeModel.latency_ms} ms
                        </span>
                      )}
                    </>
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </M3eCard>
  );
}
