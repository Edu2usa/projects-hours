import { accounts, demoEntries, employees, services } from "./demo-data";
import { getSupabaseAdmin } from "./supabase-server";
import type { AppState } from "./app-state";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { JobEntry } from "./types";
import { entryDeliveryId, entryEmailEnabled, formatEntryEmail } from "./entry-email-message";

const stateKey = "app_state";
const currentStateVersion = 2;
const missingColumnError = "Supabase settings table is missing a jsonb state column.";

export const seedState: AppState = {
  version: currentStateVersion,
  accounts,
  employees,
  services,
  entries: demoEntries
};

export type LoadResult = {
  configured: boolean;
  state: AppState;
  revision: string | null;
  error?: string;
};

export type SaveResult = {
  configured: boolean;
  conflict?: boolean;
  duplicate?: boolean;
  revision?: string;
  error?: string;
};

export async function saveServerEntry(state: AppState, entry: JobEntry, expectedRevision: string | null): Promise<SaveResult> {
  const supabase = getSupabaseAdmin();
  if (!supabase) return { configured: false };
  const enabled = entryEmailEnabled();
  const { data, error } = await supabase.rpc("save_hours_entry_with_email", {
    p_entry: entry,
    p_expected_revision: expectedRevision,
    p_email_enabled: enabled,
    p_delivery_id: enabled ? entryDeliveryId(entry.id) : null,
    p_message_text: enabled ? formatEntryEmail(state, entry) : null
  });
  // No nontransactional fallback: a deployment with a missing migration must not
  // acknowledge a save that silently skipped its required durable email copy.
  if (error) throw new Error("Hours could not be saved. Please try again.");
  return data as SaveResult;
}

export async function loadServerAppState(): Promise<LoadResult> {
  const supabase = getSupabaseAdmin();
  if (!supabase) return { configured: false, state: seedState, revision: null };

  const valueJsonResult = await supabase
    .from("settings")
    .select("value_json, updated_at")
    .eq("key", stateKey)
    .maybeSingle();

  if (!isIncompleteSettingsSchemaError(valueJsonResult.error)) {
    if (valueJsonResult.error) throw valueJsonResult.error;
    return {
      configured: true,
      state: normalizeState(valueJsonResult.data?.value_json),
      revision: valueJsonResult.data?.updated_at ?? null
    };
  }

  const valueResult = await supabase
    .from("settings")
    .select("value, updated_at")
    .eq("key", stateKey)
    .maybeSingle();

  if (isIncompleteSettingsSchemaError(valueResult.error)) {
    return { configured: false, state: seedState, revision: null, error: missingColumnError };
  }
  if (valueResult.error) throw valueResult.error;
  return {
    configured: true,
    state: normalizeState(valueResult.data?.value),
    revision: valueResult.data?.updated_at ?? null
  };
}

// When expectedRevision is passed, the write only succeeds if the stored row still has
// that updated_at value; otherwise it reports a conflict so the caller can reload and retry.
// This prevents concurrent submissions from silently overwriting each other's entries.
export async function saveServerAppState(state: AppState, expectedRevision?: string | null): Promise<SaveResult> {
  const supabase = getSupabaseAdmin();
  if (!supabase) return { configured: false };
  const nextState = { ...state, version: currentStateVersion };
  const nextRevision = new Date().toISOString();

  const valueJsonResult = await writeState(supabase, "value_json", nextState, nextRevision, expectedRevision);
  if (valueJsonResult) return valueJsonResult;

  const valueResult = await writeState(supabase, "value", nextState, nextRevision, expectedRevision);
  if (valueResult) return valueResult;

  return { configured: false, error: missingColumnError };
}

async function writeState(
  supabase: SupabaseClient,
  column: "value_json" | "value",
  state: AppState,
  nextRevision: string,
  expectedRevision?: string | null
): Promise<SaveResult | null> {
  if (expectedRevision) {
    // Count the affected rows instead of asking for the row back: return=representation needs
    // SELECT on every column, which the least-privilege Prometheus role does not have.
    const result = await supabase
      .from("settings")
      .update({ [column]: state, updated_at: nextRevision }, { count: "exact" })
      .eq("key", stateKey)
      .eq("updated_at", expectedRevision);
    if (isIncompleteSettingsSchemaError(result.error)) return null;
    if (result.error) throw result.error;
    if (!result.count) return { configured: true, conflict: true };
    return { configured: true, revision: nextRevision };
  }

  // Update the existing row first. A PostgREST upsert would also SET "key" on conflict, which
  // needs UPDATE on that column, and return=representation needs SELECT on every column. The
  // least-privilege Prometheus role (crew_hours_app) has neither, so admin saves failed with 42501.
  const updated = await supabase
    .from("settings")
    .update({ [column]: state, updated_at: nextRevision }, { count: "exact" })
    .eq("key", stateKey);
  if (isIncompleteSettingsSchemaError(updated.error)) return null;
  if (updated.error) throw updated.error;
  if (updated.count) return { configured: true, revision: nextRevision };

  // No row yet (fresh database): create it.
  const inserted = await supabase
    .from("settings")
    .insert({ key: stateKey, [column]: state, updated_at: nextRevision });
  if (isIncompleteSettingsSchemaError(inserted.error)) return null;
  if (inserted.error) throw inserted.error;
  return { configured: true, revision: nextRevision };
}

function isIncompleteSettingsSchemaError(error: unknown) {
  if (!error || typeof error !== "object" || !("code" in error)) return false;
  return error.code === "42703" || error.code === "PGRST204";
}

// Never discard stored data because of a version mismatch: real entries live in this
// record, so an unknown version is stamped with the current one instead of being
// replaced with seed data. Only a missing or structurally unusable value falls back.
function normalizeState(raw: unknown): AppState {
  if (!isUsableState(raw)) return seedState;
  return { ...raw, version: currentStateVersion };
}

function isUsableState(value: unknown): value is AppState {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<AppState>;
  return (
    Array.isArray(candidate.accounts) &&
    Array.isArray(candidate.employees) &&
    Array.isArray(candidate.services) &&
    Array.isArray(candidate.entries)
  );
}
