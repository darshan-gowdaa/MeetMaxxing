"use client";

import { useState, useEffect } from "react";
import { 
  RiNotification3Line, 
  RiAlarmWarningLine, 
  RiCheckboxCircleLine,
  RiSparklingLine,
  RiSendPlaneLine,
  RiTimeLine
} from "@remixicon/react";

import { useAuth } from "@/lib/auth-context";
import { useSnackbar } from "@/components/providers/SnackbarProvider";
import { Switch } from "@/components/atoms/Switch";
import { M3Select } from "@/components/atoms/M3Select";
import { Md3LoadingIndicator } from "@/components/atoms/Md3Loading";
import { SettingsListSkeleton } from "@/components/organisms/skeletons/SettingsListSkeleton";
import { BACKEND_URL } from "@/lib/api";

const API_URL = BACKEND_URL;

type Notifications = {
  email: boolean;
  reminders: boolean;
  in_app: boolean;
  action_items_due: boolean;
  prep_alerts_lead_time: string;
  daily_digest_time: string;
};

const DEFAULT_NOTIFS: Notifications = {
  email: true,
  reminders: true,
  in_app: true,
  action_items_due: true,
  prep_alerts_lead_time: "10m",
  daily_digest_time: "09:00",
};

const PREP_LEAD_TIME_OPTIONS = [
  { value: "5m", label: "5 minutes before call" },
  { value: "10m", label: "10 minutes before call" },
  { value: "15m", label: "15 minutes before call" },
  { value: "30m", label: "30 minutes before call" },
];

const DIGEST_TIME_OPTIONS = [
  { value: "07:00", label: "07:00 AM (Early Morning)" },
  { value: "08:00", label: "08:00 AM (Morning Prep)" },
  { value: "09:00", label: "09:00 AM (Workday Start)" },
  { value: "10:00", label: "10:00 AM (Late Morning)" },
  { value: "17:00", label: "05:00 PM (End of Day)" },
  { value: "18:00", label: "06:00 PM (Evening Wrap-up)" },
];

function readCachedNotifs(): Notifications {
  if (typeof window === "undefined") return DEFAULT_NOTIFS;
  try {
    const raw = localStorage.getItem("meetmaxxing_notifications");
    if (raw) return { ...DEFAULT_NOTIFS, ...JSON.parse(raw) };
  } catch {}
  return DEFAULT_NOTIFS;
}

