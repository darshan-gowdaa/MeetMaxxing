/**
 * User-friendly error translation and extension sync helpers.
 * Never exposes raw JSON, HTTP status codes, stack traces, or internal dev jargon.
 */

const JARGON_PATTERNS = [
  /^\s*[\[{]/,
  /\b(http\s*\d{3}|status\s*\d{3}|4\d{2}|5\d{2})\b/i,
  /\b(failed to fetch|load failed|networkerror|typeerror|syntaxerror|aborterror|fetcherror)\b/i,
  /\b(supabase|postgrest|qdrant|redis|oauth|jwt|cors|pydantic|fastapi|uvicorn|serverless|traceback|exception|endpoint|byok)\b/i,
];

export function toUserError(
  errOrMessage: unknown,
  fallback = "Something went wrong. Please try again."
): string {
  let raw = "";
  let status: number | undefined;

  if (typeof errOrMessage === "string") {
    raw = errOrMessage.trim();
  } else if (errOrMessage instanceof Error) {
    raw = (errOrMessage.message || "").trim();
    const maybeStatus = (errOrMessage as { status?: unknown }).status;
    if (typeof maybeStatus === "number") status = maybeStatus;
  } else if (errOrMessage && typeof errOrMessage === "object") {
    const obj = errOrMessage as Record<string, unknown>;
    if (typeof obj.status === "number") status = obj.status;
    raw = String(obj.detail || obj.error_message || obj.error || obj.message || "").trim();
  }

  const lower = raw.toLowerCase();

  if (status === 401 || lower.includes("authentication required") || lower.includes("token expired") || lower.includes("invalid token")) {
    return "Your session expired. Please sign in again.";
  }
  if (status === 403 || lower.includes("access denied")) {
    return "You don't have permission to access this item.";
  }
  if (status === 404 || lower.includes("not found")) {
    return "This item couldn't be found. It may have been removed.";
  }
  if (status === 413 || lower.includes("too large")) {
    return "That file is too large to upload (maximum 15 MB).";
  }
  if (status === 429 || lower.includes("too many requests") || lower.includes("rate limit") || lower.includes("quota")) {
    return "Requests are temporarily busy. Please wait a moment and try again.";
  }
  if (status === 502 || status === 503 || status === 504 || lower.includes("waking up") || lower.includes("starting up")) {
    return "The service is waking up. Please try again in a few seconds.";
  }
  if (lower.includes("location is not supported")) {
    return "Google Gemini isn't available from the server's location. Verify from your browser or use another provider.";
  }
  if (
    lower.includes("failed to fetch") ||
    lower.includes("networkerror") ||
    lower.includes("load failed") ||
    lower.includes("network error")
  ) {
    return "Couldn't reach the service. Check your connection and try again.";
  }

  if (!raw) return fallback;
  if (JARGON_PATTERNS.some((re) => re.test(raw))) {
    return fallback;
  }
  return raw;
}

export function formatKeyStatusLabel(status?: string): string {
  switch (status) {
    case "valid":
      return "Connected";
    case "invalid":
      return "Needs attention";
    case "rate_limited":
      return "Rate limited";
    case "unavailable":
      return "Region restricted";
    case "unchecked":
      return "Checking";
    default:
      return "Unknown";
  }
}

export function broadcastExtensionKeySync(payload?: Record<string, unknown>) {
  if (typeof window === "undefined") return;
  try {
    window.postMessage(
      {
        type: "MEETMAXXING_KEYS_UPDATED",
        updatedAt: Date.now(),
        ...(payload ? { payload } : {}),
      },
      window.location.origin
    );
  } catch {
    // non-fatal
  }
}
