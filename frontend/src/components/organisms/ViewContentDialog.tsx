"use client";

import { useEffect, useState, useRef } from "react";
import { authFetch } from "@/lib/api";
import { toUserError } from "@/lib/errors";
import { createPortal } from"react-dom";
import { RiCloseLine, RiFileTextLine } from"@remixicon/react";
import { Md3LoadingIndicator } from"@/components/atoms/Md3Loading";
import { useDialogA11y } from"@/hooks/useDialogA11y";
import { useSnackbar } from "@/components/providers/SnackbarProvider";

export default function ViewContentDialog({
	 filename,
	 meetingId,
	 onClose,
}: {
	 filename: string;
	 meetingId: string;
	 onClose: () => void;
}) {
	 const [mounted, setMounted] = useState(false);
	 const [content, setContent] = useState("");
	 const [loading, setLoading] = useState(true);
	 const { showMessage } = useSnackbar();
	 const onCloseRef = useRef(onClose);
	 onCloseRef.current = onClose;

	 useEffect(() => {
	 setMounted(true);
	 document.body.style.overflow = "hidden";
	 const ctrl = new AbortController();

	 const fetchContent = async () => {
	   try {
	     const res = await authFetch("/context/file_content", {
	       method: "POST",
	       headers: { "Content-Type": "application/json" },
	       body: JSON.stringify({ meeting_id: meetingId, filename }),
	       signal: ctrl.signal,
	     });
	     if (ctrl.signal.aborted) return;
	     if (res.ok) {
	       const data = await res.json();
	       setContent(data.content || "No content found.");
	     } else {
	       showMessage("Couldn't open this document right now.", { variant: "error" });
	       onCloseRef.current();
	     }
	   } catch (e) {
	     if (ctrl.signal.aborted) return;
	     showMessage(toUserError(e, "Couldn't open this document right now."), { variant: "error" });
	     onCloseRef.current();
	   } finally {
	     if (!ctrl.signal.aborted) setLoading(false);
	   }
	 };

	 void fetchContent();

	 return () => {
	   ctrl.abort();
	   document.body.style.overflow = "unset";
	 };
	 }, [filename, meetingId, showMessage]);

	 const panelRef = useDialogA11y<HTMLDivElement>({ onClose, enabled: mounted });
	 const titleId ="view-content-dialog-title";

	 if (!mounted) return null;

	 return createPortal(
	 <div className="fixed inset-0 z-[9999] flex items-end sm:items-center justify-center p-0 sm:p-4">
	 <div className="absolute inset-0 bg-bg/80"onClick={onClose} aria-hidden="true" />
	 <div
	 ref={panelRef}
	 role="dialog"
	 aria-modal="true"
	 aria-labelledby={titleId}
	 tabIndex={-1}
	 className="relative z-10 w-full max-w-lg sm:max-w-3xl bg-surface-container-highest rounded-t-[28px] sm:rounded-[28px] rounded-b-none sm:rounded-b-[28px] p-5 sm:p-6 pb-[calc(1.5rem+env(safe-area-inset-bottom,0px))] sm:pb-6 border-t sm:border border-border shadow-2xl h-[85vh] sm:h-[80vh] flex flex-col animate-fade-scale focus:outline-none"
	 >
	 <div className="w-8 h-1 rounded-full bg-outline-variant/40 mx-auto mb-3 sm:hidden shrink-0" aria-hidden="true" />
	 <div className="flex justify-between items-center mb-4 shrink-0">
	 <div className="flex items-center gap-3">
	 <div className="w-10 h-10 rounded-full bg-primary-container flex items-center justify-center">
	 <RiFileTextLine className="w-5 h-5 text-primary" aria-hidden="true"/>
	 </div>
	 <h2 id={titleId} className="text-[18px] font-bold text-text tracking-tight truncate max-w-md"title={filename}>
	 {filename}
	 </h2>
	 </div>
	 <button onClick={onClose} aria-label="Close file preview" className="min-w-[44px] min-h-[44px] flex items-center justify-center touch-manipulation text-text-muted hover:text-text p-1 bg-surface2 hover:bg-surface3 rounded-full transition-colors">
	 <RiCloseLine className="w-6 h-6" aria-hidden="true"/>
	 </button>
	 </div>
 
 <div className="flex-1 bg-surface2 border border-border rounded-[20px] p-4 overflow-y-auto custom-scrollbar relative">
 {loading ? (
 <div className="absolute inset-0 flex flex-col items-center justify-center">
 <Md3LoadingIndicator size="lg"/>
 <p className="text-sm font-medium text-text-muted mt-4">Loading extracted text...</p>
 </div>
 ) : (
 <div className="text-[13px] text-text whitespace-pre-wrap leading-relaxed font-mono">
 {content}
 </div>
 )}
 </div>
 </div>
 </div>,
 document.body
 );
}

