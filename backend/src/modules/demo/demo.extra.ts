// The rest of the fictional world (everything beyond leads/orders/calls): staff directory, teams, recruitment, tickets, coupons, segments, virtual numbers,
// refund requests and shipments. Built in memory, per demo session; imports nothing but demo.data types (see demo.isolation.test.ts).
import { DAY, HOUR, demoId, demoPhone, type DemoUser, type DemoWorld } from "./demo.data.js";

export interface DemoGroup { id: string; name: string; description: string | null; managerId: string; status: "ACTIVE" | "INACTIVE"; createdAt: number; updatedAt: number; memberIds: string[] }
export interface DemoJob { id: string; title: string; department: string | null; location: string | null; status: "OPEN" | "CLOSED"; createdAt: number }
export interface DemoApplication { id: string; jobId: string; name: string; mobile: string; email: string | null; resumeUrl: string | null; status: string; notes: string | null; recruiterId: string | null; createdAt: number }
export interface DemoTicket { id: string; ticketNumber: number; category: string; priority: string; status: string; subject: string; description: string; raisedById: string; resolvedById: string | null; resolvedAt: number | null; createdAt: number; updatedAt: number; comments: { id: string; body: string; authorId: string; createdAt: number }[] }
export interface DemoCoupon { id: string; code: string; discountType: "FIXED" | "PERCENT"; discountValue: string; eligibility: "ALL" | "REGULAR" | "DISTRIBUTOR"; minOrderValue: string | null; maxDiscount: string | null; isActive: boolean; usedByOrders: number }
export interface DemoSegment { id: string; name: string; color: string; isActive: boolean; isSystem: boolean; createdAt: number; leadIds: string[] }
export interface DemoVirtualNumber { id: string; number: string; displayName: string | null; provider: string; providerNumberId: string | null; groupId: string | null; status: "ACTIVE" | "INACTIVE"; createdAt: number; updatedAt: number }
export interface DemoRefund { id: string; orderId: string; amount: number; reason: string; status: "PENDING" | "APPROVED" | "REJECTED"; requestedById: string; decidedById: string | null; decisionAt: number | null; decisionNote: string | null; executionStatus: "PROCESSING" | "COMPLETED" | "FAILED" | null; executionAt: number | null; createdAt: number }
export interface DemoShipmentState { orderId: string; awb: string | null; courier: string | null; pickupAt: number | null; labelReady: boolean; trackingRefreshedAt: number | null }
export interface DemoAudit { id: string; at: number; actorId: string | null; type: string; title: string; description: string | null; leadId: string | null; orderId: string | null }

export interface DemoExtra {
  groups: DemoGroup[];
  jobs: DemoJob[];
  applications: DemoApplication[];
  tickets: DemoTicket[];
  coupons: DemoCoupon[];
  segments: DemoSegment[];
  virtualNumbers: DemoVirtualNumber[];
  refunds: DemoRefund[];
  shipments: DemoShipmentState[];
  audit: DemoAudit[];
  /** today's clock-in sessions, by telecaller id (see demo.attendance.ts) */
  shifts: Record<string, import("./demo.attendance.js").DemoShift>;
  shiftsSeeded: boolean;
  /** max telecallers per manager allowed on a break at once; null = no cap */
  breakLimits: Record<string, number | null>;
  /** recovery actions per abandoned checkout */
  recoveries?: Record<string, unknown[]>;
  incentives?: import("./demo.perf.js").DemoIncentives;
  wa?: import("./demo.whatsapp.js").DemoWa;
  autoAssign: { managerEnabled: boolean; managerIds: string[]; salespersonEnabled: Record<string, boolean> };
  /** next number for records created during the session */
  counter: number;
}

