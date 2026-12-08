"use client";

import { useState, useEffect, useRef } from "react";
import { scheduleFollowUp } from "@/lib/api";
import { toUserError } from "@/lib/errors";
import { Md3LoadingIndicator } from "@/components/atoms/Md3Loading";
import { useSnackbar } from "@/components/providers/SnackbarProvider";
import type { Meeting } from "@/types";

interface MeetingFollowUpFormProps {
  meeting: Meeting;
  onScheduled: () => void;
}

export default function MeetingFollowUpForm({ meeting, onScheduled }: MeetingFollowUpFormProps) {
  const result = meeting.scheduling_result;
  const needsUserInput = result?.needs_user_input === true;
  const isScheduled = result?.scheduled === true || result?.status === "scheduled" || result?.status === "success" || result?.status === "gcal_url_generated";

  const [dateTime, setDateTime] = useState("");
  const [touched, setTouched] = useState(false);
  const initMeetingIdRef = useRef<string>("");
  const [loading, setLoading] = useState(false);
  const { showMessage } = useSnackbar();

  useEffect(() => {
    if (initMeetingIdRef.current !== meeting.id) {
      initMeetingIdRef.current = meeting.id;
      setTouched(false);
    }
    if (touched) return;
    if (result?.suggested_payload?.start?.dateTime) {
      try {
        const dateObj = new Date(result.suggested_payload.start.dateTime);
        const yyyy = dateObj.getFullYear();
        const mm = String(dateObj.getMonth() + 1).padStart(2, "0");
        const dd = String(dateObj.getDate()).padStart(2, "0");
        const hh = String(dateObj.getHours()).padStart(2, "0");
        const min = String(dateObj.getMinutes()).padStart(2, "0");
        setDateTime(`${yyyy}-${mm}-${dd}T${hh}:${min}`);
      } catch {
        // ignore invalid suggested datetime
      }
    }
  }, [meeting.id, result?.suggested_payload?.start?.dateTime, touched]);

  if (!needsUserInput || isScheduled) return null;

  const handleSchedule = async () => {
    if (!dateTime) {
      showMessage("Please select a date and time.", { variant: "error" });
      return;
    }
    const parsedDate = new Date(dateTime);
    if (isNaN(parsedDate.getTime())) {
      showMessage("Invalid date and time. Please pick a valid time.", { variant: "error" });
      return;
    }
    setLoading(true);

    try {
      // The backend expects `start_datetime_iso` and a list of plain email
      // strings for `attendees` (ScheduleFollowupRequest). The scheduler's
      // suggested_payload uses `{email}` objects and `start`/`end`, so normalize.
      const rawAttendees = result?.suggested_payload?.attendees;
      const attendees = Array.isArray(rawAttendees)
        ? rawAttendees
            .map((a: unknown) =>
              typeof a === "string" ? a : (a as { email?: string } | null)?.email || ""
            )
            .filter(Boolean)
        : meeting.attendees || [];

      const payload = {
        // datetime-local is a wall-clock value in the user's local timezone;
        // toISOString() normalizes it to an unambiguous UTC ISO string.
        start_datetime_iso: parsedDate.toISOString(),
        duration_minutes: result?.suggested_payload?.duration_minutes || 30,
        title: result?.suggested_payload?.title || `Follow-up: ${meeting.title || 'Meeting'}`,
        description: result?.suggested_payload?.description || "",
        attendees,
      };

      await scheduleFollowUp(meeting.id, payload);
      onScheduled();
      showMessage("Follow-up scheduled", { variant: "success" });
    } catch (err: unknown) {
      showMessage(toUserError(err, "Couldn't schedule the follow-up right now."), { variant: "error" });
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="bg-surface-container-low rounded-[28px] border border-outline-variant/15 p-6 sm:p-8 shadow-none flex flex-col gap-4">
      <div className="flex flex-col gap-1">
        <h3 className="text-lg font-bold text-text tracking-tight">Follow-up Needed</h3>
        <p className="text-sm text-text-muted">
          Please confirm the date and time to schedule the follow-up meeting.
        </p>
      </div>

      <div className="flex flex-col sm:flex-row gap-4 items-start sm:items-end">
        <div className="flex flex-col gap-1.5 flex-1 w-full">
          <label htmlFor="followup-datetime" className="text-xs font-semibold text-text-muted ml-1">
            Date & Time
          </label>
          <input
            id="followup-datetime"
            type="datetime-local"
            value={dateTime}
            onChange={(e) => {
              setTouched(true);
              setDateTime(e.target.value);
            }}
            className="w-full bg-surface-container-high/60 border border-outline-variant/40 rounded-[20px] px-4 py-3 text-sm text-text focus:outline-none focus:border-primary transition-colors"
          />
        </div>

        <button
          onClick={handleSchedule}
          disabled={loading}
          className="w-full sm:w-auto rounded-full px-6 py-3 bg-primary text-on-primary font-semibold text-sm active:scale-[0.98] transition-all flex items-center justify-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap"
        >
          {loading && <Md3LoadingIndicator size="sm" className="text-on-primary" />}
          <span>{loading ? "Scheduling…" : "Schedule Event"}</span>
        </button>
      </div>
    </div>
  );
}
