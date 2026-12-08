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
  RiCheckLine,
} from "@remixicon/react";
import { ApiKey, DiscoveredModel, Provider } from "../../types";
import { authFetch } from "@/lib/api";
import { broadcastExtensionKeySync, toUserError } from "@/lib/errors";
import { useAuth } from "@/lib/auth-context";
import { useSnackbar } from "@/components/providers/SnackbarProvider";
import { M3eCard } from "@m3e/react/card";
import { M3eButton } from "@m3e/react/button";
import { M3eDivider } from "@m3e/react/divider";
import { M3eHeading } from "@m3e/react/heading";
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
          const serverHint = typeof data?.error === "string" ? data.error.trim() : "";
          setModelFetchError(
            serverHint || "No working models responded to the connection test for this key."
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
      className="relative z-20 rounded-[28px] block w-full border border-outline-variant/15"
      style={{
        ["--m3e-card-shape" as string]: "28px",
        ["--m3e-filled-card-container-color" as string]: "var(--surface-container-low)",
      }}
    >
      <div className="p-6 sm:p-8 flex flex-col gap-6">
        {/* Header bar */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 min-h-[48px]">
          <div className="flex items-center gap-3.5 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-primary-container text-on-primary-container flex items-center justify-center shrink-0">
              <RiCpuLine className="w-5 h-5" aria-hidden="true" />
            </div>
            <div className="flex flex-col gap-0.5 min-w-0">
              <M3eHeading variant="title" size="large" level={2} className="text-text font-medium">
                AI routing &amp; models
              </M3eHeading>
              <p className="text-xs sm:text-sm text-text-muted">
                Choose automatic built-in failover or route through your own API key
              </p>
            </div>
          </div>

          <div className="shrink-0 self-start sm:self-auto flex items-center">
            {isSmart ? (
              <span className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full text-xs font-medium bg-primary-container text-on-primary-container">
                <span className="w-1.5 h-1.5 rounded-full bg-on-primary-container" />
                <span>Automatic routing</span>
              </span>
            ) : !hasAnyUsableKey ? (
              <span className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full text-xs font-medium bg-risk-container text-on-risk-container">
                <RiErrorWarningLine className="w-4 h-4" aria-hidden="true" />
                <span>Key required</span>
              </span>
            ) : (
              <span className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full text-xs font-medium bg-primary-container text-on-primary-container">
                <span className="w-1.5 h-1.5 rounded-full bg-on-primary-container" />
                <span className="truncate max-w-[220px] font-mono tabular-nums">
                  {getProviderName(selectedProvider)} · {activeModel?.name || modelId || "Auto"}
                </span>
              </span>
            )}
          </div>
        </div>

        {/* Mode selection */}
        <div className="flex flex-col gap-3">
          <span className="text-xs font-medium text-text-muted">Routing mode</span>
          <div
            className="grid grid-cols-1 md:grid-cols-2 gap-4"
            role="radiogroup"
            aria-label="Routing mode"
          >
            <button
              type="button"
              onClick={() => void updatePrefs({ mode: "smart" })}
              className={`flex items-start gap-4 p-5 rounded-[24px] text-left cursor-pointer transition-colors min-h-[104px] ${
                isSmart
                  ? "bg-primary-container text-on-primary-container border-2 border-primary"
                  : "bg-surface-container border border-outline-variant/30 text-text-muted hover:bg-surface-container-high hover:border-primary/40"
              }`}
            >
              <div
                className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 transition-colors ${
                  isSmart
                    ? "bg-on-primary-container/15 text-on-primary-container"
                    : "bg-surface-container-high text-text-muted"
                }`}
              >
                <RiSparklingFill className="w-4 h-4" aria-hidden="true" />
              </div>
              <div className="flex-1 min-w-0 pr-2">
                <div className="flex items-center gap-2 mb-1">
                  <span className={`font-semibold text-[15px] ${isSmart ? "text-on-primary-container" : "text-text"}`}>
                    Automatic
                  </span>
                  <span className={`text-xs font-mono ${isSmart ? "text-on-primary-container/80" : "text-text-muted"}`}>
                    Built-in
                  </span>
                </div>
                <p className={`text-xs leading-relaxed ${isSmart ? "text-on-primary-container/80" : "text-text-muted"}`}>
                  Selects healthy models across MeetMaxxing providers with automatic failover.
                </p>
              </div>
              <div
                className={`w-5 h-5 rounded-full flex items-center justify-center shrink-0 mt-0.5 border-2 transition-colors ${
                  isSmart ? "border-on-primary-container bg-on-primary-container" : "border-outline-variant bg-transparent"
                }`}
              >
                {isSmart && <div className="w-2 h-2 rounded-full bg-primary-container" />}
              </div>
            </button>

            <button
              type="button"
              onClick={() => void updatePrefs({ mode: "manual" })}
              className={`flex items-start gap-4 p-5 rounded-[24px] text-left cursor-pointer transition-colors min-h-[104px] ${
                !isSmart
                  ? "bg-primary-container text-on-primary-container border-2 border-primary"
                  : "bg-surface-container border border-outline-variant/30 text-text-muted hover:bg-surface-container-high hover:border-primary/40"
              }`}
            >
              <div
                className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 transition-colors ${
                  !isSmart
                    ? "bg-on-primary-container/15 text-on-primary-container"
                    : "bg-surface-container-high text-text-muted"
                }`}
              >
                <RiKey2Fill className="w-4 h-4" aria-hidden="true" />
              </div>
              <div className="flex-1 min-w-0 pr-2">
                <div className="flex items-center gap-2 mb-1">
                  <span className={`font-semibold text-[15px] ${!isSmart ? "text-on-primary-container" : "text-text"}`}>
                    Custom key
                  </span>
                  <span className={`text-xs font-mono ${!isSmart ? "text-on-primary-container/80" : "text-text-muted"}`}>
                    BYOK
                  </span>
                </div>
                <p className={`text-xs leading-relaxed ${!isSmart ? "text-on-primary-container/80" : "text-text-muted"}`}>
                  Routes chat, memory search, and summaries strictly through your connected key.
                </p>
              </div>
              <div
                className={`w-5 h-5 rounded-full flex items-center justify-center shrink-0 mt-0.5 border-2 transition-colors ${
                  !isSmart ? "border-on-primary-container bg-on-primary-container" : "border-outline-variant bg-transparent"
                }`}
              >
                {!isSmart && <div className="w-2 h-2 rounded-full bg-primary-container" />}
              </div>
            </button>
          </div>
        </div>

        <M3eDivider />

        {/* Configuration / Model selection body */}
        {isSmart ? (
          <div className="flex items-center gap-3.5 p-4 rounded-2xl bg-surface-container/70 border border-outline-variant/20 min-h-[72px]">
            <RiInformationLine className="w-4 h-4 text-primary shrink-0" aria-hidden="true" />
            <p className="text-xs sm:text-[13px] text-text leading-relaxed">
              MeetMaxxing routes requests automatically with failover. Switch to{" "}
              <strong className="font-medium text-primary">Custom key</strong> to bind your own API credential and model.
            </p>
          </div>
        ) : !hasAnyUsableKey ? (
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 p-5 rounded-2xl bg-surface-container/70 border border-outline-variant/20 min-h-[88px]">
            <div className="flex items-start gap-3">
              <RiErrorWarningLine className="w-4 h-4 text-primary shrink-0 mt-0.5" aria-hidden="true" />
              <div className="text-xs sm:text-[13px] leading-relaxed">
                <p className="font-medium text-text mb-0.5">Configure a provider key</p>
                <p className="text-text-muted">
                  Custom key mode is active, but no working credential is connected yet. Add a key below or switch to Automatic.
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <M3eButton variant="outlined" size="small" onClick={() => void updatePrefs({ mode: "smart" })}>
                Use automatic
              </M3eButton>
              {onAddKey && (
                <M3eButton variant="filled" size="small" onClick={onAddKey}>
                  <RiAddLine slot="icon" className="w-4 h-4" aria-hidden="true" />
                  Connect key
                </M3eButton>
              )}
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-5">
            {/* Provider grid selector */}
            {(() => {
              const providerList = providerTabs.length > 0 ? providerTabs : ALL_SUPPORTED_PROVIDERS;
              const connectedProvidersCount = providerList.filter((pId) =>
                keys.some((k) => k.provider_id === pId && k.status !== "invalid")
              ).length;

              return (
                <div className="flex flex-col gap-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-text-muted">Provider</span>
                    <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-mono tabular-nums bg-primary-container text-on-primary-container">
                      <span className="w-1.5 h-1.5 rounded-full bg-on-primary-container" />
                      {connectedProvidersCount} of {providerList.length} connected
                    </span>
                  </div>
                  <div
                    className="grid grid-cols-2 sm:grid-cols-4 gap-3"
                    role="radiogroup"
                    aria-label="AI provider"
                  >
                    {providerList.map((pId) => {
                      const matchedKey =
                        keys.find(
                          (k) =>
                            k.provider_id === pId &&
                            k.is_default_for_provider &&
                            k.status !== "invalid"
                        ) ||
                        keys.find((k) => k.provider_id === pId && k.status !== "invalid") ||
                        null;
                      const isConnected = Boolean(matchedKey);
                      const isSelected = selectedProvider === pId;

                      return (
                        <button
                          key={pId}
                          type="button"
                          role="radio"
                          aria-checked={isSelected}
                          onClick={() => setSelectedProvider(pId)}
                          className={`group flex items-center justify-between gap-2 p-3 rounded-2xl text-left cursor-pointer transition-colors min-h-[60px] ${
                            isSelected
                              ? "bg-primary-container text-on-primary-container border-2 border-primary"
                              : isConnected
                              ? "bg-surface-container border border-outline-variant/30 text-text hover:bg-surface-container-high hover:border-primary/40"
                              : "bg-surface-container/60 border border-outline-variant/20 text-text-muted hover:bg-surface-container hover:text-text"
                          }`}
                        >
                          <div className="min-w-0 flex flex-col gap-0.5">
                            <span
                              className={`text-[13px] font-medium truncate ${
                                isSelected
                                  ? "text-on-primary-container font-semibold"
                                  : isConnected
                                  ? "text-text"
                                  : "text-text-muted group-hover:text-text"
                              }`}
                            >
                              {getProviderName(pId)}
                            </span>
                            {matchedKey ? (
                              <span
                                className={`text-[11px] font-mono tabular-nums truncate ${
                                  isSelected ? "text-on-primary-container/80" : "text-primary"
                                }`}
                              >
                                {matchedKey.status === "rate_limited"
                                  ? "Limited"
                                  : matchedKey.status === "unchecked"
                                  ? "Pending"
                                  : "Ready"}{" "}
                                · ••{matchedKey.last4}
                              </span>
                            ) : (
                              <span
                                className={`text-[11px] truncate ${
                                  isSelected ? "text-on-primary-container/75" : "text-text-muted/65"
                                }`}
                              >
                                Connect key
                              </span>
                            )}
                          </div>
                          <div className="shrink-0 flex items-center justify-center w-5 h-5">
                            {isSelected ? (
                              <span className="w-5 h-5 rounded-full bg-on-primary-container text-primary-container flex items-center justify-center">
                                <RiCheckLine className="w-3.5 h-3.5" aria-hidden="true" />
                              </span>
                            ) : isConnected ? (
                              <span
                                className={`w-2 h-2 rounded-full ${
                                  matchedKey?.status === "rate_limited" ? "bg-warning" : "bg-success"
                                }`}
                              />
                            ) : null}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })()}

            {!hasKeyForSelectedProvider ? (
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-5 rounded-2xl bg-surface-container/70 border border-outline-variant/20 text-xs min-h-[88px]">
                <div className="flex items-center gap-2.5 text-text-muted">
                  <RiInformationLine className="w-4 h-4 text-primary shrink-0" aria-hidden="true" />
                  <span>
                    No working key configured for{" "}
                    <strong className="font-medium text-text">{getProviderName(selectedProvider)}</strong>. Connect a key below to rank live models.
                  </span>
                </div>
                {onAddKey && (
                  <M3eButton variant="tonal" size="small" onClick={onAddKey} className="shrink-0">
                    <RiAddLine slot="icon" className="w-4 h-4" aria-hidden="true" />
                    Configure key
                  </M3eButton>
                )}
              </div>
            ) : (
              <div className="grid grid-cols-1 lg:grid-cols-[1.35fr_1fr] gap-4 items-stretch">
                {/* Left card: Live model selector */}
                <div className="p-5 rounded-2xl bg-surface-container/70 border border-outline-variant/20 flex flex-col justify-between gap-3 min-h-[148px]">
                  <div className="flex items-center justify-between gap-3">
                    <label htmlFor="model-select" className="text-xs font-medium text-text-muted">
                      Preferred model
                    </label>
                    <M3eButton
                      variant="tonal"
                      size="extra-small"
                      onClick={() => void fetchProviderModels(selectedProvider, true)}
                      disabled={loadingModels}
                      className="min-w-[132px]"
                      title="Ping all available models to verify working ones"
                    >
                      {loadingModels ? (
                        <Md3LoadingIndicator slot="icon" size="xs" className="text-on-primary-container" />
                      ) : (
                        <RiRefreshLine slot="icon" className="w-3.5 h-3.5" aria-hidden="true" />
                      )}
                      <span>{loadingModels ? "Refreshing" : "Ping & Refresh"}</span>
                    </M3eButton>
                  </div>

                  <div className="min-h-[48px]">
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
                          ? "Verifying models..."
                          : availableModelsForProvider.length === 0
                          ? "No verified working models"
                          : "Select a verified model"
                      }
                      leadingIcon={RiCpuLine}
                      options={availableModelsForProvider.map((m) => {
                        const ctx = formatContextWindow(m.context_window);
                        const lat = typeof m.latency_ms === "number" ? `${m.latency_ms} ms` : null;
                        const descParts = [
                          m.intelligence_tier || null,
                          m.name !== m.id ? m.id : null,
                          ctx,
                          lat,
                        ].filter(Boolean);
                        return {
                          value: m.id,
                          label: m.name || m.id,
                          description: descParts.length > 0 ? descParts.join(" · ") : undefined,
                        };
                      })}
                    />
                  </div>

                  {/* Reserved status readout (zero CLS) */}
                  <div className="min-h-[20px] flex items-center justify-between gap-2 text-xs">
                    {loadingModels ? (
                      <span className="text-text-muted">
                        Testing {getProviderName(selectedProvider)} models and sorting by capability
                      </span>
                    ) : modelFetchError ? (
                      <div className="flex items-center justify-between gap-2 w-full text-risk">
                        <span className="truncate">{modelFetchError}</span>
                        {onAddKey && (
                          <button
                            type="button"
                            onClick={onAddKey}
                            className="font-medium text-primary hover:underline shrink-0"
                          >
                            Re-verify
                          </button>
                        )}
                      </div>
                    ) : (
                      <span className="text-text-muted tabular-nums">
                        {availableModelsForProvider.length} verified{" "}
                        {availableModelsForProvider.length === 1 ? "model" : "models"} sorted by intelligence
                      </span>
                    )}
                  </div>
                </div>

                {/* Right card: Quiet container + tonal blue active model badge */}
                <div className="p-5 rounded-2xl bg-surface-container/70 border border-outline-variant/20 flex flex-col justify-between gap-3 min-h-[148px]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-text-muted">Active model details</span>
                    {activeModel?.intelligence_tier && (
                      <span className="px-2.5 py-0.5 rounded-full bg-primary-container text-on-primary-container text-[11px] font-medium">
                        {activeModel.intelligence_tier}
                      </span>
                    )}
                  </div>

                  <div className="flex flex-col gap-1 min-w-0">
                    <span className="text-[15px] font-medium text-text truncate">
                      {activeModel?.name || modelId || "None selected"}
                    </span>
                    <span className="text-xs font-mono text-text-muted truncate">
                      {activeModel?.id || modelId || "—"}
                    </span>
                  </div>

                  <div className="grid grid-cols-2 gap-3 pt-2 border-t border-outline-variant/20 text-xs">
                    <div className="flex flex-col gap-0.5">
                      <span className="text-text-muted">Context</span>
                      <span className="font-mono tabular-nums text-text">
                        {formatContextWindow(activeModel?.context_window) || "—"}
                      </span>
                    </div>
                    <div className="flex flex-col gap-0.5">
                      <span className="text-text-muted">Probe latency</span>
                      <span className="font-mono tabular-nums text-primary font-medium">
                        {typeof activeModel?.latency_ms === "number"
                          ? `${activeModel.latency_ms} ms`
                          : "—"}
                      </span>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </M3eCard>
  );
}
