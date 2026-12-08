import { useState, useRef, useEffect, useCallback } from "react";
import { getWebUrl, getBaseUrlBackend } from "../../config";
import { M3eLoading } from "../atoms/M3eLoading";
import { ChatBubble } from "../molecules/ChatBubble";
import { copyToClipboard } from "../../lib/utils";
import { toFriendlyError } from "../../utils/errors";

// Browser API shim — extension runtime injects chrome or browser globally
declare const chrome: any;
declare const browser: any;
const extApi = () =>
  typeof chrome !== "undefined" ? chrome : (typeof browser !== "undefined" ? browser : null);

export function ContextAgent({
  meetingId,
  authToken,
  pendingQuery,
  clearPendingQuery,
}: {
  meetingId: string;
  authToken?: string;
  pendingQuery?: string;
  clearPendingQuery?: () => void;
}) {
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState("");
  const fileInputRef = useRef<HTMLInputElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const [showFileDropdown, setShowFileDropdown] = useState(false);
  const [fileSearch, setFileSearch] = useState("");
  const dropdownRef = useRef<HTMLDivElement>(null);
  const dropdownBtnRef = useRef<HTMLButtonElement>(null);
  const [query, setQuery] = useState("");
  const [chatHistory, setChatHistory] = useState<{ role: "user" | "agent"; content: string; sources?: any[] }[]>([]);
  const [loadingChat, setLoadingChat] = useState(false);
  const [availableFiles, setAvailableFiles] = useState<{ filename: string }[]>([]);
  const [selectedTargetFiles, setSelectedTargetFiles] = useState<string[]>([]);
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const feedRef = useRef<HTMLDivElement>(null);
  const [autoScroll, setAutoScroll] = useState(true);
  const chatEndRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const filesAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      filesAbortRef.current?.abort();
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const authFetchWithRetry = useCallback(async (url: string, options: RequestInit = {}): Promise<Response> => {
    const headers = new Headers(options.headers || {});
    if (authToken) headers.set("Authorization", `Bearer ${authToken}`);
    let res = await fetch(url, { ...options, headers });
    if (res.status === 401) {
      const ext = extApi();
      const refreshResult = await new Promise<any>((resolve) => {
        const timeout = setTimeout(() => resolve(null), 8000);
        try {
          if (!ext?.runtime?.id || !ext.runtime.sendMessage) {
            clearTimeout(timeout);
            resolve(null);
            return;
          }
          const maybePromise = ext.runtime.sendMessage({ type: "REFRESH_AUTH" }, (result: any) => {
            void ext.runtime?.lastError;
            clearTimeout(timeout);
            resolve(result);
          });
          if (maybePromise && typeof maybePromise.then === "function") {
            maybePromise.then((result: any) => { clearTimeout(timeout); resolve(result); }).catch(() => { clearTimeout(timeout); resolve(null); });
          }
        } catch {
          clearTimeout(timeout);
          resolve(null);
        }
      });
      if (refreshResult?.ok) {
        const stored = await new Promise<any>((resolve) => {
          const timeout = setTimeout(() => resolve({}), 3000);
          try {
            if (!ext?.runtime?.id || !ext?.storage?.local) {
              clearTimeout(timeout);
              resolve({});
              return;
            }
            const maybePromise = ext.storage.local.get(["authToken"], (data: any) => {
              void ext.runtime?.lastError;
              clearTimeout(timeout);
              resolve(data || {});
            });
            if (maybePromise && typeof maybePromise.then === "function") {
              maybePromise.then((data: any) => { clearTimeout(timeout); resolve(data || {}); }).catch(() => { clearTimeout(timeout); resolve({}); });
            }
          } catch {
            clearTimeout(timeout);
            resolve({});
          }
        });
        if (stored?.authToken) {
          headers.set("Authorization", `Bearer ${stored.authToken}`);
          res = await fetch(url, { ...options, headers });
        }
      }
    }
    return res;
  }, [authToken]);

  const fetchFiles = useCallback(async () => {
    filesAbortRef.current?.abort();
    const ctrl = new AbortController();
    filesAbortRef.current = ctrl;
    try {
      const res = await authFetchWithRetry(`${getBaseUrlBackend()}/context/files`, {
        signal: ctrl.signal,
      });
      if (res.ok && !ctrl.signal.aborted) {
        setAvailableFiles((await res.json()).files || []);
      }
    } catch {}
  }, [authFetchWithRetry]);

  useEffect(() => {
    abortRef.current?.abort();
    setChatHistory([]);
    setUploadError("");
    setSelectedTargetFiles([]);
    fetchFiles();
  }, [fetchFiles, meetingId]);

  useEffect(() => {
    if (pendingQuery) {
      setQuery(pendingQuery);
      requestAnimationFrame(() => {
        if (inputRef.current) {
          inputRef.current.focus();
          inputRef.current.style.height = "auto";
          inputRef.current.style.height = `${Math.min(inputRef.current.scrollHeight, 120)}px`;
        }
      });
      clearPendingQuery?.();
    }
  }, [pendingQuery, clearPendingQuery]);

  useEffect(() => {
    if (!showFileDropdown) return;
    const handler = (e: MouseEvent) => {
      const t = e.target as Node;
      if (dropdownRef.current && !dropdownRef.current.contains(t) && dropdownBtnRef.current && !dropdownBtnRef.current.contains(t)) {
        setShowFileDropdown(false);
        setFileSearch("");
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [showFileDropdown]);

  useEffect(() => {
    if (autoScroll) setTimeout(() => chatEndRef.current?.scrollIntoView({ behavior: "smooth" }), 50);
  }, [chatHistory.length, loadingChat, autoScroll]);

  const handleScroll = () => {
    if (!feedRef.current) return;
    const { scrollTop, scrollHeight, clientHeight } = feedRef.current;
    setAutoScroll(scrollHeight - Math.ceil(scrollTop) - clientHeight < 40);
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    setUploadError("");
    if (!files?.length) return;
    setUploading(true);
    let errMsg = "";
    let anyFailed = false;
    const uploaded: string[] = [];
    for (const file of Array.from(files)) {
      if (file.size > 15 * 1024 * 1024) { errMsg = `${file.name} exceeds 15MB.`; anyFailed = true; continue; }
      if (![".pdf", ".txt", ".docx"].some((x) => file.name.toLowerCase().endsWith(x))) {
        errMsg = `${file.name} invalid type.`; anyFailed = true; continue;
      }
      const fd = new FormData();
      fd.append("file", file);
      fd.append("meeting_id", meetingId);
      try {
        const res = await authFetchWithRetry(`${getBaseUrlBackend()}/context/upload`, {
          method: "POST",
          body: fd,
        });
        if (res.status === 401) { errMsg = "Your session expired. Sign in again to upload files."; anyFailed = true; break; }
        if (res.ok) uploaded.push(file.name);
        else {
          anyFailed = true;
          try {
            const errBody = await res.json();
            if (errBody?.detail) errMsg = toFriendlyError(errBody.detail, "Could not upload this document.");
          } catch {}
        }
      } catch { anyFailed = true; }
    }
    if (uploaded.length) { await fetchFiles(); setSelectedTargetFiles((p) => Array.from(new Set([...p, ...uploaded]))); }
    if (errMsg || anyFailed) setUploadError(errMsg || "Some documents could not be uploaded. Check the file format and try again.");
    setUploading(false);
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const submitQuery = async (text: string) => {
    if (loadingChat || !text.trim()) return;
    setQuery("");
    if (inputRef.current) inputRef.current.style.height = "auto";
    setChatHistory((p) => [...p, { role: "user", content: text }]);
    setLoadingChat(true);
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    try {
      const res = await authFetchWithRetry(`${getBaseUrlBackend()}/context/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ meeting_id: meetingId, query: text, target_file: selectedTargetFiles.length ? selectedTargetFiles : null }),
        signal: ctrl.signal,
      });
      if (res.status === 401) { setChatHistory((p) => [...p, { role: "agent", content: "Your session expired. Sign in again to continue." }]); return; }
      if (res.ok) {
        const data = await res.json();
        setChatHistory((p) => [...p, { role: "agent", content: data.answer || "No answer available right now.", sources: data.sources }]);
      } else {
        let friendly = res.status === 429
          ? "AI usage limit reached. Configure your own key in Settings or try again shortly."
          : "Could not answer right now. Please try again.";
        try {
          const errBody = await res.json();
          if (errBody?.detail) friendly = toFriendlyError(errBody.detail, friendly);
        } catch {}
        setChatHistory((p) => [...p, { role: "agent", content: friendly }]);
      }
    } catch (e: any) {
      setChatHistory((p) => [
        ...p,
        {
          role: "agent",
          content: e?.name === "AbortError" ? "Generation stopped." : "Unable to reach MeetMaxxing AI right now. Check your connection and try again.",
        },
      ]);
    } finally {
      if (abortRef.current === ctrl) {
        setLoadingChat(false);
        abortRef.current = null;
      }
    }
  };

  const fileSelectorLabel =
    selectedTargetFiles.length === 0 ? "Meeting Context" :
    selectedTargetFiles.length === 1 ? selectedTargetFiles[0] :
    `${selectedTargetFiles.length} files`;

  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden bg-background">
      <div className="relative flex flex-col flex-1 min-h-0 bg-background overflow-hidden">

        {/* Top bar */}
        <div className="px-3 py-2 flex items-center justify-between border-b border-border bg-background shrink-0 z-10">
          <div className="relative flex-1 max-w-[200px]">
            <button
              type="button"
              ref={dropdownBtnRef}
              onClick={() => { setShowFileDropdown((v) => !v); if (!showFileDropdown) setFileSearch(""); }}
              className="w-full bg-surface-container hover:bg-surface-container-high text-[13px] font-bold text-text rounded-full px-3 py-2 outline-none flex items-center gap-2 transition-colors border border-border shadow-sm cursor-pointer"
            >
              <i className="ri-folder-open-line text-text-muted text-[14px]" />
              <span className="truncate text-left flex-1">{fileSelectorLabel}</span>
              <i className={`ri-arrow-down-s-line text-text-muted transition-transform duration-300 ${showFileDropdown ? "rotate-180" : ""}`} />
            </button>
            {showFileDropdown && (
              <div ref={dropdownRef} className="absolute left-0 top-full mt-1 w-[260px] bg-surface-container border border-border rounded-[24px] shadow-xl z-30 flex flex-col overflow-hidden">
                <div className="p-2 border-b border-border">
                  <div className="relative">
                    <i className="ri-search-line absolute left-3 top-1/2 -translate-y-1/2 text-text-muted text-[12px]" />
                    <input
                      type="text"
                      placeholder="Search context"
                      value={fileSearch}
                      onChange={(e) => setFileSearch(e.target.value)}
                      className="w-full bg-surface rounded-[16px] text-[12px] font-medium pl-8 pr-3 py-2 text-text outline-none focus:ring-1 focus:ring-primary transition-all"
                      autoFocus
                    />
                  </div>
                </div>
                <div className="max-h-[200px] overflow-y-auto custom-scrollbar flex flex-col p-1.5 gap-0.5">
                  <label className={`flex items-center gap-2.5 text-[12px] px-3 py-2 rounded-xl cursor-pointer transition-colors ${selectedTargetFiles.length === 0 ? "bg-primary-container text-on-primary-container" : "text-text hover:bg-surface-container-high"}`}>
                    <input type="checkbox" checked={selectedTargetFiles.length === 0} onChange={() => setSelectedTargetFiles([])} className="rounded-[4px] border-border bg-surface text-primary w-3.5 h-3.5" />
                    <i className="ri-database-2-line text-[14px]" /> All Meeting Context
                  </label>
                  <div className="h-[1px] bg-border my-1 mx-3" />
                  {availableFiles.filter((f) => f.filename.toLowerCase().includes(fileSearch.toLowerCase())).map((f, idx) => {
                    const selected = selectedTargetFiles.includes(f.filename);
                    return (
                      <label key={`${f.filename}-${idx}`} className={`flex items-center gap-2.5 text-[12px] px-3 py-2 rounded-xl cursor-pointer transition-colors truncate ${selected ? "bg-primary-container text-on-primary-container" : "text-text hover:bg-surface-container-high"}`}>
                        <input
                          type="checkbox"
                          checked={selected}
                          onChange={(e) => setSelectedTargetFiles((p) => e.target.checked ? [...p, f.filename] : p.filter((x) => x !== f.filename))}
                          className="rounded-[4px] border-border bg-surface text-primary w-3.5 h-3.5"
                        />
                        <i className="ri-file-text-line text-[14px] opacity-70" />
                        <span className="truncate">{f.filename}</span>
                      </label>
                    );
                  })}
                  {!availableFiles.length && <p className="text-[11px] text-text-muted italic text-center py-3 px-2">No context files uploaded.</p>}
                </div>
                {selectedTargetFiles.length > 0 && (
                  <div className="px-3 py-2 border-t border-border flex items-center justify-between">
                    <span className="text-[11px] text-text-muted">{selectedTargetFiles.length} file{selectedTargetFiles.length > 1 ? "s" : ""} selected</span>
                    <button type="button" onClick={() => setSelectedTargetFiles([])} className="text-[11px] text-text-muted hover:text-text underline transition-colors cursor-pointer">Clear</button>
                  </div>
                )}
              </div>
            )}
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <button type="button" onClick={() => setChatHistory([])} aria-label="Clear Chat" title="Clear Chat" className="w-8 h-8 flex items-center justify-center rounded-full hover:bg-surface-container-high text-text-muted hover:text-text transition-colors active:opacity-80 cursor-pointer">
              <i className="ri-delete-bin-line text-[15px]" />
            </button>
            <button type="button" onClick={() => {
              const ext = extApi();
              const url = `${getWebUrl()}/context`;
              if (ext?.runtime?.id && ext.runtime.sendMessage) {
                ext.runtime.sendMessage({ type: "OPEN_TAB", url }, (r: any) => {
                  if (!r?.success) window.open(url, "_blank", "noopener,noreferrer");
                });
              } else {
                window.open(url, "_blank", "noopener,noreferrer");
              }
            }} aria-label="Context Settings" title="Manage Context Documents" className="w-8 h-8 flex items-center justify-center rounded-full hover:bg-surface-container-high text-text-muted hover:text-text transition-colors active:opacity-80 cursor-pointer">
              <i className="ri-settings-3-line text-[15px]" />
            </button>
          </div>
        </div>

        {/* Chat feed */}
        <div ref={feedRef} onScroll={handleScroll} className="flex-1 overflow-y-auto custom-scrollbar flex flex-col gap-3 p-3 min-h-0 relative scroll-smooth bg-background">
          {chatHistory.length === 0 && (
            <div className="flex flex-col items-center justify-center h-full opacity-70">
              <div className="w-10 h-10 rounded-full bg-surface-container border border-border flex items-center justify-center mb-3 shadow-inner">
                <i className="ri-sparkling-line text-xl text-primary" />
              </div>
              <h4 className="text-text font-semibold text-[14px] mb-1">How can I help?</h4>
              <p className="text-[11.5px] text-text-muted text-center px-4 max-w-[220px] leading-relaxed">
                Ask questions about the meeting or explore selected context files.
              </p>
            </div>
          )}
          {chatHistory.map((msg, i) => (
            <ChatBubble
              key={i}
              role={msg.role}
              content={msg.content}
              sources={msg.sources}
              onCopy={() =>
                copyToClipboard(msg.content, () => {
                  setCopiedIndex(i);
                  if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
                  copyTimerRef.current = setTimeout(() => setCopiedIndex(null), 2000);
                })
              }
              copied={copiedIndex === i}
            />
          ))}
          {loadingChat && (
            <div className="flex justify-start">
              <div className="bg-surface-container-high rounded-[24px] px-5 py-3.5 rounded-bl-sm border border-border flex items-center gap-1">
                <div className="w-1.5 h-1.5 bg-primary rounded-full animate-bounce" style={{ animationDelay: "0ms" }} />
                <div className="w-1.5 h-1.5 bg-primary rounded-full animate-bounce" style={{ animationDelay: "150ms" }} />
                <div className="w-1.5 h-1.5 bg-primary rounded-full animate-bounce" style={{ animationDelay: "300ms" }} />
              </div>
            </div>
          )}
          <div ref={chatEndRef} className="h-2" />
        </div>

        {!autoScroll && (
          <button
            type="button"
            onClick={() => { setAutoScroll(true); setTimeout(() => chatEndRef.current?.scrollIntoView({ behavior: "smooth" }), 50); }}
            className="absolute bottom-20 left-1/2 -translate-x-1/2 w-8 h-8 bg-surface-container-highest text-text rounded-full shadow-lg flex items-center justify-center hover:brightness-110 active:opacity-80 z-20 cursor-pointer"
            title="Resume auto-scroll"
            aria-label="Resume auto-scroll"
          >
            <i className="ri-arrow-down-line text-[16px]" />
          </button>
        )}

        {/* Input area */}
        <div className="p-2 bg-background shrink-0 z-20">
          {uploadError && (
            <div className="flex items-center justify-between gap-2 text-on-risk-container text-[11px] font-medium mb-2 px-3 bg-risk-container py-1.5 rounded-[12px]">
              <span className="flex items-center gap-1.5 truncate">
                <i className="ri-error-warning-line shrink-0" />
                <span className="truncate">{uploadError}</span>
              </span>
              <button
                type="button"
                onClick={() => setUploadError("")}
                aria-label="Dismiss upload error"
                className="shrink-0 opacity-75 hover:opacity-100 cursor-pointer"
              >
                <i className="ri-close-line text-sm" />
              </button>
            </div>
          )}
          <div className="flex items-center gap-2 bg-surface-container-high rounded-[28px] p-2 focus-within:ring-2 focus-within:ring-primary/50 transition-all border border-border mx-1 mb-1 shadow-sm">
            <input type="file" multiple className="hidden" accept=".pdf,.docx,.txt" ref={fileInputRef} onChange={handleFileChange} />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={uploading}
              aria-label="Upload Context Document"
              className="w-8 h-8 rounded-full flex items-center justify-center text-text-muted hover:text-text hover:bg-surface-container-highest transition-colors shrink-0 active:opacity-80 cursor-pointer"
              title="Upload Context Document"
            >
              {uploading ? <M3eLoading size="xs" className="text-text-muted" /> : <i className="ri-add-line text-[20px]" />}
            </button>
            <textarea
              ref={inputRef}
              value={query}
              onChange={(e) => { setQuery(e.target.value); if (inputRef.current) inputRef.current.style.height = "auto"; e.target.style.height = `${Math.min(e.target.scrollHeight, 120)}px`; }}
              onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); if (!loadingChat) submitQuery(query); } }}
              rows={1}
              placeholder="Ask about your documents"
              className="flex-1 bg-transparent border-none py-1.5 min-h-[24px] max-h-[120px] resize-none text-[13px] text-text outline-none placeholder:text-text-muted custom-scrollbar"
            />
            {loadingChat ? (
              <button type="button" onClick={() => abortRef.current?.abort()} aria-label="Stop generating" className="w-8 h-8 rounded-full flex items-center justify-center text-on-risk-container bg-risk-container hover:brightness-110 transition-colors shrink-0 active:opacity-80 cursor-pointer" title="Stop generating">
                <i className="ri-stop-circle-line text-[18px]" />
              </button>
            ) : (
              <button type="button" onClick={() => submitQuery(query)} disabled={!query.trim() || loadingChat} aria-label="Send message" className="w-8 h-8 rounded-full flex items-center justify-center text-on-primary bg-primary hover:brightness-110 disabled:opacity-30 transition-colors shrink-0 active:opacity-80 cursor-pointer">
                <i className="ri-arrow-right-line text-[18px]" />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
