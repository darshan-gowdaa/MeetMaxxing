import { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { useRouter } from "next/navigation";
import { fetchMeetings, deleteMeeting, updateMeeting } from "@/lib/api";
import { useAuth } from "@/lib/auth-context";
import { useSnackbar } from "@/components/providers/SnackbarProvider";
import type { Meeting } from "@/types";

const MEETINGS_CACHE_KEY = "meetmaxxing_cached_meetings";

function cacheKeyFor(userId?: string | null): string {
  return userId ? `${MEETINGS_CACHE_KEY}:${userId}` : MEETINGS_CACHE_KEY;
}

function getCachedMeetings(userId?: string | null): Meeting[] | null {
  if (typeof window === "undefined" || !userId) return null;
  try {
    const raw = localStorage.getItem(cacheKeyFor(userId));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.length > 0 ? parsed : null;
  } catch {
    return null;
  }
}

function setCachedMeetings(meetings: Meeting[], userId?: string | null) {
  if (typeof window === "undefined" || !userId) return;
  try {
    localStorage.setItem(cacheKeyFor(userId), JSON.stringify(meetings));
  } catch {}
}

export function useDashboardManager() {
  const router = useRouter();
  const { session, loading: authLoading } = useAuth();
  const { showMessage } = useSnackbar();

  // Hydrate cached meetings client-side after mount to keep SSR markup consistent
  const [meetings, setMeetings] = useState<Meeting[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const meetingsCountRef = useRef(0);
  meetingsCountRef.current = meetings.length;
  const [search, setSearch] = useState("");
  const [sortBy, setSortBy] = useState<"date" | "name" | "duration">("date");

  const [deleteTarget, setDeleteTarget] = useState<Meeting | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [editTarget, setEditTarget] = useState<Meeting | null>(null);
  const [editBusy, setEditBusy] = useState(false);

  const userId = session?.user?.id || null;

  useEffect(() => {
    const cached = getCachedMeetings(userId);
    if (cached && cached.length > 0) {
      setMeetings(cached);
      meetingsCountRef.current = cached.length;
      setLoading(false);
    } else if (!userId) {
      setMeetings([]);
      meetingsCountRef.current = 0;
    }
  }, [userId]);

  const load = useCallback((token?: string) => {
    if (meetingsCountRef.current === 0) {
      setLoading(true);
    }
    fetchMeetings(token)
      .then((data) => {
        const list: Meeting[] = Array.isArray(data)
          ? data
          : data && "meetings" in data && Array.isArray(data.meetings)
          ? data.meetings
          : [];
        setMeetings(list);
        setCachedMeetings(list, userId);
      })
      .catch((err) => {
        showMessage(err.message || "Failed to load meetings", {
          variant: "error",
          action: { label: "Retry", onClick: () => load(token) },
        });
      })
      .finally(() => setLoading(false));
  }, [showMessage, userId]);

  useEffect(() => {
    if (authLoading) return;
    if (!session) {
      setLoading(false);
      router.push("/login");
      return;
    }
    load(session.access_token);
  }, [authLoading, session, load, router]);

  const hasInFlightMeeting = useMemo(
    () => meetings.some((m) => m.status === "active" || m.status === "processing"),
    [meetings]
  );

  // Poll quietly while any meeting is active/processing so ended calls clear without hard reload
  useEffect(() => {
    if (authLoading || !session?.access_token || !hasInFlightMeeting) return;
    const interval = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      load(session.access_token);
    }, 10000);
    return () => clearInterval(interval);
  }, [authLoading, session?.access_token, hasInFlightMeeting, load]);

  const filtered = useMemo(() => {
    const q = search.toLowerCase();
    return meetings
      .filter((m) => !q || m.title?.toLowerCase().includes(q) || m.summary?.toLowerCase().includes(q))
      .sort((a, b) => {
        if (sortBy === "name") return (a.title || "").localeCompare(b.title || "");
        if (sortBy === "duration") {
          const tEndA = a.end_at ? new Date(a.end_at).getTime() : 0;
          const tStartA = a.start_at ? new Date(a.start_at).getTime() : 0;
          const dA = Number.isFinite(tEndA) && Number.isFinite(tStartA) && tEndA > tStartA ? tEndA - tStartA : 0;

          const tEndB = b.end_at ? new Date(b.end_at).getTime() : 0;
          const tStartB = b.start_at ? new Date(b.start_at).getTime() : 0;
          const dB = Number.isFinite(tEndB) && Number.isFinite(tStartB) && tEndB > tStartB ? tEndB - tStartB : 0;

          return dB - dA;
        }
        const timeB = b.start_at ? new Date(b.start_at).getTime() : 0;
        const timeA = a.start_at ? new Date(a.start_at).getTime() : 0;
        return (Number.isFinite(timeB) ? timeB : 0) - (Number.isFinite(timeA) ? timeA : 0);
      });
  }, [search, sortBy, meetings]);

  const handleMultiDelete = async (selectedMeetings: Meeting[]) => {
    try {
      const results = await Promise.allSettled(selectedMeetings.map(m => deleteMeeting(m.id)));
      const succeededIds = selectedMeetings.filter((_, i) => results[i].status === 'fulfilled').map(m => m.id);
      setMeetings(prev => {
        const next = prev.filter(m => !succeededIds.includes(m.id));
        setCachedMeetings(next);
        return next;
      });
      const failedCount = results.filter(r => r.status === 'rejected').length;
      if (failedCount > 0) {
        showMessage(`Deleted ${succeededIds.length} meeting(s) · ${failedCount} failed`, { variant: failedCount === selectedMeetings.length ? "error" : "default" });
      } else if (succeededIds.length > 0) {
        showMessage(`Deleted ${succeededIds.length} meeting${succeededIds.length > 1 ? "s" : ""}`, { variant: "success" });
      }
    } catch (e) {
      console.error(e);
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    setDeleteBusy(true);
    try {
      await deleteMeeting(deleteTarget.id);
      setMeetings((prev) => {
        const next = prev.filter((m) => m.id !== deleteTarget.id);
        setCachedMeetings(next);
        return next;
      });
      showMessage(`Deleted "${deleteTarget.title || "meeting"}"`, { variant: "success" });
    } catch (e: unknown) {
      showMessage((e as Error).message || "Failed to delete meeting", { variant: "error" });
    } finally {
      setDeleteBusy(false);
      setDeleteTarget(null);
    }
  };

  const handleEdit = async (title: string) => {
    if (!editTarget) return;
    setEditBusy(true);
    try {
      await updateMeeting(editTarget.id, { title });
      setMeetings((prev) => {
        const next = prev.map((m) => (m.id === editTarget.id ? { ...m, title } : m));
        setCachedMeetings(next);
        return next;
      });
      showMessage("Meeting renamed", { variant: "success" });
    } catch (e: unknown) {
      showMessage((e as Error).message || "Failed to update meeting", { variant: "error" });
    } finally {
      setEditBusy(false);
      setEditTarget(null);
    }
  };

  const totalMinutes = meetings.reduce((acc, m) => {
    if (!m.start_at || !m.end_at) return acc;
    const start = new Date(m.start_at).getTime();
    const end = new Date(m.end_at).getTime();
    if (isNaN(start) || isNaN(end)) return acc;
    return acc + (end - start) / 60000;
  }, 0);

  const formatTime = (mins: number) => {
    const h = Math.floor(mins / 60), m = Math.floor(mins % 60);
    return h > 0 ? `${h}h ${m > 0 ? `${m}m` : ""}` : `${m}m`;
  };

  return {
    meetings,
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
    filtered,
    load: () => load(session?.access_token),
    handleMultiDelete,
    handleDelete,
    handleEdit,
    totalMinutes,
    formatTime,
  };
}
