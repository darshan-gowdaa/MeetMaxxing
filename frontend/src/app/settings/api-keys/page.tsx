"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { AnimatePresence } from "framer-motion";
import { RiKey2Line, RiPlugLine } from "@remixicon/react";
import { M3eCard } from "@m3e/react/card";
import { M3eDivider } from "@m3e/react/divider";
import { M3eHeading } from "@m3e/react/heading";
import { useAuth } from "@/lib/auth-context";
import { Provider, ApiKey } from "./types";
import { useSnackbar } from "@/components/providers/SnackbarProvider";
import { broadcastExtensionKeySync, toUserError } from "@/lib/errors";

import { ApiKeysHero } from "./_components/organisms/ApiKeysHero";
import { ProviderCard } from "./_components/organisms/ProviderCard";
import { ModelSelection } from "./_components/organisms/ModelSelection";
import { AddKeyDialog } from "./_components/organisms/AddKeyDialog";
import { ProviderHelpDrawer } from "./_components/organisms/ProviderHelpDrawer";
import { ModelSelectionSkeleton } from "./_components/organisms/ModelSelectionSkeleton";
import { ProviderListSkeleton } from "../../../components/organisms/skeletons/ProviderListSkeleton";
import { BACKEND_URL } from "@/lib/api";

const API_URL = BACKEND_URL;

