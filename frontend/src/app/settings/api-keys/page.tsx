"use client";

import { useState, useEffect, useCallback } from "react";
import { AnimatePresence } from "framer-motion";
import { RiKey2Line, RiPlugLine } from "@remixicon/react";
import { useAuth } from "@/lib/auth-context";
import { Provider, ApiKey } from "./types";
import { useSnackbar } from "@/components/providers/SnackbarProvider";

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

	const fetchKeys = useCallback(async (authToken?: string) => {
		const tk = authToken || token;
		if (!tk) return;
		try {
			const res = await fetch(`${API_URL}/api-keys/`, {
				headers: { Authorization: `Bearer ${tk}` }
			});
			if (res.ok) {
				const data = await res.json();
				setKeys(data.api_keys || []);
			} else {
				const errData = await res.json().catch(() => ({}));
				showMessage(errData.detail || "Failed to load saved API keys", { variant: "error" });
			}
		} catch {
			showMessage("Network error loading API keys", { variant: "error" });
		}
	}, [token, showMessage]);

	const fetchProviders = useCallback(async () => {
		try {
			const res = await fetch(`${API_URL}/api-keys/providers`);
			if (res.ok) {
				const data = await res.json();
				setProviders(data.providers || []);
			} else {
				showMessage("Failed to load API providers", { variant: "error" });
			}
		} catch {
			showMessage("Network error loading providers", { variant: "error" });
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
				const errMsg = data.detail || data.error || "API key ping failed";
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
			setKeys((prev) =>
				prev.map((k) =>
					k.id === keyId
						? {
								...k,
								status: data.status,
								latency_ms: data.latency_ms,
								last_error_message_safe: data.error || data.last_error_message_safe,
								last_checked_at: new Date().toISOString(),
							}
						: k
				)
			);
			if (data.status === "valid") {
				showMessage(
					`Connection valid${typeof data.latency_ms === "number" ? ` (${data.latency_ms} ms)` : ""}`,
					{ variant: "success" }
				);
			} else {
				showMessage(data.error || "API key check failed", { variant: "error" });
			}
		} catch {
			if (prevKey) {
				setKeys((prev) => prev.map((k) => (k.id === keyId ? prevKey : k)));
			}
			showMessage("Network error checking API key", { variant: "error" });
		}
	};

 const handleDelete = async (keyId: string) => {
 const keyToDelete = keys.find(k => k.id === keyId);
 if (!keyToDelete) return;

 // Optimistic UI + Undo
 setKeys(prev => prev.filter(k => k.id !== keyId));

 let deleted = false;
 const timeout = setTimeout(async () => {
 deleted = true;
 try {
 const res = await fetch(`${API_URL}/api-keys/${keyId}`, {
 method:"DELETE",
 headers: { Authorization: `Bearer ${token}` }
 });
 if (!res.ok) throw new Error("Delete failed");
 } catch {
 setKeys(prev => (prev.some(k => k.id === keyId) ? prev : [...prev, keyToDelete]));
 showMessage("Failed to remove API key", { variant: "error" });
 }
 }, 4000);

 showMessage("API key removed", {
 action: {
 label:"Undo",
 onClick: () => {
 clearTimeout(timeout);
 if (!deleted) {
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
          <ModelSelection keys={keys} onAddKey={handleScrollToProviders} />

          <div className="flex flex-col gap-8">
            {providers.filter(p => keys.some(k => k.provider_id === p.id)).length > 0 && (
              <div id="configured-providers" className="flex flex-col gap-3 scroll-mt-24">
                <div className="flex flex-col gap-1 px-1">
                  <h2 className="text-base font-bold text-text flex items-center gap-2">
                    <RiKey2Line className="w-4 h-4 text-primary" />
                    Configured Providers
                  </h2>
                  <p className="text-xs text-text-muted">
                    Active API keys connected to your workspace. Test live latency or remove credentials.
                  </p>
                </div>
                <div className="flex flex-col bg-surface-container-low rounded-[28px] border border-outline-variant/15 overflow-hidden shadow-none">
                  {[...providers]
                    .filter(p => keys.some(k => k.provider_id === p.id))
                    .map((provider, idx, arr) => {
                      const providerKeys = keys.filter(k => k.provider_id === provider.id);
                      return (
                        <div key={provider.id} className={idx !== arr.length - 1 ? "border-b border-outline-variant/15" : ""}>
                          <ProviderCard 
                            provider={provider} 
                            apiKeys={providerKeys} 
                            onAdd={() => setAddDialog(provider)}
                            onCheck={handleCheckStatus}
                            onDelete={handleDelete}
                            onHelp={() => setHelpDrawer(provider)}
                          />
                        </div>
                      );
                    })}
                </div>
              </div>
            )}

            <div id="available-providers" className="flex flex-col gap-3 scroll-mt-24">
              <div className="flex flex-col gap-1 px-1">
                <h2 className="text-base font-bold text-text flex items-center gap-2">
                  <RiPlugLine className="w-4 h-4 text-primary" />
                  Available Providers
                </h2>
                <p className="text-xs text-text-muted">
                  Connect additional frontier models and fast inference backends. Free tier providers are prioritized.
                </p>
              </div>
 <div className="flex flex-col bg-surface-container-low rounded-[28px] border border-outline-variant/15 overflow-hidden shadow-none">
 {[...providers]
 .filter(p => !keys.some(k => k.provider_id === p.id))
 .sort((a, b) => {
 const aFree = a.pricing === 'Free Tier' || ['google', 'groq', 'mistral', 'openrouter'].includes(a.id);
 const bFree = b.pricing === 'Free Tier' || ['google', 'groq', 'mistral', 'openrouter'].includes(b.id);
 if (aFree && !bFree) return -1;
 if (!aFree && bFree) return 1;
 return 0;
 }).map((provider, idx, arr) => {
 const providerKeys = keys.filter(k => k.provider_id === provider.id);
 return (
 <div key={provider.id} className={idx !== arr.length - 1 ? "border-b border-outline-variant/15" : ""}>
 <ProviderCard 
 provider={provider} 
 apiKeys={providerKeys} 
 onAdd={() => setAddDialog(provider)}
 onCheck={handleCheckStatus}
 onDelete={handleDelete}
 onHelp={() => setHelpDrawer(provider)}
 />
 </div>
 );
 })}
 </div>
 </div>
 </div>
 </div>
 )}

 {/* Dialogs & Drawers */}
 <AnimatePresence>
 {addDialog && (
 <AddKeyDialog
 provider={addDialog}
 token={token}
 onAdded={() => { fetchKeys(); setAddDialog(null); }}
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
