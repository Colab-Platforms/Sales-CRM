// Flags the conversations of distributors who tapped "Yes, I'm Interested" before the automatic flagging existed, so they move from the Inbox to Lead Distributors.
//
//   npm run distributor:classify                        list (READ-ONLY): the conversations that would be flagged (lead numbers only)
//   npm run distributor:classify -- apply --host <h>    flag them. <h> must equal the database host (printed by the list command).
//
// The only write is setting whatsapp_conversations.distributor_since where it is empty. Safe to repeat. Sends nothing, changes no message, lead or template.
import "dotenv/config";
import { classifyTappedConversations, findTappedUnclassified } from "../modules/whatsapp/whatsapp.distributor-classify.js";

const [command = "list", ...rest] = process.argv.slice(2);
const flag = (name: string) => { const i = rest.indexOf(`--${name}`); return i > -1 ? rest[i + 1] : undefined; };
const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set.");
const host = new URL(url).hostname; // only the host is ever printed, never the credentials
console.log(`Database host: ${host}`);

const { prisma } = await import("../lib/prisma.js");
try {
  const found = await findTappedUnclassified(prisma);
  console.log(`${found.length} conversation(s) with a distributor tap that are not yet classified:`);
  for (const c of found) console.log(`  ${c.leadNumber}  first tap ${c.tappedAt.toISOString()}`);
  if (command === "apply") {
    if (flag("host") !== host) { console.error("Refusing to write: --host must equal the host of the database you intend to change (shown above)."); process.exit(1); }
    console.log(`Flagged ${await classifyTappedConversations(prisma)} conversation(s).`);
  } else if (command !== "list") {
    console.log("Commands: list (default, read-only) | apply --host <database host>");
  }
} finally {
  await prisma.$disconnect();
}
