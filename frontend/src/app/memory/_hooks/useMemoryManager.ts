import { useState, useEffect, useRef } from 'react';
import { queryMemory, fetchMeetings } from '@/lib/api';
import { toUserError } from '@/lib/errors';
import { useAuth } from '@/lib/auth-context';
import type { Meeting, MemoryResult } from '@/types';

export const EXAMPLE_QUERIES = [
  "What did the client say about pricing in the last 3 meetings?",
  "What's pending with Rahul?",
  "What was decided about the onboarding rollout?",
  "When is the mobile launch scheduled?",
];

export const CONFIDENCE_STYLES: Record<string, { bar: string; chip: string; label: string }> = {
  high: { bar: "bg-success", chip: "bg-success/15 text-success border-success/30", label: "High confidence" },
  medium: { bar: "bg-warning", chip: "bg-warning/15 text-warning border-warning/30", label: "Medium confidence" },
  low: { bar: "bg-risk", chip: "bg-risk/15 text-risk border-risk/30", label: "Low confidence" },
};

export function useMemoryManager() {
  const { session, loading: authLoading } = useAuth();
  const [query, setQuery] = useState("");
  const [result, setResult] = useState<MemoryResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [sourcesOpen, setSourcesOpen] = useState(true);
  const [suggestions, setSuggestions] = useState<string[]>(EXAMPLE_QUERIES);
  const [loadingSuggestions, setLoadingSuggestions] = useState(true);

  const queryAbortRef = useRef<AbortController | null>(null);
  const querySeqRef = useRef(0);

  useEffect(() => {
    if (authLoading) return;
    const ctrl = new AbortController();
    fetchMeetings(session?.access_token, ctrl.signal)
      .then((data) => {
        if (ctrl.signal.aborted) return;
        const list: Meeting[] = Array.isArray(data)
          ? data
          : data && "meetings" in data && Array.isArray(data.meetings)
          ? data.meetings
          : [];
        if (list.length > 0) {
          const recentTitles = list.slice(0, 4).map((m) => m.title || "Untitled Meeting");
          setSuggestions([
            `What were the main decisions in ${recentTitles[0]}?`,
            recentTitles.length > 1
              ? `What are the action items from ${recentTitles[1]}?`
              : "What's pending for me to do?",
            "Summarize the key points discussed about pricing.",
            "What was discussed in the last few meetings?",
          ]);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!ctrl.signal.aborted) setLoadingSuggestions(false);
      });
    return () => ctrl.abort();
  }, [authLoading, session?.access_token, session?.user?.id]);

  useEffect(() => () => queryAbortRef.current?.abort(), []);

  const handleQuery = async (q: string = query) => {
    if (!q.trim()) return;
    queryAbortRef.current?.abort();
    const ctrl = new AbortController();
    queryAbortRef.current = ctrl;
    const seq = ++querySeqRef.current;

    setQuery(q);
    setLoading(true);
    setResult(null);

    try {
      const data = await queryMemory(q, undefined, undefined, ctrl.signal);
      if (ctrl.signal.aborted || seq !== querySeqRef.current) return;
      setResult(data);
    } catch (err: unknown) {
      if (ctrl.signal.aborted || seq !== querySeqRef.current) return;
      const friendly = toUserError(err, "Couldn't find matching notes right now.");
      setResult({
        answer: "I couldn't search your meetings right now. Please try again in a moment.",
        confidence: "low",
        total_retrieved: 0,
        sources: [],
        error: friendly,
        powered_by: "MeetMaxxing AI",
      });
    } finally {
      if (seq === querySeqRef.current && !ctrl.signal.aborted) {
        setLoading(false);
      }
    }
  };

  const conf = result ? (CONFIDENCE_STYLES[result.confidence] ?? CONFIDENCE_STYLES.low) : null;

  return {
    query,
    setQuery,
    result,
    setResult,
    loading,
    sourcesOpen,
    setSourcesOpen,
    suggestions,
    loadingSuggestions,
    handleQuery,
    conf,
  };
}