export function buildExtra(world: Omit<DemoWorld, "extra">, rand: () => number): DemoExtra {
  const now = world.builtAt;
  const int = (a: number, b: number) => a + Math.floor(rand() * (b - a + 1));
  const pick = <T>(l: readonly T[]): T => l[Math.floor(rand() * l.length)]!;
  const managers = world.users.filter((u) => u.role === "MANAGER");
  const tele = world.users.filter((u) => u.role === "SALESPERSON");
  const admin = world.users.find((u) => u.role === "ADMIN")!;

  // Storefront (website) orders: placed by customers themselves, so they have no telecaller. They sit on leads nobody owns, which keeps every Telecaller's own
  // orders unchanged and gives the Orders Dashboard (Website Orders) a populated storefront feed.
  const unownedAll = world.leads.filter((l) => !l.ownerId);
  const unowned = unownedAll.slice(0, Math.max(1, Math.floor(unownedAll.length * 0.6))); // the rest stay order-free, so they can still be deleted in the demo
  for (let i = 0; i < 150 && unowned.length; i++) {
    const lead = unowned[i % unowned.length]!;
    const product = pick(world.products);
    const quantity = pick([1, 1, 1, 2, 3]);
    const method = rand() < 0.62 ? "UPI" : "COD";
    const state = pick(["DELIVERED", "DELIVERED", "SHIPPED", "PROCESSING", "CONFIRMED", "CONFIRMED", "CANCELLED"] as const);
    const age = i < 40 ? rand() * 3 * DAY : Math.pow(rand(), 1.3) * 70 * DAY;
    world.orders.push({ id: demoId(8, world.orders.length + 1), orderNumber: `DEMO-${5000 + world.orders.length + 1}`, leadId: lead.id, sellerId: null, source: rand() < 0.7 ? "SHOPIFY" : "WEBSITE", status: state, method, paymentStatus: state === "CANCELLED" ? "FAILED" : method === "UPI" || state === "DELIVERED" ? "SUCCESS" : "PENDING", productId: product.id, quantity, total: product.price * quantity, at: Math.round(now - age) });
  }
  // more abandoned checkouts, so the abandoned-cart screens look lived-in
  for (let i = 0; i < 70; i++) {
    const lead = pick(world.leads);
    world.abandonments.push({ id: demoId(9, world.abandonments.length + 1), leadId: lead.id, at: Math.round(now - (i < 20 ? rand() * 2 * DAY : rand() * 30 * DAY)) });
  }

  const groups: DemoGroup[] = managers.map((m, i) => ({ id: demoId(10, i + 1), name: i === 0 ? "Demo Team Alpha" : "Demo Team Beta", description: i === 0 ? "Inbound and website leads" : "Meta and referral leads", managerId: m.id, status: "ACTIVE", createdAt: now - 120 * DAY, updatedAt: now - 10 * DAY, memberIds: tele.filter((t) => t.managerId === m.id).map((t) => t.id) }));

  const jobs: DemoJob[] = ([["Telecaller (Sample)", "Sales", "Pune"], ["Customer Support Executive (Sample)", "Support", "Remote"], ["Team Lead - Sales (Sample)", "Sales", "Mumbai"], ["Data Entry Associate (Sample)", "Operations", "Nashik"]] as const).map(([title, department, location], i) => ({ id: demoId(20, i + 1), title, department, location, status: i === 3 ? "CLOSED" : "OPEN", createdAt: now - (60 - i * 12) * DAY }));
  const recruiters = world.users.filter((u) => u.role === "RECRUITER");
  const statuses = ["NEW", "NEW", "NEW", "ASSIGNED", "ASSIGNED", "SCREENED", "SHORTLISTED", "REJECTED", "HIRED", "NOT_INTERESTED", "CALL_BACK", "RINGING"];
  const FIRST = ["Aditi", "Bhavya", "Chirag", "Dhruv", "Esha", "Farhan", "Gauri", "Harsh", "Ira", "Jay", "Komal", "Lakshya"];
  const applications: DemoApplication[] = Array.from({ length: 64 }, (_, i) => {
    const status = pick(statuses);
    const assigned = status !== "NEW";
    return { id: demoId(21, i + 1), jobId: jobs[i % jobs.length]!.id, name: `${pick(FIRST)} Candidate`, mobile: demoPhone(5000 + i), email: `demo.candidate${i + 1}@example.com`, resumeUrl: null, status, notes: assigned && rand() < 0.4 ? "Spoke briefly; communication is clear" : null, recruiterId: assigned ? pick(recruiters).id : null, createdAt: now - int(1, 45) * DAY };
  });

  const subjects: [string, string, string][] = [["LEAD_ISSUE", "Lead shows wrong phone number", "The mobile on this sample lead does not connect."], ["ORDER_PAYMENT", "Payment link not received by customer", "Sample customer says the link never arrived."], ["WHATSAPP_CALLING", "Click-to-call button greyed out", "Cannot place a call from the lead page."], ["LOGIN_ACCESS", "Unable to sign in after password change", "Sample login keeps failing."], ["TECHNICAL_BUG", "Orders list loads slowly", "Takes a long time to open."], ["OTHER", "Request: weekly leads summary", "Would like a weekly summary e-mail."]];
  const tickets: DemoTicket[] = subjects.map(([category, subject, description], i) => {
    const by = tele[i % tele.length]!;
    const status = ["OPEN", "IN_PROGRESS", "RESOLVED", "OPEN", "CLOSED", "OPEN"][i]!;
    const createdAt = now - (i + 1) * int(1, 3) * DAY;
    return { id: demoId(22, i + 1), ticketNumber: 1001 + i, category, priority: ["HIGH", "MEDIUM", "LOW", "URGENT", "MEDIUM", "LOW"][i]!, status, subject, description, raisedById: by.id, resolvedById: status === "RESOLVED" || status === "CLOSED" ? admin.id : null, resolvedAt: status === "RESOLVED" || status === "CLOSED" ? createdAt + 6 * HOUR : null, createdAt, updatedAt: createdAt + 3 * HOUR, comments: i % 2 === 0 ? [{ id: demoId(23, i + 1), body: "Looking into it now.", authorId: admin.id, createdAt: createdAt + 2 * HOUR }] : [] };
  });

  const coupons: DemoCoupon[] = [["DEMO10", "PERCENT", "10", "ALL", "499", "200", true, 38], ["WELCOME150", "FIXED", "150", "REGULAR", "999", null, true, 21], ["BULK20", "PERCENT", "20", "DISTRIBUTOR", "5000", "1500", true, 6], ["FESTIVE25", "PERCENT", "25", "ALL", "1499", "500", false, 54]].map(([code, discountType, discountValue, eligibility, minOrderValue, maxDiscount, isActive, usedByOrders], i) => ({ id: demoId(24, i + 1), code: code as string, discountType: discountType as "FIXED" | "PERCENT", discountValue: discountValue as string, eligibility: eligibility as DemoCoupon["eligibility"], minOrderValue: minOrderValue as string | null, maxDiscount: maxDiscount as string | null, isActive: isActive as boolean, usedByOrders: usedByOrders as number }));

  const segments: DemoSegment[] = [["Festive Sale (Demo)", "#e11d48"], ["Repeat Buyers (Demo)", "#2563eb"], ["Dormant 90 Days (Demo)", "#64748b"]].map(([name, color], i) => ({ id: demoId(25, i + 1), name: name!, color: color!, isActive: true, isSystem: false, createdAt: now - (40 - i * 8) * DAY, leadIds: world.leads.filter((_, n) => n % (i + 3) === 0).slice(0, 60 + i * 20).map((l) => l.id) }));

  const virtualNumbers: DemoVirtualNumber[] = [0, 1, 2].map((i) => ({ id: demoId(26, i + 1), number: demoPhone(900 + i), displayName: ["Sales line A (demo)", "Sales line B (demo)", "Support line (demo)"][i]!, provider: "demo-telephony", providerNumberId: `demo-vn-${i + 1}`, groupId: groups[i % groups.length]!.id, status: "ACTIVE", createdAt: now - 90 * DAY, updatedAt: now - 30 * DAY }));

  // refund requests on cancelled / paid demo orders
  // (a refund needs a cancelled order, as in the real CRM: the paid orders chosen here are cancelled)
  const refundable = world.orders.filter((o) => o.paymentStatus === "SUCCESS").slice(0, 12);
  for (const o of refundable) o.status = "CANCELLED";
  const refunds: DemoRefund[] = refundable.map((o, i) => {
    const status = (["PENDING", "PENDING", "APPROVED", "APPROVED", "REJECTED"] as const)[i % 5]!;
    return { id: demoId(27, i + 1), orderId: o.id, amount: o.total, reason: pick(["Customer changed mind", "Duplicate order", "Product not needed", "Delivery delayed"]), status, requestedById: o.sellerId ?? tele[0]!.id, decidedById: status === "PENDING" ? null : managers[0]!.id, decisionAt: status === "PENDING" ? null : o.at + DAY, decisionNote: status === "REJECTED" ? "Outside the refund window" : null, executionStatus: status === "APPROVED" && i % 2 === 0 ? "COMPLETED" : null, executionAt: status === "APPROVED" && i % 2 === 0 ? o.at + 2 * DAY : null, createdAt: o.at + HOUR };
  });

  const shipments: DemoShipmentState[] = world.orders.filter((o) => o.status === "SHIPPED" || o.status === "DELIVERED" || o.status === "PROCESSING").map((o) => ({ orderId: o.id, awb: o.status === "PROCESSING" ? null : `DEMOAWB${o.id.slice(-6)}`, courier: o.status === "PROCESSING" ? null : "Demo Courier", pickupAt: o.status === "PROCESSING" ? null : o.at + DAY, labelReady: o.status !== "PROCESSING", trackingRefreshedAt: null }));

  const audit: DemoAudit[] = world.notes.slice(0, 400).map((n, i) => ({ id: demoId(28, i + 1), at: n.at, actorId: n.actorId, type: n.type === "STATUS_CHANGE" ? "STATUS_CHANGE" : n.type === "LEAD_ASSIGNED" ? "ASSIGNMENT" : n.type === "LEAD_CREATED" ? "LEAD_CREATED" : "NOTE", title: n.title, description: n.description, leadId: n.leadId, orderId: null }));
  for (const o of world.orders) audit.push({ id: demoId(28, audit.length + 1), at: o.at, actorId: o.sellerId, type: "ORDER_CREATED", title: `Order ${o.orderNumber} created`, description: null, leadId: o.leadId, orderId: o.id });
  audit.sort((a, b) => b.at - a.at);

  return { groups, jobs, applications, tickets, coupons, segments, virtualNumbers, refunds, shipments, audit, shifts: {}, shiftsSeeded: false, breakLimits: {}, autoAssign: { managerEnabled: false, managerIds: [], salespersonEnabled: {} }, counter: 1000 };
}

export type { DemoUser };
