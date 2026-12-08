const FRIENDLY_LOCATION =
  "That AI provider isn't available from the server region. Test again or choose another provider.";
const FRIENDLY_QUOTA =
  "AI usage limit reached. Configure a key in Settings or try again shortly.";
const FRIENDLY_AUTH = "Your session expired. Sign in again to continue.";
const FRIENDLY_NETWORK =
  "Unable to connect right now. Check your internet connection and try again.";
const FRIENDLY_WAKE = "MeetMaxxing server is waking up. Please try again in a moment.";

const RAW_PATTERNS = [
  /^\s*[{[]/,
  /"error"\s*:/i,
  /FAILED_PRECONDITION/i,
  /Traceback|Exception|TypeError|SyntaxError/i,
  /\bHTTP\s+\d{3}\b/i,
  /\bGitHub API\b/i,
  /\bSupabase\b|\bQdrant\b|\bRedis\b|\bJWT\b/i,
];

export function toFriendlyError(
  raw: unknown,
  fallback = "Something went wrong. Please try again."
): string {
  const msg = String(raw ?? "").trim();
  if (!msg) return fallback;

  if (/location|region|country|not supported for the api/i.test(msg)) {
    return FRIENDLY_LOCATION;
  }
  if (/rate[\s_-]*limit|limit exceeded|quota|resource_exhausted|\b429\b/i.test(msg)) {
    return FRIENDLY_QUOTA;
  }
  if (/session expired|unauthorized|invalid.*token|\b401\b/i.test(msg)) {
    return FRIENDLY_AUTH;
  }
  if (/failed to fetch|networkerror|load failed|err_network|network error/i.test(msg)) {
    return FRIENDLY_NETWORK;
  }
  if (/waking up|cold start|\b502\b|\b503\b|\b504\b/i.test(msg)) {
    return FRIENDLY_WAKE;
  }

  if (msg.length > 220 || RAW_PATTERNS.some((re) => re.test(msg))) {
    return fallback;
  }

  return msg
    .replace(/\bBYOK\b/gi, "Custom Key")
    .replace(/\bAPI key(s)?\b/gi, "AI key$1")
    .replace(/\bAPI\b/g, "service");
}

export function normalizeEngineDisplay(poweredBy?: string): {
  isCustomKey: boolean;
  label: string;
} {
  const raw = String(poweredBy || "").trim();
  const isCustomKey = /^(byok|custom key)\s*:/i.test(raw) || raw.toLowerCase().startsWith("byok");
  if (!raw) {
    return { isCustomKey: false, label: "Default AI" };
  }
  if (isCustomKey) {
    const clean = raw.replace(/^(byok|custom key)\s*:\s*/i, "").trim();
    return { isCustomKey: true, label: clean || "Custom Key" };
  }
  const clean = raw
    .replace(/^meetmaxxing ai\s*\(?/i, "")
    .replace(/\)$/, "")
    .trim();
  return { isCustomKey: false, label: clean || "Default AI" };
}
