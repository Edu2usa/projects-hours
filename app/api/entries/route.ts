import { NextRequest, NextResponse } from "next/server";
import { stateForSession } from "../../../lib/request-access";
import { verifySessionToken } from "../../../lib/auth-token";
import { jobEntrySchema, describeZodError } from "../../../lib/app-state-schema";
import { loadServerAppState, saveServerEntry } from "../../../lib/server-state";
import { notifyNewEntry } from "../../../lib/telegram";
import type { JobEntry } from "../../../lib/types";

const maxSaveAttempts = 4;

export async function POST(request: NextRequest) {
  try {
    const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
    const claims = verifySessionToken(token);
    if (!claims) return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });

    const parsed = jobEntrySchema.safeParse(await request.json());
    if (!parsed.success) {
      return NextResponse.json({ ok: false, error: describeZodError(parsed.error) }, { status: 400 });
    }
    const entry = parsed.data as JobEntry;
    const validation = validateEntry(entry, claims);
    if (validation) return NextResponse.json({ ok: false, error: validation }, { status: 400 });

    // Optimistic-locking retry loop: if another submission saved between our load and
    // save, the conditional write reports a conflict and we reload and reapply, so
    // concurrent entries are never silently dropped.
    for (let attempt = 0; attempt < maxSaveAttempts; attempt++) {
      const { state, revision } = await loadServerAppState();
      if (state.entries.some((existing) => existing.id === entry.id) || isExactDuplicate(state.entries, entry)) {
        return NextResponse.json({ ok: false, error: "Duplicate entry" }, { status: 409 });
      }

      const nextState = { ...state, entries: [entry, ...state.entries] };
      const result = await saveServerEntry(state, entry, revision);
      if (result.conflict) continue;
      if (result.duplicate) return NextResponse.json({ ok: false, error: "Duplicate entry" }, { status: 409 });

      if (result.configured) {
        try {
          await notifyNewEntry(nextState, entry);
        } catch (error) {
          console.error("Telegram entry alert failed");
        }
      }
      return NextResponse.json({ ...result, ok: result.configured, state: stateForSession(nextState, claims) });
    }

    return NextResponse.json({ ok: false, error: "Server was busy saving entries. Try again." }, { status: 503 });
  } catch {
    return NextResponse.json({ ok: false, error: "The server could not confirm the save. Check Recent before retrying." }, { status: 503, headers: { "cache-control": "no-store" } });
  }
}

function validateEntry(entry: JobEntry, claims: NonNullable<ReturnType<typeof verifySessionToken>>) {
  if (!entry || typeof entry !== "object") return "Missing entry.";
  if (entry.submittedByEmployeeId !== claims.employeeId) return "Submitted-by employee does not match session.";
  if (!entry.workDate || !entry.defaultStartTime || !entry.defaultFinishTime) return "Missing date or time.";
  if (!Array.isArray(entry.workerLines) || entry.workerLines.length === 0) return "Missing worker hours.";
  if (claims.role === "worker" && entry.workerLines.some((line) => line.employeeId !== claims.employeeId)) {
    return "Workers can only submit their own hours.";
  }
  if (entry.workerLines.some((line) => !Number.isFinite(line.approvedHours) || line.approvedHours <= 0)) {
    return "Invalid approved hours.";
  }
  return null;
}

function isExactDuplicate(entries: JobEntry[], entry: JobEntry) {
  return entries.some((existing) => {
    if (existing.workerLines.length !== entry.workerLines.length) return false;
    const sameEntry =
      existing.accountId === entry.accountId &&
      (existing.rawAccountText ?? "") === (entry.rawAccountText ?? "") &&
      existing.workDate === entry.workDate &&
      existing.defaultStartTime === entry.defaultStartTime &&
      existing.defaultFinishTime === entry.defaultFinishTime;
    if (!sameEntry) return false;
    return entry.workerLines.every((line) =>
      existing.workerLines.some((existingLine) =>
        existingLine.employeeId === line.employeeId &&
        existingLine.startTime === line.startTime &&
        existingLine.finishTime === line.finishTime &&
        existingLine.approvedHours === line.approvedHours
      )
    );
  });
}
