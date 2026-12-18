export type PreferenceScope = "product" | "agent" | "session" | "user";
export type PreferenceOwner = { org: string; subject: string };
export type PreferenceKey = PreferenceOwner & { scope: PreferenceScope };
export type PreferenceRow = {
  revision: number;
  value: Record<string, unknown>;
};
export class PreferenceConflict extends Error {}
export interface PreferenceStore {
  read(key: PreferenceKey, revision?: number): PreferenceRow;
  commit(
    key: PreferenceKey,
    expected: number,
    change: { value: PreferenceRow["value"] } | { rollback: number },
  ): PreferenceRow;
  close(): void;
}
export function openPreferenceStore(options: {
  path: string;
  validate: (value: PreferenceRow["value"], identity: PreferenceKey) => boolean;
}): PreferenceStore;
export function createPreferenceHandler(options: {
  store: PreferenceStore;
  authorize: (
    request: Request,
    scope: PreferenceScope,
    action: "read" | "write",
  ) => PreferenceOwner | null | Promise<PreferenceOwner | null>;
}): (request: Request) => Promise<Response>;