export default function NotificationsPage() {
  const { user, session } = useAuth();
  const token = session?.access_token;
  const { showMessage } = useSnackbar();
  
  const [notifs, setNotifs] = useState<Notifications>(DEFAULT_NOTIFS);
  const [loading, setLoading] = useState(false);
  const [testBusy, setTestBusy] = useState(false);
  const [permissionState, setPermissionState] = useState<"default" | "granted" | "denied" | "unsupported">("default");

  useEffect(() => {
    setNotifs(readCachedNotifs());
  }, []);

  // Detect browser notification permission status on mount
  useEffect(() => {
    if (typeof window !== "undefined" && "Notification" in window) {
      setPermissionState(Notification.permission);
    } else {
      setPermissionState("unsupported");
    }
  }, []);

  const requestBrowserPermission = async () => {
    if (typeof window === "undefined" || !("Notification" in window)) return;
    try {
      const res = await Notification.requestPermission();
      setPermissionState(res);
      if (res === "granted") {
        showMessage("Desktop notifications enabled successfully", { variant: "success" });
      } else if (res === "denied") {
        showMessage("Desktop alerts blocked. You can enable them in browser site settings.", { variant: "error" });
      }
    } catch (e) {
      console.warn("Failed to request notification permission:", e);
    }
  };

  useEffect(() => {
    if (!token) return;
    const ctrl = new AbortController();
    const fetchSettings = async () => {
      try {
        const res = await fetch(`${API_URL}/api/settings/`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: ctrl.signal,
        });
        if (!res.ok || ctrl.signal.aborted) return;
        const data = await res.json();
        if (ctrl.signal.aborted) return;
        if (data.notifications) {
          const remote = data.notifications;
          setNotifs((prev) => {
            const merged: Notifications = {
              email: typeof remote.email === "boolean" ? remote.email : prev.email,
              reminders: typeof remote.reminders === "boolean" ? remote.reminders : prev.reminders,
              in_app: typeof remote.in_app === "boolean" ? remote.in_app : prev.in_app,
              action_items_due: typeof remote.action_items_due === "boolean"
                ? remote.action_items_due
                : (typeof remote.action_item_reminders === "boolean" ? remote.action_item_reminders : prev.action_items_due),
              prep_alerts_lead_time: remote.prep_alerts_lead_time
                || (remote.prep_lead_time_minutes ? `${remote.prep_lead_time_minutes}m` : prev.prep_alerts_lead_time),
              daily_digest_time: remote.daily_digest_time || remote.digest_time || prev.daily_digest_time,
            };
            try {
              localStorage.setItem("meetmaxxing_notifications", JSON.stringify(merged));
            } catch {}
            return merged;
          });
        }
      } catch {
        // non-fatal
      } finally {
        if (!ctrl.signal.aborted) setLoading(false);
      }
    };
    void fetchSettings();
    return () => ctrl.abort();
  }, [token]);

  const toggleNotif = async (key: 'email' | 'reminders' | 'in_app' | 'action_items_due') => {
    let previous = false;
    setNotifs((prev) => {
      previous = prev[key];
      const next = { ...prev, [key]: !previous };
      try {
        localStorage.setItem("meetmaxxing_notifications", JSON.stringify(next));
      } catch {}
      return next;
    });

    if (key === "in_app" && !previous && permissionState === "default") {
      requestBrowserPermission();
    }

    if (!token) {
      showMessage("Notification preference updated locally", { variant: "default" });
      return;
    }

    try {
      const res = await fetch(`${API_URL}/api/settings/`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ notifications: { [key]: !previous } }),
      });
      if (!res.ok) throw new Error("Save failed");
      showMessage("Notification preference updated", { variant: "success" });
    } catch {
      setNotifs((prev) => {
        const reverted = { ...prev, [key]: previous };
        try {
          localStorage.setItem("meetmaxxing_notifications", JSON.stringify(reverted));
        } catch {}
        return reverted;
      });
      showMessage("Couldn't save notification setting.", { variant: "error" });
    }
  };

  const updateSelect = async (key: 'prep_alerts_lead_time' | 'daily_digest_time', value: string) => {
    let previous = "";
    setNotifs((prev) => {
      previous = prev[key];
      const next = { ...prev, [key]: value };
      try {
        localStorage.setItem("meetmaxxing_notifications", JSON.stringify(next));
      } catch {}
      return next;
    });

    if (!token) {
      showMessage("Notification timing saved locally", { variant: "default" });
      return;
    }

    try {
      const res = await fetch(`${API_URL}/api/settings/`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ notifications: { [key]: value } }),
      });
      if (!res.ok) throw new Error("Save failed");
      showMessage("Notification timing saved", { variant: "success" });
    } catch {
      setNotifs((prev) => {
        const reverted = { ...prev, [key]: previous };
        try {
          localStorage.setItem("meetmaxxing_notifications", JSON.stringify(reverted));
        } catch {}
        return reverted;
      });
      showMessage("Couldn't update notification timing.", { variant: "error" });
    }
  };

  const handleSendTestNotification = async () => {
    setTestBusy(true);
    try {
      // 1. In-app toast trigger
      showMessage("MeetMaxxing notification test: Upcoming meeting alert & action items active.", { variant: "success" });

      // 2. Desktop notification trigger if granted
      if (typeof window !== "undefined" && "Notification" in window) {
        if (Notification.permission === "granted") {
          try {
            new Notification("MeetMaxxing Alert Test", {
              body: "Notifications are configured and active. Meeting prep briefings and action item digests will arrive on schedule.",
              icon: "/icon.png",
            });
          } catch (e) {
            console.warn("Desktop notification trigger error:", e);
          }
        } else if (Notification.permission === "default") {
          const res = await Notification.requestPermission();
          setPermissionState(res);
          if (res === "granted") {
            new Notification("MeetMaxxing Alert Test", {
              body: "Desktop alerts verified and active",
              icon: "/icon.png",
            });
          }
        }
      }

      // 3. Backend verification dispatch
      if (token) {
        const res = await fetch(`${API_URL}/api/settings/test-notification`, {
          method: "POST",
          headers: { 
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json" 
          }
        });
        if (res.ok) {
          const data = await res.json();
          if (data.email) {
            showMessage(`Test alert verified for account: ${data.email}`, { variant: "success" });
          }
        }
      }
    } catch (err) {
      console.error("Test notification failed:", err);
    } finally {
      setTestBusy(false);
    }
  };

  return (
    <div className="w-full max-w-5xl mx-auto px-4 sm:px-6 py-8 flex flex-col gap-8">
      {/* Page Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="flex flex-col gap-1.5">
          <h1 className="text-[28px] sm:text-3xl font-black text-text tracking-tight">
            Notifications
          </h1>
          <p className="text-sm text-text-muted">
            Manage alert channels, lead-time notifications, and daily summaries.
          </p>
        </div>

        {/* Test Notification Button */}
        <button
          type="button"
          onClick={handleSendTestNotification}
          disabled={testBusy}
          className="rounded-full px-4 py-2.5 bg-primary text-on-primary hover:bg-primary/90 font-semibold text-xs sm:text-[13px] inline-flex items-center justify-center gap-2 shadow-xs transition-all active:scale-[0.97] shrink-0 disabled:opacity-50 cursor-pointer"
        >
          {testBusy ? (
            <Md3LoadingIndicator size="sm" className="text-on-primary" />
          ) : (
            <RiSparklingLine className="w-4 h-4 text-on-primary" />
          )}
          <span>Send Test Alert</span>
        </button>
      </div>
      
      {loading ? (
        <SettingsListSkeleton />
      ) : (
        <div className="flex flex-col gap-8">
          {/* Card 1: Delivery Channels */}
          <section className="bg-surface-container-low rounded-[28px] border border-outline-variant/15 p-6 sm:p-8 flex flex-col gap-6">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div className="flex flex-col gap-1">
                <h2 className="text-lg sm:text-xl font-bold text-text flex items-center gap-2">
                  <RiSendPlaneLine className="w-5 h-5 text-primary" />
                  Delivery Channels
                </h2>
                <p className="text-xs sm:text-sm text-text-muted">
                  Choose where and how MeetMaxxing reaches you with meeting updates.
                </p>
              </div>

              {/* Live Browser Permission Status Badge */}
              <div className="shrink-0">
                {permissionState === "granted" && (
                  <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-success/10 text-success border border-success/20">
                    <RiCheckboxCircleLine className="w-3.5 h-3.5" />
                    <span>Browser Alerts Active</span>
                  </span>
                )}
                {permissionState === "default" && (
                  <button
                    type="button"
                    onClick={requestBrowserPermission}
                    className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-primary/10 hover:bg-primary/20 text-primary border border-primary/20 cursor-pointer active:scale-95 transition-all"
                  >
                    <RiNotification3Line className="w-3.5 h-3.5" />
                    <span>Enable Browser Alerts</span>
                  </button>
                )}
                {permissionState === "denied" && (
                  <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-risk/10 text-risk border border-risk/20" title="Notifications are blocked in your browser site permissions">
                    <RiAlarmWarningLine className="w-3.5 h-3.5" />
                    <span>Alerts Blocked in Browser</span>
                  </span>
                )}
              </div>
            </div>

            <div className="flex flex-col gap-3">
              {/* In-App & Desktop Alerts */}
              <label className="bg-surface-container/70 rounded-[24px] p-5 border border-outline-variant/15 flex items-center justify-between gap-4 hover:bg-surface-container transition-colors cursor-pointer">
                <div className="flex flex-col">
                  <span className="font-bold text-base text-text">
                    In-App & Desktop Alerts
                  </span>
                  <span className="text-xs sm:text-sm text-text-muted">
                    Real-time toasts and desktop notification prompts
                  </span>
                </div>
                <Switch 
                  checked={notifs.in_app}
                  onCheckedChange={() => toggleNotif('in_app')}
                  aria-label="Toggle in-app & desktop alerts"
                />
              </label>

              {/* Email Activity Recaps */}
              <label className="bg-surface-container/70 rounded-[24px] p-5 border border-outline-variant/15 flex items-center justify-between gap-4 hover:bg-surface-container transition-colors cursor-pointer">
                <div className="flex flex-col">
                  <span className="font-bold text-base text-text">
                    Email Activity Recaps
                  </span>
                  <span className="text-xs sm:text-sm text-text-muted">
                    {user?.email 
                      ? `Dispatched to ${user.email} after meetings finish and during daily digests` 
                      : "Daily and post-meeting executive summary dispatches"}
                  </span>
                </div>
                <Switch 
                  checked={notifs.email}
                  onCheckedChange={() => toggleNotif('email')}
                  aria-label="Toggle email activity recaps"
                />
              </label>
            </div>
          </section>

          {/* Card 2: Meeting & Action Reminders */}
          <section className="bg-surface-container-low rounded-[28px] border border-outline-variant/15 p-6 sm:p-8 flex flex-col gap-6">
            <div className="flex flex-col gap-1">
              <h2 className="text-lg sm:text-xl font-bold text-text flex items-center gap-2">
                <RiAlarmWarningLine className="w-5 h-5 text-primary" />
                Meeting &amp; Action Reminders
              </h2>
              <p className="text-xs sm:text-sm text-text-muted">
                Configure automated alerts for upcoming meetings and task target dates.
              </p>
            </div>

            <div className="flex flex-col gap-3">
              {/* Upcoming Meeting Alerts */}
              <div className="bg-surface-container/70 rounded-[24px] p-5 border border-outline-variant/15 flex flex-col gap-4">
                <label className="flex items-center justify-between gap-4 cursor-pointer">
                  <div className="flex flex-col">
                    <span className="font-bold text-base text-text">
                      Upcoming Meeting Alerts
                    </span>
                    <span className="text-xs sm:text-sm text-text-muted">
                      Direct alerts before scheduled meetings begin
                    </span>
                  </div>
                  <Switch 
                    checked={notifs.reminders}
                    onCheckedChange={() => toggleNotif('reminders')}
                    aria-label="Toggle upcoming meeting alerts"
                  />
                </label>

                {/* Meeting Prep Lead Time attached right under */}
                <div className={`pt-3 border-t border-outline-variant/15 flex flex-col gap-2 transition-opacity ${notifs.reminders ? "opacity-100" : "opacity-50"}`}>
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor="prep-lead-time" className="text-xs font-semibold uppercase tracking-wider text-text-muted">
                      Meeting Prep Lead Time
                    </label>
                    <span className="text-xs text-text-muted">Pre-call briefing delivery</span>
                  </div>
                  <M3Select
                    id="prep-lead-time"
                    value={notifs.prep_alerts_lead_time}
                    onChange={(val) => updateSelect('prep_alerts_lead_time', String(val))}
                    options={PREP_LEAD_TIME_OPTIONS}
                    disabled={!notifs.reminders}
                  />
                </div>
              </div>

              {/* Action Items Due Reminders */}
              <label className="bg-surface-container/70 rounded-[24px] p-5 border border-outline-variant/15 flex items-center justify-between gap-4 hover:bg-surface-container transition-colors cursor-pointer">
                <div className="flex flex-col">
                  <span className="font-bold text-base text-text">
                    Action Items Due Reminders
                  </span>
                  <span className="text-xs sm:text-sm text-text-muted">
                    Reminders when extracted commitments approach deadlines
                  </span>
                </div>
                <Switch 
                  checked={notifs.action_items_due}
                  onCheckedChange={() => toggleNotif('action_items_due')}
                  aria-label="Toggle action items due reminders"
                />
              </label>
            </div>
          </section>

          {/* Card 3: Digest & Schedule Timing */}
          <section className="bg-surface-container-low rounded-[28px] border border-outline-variant/15 p-6 sm:p-8 flex flex-col gap-6">
            <div className="flex flex-col gap-1">
              <h2 className="text-lg sm:text-xl font-bold text-text flex items-center gap-2">
                <RiTimeLine className="w-5 h-5 text-primary" />
                Digest &amp; Schedule Timing
              </h2>
              <p className="text-xs sm:text-sm text-text-muted">
                Set your daily schedule for receiving compiled agendas and priority task digests.
              </p>
            </div>

            <div className="bg-surface-container/70 rounded-[24px] p-5 border border-outline-variant/15 flex flex-col gap-3">
              <div className="flex flex-col gap-1">
                <label htmlFor="daily-digest-time" className="text-sm font-bold text-text">
                  Daily Digest Time
                </label>
                <p className="text-xs text-text-muted">
                  Preferred time of day to receive your consolidated agenda and task digest
                </p>
              </div>
              <M3Select
                id="daily-digest-time"
                value={notifs.daily_digest_time}
                onChange={(val) => updateSelect('daily_digest_time', String(val))}
                options={DIGEST_TIME_OPTIONS}
              />
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
