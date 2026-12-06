export type InventoryYearSource = {
  spreadsheet_id?: string; sheet_id?: number; sheet_title?: string; gid_selected?: boolean;
};

export function validInventoryYear(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1900 && value <= 2199;
}

// Bind a preference to an explicitly selected tab and the current title. A copy,
// another tab, or a tab repurposed for a different date must ask again.
export async function inventoryYearKey(raw: string, source: InventoryYearSource) {
  try {
    const url = new URL(raw);
    const book = url.pathname.match(/^\/spreadsheets\/d\/([A-Za-z0-9_-]+)\/edit\/?$/)?.[1];
    const gids = url.searchParams.getAll("gid");
    if (url.origin !== "https://docs.google.com" || url.hash || url.username || url.password ||
        !book || book !== source.spreadsheet_id || gids.length !== 1 || !/^\d{1,16}$/.test(gids[0]) ||
        !Number.isSafeInteger(source.sheet_id) || Number(gids[0]) !== source.sheet_id ||
        source.gid_selected !== true || !source.sheet_title) return null;
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(
      JSON.stringify([book, source.sheet_id, source.sheet_title])));
    return "malenia:inventory-year:v1:" + Array.from(new Uint8Array(bytes), x => x.toString(16).padStart(2, "0")).join("");
  } catch { return null; }
}

export function readInventoryYear(key: string | null, store: Pick<Storage, "getItem">): number | undefined {
  try {
    const raw = key ? store.getItem(key) : null;
    return raw && /^\d{4}$/.test(raw) && validInventoryYear(Number(raw)) ? Number(raw) : undefined;
  } catch { return undefined; }
}
