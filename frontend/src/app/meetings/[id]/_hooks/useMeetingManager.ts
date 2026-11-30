import { useState, useEffect, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/lib/auth-context';
import {
  fetchMeeting,
  updateActionItem,
  updateMeeting,
  deleteMeeting,
  getAuthToken,
  isColdStartError,
  BACKEND_URL,
} from '@/lib/api';
import type { Meeting } from '@/types';

export function useMeetingManager(id: string) {
  const { session, loading: authLoading } = useAuth();
  const token = session?.access_token;
  const [meeting, setMeeting] = useState<Meeting | null>(null);
  const [loading, setLoading] = useState(true);
  const [actionItems, setActionItems] = useState<Meeting["action_items"]>([]);
  const [errorMsg, setErrorMsg] = useState("");
  const [coldStart, setColdStart] = useState(false);
  const [gmailState, setGmailState] = useState<"idle" | "loading" | "success" | "error">("idle");
  const [calendarState, setCalendarState] = useState<"idle" | "loading" | "success" | "error">("idle");

  const isCalendarScheduled = (sr?: Meeting["scheduling_result"]) =>
    Boolean(
      sr &&
        (sr.scheduled === true ||
          (sr.status && ["success", "scheduled", "gcal_url_generated"].includes(sr.status)))
    );

  const loadMeeting = useCallback(() => {
    if (!token) return;
    setLoading(true);
    fetchMeeting(id, token)
      .then((data: Meeting) => {
        if (!data) return;
        setMeeting(data);
        setActionItems(data.action_items || []);
        setErrorMsg("");
        setColdStart(false);
        if (data.email_result?.sent) setGmailState("success");
        if (isCalendarScheduled(data.scheduling_result)) setCalendarState("success");
      })
      .catch((err: Error) => {
        setColdStart(isColdStartError(err));
        setErrorMsg(err.message || "Failed to fetch meeting from backend");
      })
      .finally(() => setLoading(false));
  }, [id, token]);

  useEffect(() => {
    if (authLoading) return;
    if (!token) {
      setLoading(false);
      return;
    }
    const timeoutRef = { current: undefined as NodeJS.Timeout | undefined };
    let isMounted = true;
    
    const poll = async () => {
      try {
        const data = await fetchMeeting(id, token);
        if (!isMounted || !data) return;
        
        setMeeting(data);
        setActionItems(data.action_items || []);
        setErrorMsg("");
        setColdStart(false);
        if (data.email_result?.sent) setGmailState("success");
        if (isCalendarScheduled(data.scheduling_result)) setCalendarState("success");

        if (data.status === "active" || data.status === "processing") {
          timeoutRef.current = setTimeout(poll, 3000);
        }
      } catch (err: unknown) {
        if (!isMounted) return;
        const msg = (err as Error).message || "Failed to fetch meeting from backend";
        setColdStart(isColdStartError(err));
        setErrorMsg(msg);
        if (!/\b(401|403|404)\b|not found|unauthorized|forbidden/i.test(msg)) {
          timeoutRef.current = setTimeout(poll, 6000);
        }
      } finally {
        if (isMounted) setLoading(false);
      }
    };
    
    setLoading(true);
    poll();
    
    return () => {
      isMounted = false;
      if (timeoutRef.current) clearTimeout(timeoutRef.current);
    };
  }, [id, token, authLoading]);

  const toggleItemStatus = async (itemId: string) => {
    const item = actionItems.find((a) => a.id === itemId);
    if (!item) return;
    const next =
      item.status === "open" ? "in_progress" :
      item.status === "in_progress" ? "done" : "open";
    setActionItems((prev) => prev.map((a) => (a.id === itemId ? { ...a, status: next } : a)));
    try {
      await updateActionItem(itemId, { status: next });
    } catch {
      setActionItems((prev) => prev.map((a) => (a.id === itemId ? { ...a, status: item.status } : a)));
    }
  };

  const changePriority = async (itemId: string, priority: string) => {
    const item = actionItems.find((a) => a.id === itemId);
    if (!item) return;
    setActionItems((prev) => prev.map((a) => (a.id === itemId ? { ...a, priority } : a)));
    try {
      await updateActionItem(itemId, { priority });
    } catch {
      setActionItems((prev) => prev.map((a) => (a.id === itemId ? { ...a, priority: item.priority } : a)));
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
      
      let bodyStr = `Hi team,\n\nMeeting: ${meeting.title || ""}\n\nSummary:\n${summaryText}\n\n` +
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
    } catch { setGmailState("error"); }
  };

  const handleCalendar = () => {
    if (!meeting) return;
    setCalendarState("loading");
    
    const newWindow = window.open('about:blank', '_blank');
    
    const buildGcalUrl = () => {
      const title = encodeURIComponent(`Follow-up: ${meeting.follow_up?.suggested_topic || meeting.title || "Meeting"}`);
      let detailsText = `Summary:\n${meeting.summary || ""}\n\n` +
        (meeting.action_items?.length ? `Actions:\n${meeting.action_items.map((a, i) => `${i + 1}. ${a.description}`).join("\n")}\n\n` : "") +
        `Dashboard: ${window.location.href}`;
      if (detailsText.length > 500) detailsText = detailsText.substring(0, 500) + "...";
      
      const details = encodeURIComponent(detailsText);
      const start = new Date(Date.now() + 86400000); start.setUTCHours(10, 0, 0, 0);
      const end = new Date(start.getTime() + 3600000);
      const fmt = (d: Date) => d.toISOString().replace(/[-:]/g, "").split(".")[0] + "Z";
      const add = meeting.attendees?.length ? `&add=${encodeURIComponent(meeting.attendees.join(","))}` : "";
      return `https://calendar.google.com/calendar/render?action=TEMPLATE&text=${title}&details=${details}&dates=${fmt(start)}/${fmt(end)}${add}`;
    };
    
    (async () => {
      try {
        const token = await getAuthToken();
        const res = await fetch(`${BACKEND_URL}/calendar/add-url?meeting_id=${id}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (res.ok) {
          try {
            const data = await res.json();
            const url = data.gcal_url || data.html_link;
            if (url) { 
              if (newWindow) newWindow.location.href = url;
              else window.location.href = url;
              setCalendarState("success"); 
              return; 
            }
          } catch {}
        }
      } catch { }
      
      const fallbackUrl = buildGcalUrl();
      if (newWindow) newWindow.location.href = fallbackUrl;
      else window.location.href = fallbackUrl;
      setCalendarState("success");
    })();
  };

  const refineTranscript = async () => {
    if (!meeting) return;
    try {
      const token = await getAuthToken();
      const res = await fetch(`${BACKEND_URL}/meeting/${id}/refine_transcript`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` }
      });
      if (res.ok) {
        const data = await res.json();
        setMeeting(prev => {
          if (!prev) return prev;
          const prevRaw = (prev.transcript_data || []).filter(c => (c as Record<string, unknown>).source !== "refined");
          const incomingRaw = (data.transcript_data || []).filter((c: Record<string, unknown>) => c.source !== "refined");
          const refined = (data.transcript_data || []).filter((c: Record<string, unknown>) => c.source === "refined");
          
          const finalRaw = prevRaw.length > 0 ? prevRaw : incomingRaw;
          const newRefined = refined.length > 0 ? refined : (data.transcript_data || []).map((c: Record<string, unknown>) => ({ ...c, source: "refined" }));
          return { ...prev, transcript_data: [...finalRaw, ...newRefined] };
        });
      } else {
        throw new Error("Failed to refine transcript");
      }
    } catch (e) {
      console.error(e);
      throw e;
    }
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
  };
}