export default function ApiKeysPage() {
	const { session, loading: authLoading } = useAuth();
	const token = session?.access_token;
	const { showMessage } = useSnackbar();

	const [providers, setProviders] = useState<Provider[]>([]);
	const [keys, setKeys] = useState<ApiKey[]>([]);
	const [loading, setLoading] = useState(true);

	const [addDialog, setAddDialog] = useState<Provider | null>(null);
	const [helpDrawer, setHelpDrawer] = useState<Provider | null>(null);
	const pendingDeleteTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
	const pendingDeleteIdsRef = useRef<Set<string>>(new Set());

	useEffect(() => {
		const timers = pendingDeleteTimersRef.current;
		return () => {
			timers.forEach((t) => clearTimeout(t));
			timers.clear();
		};
	}, []);

	const fetchKeys = useCallback(async (authToken?: string) => {
		const tk = authToken || token;
		if (!tk) return;
		try {
			const res = await fetch(`${API_URL}/api-keys/`, {
				headers: { Authorization: `Bearer ${tk}` }
			});
			if (res.ok) {
				const data = await res.json();
				const list: ApiKey[] = (data.api_keys || []).filter(
					(k: ApiKey) => !pendingDeleteIdsRef.current.has(k.id)
				);
				setKeys(list);
			} else {
				const errData = await res.json().catch(() => ({}));
				showMessage(
					toUserError({ status: res.status, detail: errData.detail }, "Couldn't load your saved keys."),
					{ variant: "error" }
				);
			}
		} catch (err) {
			showMessage(toUserError(err, "Couldn't load your saved keys right now."), { variant: "error" });
		}
	}, [token, showMessage]);

	const fetchProviders = useCallback(async () => {
		try {
			const res = await fetch(`${API_URL}/api-keys/providers`);
			if (res.ok) {
				const data = await res.json();
				setProviders(data.providers || []);
			} else {
				showMessage("Couldn't load available providers right now.", { variant: "error" });
			}
		} catch (err) {
			showMessage(toUserError(err, "Couldn't load providers right now."), { variant: "error" });
		}
	}, [showMessage]);

	useEffect(() => {
		if (authLoading) return;
		Promise.all([fetchProviders(), fetchKeys(token)]).finally(() => setLoading(false));
	}, [authLoading, token, fetchKeys, fetchProviders]);

	const handleCheckStatus = async (keyId: string) => {
		const prevKey = keys.find((k) => k.id === keyId);
		setKeys((prev) => prev.map((k) => (k.id === keyId ? { ...k, status: "unchecked" } : k)));
		try {
			const res = await fetch(`${API_URL}/api-keys/${keyId}/check-status`, {
				method: "POST",
				headers: { Authorization: `Bearer ${token}` },
			});
			const data = await res.json().catch(() => ({}));
			if (!res.ok) {
				const errMsg = toUserError({ status: res.status, detail: data.detail || data.error }, "Couldn't check this key right now.");
				setKeys((prev) =>
					prev.map((k) =>
						k.id === keyId
							? {
									...k,
									status: prevKey?.status && prevKey.status !== "unchecked" ? prevKey.status : "invalid",
									last_error_message_safe: errMsg,
								}
							: k
					)
				);
				showMessage(errMsg, { variant: "error" });
				return;
			}
			const cleanErr = data.error ? toUserError(data.error, "Key check couldn't complete.") : undefined;
			setKeys((prev) =>
				prev.map((k) =>
					k.id === keyId
						? {
								...k,
								status: data.status,
								latency_ms: data.latency_ms,
								last_error_message_safe: cleanErr,
								last_checked_at: new Date().toISOString(),
							}
						: k
				)
			);
			broadcastExtensionKeySync({ action: "key_checked", keyId });
			if (data.status === "valid") {
				showMessage(
					`Connection verified${typeof data.latency_ms === "number" ? ` (${data.latency_ms} ms)` : ""}`,
					{ variant: "success" }
				);
			} else {
				showMessage(cleanErr || "Key verification failed.", { variant: "error" });
			}
		} catch (err) {
			if (prevKey) {
				setKeys((prev) => prev.map((k) => (k.id === keyId ? prevKey : k)));
			}
			showMessage(toUserError(err, "Couldn't check this key right now."), { variant: "error" });
		}
	};

 const handleDelete = async (keyId: string) => {
 const keyToDelete = keys.find(k => k.id === keyId);
 if (!keyToDelete) return;

 const existingTimer = pendingDeleteTimersRef.current.get(keyId);
 if (existingTimer) clearTimeout(existingTimer);
 pendingDeleteIdsRef.current.add(keyId);

 // Optimistic UI + Undo
 setKeys(prev => prev.filter(k => k.id !== keyId));

 let committed = false;
 const timeout = setTimeout(async () => {
 committed = true;
 pendingDeleteTimersRef.current.delete(keyId);
 try {
 const res = await fetch(`${API_URL}/api-keys/${keyId}`, {
 method:"DELETE",
 headers: { Authorization: `Bearer ${token}` }
 });
 if (!res.ok) throw new Error("Delete failed");
 pendingDeleteIdsRef.current.delete(keyId);
 broadcastExtensionKeySync({ action: "key_deleted", keyId });
 } catch {
 pendingDeleteIdsRef.current.delete(keyId);
 setKeys(prev => (prev.some(k => k.id === keyId) ? prev : [...prev, keyToDelete]));
 showMessage("Couldn't remove this key right now.", { variant: "error" });
 }
 }, 3800);
 pendingDeleteTimersRef.current.set(keyId, timeout);

 showMessage("Key removed", {
 duration: 4000,
 action: {
 label:"Undo",
 onClick: () => {
 clearTimeout(timeout);
 pendingDeleteTimersRef.current.delete(keyId);
 pendingDeleteIdsRef.current.delete(keyId);
 if (!committed) {
 setKeys(prev => (prev.some(k => k.id === keyId) ? prev : [...prev, keyToDelete]));
 }
 }
 }
 });
 };

  // scroll down to providers section smoothly
  const handleScrollToProviders = () => {
    const hasConfigured = providers.some((p) => keys.some((k) => k.provider_id === p.id));
    const targetId = hasConfigured ? "configured-providers" : "available-providers";
    const el = document.getElementById(targetId);
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  };

  return (
    <div className="w-full max-w-5xl mx-auto px-4 sm:px-6 py-8 flex flex-col gap-8">
      <ApiKeysHero onAdd={handleScrollToProviders} />

      {loading ? (
        <div className="flex flex-col gap-8">
          <ModelSelectionSkeleton />
          <ProviderListSkeleton />
        </div>
      ) : (
        <div className="flex flex-col gap-8">
          <ModelSelection keys={keys} providers={providers} onAddKey={handleScrollToProviders} />

          <div className="flex flex-col gap-8">
            {providers.filter((p) => keys.some((k) => k.provider_id === p.id)).length > 0 && (
              <div id="configured-providers" className="flex flex-col gap-3 scroll-mt-24">
                <div className="flex flex-col gap-1 px-1">
                  <div className="flex items-center gap-2">
                    <RiKey2Line className="w-4 h-4 text-primary" aria-hidden="true" />
                    <M3eHeading variant="title" size="medium" level={2} className="text-text font-medium">
                      Configured providers
                    </M3eHeading>
                  </div>
                  <p className="text-xs text-text-muted">
                    Encrypted keys active in your workspace
                  </p>
                </div>
                <M3eCard
                  variant="filled"
                  className="rounded-[24px] overflow-hidden block border border-border-strong/50"
                  style={{
                    ["--m3e-card-shape" as string]: "24px",
                    ["--m3e-filled-card-container-color" as string]: "color-mix(in srgb, var(--primary-container) 12%, var(--surface-container-low))",
                  }}
                >
                  {[...providers]
                    .filter((p) => keys.some((k) => k.provider_id === p.id))
                    .map((provider, idx, arr) => {
                      const providerKeys = keys.filter((k) => k.provider_id === provider.id);
                      return (
                        <div key={provider.id}>
                          <ProviderCard
                            provider={provider}
                            apiKeys={providerKeys}
                            layout="row"
                            onAdd={() => setAddDialog(provider)}
                            onCheck={handleCheckStatus}
                            onDelete={handleDelete}
                            onHelp={() => setHelpDrawer(provider)}
                          />
                          {idx !== arr.length - 1 && <M3eDivider />}
                        </div>
                      );
                    })}
                </M3eCard>
              </div>
            )}

            {providers.some((p) => !keys.some((k) => k.provider_id === p.id)) && (
              <div id="available-providers" className="flex flex-col gap-3 scroll-mt-24">
                <div className="flex flex-col gap-1 px-1">
                  <div className="flex items-center gap-2">
                    <RiPlugLine className="w-4 h-4 text-primary" aria-hidden="true" />
                    <M3eHeading variant="title" size="medium" level={2} className="text-text font-medium">
                      {keys.length > 0 ? "Available providers" : "Connect a provider"}
                    </M3eHeading>
                  </div>
                  <p className="text-xs text-text-muted">
                    Connect a supported provider to verify and rank live models
                  </p>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                  {[...providers]
                    .filter((p) => !keys.some((k) => k.provider_id === p.id))
                    .sort((a, b) => {
                      const aFree = a.pricing === "Free Tier";
                      const bFree = b.pricing === "Free Tier";
                      if (aFree && !bFree) return -1;
                      if (!aFree && bFree) return 1;
                      return 0;
                    })
                    .map((provider) => (
                      <ProviderCard
                        key={provider.id}
                        provider={provider}
                        apiKeys={[]}
                        layout="grid"
                        onAdd={() => setAddDialog(provider)}
                        onCheck={handleCheckStatus}
                        onDelete={handleDelete}
                        onHelp={() => setHelpDrawer(provider)}
                      />
                    ))}
                </div>
              </div>
            )}
          </div>
 </div>
 )}

 {/* Dialogs & Drawers */}
 <AnimatePresence>
 {addDialog && (
 <AddKeyDialog
 provider={addDialog}
 token={token}
 onAdded={() => { void fetchKeys(); broadcastExtensionKeySync({ action: "key_added" }); setAddDialog(null); }}
 onCancel={() => setAddDialog(null)}
 />
 )}
 </AnimatePresence>

 <AnimatePresence>
 {helpDrawer && (
 <ProviderHelpDrawer provider={helpDrawer} onClose={() => setHelpDrawer(null)} />
 )}
 </AnimatePresence>
 </div>
 );
}
