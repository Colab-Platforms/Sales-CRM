import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { JWT } from "google-auth-library";
import { sha256Hex } from "../../integrations/integrations.common.js";
import { LplError, parseLplRows, type SheetRow } from "./lpl.rows.js";

export const spreadsheetId = process.env.LPL_SPREADSHEET_ID?.trim() || "1FctqY401826hEmSJEqcjbXEop4s9Q57H029lB10i1VM";
export const webhookPath = "/api/webhooks/google-lpl";

let auth: JWT | undefined;
async function client() {
  if (auth) return auth;
  try {
    const path = process.env.LPL_GOOGLE_CREDENTIALS_FILE || "google-lpl.json";
    const credentials = JSON.parse(await readFile(path, "utf8"));
    if (credentials.type !== "service_account" || !credentials.client_email || !credentials.private_key) throw new Error();
    auth = new JWT({
      email: credentials.client_email,
      key: credentials.private_key,
      scopes: [
        "https://www.googleapis.com/auth/spreadsheets.readonly",
        "https://www.googleapis.com/auth/drive.metadata.readonly",
      ],
    });
    return auth;
  } catch {
    throw new LplError("Check the Google service account file on the CRM server.");
  }
}

type Grid = { sheets?: { properties?: { title: string }; data?: { rowData?: SheetRow[] }[] }[] };

export async function readLpl() {
  const google = await client();
  let grid: Grid;
  try {
    const response = await google.request<Grid>({
      url: "https://sheets.googleapis.com/v4/spreadsheets/" + encodeURIComponent(spreadsheetId),
      params: {
        ranges: "'LPL'!A:Z",
        fields: "sheets(properties(title),data(rowData(values(formattedValue,effectiveValue,hyperlink))))",
      },
      timeout: 30_000,
    });
    grid = response.data;
  } catch {
    throw new LplError("Could not read LPL. Check Google Sheets access, tab name and API settings.");
  }
  const sheet = grid.sheets?.find(s => s.properties?.title === "LPL");
  return parseLplRows(sheet?.data?.[0]?.rowData ?? [], spreadsheetId);
}

export type Watch = {
  id: string;
  tokenHash: string;
  resourceId: string;
  address: string;
  expires: number;
};

export async function watchFile(address: string): Promise<Watch> {
  const google = await client();
  const id = randomUUID();
  const token = randomBytes(32).toString("hex");
  const { data } = await google.request<{ resourceId: string; expiration: string }>({
    method: "POST",
    url: "https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(spreadsheetId) + "/watch",
    params: { supportsAllDrives: true },
    data: { id, type: "web_hook", address, token, expiration: String(Date.now() + 86_400_000) },
    timeout: 15_000,
  });
  if (!data.resourceId || !(Number(data.expiration) > Date.now())) throw new LplError("Google did not confirm the watch.");
  return { id, tokenHash: sha256Hex(token), resourceId: data.resourceId, address, expires: Number(data.expiration) };
}

export function validNotification(watch: Watch | undefined, id: string, resource: string, token: string) {
  if (!watch || watch.expires <= Date.now() || watch.id !== id || watch.resourceId !== resource || !token) return false;
  const expected = Buffer.from(watch.tokenHash, "hex");
  return expected.length === 32 && timingSafeEqual(expected, Buffer.from(sha256Hex(token), "hex"));
}
