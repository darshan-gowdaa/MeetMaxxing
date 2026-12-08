import { useState, useEffect, useCallback, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/lib/auth-context';
import {
  fetchMeeting,
  updateActionItem,
  updateMeeting,
  deleteMeeting,
  getAuthToken,
  authFetch,
  HttpError,
  isColdStartError,
} from '@/lib/api';
import { toUserError } from '@/lib/errors';
import { useSnackbar } from '@/components/providers/SnackbarProvider';
import type { Meeting } from '@/types';

export function useMeetingManager(id: string) {
  const { session, loading: authLoading } = useAuth();
  const userId = session?.user?.id || null;
  const { showMessage } = useSnackbar();
  const [meeting, setMeeting] = useState<Meeting | null>(null);
  const [loading, setLoading] = useState(true);
  const [actionItems, setActionItems] = useState<Meeting["action_items"]>([]);
  const [errorMsg, setErrorMsg] = useState("");
  const [coldStart, setColdStart] = useState(false);
  const [gmailState, setGmailState] = useState<"idle" | "loading" | "success" | "error">("idle");
  const [calendarState, setCalendarState] = useState<"idle" | "loading" | "success" | "error">("idle");

  const activeIdRef = useRef(id);
  activeIdRef.current = id;
  const seqRef = useRef(0);
  const pollAbortRef = useRef<AbortController | null>(null);
  const dirtyItemsRef = useRef<Set<string>>(new Set());
  const meetingRef = useRef<Meeting | null>(null);
  meetingRef.current = meeting;

  const isCalendarScheduled = (sr?: Meeting["scheduling_result"]) =>
    Boolean(
      sr &&
        (sr.scheduled === true ||
          (sr.status && ["success", "scheduled", "gcal_url_generated"].includes(sr.status)))
    );

  const applyFetchedMeeting = useCallback((data: Meeting) => {
    setMeeting(data);
    setActionItems((prev) => {
      const incoming = data.action_items || [];
      if (dirtyItemsRef.current.size === 0) return incoming;
      const dirtyMap = new Map(prev.map((p) => [p.id, p]));
      return incoming.map((item) =>
        dirtyItemsRef.current.has(item.id) ? dirtyMap.get(item.id) || item : item
      );
    });
    setErrorMsg("");
    setColdStart(false);
    if (data.email_result?.sent) setGmailState("success");
    if (isCalendarScheduled(data.scheduling_result)) setCalendarState("success");
  }, []);

  const loadMeeting = useCallback(async () => {
    pollAbortRef.current?.abort();
    const ctrl = new AbortController();
    pollAbortRef.current = ctrl;
    const mySeq = ++seqRef.current;
    const targetId = id;
    if (!meetingRef.current) setLoading(true);
    try {
      const data = await fetchMeeting(targetId, undefined, ctrl.signal);
      if (ctrl.signal.aborted || mySeq !== seqRef.current || activeIdRef.current !== targetId || !data) {
        return;
      }
      applyFetchedMeeting(data);
    } catch (err: unknown) {
      if (ctrl.signal.aborted || mySeq !== seqRef.current || activeIdRef.current !== targetId) {
        return;
      }
      setColdStart(isColdStartError(err));
      setErrorMsg(toUserError(err, "Couldn't load this meeting right now."));
    } finally {
      if (mySeq === seqRef.current && !ctrl.signal.aborted) {
        setLoading(false);
      }
    }
  }, [id, applyFetchedMeeting]);

  useEffect(() => {
    if (authLoading) return;
    if (!userId) {
      setLoading(false);
      return;
    }
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    let isMounted = true;
    const ctrl = new AbortController();
    pollAbortRef.current?.abort();
    pollAbortRef.current = ctrl;
    const mySeq = ++seqRef.current;

    const poll = async () => {
      try {
        const data = await fetchMeeting(id, undefined, ctrl.signal);
        if (!isMounted || ctrl.signal.aborted || mySeq !== seqRef.current || activeIdRef.current !== id || !data) {
          return;
        }
        applyFetchedMeeting(data);
        if (data.status === "active" || data.status === "processing") {
          timeoutId = setTimeout(() => {
            if (isMounted && !ctrl.signal.aborted) void poll();
          }, 3000);
        }
      } catch (err: unknown) {
        if (!isMounted || ctrl.signal.aborted || mySeq !== seqRef.current || activeIdRef.current !== id) {
          return;
        }
        setColdStart(isColdStartError(err));
        setErrorMsg(toUserError(err, "Couldn't load this meeting right now."));
        const isTerminal =
          err instanceof HttpError && [401, 403, 404].includes(err.status);
        if (!isTerminal) {
          timeoutId = setTimeout(() => {
            if (isMounted && !ctrl.signal.aborted) void poll();
          }, 6000);
        }
      } finally {
        if (isMounted && !ctrl.signal.aborted && mySeq === seqRef.current) {
          setLoading(false);
        }
      }
    };

    if (!meetingRef.current || meetingRef.current.id !== id) {
      setLoading(true);
    }
    void poll();

    return () => {
      isMounted = false;
      ctrl.abort();
      if (timeoutId) clearTimeout(timeoutId);
    };
  }, [id, userId, authLoading, applyFetchedMeeting]);

  const toggleItemStatus = async (itemId: string) => {
    let prevStatus = "open";
    let nextStatus = "in_progress";
    let found = false;
    setActionItems((prev) =>
      prev.map((a) => {
        if (a.id !== itemId) return a;
        found = true;
        prevStatus = a.status;
        nextStatus =
          a.status === "open" ? "in_progress" : a.status === "in_progress" ? "done" : "open";
        return { ...a, status: nextStatus };
      })
    );
    if (!found) return;
    dirtyItemsRef.current.add(itemId);
    try {
      await updateActionItem(itemId, { status: nextStatus });
    } catch (err) {
      setActionItems((prev) => prev.map((a) => (a.id === itemId ? { ...a, status: prevStatus } : a)));
      showMessage(toUserError(err, "Couldn't update that action item."), { variant: "error" });
    } finally {
      dirtyItemsRef.current.delete(itemId);
    }
  };

  const changePriority = async (itemId: string, priority: string) => {
    let prevPriority = "medium";
    let found = false;
    setActionItems((prev) =>
      prev.map((a) => {
        if (a.id !== itemId) return a;
        found = true;
        prevPriority = a.priority;
        return { ...a, priority };
      })
    );
    if (!found) return;
    dirtyItemsRef.current.add(itemId);
    try {
      await updateActionItem(itemId, { priority });
    } catch (err) {
      setActionItems((prev) => prev.map((a) => (a.id === itemId ? { ...a, priority: prevPriority } : a)));
      showMessage(toUserError(err, "Couldn't update priority right now."), { variant: "error" });
    } finally {
      dirtyItemsRef.current.delete(itemId);
    }
  };

  const handleGmail = () => {
    if (!meeting) return;
    setGmailState("loading");
    try {
      const subject = encodeURIComponent(`[MeetMaxxing] Follow-up: ${meeting.title || "Meeting Summary"}`);
      const actionList = (meeting.action_items || [])
        .map((a, i) => `${i + 1}. ${a.description} (Owner: ${a.owner_name || "Unassigned"})`)
        .join("\n");

      let summaryText = meeting.summary || "No summary.";
      if (summaryText.length > 300) {
        summaryText = summaryText.substring(0, 300) + "... (see link)";
      }

      let bodyStr =
        `Hi team,\n\nMeeting: ${meeting.title || ""}\n\nSummary:\n${summaryText}\n\n` +
        (actionList ? `Action Items:\n${actionList}\n\n` : "") +
        `Details: ${window.location.href}\n\nBest,\nMeetMaxxing AI Copilot`;

      if (bodyStr.length > 1000) bodyStr = bodyStr.substring(0, 1000) + "...";
      const body = encodeURIComponent(bodyStr);

      const isMobile = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);
      if (isMobile) {
        window.location.href = `mailto:?subject=${subject}&body=${body}`;
      } else {
        const w = window.open(`https://mail.google.com/mail/?view=cm&fs=1&su=${subject}&body=${body}`, "_blank");
        if (!w) window.location.href = `https://mail.google.com/mail/?view=cm&fs=1&su=${subject}&body=${body}`;
      }
      setGmailState("success");
    } catch {
      setGmailState("error");
    }
  };

  const handleCalendar = () => {
    if (!meeting) return;
    setCalendarState("loading");
    const newWindow = window.open("about:blank", "_blank");

    const buildGcalUrl = () => {
      const title = encodeURIComponent(`Follow-up: ${meeting.follow_up?.suggested_topic || meeting.title || "Meeting"}`);
      let detailsText =
        `Summary:\n${meeting.summary || ""}\n\n` +
        (meeting.action_items?.length
          ? `Actions:\n${meeting.action_items.map((a, i) => `${i + 1}. ${a.description}`).join("\n")}\n\n`
          : "") +
        `Dashboard: ${window.location.href}`;
      if (detailsText.length > 500) detailsText = detailsText.substring(0, 500) + "...";

      const details = encodeURIComponent(detailsText);
      const start = new Date(Date.now() + 86400000);
      start.setUTCHours(10, 0, 0, 0);
      const end = new Date(start.getTime() + 3600000);
      const fmt = (d: Date) => d.toISOString().replace(/[-:]/g, "").split(".")[0] + "Z";
      const add = meeting.attendees?.length ? `&add=${encodeURIComponent(meeting.attendees.join(","))}` : "";
      return `https://calendar.google.com/calendar/render?action=TEMPLATE&text=${title}&details=${details}&dates=${fmt(start)}/${fmt(end)}${add}`;
    };

    (async () => {
      try {
        const res = await authFetch(`/calendar/add-url?meeting_id=${id}`);
        if (res.ok) {
          const data = await res.json().catch(() => ({}));
          const url = data.gcal_url || data.html_link;
          if (url) {
            if (newWindow) newWindow.location.href = url;
            else window.location.href = url;
            setCalendarState("success");
            return;
          }
        }
      } catch {}

      const fallbackUrl = buildGcalUrl();
      if (newWindow) newWindow.location.href = fallbackUrl;
      else window.location.href = fallbackUrl;
      setCalendarState("success");
    })();
  };

  const refineTranscript = async () => {
    if (!meeting) return;
    const targetId = id;
    const res = await authFetch(`/meeting/${targetId}/refine_transcript`, { method: "POST" });
    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}));
      throw new Error(toUserError({ status: res.status, detail: errBody?.detail }, "Couldn't refine the transcript right now."));
    }
    const data = await res.json();
    setMeeting((prev) => {
      if (!prev || activeIdRef.current !== targetId) return prev;
      const prevRaw = (prev.transcript_data || []).filter((c) => (c as Record<string, unknown>).source !== "refined");
      const incomingRaw = (data.transcript_data || []).filter((c: Record<string, unknown>) => c.source !== "refined");
      const refined = (data.transcript_data || []).filter((c: Record<string, unknown>) => c.source === "refined");

      const finalRaw = prevRaw.length > 0 ? prevRaw : incomingRaw;
      const newRefined =
        refined.length > 0
          ? refined
          : (data.transcript_data || []).map((c: Record<string, unknown>) => ({ ...c, source: "refined" }));
      return { ...prev, transcript_data: [...finalRaw, ...newRefined] };
    });
  };

  const router = useRouter();

  const handleRename = async (newTitle: string) => {
    if (!meeting) return;
    await updateMeeting(id, { title: newTitle });
    setMeeting((prev) => (prev ? { ...prev, title: newTitle } : null));
  };

  const handleDelete = async () => {
    if (!meeting) return;
    await deleteMeeting(id);
    router.push("/");
  };

  return {
    meeting,
    loading,
    actionItems,
    errorMsg,
    coldStart,
    gmailState,
    calendarState,
    loadMeeting,
    toggleItemStatus,
    changePriority,
    handleGmail,
    handleCalendar,
    refineTranscript,
    handleRename,
    handleDelete,
    getAuthToken,
  };
}
