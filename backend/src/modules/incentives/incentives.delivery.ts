import { OrderStatus } from "../../../generated/prisma/enums.js";
import { ShopifyClient } from "../shopify/shopify.client.js";
import { loadShopifyConfig } from "../shopify/shopify.config.js";
import { listOrdersForDisplay } from "../shopify/shopify.orders.js";
import { confirmationTagFor } from "../orders/orders.confirmation.js";
import { tagSearchClause } from "../orders/orders.tags.js";
import type { OrderRow } from "./incentives.calc.js";
import { toLiveOrder } from "../orders/orders.dashboard.live.source.js";

// ORDER TOTAL AND DELIVERY FROM THE ORDER TAG. A salesperson's orders are the Shopify orders that carry their "CRM Confirmed by <name>" tag, and their delivery result is worked out from the Shopify orders that carry their
// "CRM Confirmed by <name>" tag (the tag the Orders page shows), using each order's live delivery state from Shopify. READ-ONLY: only
// GraphQL queries are sent and nothing is stored. The state mapping is the one the Orders list uses (toLiveOrder), so a figure here
// can never disagree with the Delivery status column. Cancelled and refunded orders are not sales, so they are left out entirely.

export interface TagDelivery {
  /** Tagged orders that count: delivered + returned + in transit + not dispatched. */
  total: number;
  delivered: number;
  returned: number;
  inTransit: number;
  notDispatched: number;
  /** Of those tagged orders, how many were paid online (prepaid). */
  prepaid: number;
  /** Tagged orders per IST calendar day (YYYY-MM-DD) they were placed on. */
  byDay: Record<string, number>;
  /** Every counted order, newest first, for the "show me the data" view. */
  rows: OrderRow[];
}

interface TaggedOrder {
  number: string;
  customer: string | null;
  cents: number;
  status: OrderStatus;
  mode: "COD" | "PREPAID" | null;
  day: string;
}

const TZ = "Asia/Kolkata";
const PAGE = 100;
const MAX_PAGES = 60; // 6,000 tagged orders for one person in one month is far beyond real volume; a hard stop, never an endless loop
const CACHE_MS = 60_000;
const CONCURRENCY = 3;

const cache = new Map<string, { at: number; value: Promise<TagDelivery> }>();

/** Pure: counts one person's tagged orders by delivery state, payment mode and day. */
export function tallyDelivery(orders: readonly TaggedOrder[]): TagDelivery {
  const t: TagDelivery = { total: 0, delivered: 0, returned: 0, inTransit: 0, notDispatched: 0, prepaid: 0, byDay: {}, rows: [] };
  for (const { status: s, mode, day, number, customer, cents } of orders) {
    if (s === OrderStatus.CANCELLED || s === OrderStatus.REFUNDED) continue;
    t.total++;
    if (mode === "PREPAID") t.prepaid++;
    t.byDay[day] = (t.byDay[day] ?? 0) + 1;
    t.rows.push({ number, date: day, customer, total: cents / 100, mode, status: s });
    if (s === OrderStatus.DELIVERED) t.delivered++;
    else if (s === OrderStatus.RETURNED) t.returned++;
    else if (s === OrderStatus.SHIPPED || s === OrderStatus.OUT_FOR_DELIVERY) t.inTransit++;
    else t.notDispatched++;
  }
  t.rows.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  return t;
}

async function loadOne(client: ShopifyClient, name: string, start: Date, end: Date): Promise<TagDelivery> {
  const tag = tagSearchClause([confirmationTagFor(name)]);
  const search = `created_at:>='${start.toISOString()}' created_at:<'${end.toISOString()}' ${tag}`;
  const seen = new Map<string, TaggedOrder>();
  let after: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await listOrdersForDisplay(client, { first: PAGE, after, search });
    for (const item of res.items) {
      const at = new Date(item.createdAt);
      if (at >= start && at < end) {
        const o = toLiveOrder(item, TZ);
        seen.set(item.externalId, { number: o.name, customer: o.customerName, cents: o.totalCents, status: o.status, mode: o.paymentMode, day: o.localDate });
      }
    }
    after = res.endCursor;
    if (!res.hasNextPage || !after) break;
  }
  return tallyDelivery([...seen.values()]);
}

/**
 * Delivery counts per salesperson id for orders created in [start, end). A person whose lookup fails is left out of the map (the caller keeps
 * its own figures for them); Shopify not being configured at all yields an empty map.
 */
export async function deliveryByConfirmationTag(people: readonly { id: string; name: string }[], start: Date, end: Date): Promise<Map<string, TagDelivery>> {
  const out = new Map<string, TagDelivery>();
  let client: ShopifyClient;
  try {
    client = new ShopifyClient(loadShopifyConfig(process.env));
  } catch {
    return out;
  }
  const now = Date.now();
  const queue = people.filter((p) => p.name.trim());
  const worker = async () => {
    for (let p = queue.shift(); p; p = queue.shift()) {
      const key = `${p.name}|${start.getTime()}|${end.getTime()}`;
      let hit = cache.get(key);
      if (!hit || now - hit.at > CACHE_MS) {
        hit = { at: now, value: loadOne(client, p.name, start, end) };
        cache.set(key, hit);
        hit.value.catch(() => cache.delete(key));
      }
      try {
        out.set(p.id, await hit.value);
      } catch {
        // keep the CRM-based figures for this person
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker));
  while (cache.size > 200) cache.delete(cache.keys().next().value as string);
  return out;
}
