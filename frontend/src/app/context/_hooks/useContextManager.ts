import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { authFetch } from '@/lib/api';
import { toUserError } from '@/lib/errors';
import { useAuth } from '@/lib/auth-context';
import { useSnackbar } from '@/components/providers/SnackbarProvider';

export type ContextFile = {
  meeting_id: string;
  filename: string;
  chunks: number;
  date: string;
};

export function useContextManager() {
  const { session, loading: authLoading } = useAuth();
  const [files, setFiles] = useState<ContextFile[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [sortBy, setSortBy] = useState<"date" | "size" | "name">("date");

  // Dialogs
  const [deleteTarget, setDeleteTarget] = useState<ContextFile | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  const [editTarget, setEditTarget] = useState<ContextFile | null>(null);
  const [editBusy, setEditBusy] = useState(false);

  const [showUpload, setShowUpload] = useState(false);
  const [uploadBusy, setUploadBusy] = useState(false);

  const [viewTarget, setViewTarget] = useState<ContextFile | null>(null);
  const { showMessage } = useSnackbar();

  const loadAbortRef = useRef<AbortController | null>(null);
  const loadSeqRef = useRef(0);

  const load = useCallback(async (explicitToken?: string) => {
    loadAbortRef.current?.abort();
    const ctrl = new AbortController();
    loadAbortRef.current = ctrl;
    const seq = ++loadSeqRef.current;
    setLoading(true);
    try {
      const res = await authFetch("/context/files", { signal: ctrl.signal }, explicitToken);
      if (ctrl.signal.aborted || seq !== loadSeqRef.current) return;
      if (res.ok) {
        const data = await res.json();
        setFiles(data.files || []);
      } else {
        showMessage("Couldn't load your documents right now.", {
          variant: "error",
          action: { label: "Retry", onClick: () => void load() },
        });
      }
    } catch (err) {
      if (ctrl.signal.aborted || seq !== loadSeqRef.current) return;
      showMessage(toUserError(err, "Couldn't reach the document library."), {
        variant: "error",
        action: { label: "Retry", onClick: () => void load() },
      });
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, [showMessage]);

  useEffect(() => {
    if (authLoading) return;
    if (session?.access_token) {
      void load(session.access_token);
    } else {
      setLoading(false);
    }
    return () => {
      loadAbortRef.current?.abort();
    };
  }, [authLoading, session?.access_token, session?.user?.id, load]);

  const filtered = useMemo(() => {
    let result = [...files];

    const q = search.toLowerCase();
    if (q) {
      result = result.filter(f => f.filename.toLowerCase().includes(q));
    }

    result.sort((a, b) => {
      if (sortBy === "name") {
        return a.filename.localeCompare(b.filename);
      } else if (sortBy === "size") {
        return b.chunks - a.chunks;
      } else {
        return new Date(b.date).getTime() - new Date(a.date).getTime();
      }
    });

    return result;
  }, [search, sortBy, files]);

  const handleMultiDelete = async (selectedFiles: ContextFile[]) => {
    loadSeqRef.current += 1;
    try {
      const results = await Promise.allSettled(
        selectedFiles.map((file) =>
          authFetch("/context/clear_file", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ meeting_id: file.meeting_id, filename: file.filename }),
          })
        )
      );
      const successfulFiles = selectedFiles.filter((_, i) => {
        const res = results[i];
        return res.status === "fulfilled" && res.value?.ok;
      });
      const failedCount = selectedFiles.length - successfulFiles.length;

      const toDelete = new Set(successfulFiles.map((f) => `${f.meeting_id}-${f.filename}`));
      setFiles((prev) => prev.filter((f) => !toDelete.has(`${f.meeting_id}-${f.filename}`)));

      if (failedCount > 0) {
        showMessage(`${failedCount} file(s) couldn't be removed`, { variant: "error" });
      } else {
        showMessage(`Deleted ${successfulFiles.length} file(s)`, { variant: "success" });
      }
    } catch {
      showMessage("Couldn't remove those files right now.", { variant: "error" });
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    loadSeqRef.current += 1;
    setDeleteBusy(true);
    try {
      const res = await authFetch("/context/clear_file", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ meeting_id: deleteTarget.meeting_id, filename: deleteTarget.filename }),
      });
      if (res.ok) {
        setFiles((prev) => prev.filter((f) => !(f.meeting_id === deleteTarget.meeting_id && f.filename === deleteTarget.filename)));
        showMessage(`Deleted "${deleteTarget.filename}"`, { variant: "success" });
      } else {
        showMessage("Couldn't remove that file right now.", { variant: "error" });
      }
    } catch (e) {
      showMessage(toUserError(e, "Couldn't remove that file right now."), { variant: "error" });
    } finally {
      setDeleteBusy(false);
      setDeleteTarget(null);
    }
  };

  const handleEdit = async (newFilename: string) => {
    if (!editTarget) return;
    loadSeqRef.current += 1;
    setEditBusy(true);

    let finalName = newFilename;
    const oldExt = editTarget.filename.includes(".") ? editTarget.filename.split(".").pop() : null;
    if (oldExt && !finalName.endsWith(`.${oldExt}`)) {
      finalName = `${finalName}.${oldExt}`;
    }

    try {
      const res = await authFetch("/context/rename_file", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          meeting_id: editTarget.meeting_id,
          old_filename: editTarget.filename,
          new_filename: finalName,
        }),
      });
      if (res.ok) {
        await load();
        setEditTarget(null);
        showMessage(`Renamed to "${finalName}"`, { variant: "success" });
      } else {
        const errData = await res.json().catch(() => ({}));
        showMessage(toUserError({ status: res.status, detail: errData?.detail }, "Couldn't rename that file right now."), {
          variant: "error",
        });
      }
    } catch (e) {
      showMessage(toUserError(e, "Couldn't rename that file right now."), { variant: "error" });
    } finally {
      setEditBusy(false);
    }
  };

  const handleUpload = async (uploadFiles: File[]) => {
    setUploadBusy(true);
    try {
      const results = await Promise.allSettled(
        uploadFiles.map((file) => {
          const formData = new FormData();
          formData.append("file", file);
          formData.append("meeting_id", "global");
          return authFetch("/context/upload", { method: "POST", body: formData });
        })
      );
      const failedCount = results.filter((r) => r.status === "rejected" || !r.value.ok).length;
      await load();
      if (failedCount > 0) {
        showMessage(`${failedCount} file(s) couldn't be uploaded.`, { variant: "error" });
      } else {
        showMessage(`${uploadFiles.length} file(s) uploaded`, { variant: "success" });
        setShowUpload(false);
      }
    } catch (e) {
      showMessage(toUserError(e, "Couldn't upload files right now."), { variant: "error" });
    } finally {
      setUploadBusy(false);
    }
  };

  const totalSizeKB = files.reduce((acc, f) => acc + (f.chunks * 1.2), 0);

  return {
    files,
    filtered,
    loading,
    search,
    setSearch,
    sortBy,
    setSortBy,
    deleteTarget,
    setDeleteTarget,
    deleteBusy,
    editTarget,
    setEditTarget,
    editBusy,
    showUpload,
    setShowUpload,
    uploadBusy,
    viewTarget,
    setViewTarget,
    handleMultiDelete,
    handleDelete,
    handleEdit,
    handleUpload,
    totalSizeKB,
  };
}
