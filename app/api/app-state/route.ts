import { NextRequest, NextResponse } from "next/server";
import { requestClaims, PRIVATE_HEADERS, stateForSession } from "../../../lib/request-access";
import { appStateSchema, describeZodError } from "../../../lib/app-state-schema";
import { loadServerAppState, saveServerAppState } from "../../../lib/server-state";
import type { AppState } from "../../../lib/app-state";

export async function GET(request: NextRequest) {
  try {
    const claims = requestClaims(request);
    if (!claims) return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401, headers: PRIVATE_HEADERS });
    const result = await loadServerAppState();
    return NextResponse.json({ ...result, state: stateForSession(result.state, claims) }, { headers: PRIVATE_HEADERS });
  } catch (error) {
    return NextResponse.json({ configured: true, error: errorMessage(error) }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const claims = requestClaims(request);
    if (!claims) return NextResponse.json({ configured: true, error: "Unauthorized" }, { status: 401 });
    if (!claims.admin) return NextResponse.json({ configured: true, error: "Admin required" }, { status: 403 });
    const parsed = appStateSchema.safeParse(await request.json());
    if (!parsed.success) {
      return NextResponse.json({ configured: true, ok: false, error: describeZodError(parsed.error) }, { status: 400 });
    }
    const state = parsed.data as AppState;
    const result = await saveServerAppState(state);
    return NextResponse.json({ ...result, ok: result.configured, state: result.configured ? state : undefined }, {
      headers: {
        "cache-control": "no-store, max-age=0"
      }
    });
  } catch (error) {
    return NextResponse.json({ configured: true, error: errorMessage(error) }, { status: 500 });
  }
}

function errorMessage(error: unknown) {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object") {
    const maybeError = error as { message?: unknown; code?: unknown; details?: unknown; hint?: unknown };
    return JSON.stringify({
      code: maybeError.code,
      message: maybeError.message,
      details: maybeError.details,
      hint: maybeError.hint
    });
  }
  return String(error);
}
