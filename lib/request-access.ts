import { NextRequest, NextResponse } from "next/server";
import { verifySessionToken, type SessionClaims } from "./auth-token";
import type { AppState } from "./app-state";

export const SESSION_COOKIE = "crew_hours_session";
export const PRIVATE_HEADERS = { "cache-control": "private, no-store, max-age=0" };
export function requestClaims(request: NextRequest) {
  return verifySessionToken(request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? request.cookies.get(SESSION_COOKIE)?.value);
}
export function adminDenial(request: NextRequest) {
  const claims = requestClaims(request);
  return claims?.admin ? null : NextResponse.json({ ok: false, error: claims ? "Admin required" : "Unauthorized" }, { status: claims ? 403 : 401, headers: PRIVATE_HEADERS });
}
export function stateForSession(state: AppState, claims: SessionClaims): AppState {
  if (claims.admin) return state;
  const employees = state.employees
    .filter(e => e.id === claims.employeeId || (claims.role === "crew_lead" && e.active))
    .map(({ id, name, role, active, preferredLanguage }) => ({ id, name, role, active, preferredLanguage }));
  return {
    version: state.version,
    accounts: state.accounts.filter(a => a.active).map(({ id, canonicalName, active, isFavorite }) => ({ id, canonicalName, active, isFavorite })),
    employees,
    services: state.services.filter(s => s.active).map(({ id, canonicalKey, label, active, isCommon }) => ({ id, canonicalKey, label, active, isCommon })),
    entries: state.entries.filter(entry => entry.submittedByEmployeeId === claims.employeeId || entry.workerLines.some(line => line.employeeId === claims.employeeId))
      .map(entry => entry.submittedByEmployeeId === claims.employeeId || claims.role !== "worker" ? entry : {
        ...entry, gpsLat: undefined, gpsLng: undefined, notes: undefined,
        workerLines: entry.workerLines.filter(line => line.employeeId === claims.employeeId)
      })
  };
}
