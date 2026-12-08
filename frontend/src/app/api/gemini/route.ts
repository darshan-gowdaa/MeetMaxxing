import { NextRequest, NextResponse } from "next/server";

export const runtime = "nodejs";
export const maxDuration = 25;

const ALLOWED_GEMINI_PATH_RE =
  /^models(?:\?(?:(?:pageSize=\d{1,4}|pageToken=[a-zA-Z0-9._~%-]+)&?){1,2}|\/[a-zA-Z0-9._-]+(?::generateContent|:streamGenerateContent|:embedContent|:batchEmbedContents))?$/;

export async function POST(req: NextRequest) {
  try {
    const rawHeader = req.headers.get("x-goog-api-key") || "";
    const apiKey = rawHeader.trim().replace(/^['"]+|['"]+$/g, "");
    if (!apiKey || apiKey.length < 8 || apiKey.length > 512 || /[\s\x00-\x1f\x7f]/.test(apiKey)) {
      return NextResponse.json(
        { error: { code: 400, message: "Invalid Google API key.", status: "INVALID_ARGUMENT" } },
        { status: 400 }
      );
    }

    const payload = await req.json().catch(() => null);
    if (!payload || typeof payload !== "object") {
      return NextResponse.json(
        { error: { code: 400, message: "Invalid request payload.", status: "INVALID_ARGUMENT" } },
        { status: 400 }
      );
    }

    const cleanPath = String(payload.path || "")
      .trim()
      .replace(/^\/+/, "")
      .replace(/^v1beta\//, "");

    if (!ALLOWED_GEMINI_PATH_RE.test(cleanPath)) {
      return NextResponse.json(
        { error: { code: 400, message: "Unsupported Gemini path.", status: "INVALID_ARGUMENT" } },
        { status: 400 }
      );
    }

    const method = String(payload.method || "POST").toUpperCase() === "GET" ? "GET" : "POST";
    const upstreamUrl = `https://generativelanguage.googleapis.com/v1beta/${cleanPath}`;

    const upstreamRes = await fetch(upstreamUrl, {
      method,
      headers: {
        "x-goog-api-key": apiKey,
        ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
      },
      body: method === "POST" ? JSON.stringify(payload.body ?? {}) : undefined,
      signal: AbortSignal.timeout(20000),
    });

    const text = await upstreamRes.text();
    return new NextResponse(text, {
      status: upstreamRes.status,
      headers: {
        "Content-Type": upstreamRes.headers.get("content-type") || "application/json",
        "Cache-Control": "no-store",
      },
    });
  } catch {
    return NextResponse.json(
      { error: { code: 502, message: "Gemini relay unavailable.", status: "UNAVAILABLE" } },
      { status: 502 }
    );
  }
}
