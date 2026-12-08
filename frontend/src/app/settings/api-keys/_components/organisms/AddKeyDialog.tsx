"use client";

import { useState, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { motion } from "framer-motion";
import {
  RiPlugLine,
  RiLockLine,
  RiEyeLine,
  RiEyeOffLine,
  RiCloseLine,
  RiCheckLine,
  RiPulseLine,
  RiErrorWarningLine,
} from "@remixicon/react";
import { Provider, PreflightTestResponse, DiscoveredModel, PROVIDER_CONSOLE_URLS } from "../../types";
import { Md3LoadingIndicator } from "@/components/atoms/Md3Loading";
import { useDialogA11y } from "@/hooks/useDialogA11y";
import { useSnackbar } from "@/components/providers/SnackbarProvider";
import { BACKEND_URL } from "@/lib/api";
import { broadcastExtensionKeySync, toUserError } from "@/lib/errors";

function rankGoogleModel(id: string, cw?: number): { score: number; tier: string } {
  const m = id.toLowerCase().replace(/^models\//, "");
  let score = 52;
  const verMatch = m.match(/(?:^|[/\-_a-z])(\d+)(?:[.\-_](\d+))?(?:$|[.\-_a-z])/);
  if (verMatch) {
    const major = Number(verMatch[1]);
    const minor = Number(verMatch[2] || 0);
    if (major <= 20) score += Math.min(22, major * 4.2 + minor * 1.1);
  }
  if (/reasoning|thinking/.test(m)) score += 12;
  if (/pro|ultra|max|heavy/.test(m)) score += 10;
  else if (/flash-lite|nano|micro|lite/.test(m)) score -= 10;
  else if (/flash/.test(m)) score -= 1.5;
  if (/preview|exp|-\d{8}/.test(m)) score -= 1;
  if (cw && cw > 0) score += Math.min(5, Math.log10(Math.max(cw / 1000, 1)) * 1.6);
  const tier = score >= 82 ? "Frontier" : score >= 70 ? "Flagship" : score >= 58 ? "Balanced" : "Fast";
  return { score: Math.round(score * 100) / 100, tier };
}

export function AddKeyDialog({
  provider,
  token,
  onAdded,
  onCancel,
}: {
  provider: Provider;
  token: string | undefined;
  onAdded: () => void;
  onCancel: () => void;
}) {
  const [mounted, setMounted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const [keyValue, setKeyValue] = useState("");
  const [labelValue, setLabelValue] = useState("");
  const [testing, setTesting] = useState(false);
  const [verifiedInBrowser, setVerifiedInBrowser] = useState(false);
  const [testResult, setTestResult] = useState<PreflightTestResponse | null>(null);
  const keyValueRef = useRef(keyValue);
  keyValueRef.current = keyValue;
  const mountedRef = useRef(true);
  const testAbortRef = useRef<AbortController | null>(null);
  const discoveredModelsRef = useRef<DiscoveredModel[]>([]);

  const { showMessage } = useSnackbar();

  // lock background scrolling when modal is open
  useEffect(() => {
    mountedRef.current = true;
    setMounted(true);
    document.body.style.overflow = "hidden";
    return () => {
      mountedRef.current = false;
      testAbortRef.current?.abort();
      document.body.style.overflow = "unset";
    };
  }, []);

  const domains: Record<string, string> = {
    openai: "openai.com",
    anthropic: "anthropic.com",
    google: "gemini.google.com",
    mistral: "mistral.ai",
    deepseek: "deepseek.com",
    perplexity: "perplexity.ai",
    groq: "groq.com",
    openrouter: "openrouter.ai",
  };
  const domain = domains[provider.id];
  const consoleUrl = PROVIDER_CONSOLE_URLS[provider.id] || provider.docs_url;
  const API_URL = BACKEND_URL;

  const panelRef = useDialogA11y<HTMLDivElement>({ onClose: onCancel, enabled: mounted });
  const titleId = "add-key-dialog-title";

  const verifyGoogleKeyInBrowser = async (
    apiKey: string,
    signal: AbortSignal
  ): Promise<PreflightTestResponse> => {
    const t0 = performance.now();
    try {
      let pageToken: string | undefined;
      let res: Response | null = null;
      let payload: { models?: unknown[]; nextPageToken?: string; error?: { message?: string } } = {};
      const allRawModels: { name?: string; displayName?: string; inputTokenLimit?: number; supportedGenerationMethods?: string[] }[] = [];

      for (let page = 0; page < 5; page++) {
        const qs = new URLSearchParams({ key: apiKey, pageSize: "1000" });
        if (pageToken) qs.set("pageToken", pageToken);
        res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models?${qs.toString()}`,
          { method: "GET", signal }
        );
        payload = await res.json().catch(() => ({}));
        if (!res.ok) break;
        if (Array.isArray(payload.models)) {
          allRawModels.push(
            ...(payload.models as { name?: string; displayName?: string; inputTokenLimit?: number; supportedGenerationMethods?: string[] }[])
          );
        }
        pageToken = payload.nextPageToken;
        if (!pageToken) break;
      }

      const latency_ms = Math.round(performance.now() - t0);
      if (res?.ok) {
        const candidates: DiscoveredModel[] = allRawModels
          .filter(
            (m) =>
              Array.isArray(m.supportedGenerationMethods) &&
              m.supportedGenerationMethods.includes("generateContent") &&
              !/embedding|imagen|-image|image-preview|tts|whisper|audio|transcribe|deep-research|computer-use|nano-banana|-live|veo|lyria|aqa|robotics/i.test(
                m.name || ""
              )
          )
          .map((m) => {
            const id = (m.name || "").replace(/^models\//, "");
            const { score, tier } = rankGoogleModel(id, m.inputTokenLimit);
            return {
              id,
              name: m.displayName || id,
              context_window: m.inputTokenLimit,
              intelligence_score: score,
              intelligence_tier: tier,
            };
          })
          .filter((m: DiscoveredModel) => Boolean(m.id))
          .sort((a: DiscoveredModel, b: DiscoveredModel) => (b.intelligence_score || 0) - (a.intelligence_score || 0));

        // Probe top ranked candidates concurrently so working Gemini models surface fast
        const working: DiscoveredModel[] = [];
        const probePool = candidates.slice(0, 24);
        const concurrency = 6;
        for (let i = 0; i < probePool.length && !signal.aborted; i += concurrency) {
          const batch = probePool.slice(i, i + concurrency);
          const probed = await Promise.all(
            batch.map(async (model) => {
              const pt0 = performance.now();
              try {
                const probeRes = await fetch(
                  `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model.id)}:generateContent?key=${encodeURIComponent(apiKey)}`,
                  {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                      contents: [{ role: "user", parts: [{ text: "hi" }] }],
                      generationConfig: { maxOutputTokens: 1024 },
                    }),
                    signal,
                  }
                );
                if (probeRes.ok) {
                  return {
                    ...model,
                    verified: true,
                    latency_ms: Math.round(performance.now() - pt0),
                  };
                }
              } catch {
                // ignore aborted / non-responding candidate
              }
              return null;
            })
          );
          for (const item of probed) {
            if (item) working.push(item);
          }
        }

        const verifiedModels = working.length > 0 ? working : candidates;
        discoveredModelsRef.current = verifiedModels;
        return {
          valid: working.length > 0 || candidates.length > 0,
          latency_ms,
          error_code: "browser_verified",
          error_message:
            working.length > 0
              ? `Verified ${working.length} working model${working.length > 1 ? "s" : ""} directly from your browser.`
              : "Key is recognized in your browser, though no chat models responded cleanly right now.",
          models: verifiedModels.map((m) => m.id),
          discovered_models: verifiedModels,
        };
      }
      const apiErrMsg = String(payload?.error?.message || "").trim();
      const lower = apiErrMsg.toLowerCase();
      if (lower.includes("location is not supported")) {
        return {
          valid: false,
          latency_ms,
          error_code: "location_unsupported",
          error_message:
            "Google Gemini isn't available from both our server location and your current network. Turn off any VPN or try Groq or OpenRouter.",
        };
      }
      if (
        lower.includes("api_key_invalid") ||
        lower.includes("key not valid") ||
        res?.status === 401 ||
        res?.status === 403
      ) {
        return {
          valid: false,
          latency_ms,
          error_code: "invalid_key",
          error_message: "That key wasn't recognized. Please double-check and try again.",
        };
      }
      return {
        valid: false,
        latency_ms,
        error_code: "provider_error",
        error_message: toUserError(apiErrMsg, "Couldn't verify that key right now."),
      };
    } catch {
      return {
        valid: false,
        error_code: "network_error",
        error_message: "Couldn't reach Google from your browser right now.",
      };
    }
  };

  // Preflight connection test
  const handleTestConnection = async () => {
    const trimmedKey = keyValue.trim();
    if (!trimmedKey || !token) return;
    testAbortRef.current?.abort();
      const ctrl = new AbortController();
    testAbortRef.current = ctrl;
    let timedOut = false;
    const timeoutId = setTimeout(() => {
      timedOut = true;
      ctrl.abort();
    }, 30000);
    setTesting(true);
    setVerifiedInBrowser(false);
    discoveredModelsRef.current = [];
    setTestResult(null);

    try {
      const res = await fetch(`${API_URL}/api-keys/test`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          provider_id: provider.id,
          key: trimmedKey,
        }),
        signal: ctrl.signal,
      });

      const data = await res.json().catch(() => ({}));
      if ((ctrl.signal.aborted && !timedOut) || !mountedRef.current || keyValueRef.current.trim() !== trimmedKey) {
        return;
      }

      if (res.ok) {
        const isSuccess =
          data.valid !== undefined ? Boolean(data.valid) : data.status === "valid";
        if (!isSuccess && provider.id === "google" && data.error_code === "location_unsupported") {
          const browserResult = await verifyGoogleKeyInBrowser(trimmedKey, ctrl.signal);
          if (ctrl.signal.aborted || !mountedRef.current || keyValueRef.current.trim() !== trimmedKey) {
            return;
          }
          setVerifiedInBrowser(browserResult.valid);
          setTestResult(browserResult);
          if (browserResult.valid) {
            showMessage("Google Gemini key verified", { variant: "success" });
          } else {
            showMessage(
              browserResult.error_message || "Unable to verify this key right now.",
              { variant: "error", duration: 6000 }
            );
          }
          return;
        }

        let liveModels: string[] | undefined = data.models;
        if (isSuccess && provider.id !== "custom") {
          try {
            const modelsRes = await fetch(`${API_URL}/api-keys/models?verify=true`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${token}`,
              },
              body: JSON.stringify({ provider_id: provider.id, key: trimmedKey }),
              signal: ctrl.signal,
            });
            if (modelsRes.ok) {
              const mData = await modelsRes.json().catch(() => ({}));
              if (Array.isArray(mData.models)) {
                discoveredModelsRef.current = mData.models;
                liveModels = mData.models.map((m: DiscoveredModel) => m.name || m.id);
              }
            }
          } catch {}
          if (provider.id === "google" && discoveredModelsRef.current.length === 0) {
            const browserResult = await verifyGoogleKeyInBrowser(trimmedKey, ctrl.signal);
            if (browserResult.discovered_models?.length) {
              discoveredModelsRef.current = browserResult.discovered_models;
              liveModels = browserResult.models;
            }
          }
        }

        if (ctrl.signal.aborted || !mountedRef.current || keyValueRef.current.trim() !== trimmedKey) {
          return;
        }

        const errMsg = toUserError(
          { status: res.status, error: data.error_message || data.error },
          "Couldn't verify this key. Please check it and try again."
        );
        setTestResult({
          valid: isSuccess,
          latency_ms: data.latency_ms,
          error_code: data.error_code,
          error_type: data.error_type,
          error_message: isSuccess ? undefined : errMsg,
          models: liveModels,
          available_models: data.available_models,
        });
        if (!isSuccess) {
          showMessage(errMsg, { variant: "error", duration: 6000 });
        }
      } else {
        const errMsg = toUserError(
          { status: res.status, detail: data.detail || data.error_message || data.error },
          "Unable to test this key right now."
        );
        setTestResult({
          valid: false,
          error_message: errMsg,
        });
        showMessage(errMsg, { variant: "error", duration: 6000 });
      }
    } catch (err: unknown) {
      if ((ctrl.signal.aborted && !timedOut) || !mountedRef.current) return;
      const errMsg = timedOut
        ? "Verification took too long. Please try again in a moment."
        : toUserError(err, "Couldn't reach the service to check your key.");
      setTestResult({
        valid: false,
        error_message: errMsg,
      });
      showMessage(errMsg, { variant: "error" });
    } finally {
      clearTimeout(timeoutId);
      if (mountedRef.current && testAbortRef.current === ctrl) {
        setTesting(false);
      }
    }
  };

  const discoveredModels = testResult?.models || testResult?.available_models;

  if (!mounted) return null;

  return createPortal(
    <div className="fixed inset-0 z-[100] flex items-end sm:items-center justify-center p-0 sm:p-4 overflow-y-auto">
      {/* backdrop with surrounding blur */}
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        transition={{ duration: 0.2 }}
        className="fixed inset-0 bg-bg/80 backdrop-blur-md"
        onClick={onCancel}
        aria-hidden="true"
      />

      {/* modal panel */}
      <motion.div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        initial={{ opacity: 0, scale: 0.95, y: 8 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={{ opacity: 0, scale: 0.95, y: 8 }}
        transition={{ duration: 0.2, ease: [0.38, 1.21, 0.22, 1] }}
        className="relative z-10 bg-surface-container-highest/95 backdrop-blur-xl rounded-t-[28px] sm:rounded-[32px] rounded-b-none sm:rounded-b-[32px] shadow-2xl border-t sm:border border-border/80 w-full max-w-lg sm:max-w-md p-5 sm:p-7 pb-[calc(1.5rem+env(safe-area-inset-bottom,0px))] sm:pb-7 focus:outline-none my-0 sm:my-auto max-h-[92vh] sm:max-h-none overflow-y-auto"
      >
        <div className="w-8 h-1 rounded-full bg-outline-variant/40 mx-auto mb-3 sm:hidden shrink-0" aria-hidden="true" />
        <div className="flex items-center justify-between mb-5">
          <div className="flex items-center gap-3">
            {domain ? (
              /* eslint-disable-next-line @next/next/no-img-element */
              <img
                src={`https://www.google.com/s2/favicons?domain=${domain}&sz=64`}
                alt=""
                className="w-7 h-7 rounded-xl"
                aria-hidden="true"
              />
            ) : (
              <div className="w-7 h-7 rounded-xl bg-primary/10 flex items-center justify-center text-primary">
                <RiPlugLine className="w-4 h-4" aria-hidden="true" />
              </div>
            )}
            <div className="flex flex-col">
              <h2 id={titleId} className="text-xl font-bold text-text tracking-tight">
                Add {provider.name} Key
              </h2>
            </div>
          </div>
          <button
            type="button"
            onClick={onCancel}
            aria-label="Close dialog"
            className="min-w-[44px] min-h-[44px] flex items-center justify-center touch-manipulation rounded-full text-text-muted hover:text-text hover:bg-surface2 transition-colors"
          >
            <RiCloseLine className="w-5 h-5" />
          </button>
        </div>

        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (!token) return;
            if (!testResult?.valid) {
              showMessage("Run Test Connection and verify the key before saving.", { variant: "error" });
              return;
            }
            setSaving(true);

            try {
              const res = await fetch(`${API_URL}/api-keys/`, {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  Authorization: `Bearer ${token}`,
                },
                body: JSON.stringify({
                  provider_id: provider.id,
                  key: keyValue.trim(),
                  label: labelValue.trim(),
                  browser_verified: verifiedInBrowser,
                  discovered_models: discoveredModelsRef.current,
                }),
              });
              if (res.ok) {
                broadcastExtensionKeySync({ action: "key_saved", provider: provider.id });
                showMessage(`${provider.name} key saved`, { variant: "success" });
                onAdded();
              } else {
                const data = await res.json().catch(() => ({}));
                showMessage(
                  toUserError({ status: res.status, detail: data.detail }, "Couldn't save this key right now."),
                  { variant: "error" }
                );
              }
            } catch (err) {
              showMessage(toUserError(err, "Couldn't save this key right now."), { variant: "error" });
            } finally {
              setSaving(false);
            }
          }}
          className="space-y-4"
        >
          {/* Security microcopy container */}
          <div className="bg-surface2/60 dark:bg-surface-container-lowest/50 p-3.5 rounded-[16px] flex items-start gap-2.5 border border-border/60">
            <RiLockLine className="w-4 h-4 text-primary shrink-0 mt-0.5" aria-hidden="true" />
            <div className="flex flex-col gap-1 text-[12px] leading-relaxed">
              <p className="text-text-muted">
                Your keys stay yours. We encrypt every key before storage and only decrypt it in memory
                for the seconds it takes to call the provider.
              </p>
              <p className="text-text-muted/90 font-medium">
                For optimal security, use a project-scoped key with chat/inference permissions and spending limit.
              </p>
            </div>
          </div>

          <div>
            <div className="mb-1.5">
              <label
                htmlFor="add-key-input"
                className="block text-[13px] font-medium text-text-muted"
              >
                API Key
              </label>
            </div>
            <div className="relative">
              <input
                required
                id="add-key-input"
                name="key"
                type={showKey ? "text" : "password"}
                autoComplete="off"
                spellCheck={false}
                value={keyValue}
                onChange={(e) => {
                  setKeyValue(e.target.value);
                  setVerifiedInBrowser(false);
                  setTestResult(null);
                }}
                placeholder="Paste your API key"
                className="w-full bg-surface2 dark:bg-surface-container-low border border-border focus:border-primary rounded-xl px-4 py-2.5 pr-12 text-[16px] sm:text-sm text-text focus:outline-none transition-colors"
              />
              <button
                type="button"
                onClick={() => setShowKey((s) => !s)}
                aria-label={showKey ? "Hide API key" : "Show API key"}
                className="absolute right-1 top-1/2 -translate-y-1/2 min-w-[44px] min-h-[44px] flex items-center justify-center touch-manipulation rounded-full text-text-muted hover:text-text transition-colors"
              >
                {showKey ? (
                  <RiEyeOffLine className="w-4 h-4" aria-hidden="true" />
                ) : (
                  <RiEyeLine className="w-4 h-4" aria-hidden="true" />
                )}
              </button>
            </div>
          </div>

          <div>
            <label
              htmlFor="add-key-label"
              className="block text-[13px] font-medium text-text-muted mb-1.5"
            >
              Label (Optional)
            </label>
            <input
              id="add-key-label"
              name="label"
              type="text"
              autoComplete="off"
              value={labelValue}
              onChange={(e) => setLabelValue(e.target.value)}
              placeholder="e.g. Personal, Work"
              className="w-full bg-surface2 dark:bg-surface-container-low border border-border rounded-xl px-4 py-2.5 text-[16px] sm:text-sm text-text focus:outline-none focus:border-primary transition-colors"
            />
          </div>

          {/* Test Connection Button and Feedback display */}
          <div className="pt-1 space-y-2">
            <div className="flex items-center justify-between">
              <button
                type="button"
                onClick={handleTestConnection}
                disabled={testing || !keyValue.trim()}
                className="px-3.5 py-1.5 rounded-full border border-border/80 hover:bg-surface2 text-xs font-semibold text-text transition-all flex items-center gap-1.5 disabled:opacity-40 disabled:cursor-not-allowed"
              >
                {testing ? (
                  <>
                    <Md3LoadingIndicator size="xs" className="text-primary" />
                    <span>Testing Connection...</span>
                  </>
                ) : (
                  <>
                    <RiPulseLine className="w-3.5 h-3.5 text-primary" />
                    <span>Test Connection</span>
                  </>
                )}
              </button>
            </div>

            {/* Preflight Test Results */}
            {testResult && !testResult.valid && (
              <div className="flex items-start gap-2 p-3 rounded-xl bg-risk/15 border border-risk/30 text-risk text-xs font-medium leading-relaxed">
                <RiErrorWarningLine className="w-4 h-4 shrink-0 mt-0.5 text-risk" />
                <span>{testResult.error_message || "Verification failed."}</span>
              </div>
            )}

            {testResult && testResult.valid && (
              <div className="flex flex-col gap-2 p-3 rounded-xl bg-success/15 border border-success/30 text-success text-xs font-medium">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-1.5">
                    <RiCheckLine className="w-4 h-4 shrink-0 text-success" />
                    <span>
                      {testResult.error_code === "browser_verified"
                        ? "Key valid (verified in browser)"
                        : "Connection valid"}
                    </span>
                  </div>
                  {testResult.latency_ms !== undefined && (
                    <span className="font-mono bg-success/20 text-success px-2 py-0.5 rounded-full text-[11px] font-bold">
                      {testResult.latency_ms} ms
                    </span>
                  )}
                </div>

                {testResult.error_code === "browser_verified" && testResult.error_message && (
                  <p className="text-[11px] leading-relaxed text-warning font-medium bg-warning/15 border border-warning/30 rounded-lg px-2.5 py-2">
                    {testResult.error_message}
                  </p>
                )}

                {discoveredModels && discoveredModels.length > 0 && (
                  <div className="mt-1 pt-2 border-t border-success/20">
                    <p className="text-[11px] font-semibold text-success/90 mb-1.5">
                      Discovered {discoveredModels.length} available model{discoveredModels.length > 1 ? "s" : ""}:
                    </p>
                    <div className="flex flex-wrap gap-1 max-h-24 overflow-y-auto">
                      {discoveredModels.slice(0, 8).map((m: string) => (
                        <span
                          key={m}
                          className="px-2 py-0.5 rounded-md bg-success/20 text-[10px] font-mono text-success"
                        >
                          {m}
                        </span>
                      ))}
                      {discoveredModels.length > 8 && (
                        <span className="text-[10px] text-success/80 self-center">
                          +{discoveredModels.length - 8} more
                        </span>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="flex items-center justify-between gap-3 pt-3">
            {consoleUrl ? (
              <a
                href={consoleUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 text-xs font-semibold text-primary hover:underline"
              >
                Get key from console ↗
              </a>
            ) : <span />}
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onCancel}
                disabled={saving}
                className="px-5 h-12 sm:h-11 rounded-full hover:bg-surface2 text-[14px] font-medium text-text transition-colors disabled:opacity-50 flex items-center justify-center touch-manipulation"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving || testing || !testResult?.valid}
                className="px-6 h-12 sm:h-11 rounded-full bg-primary text-on-primary text-[14px] font-medium hover:bg-primary/90 transition-all min-w-[100px] flex items-center justify-center gap-2 disabled:opacity-60 disabled:cursor-not-allowed shadow-sm active:scale-[0.98] touch-manipulation"
              >
                {saving ? (
                  <Md3LoadingIndicator size="xs" className="text-on-primary" />
                ) : (
                  "Save Key"
                )}
              </button>
            </div>
          </div>
        </form>
      </motion.div>
    </div>,
    document.body
  );
}
