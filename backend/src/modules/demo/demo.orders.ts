// Demo order creation and its helpers (pincode check, courier rates, coupons, WhatsApp options, last address). Everything is simulated against the session's own world:
// no Shopify order is created, no payment link exists, no WhatsApp message is sent (demo.isolation.test.ts enforces that this module imports no integration).
import type { Request, Response, Router } from "express";
import { DAY, demoId, type DemoOrder, type DemoWorld } from "./demo.data.js";
import type { Ctx } from "./demo.admin.js";
import { logAudit } from "./demo.money.js";
import * as views from "./demo.views.js";

const text = (v: unknown, max = 300): string => (typeof v === "string" ? v.trim().slice(0, max) : "");
const iso = (ms: number) => new Date(ms).toISOString();
const money = (n: number) => n.toFixed(2);
const PINCODE_NOT_SERVED = "560099"; // a fixed example so "not serviceable" can be demonstrated
const PINCODE_INVALID = "999999";

export function registerOrders(router: Router, c: Ctx): void {
  const { w, v, ok, fail, roles } = c;
  const sellers = roles("ADMIN", "MANAGER", "SALESPERSON");
  const body = (req: Request) => (req.body ?? {}) as Record<string, any>;

  // ---- address helpers used by the order form -----------------------------------------------------------------------------------------------------------
  router.get("/delivery/pincode/:pin", sellers, (req, res) => {
    const pin = String(req.params.pin);
    if (!/^\d{6}$/.test(pin) || pin === PINCODE_INVALID) return void ok(res, { pincode: pin, status: "invalid", city: null, state: null, areas: [], message: "This is not a valid pincode (demo)." });
    ok(res, { pincode: pin, status: "valid", city: "Pune", state: "Maharashtra", areas: ["Sample Nagar", "Demo Colony"], message: null });
  });
  router.get("/delivery/serviceability", sellers, (req, res) => {
    const pin = text(req.query.pincode, 6);
    const weight = Number(req.query.weight) || 0.5;
    if (pin === PINCODE_NOT_SERVED) return void ok(res, { status: "not_serviceable", couriers: 0, cheapestRate: null, minDays: null, maxDays: null, courierOptions: [], blocksOrder: true, message: "No courier serves this pincode (demo example)." });
    const options = [{ name: "Demo Surface", rate: Math.round(38 + weight * 14), days: 4 }, { name: "Demo Express", rate: Math.round(58 + weight * 18), days: 2 }];
    ok(res, { status: "serviceable", couriers: options.length, cheapestRate: options[0]!.rate, minDays: 2, maxDays: 4, courierOptions: options, blocksOrder: false, message: null });
  });
  router.get("/orders/last-address", sellers, (req, res) => {
    const world = w(req);
    const lead = views.findLead(world, v(req), text(req.query.leadId, 60));
    if (!lead) return void ok(res, { address: null, source: null });
    const last = world.orders.filter((o) => o.leadId === lead.id && o.address).sort((a, b) => b.at - a.at)[0];
    ok(res, last?.address
      ? { address: { name: last.address.name ?? "", line1: last.address.line1 ?? "", line2: last.address.line2 ?? "", city: last.address.city ?? "", state: last.address.state ?? "", pincode: last.address.pincode ?? "", phone: last.address.phone ?? "", houseNumber: "", building: "", area: "", street: "", landmark: "", addressType: "HOME" }, source: "ORDER" }
      : { address: { name: `${lead.firstName} ${lead.lastName}`, line1: "12 Demo Street (fictional)", line2: "", city: lead.location || "Pune", state: "Maharashtra", pincode: "411001", phone: lead.mobile, houseNumber: "12", building: "", area: "Demo Colony", street: "Demo Street", landmark: "", addressType: "HOME" }, source: null });
  });
  router.get("/discounts/options", sellers, (req, res) => {
    const world = w(req);
    ok(res, {
      defaultDiscount: { type: "FIXED", value: "50" },
      fastrr: { available: false, coupons: [], reason: "Fastrr is not connected in the demo." },
      coupons: world.extra.coupons.filter((cp) => cp.isActive).map((cp) => ({ code: cp.code, id: cp.id, type: cp.discountType, value: cp.discountValue, minOrderValue: cp.minOrderValue, maxDiscount: cp.maxDiscount, eligibility: cp.eligibility, eligible: cp.eligibility !== "DISTRIBUTOR", reason: cp.eligibility === "DISTRIBUTOR" ? "Only for distributor customers." : null })),
      customerType: "REGULAR",
    });
  });
  router.get("/orders/whatsapp-payment-options", sellers, (req, res) => {
    const lead = views.findLead(w(req), v(req), text(req.query.leadId, 60));
    if (!lead) return void fail(res, 404, "Lead not found");
    ok(res, { templates: [{ id: demoId(30, 1), name: "demo_payment_link", language: "en", category: "UTILITY", provider: "META", variables: ["name", "amount", "link"], usableForPaymentLink: true, isDefault: true }], consent: Number(lead.mobile.slice(-1)) % 2 === 0 ? "OPTED_IN" : "UNKNOWN", hasWhatsAppNumber: true, hasConversation: false });
  });

  // ---- Customer 360 (opened from an order or a lead) ---------------------------------------------------------------------------------------------------
  router.get("/customers/:id", sellers, (req, res) => {
    const world = w(req);
    const lead = views.findLead(world, v(req), String(req.params.id));
    if (!lead) return void fail(res, 404, "Customer not found");
    const orders = world.orders.filter((o) => o.leadId === lead.id).sort((a, b) => b.at - a.at);
    const owner = lead.ownerId ? world.users.find((u) => u.id === lead.ownerId) : undefined;
    const sum = (xs: DemoOrder[]) => xs.reduce((t, o) => t + o.total, 0);
    const paid = orders.filter((o) => o.paymentStatus === "SUCCESS" && o.status !== "CANCELLED");
    const pending = orders.filter((o) => o.paymentStatus === "PENDING" && o.status !== "CANCELLED");
    const sold = orders.filter((o) => o.status !== "CANCELLED");
    const last = orders[0];
    const days = last ? Math.floor((Date.now() - last.at) / DAY) : null;
    const segment = !orders.length ? "NEW" : sold.length >= 3 || sum(paid) >= 3000 ? "VIP" : sold.length >= 2 ? "REPEAT" : (days ?? 0) > 60 ? "DORMANT" : lead.workingStatus === "INTERESTED" ? "HOT" : "NEW";
    const mode = (o: DemoOrder) => (o.method === "COD" ? "COD" : "PREPAID");
    const summary = (o: DemoOrder) => ({ id: o.id, orderNumber: o.orderNumber, externalNumber: null, source: o.source, createdAt: iso(o.at), currency: "INR", totalAmount: money(o.total), status: o.status, paymentStatus: o.paymentStatus, paymentMode: mode(o), latestShipment: null });
    ok(res, {
      profile: { leadId: lead.id, leadNumber: lead.leadNumber, name: `${lead.firstName} ${lead.lastName}`, mobile: lead.mobile, email: lead.email, source: world.sources.find((s) => s.id === lead.sourceId) ?? null, owner: owner ? { id: owner.id, name: owner.name } : null, workingStatus: lead.workingStatus, priority: lead.priority, createdAt: iso(lead.createdAt), lastActivityAt: iso(lead.updatedAt), lastContactedAt: iso(lead.updatedAt) },
      segment: { segment, reason: orders.length ? `${sold.length} order(s), ₹${money(sum(paid))} paid` : "No orders yet", metrics: { orderCount: orders.length, successfulOrderCount: paid.length, totalPaid: money(sum(paid)), latestOrderAt: last ? iso(last.at) : null, daysSinceLastOrder: days } },
      nextBestAction: { action: pending.length ? "FOLLOW_UP_PAYMENT" : orders.length ? "REPEAT_PURCHASE_FOLLOW_UP" : "INTERESTED_LEAD_FOLLOW_UP", priority: pending.length ? "HIGH" : "MEDIUM", reason: pending.length ? "A payment is still pending." : "A good moment to check in.", recommendedChannel: "CALL", relatedOrderId: pending[0]?.id ?? null, metrics: { outstandingAmount: money(sum(pending)), totalPaid: money(sum(paid)), orderCount: orders.length, successfulOrderCount: paid.length, daysSinceLastOrder: days } },
      paymentSummary: { orderCount: orders.length, totalOrderValue: money(sum(sold)), totalPaid: money(sum(paid)), totalPending: money(sum(pending)), totalFailed: money(sum(orders.filter((o) => o.paymentStatus === "FAILED"))), totalRefunded: "0.00", totalOutstanding: money(sum(pending)), successfulPaymentCount: paid.length, pendingPaymentCount: pending.length, failedPaymentCount: orders.filter((o) => o.paymentStatus === "FAILED").length, refundedPaymentCount: 0, codOrderCount: orders.filter((o) => o.method === "COD").length, codValue: money(sum(orders.filter((o) => o.method === "COD"))), prepaidOrderCount: orders.filter((o) => o.method !== "COD").length, prepaidValue: money(sum(orders.filter((o) => o.method !== "COD"))) },
      latestOrder: last ? summary(last) : null, currentOrderStatus: last?.status ?? null, orders: orders.map(summary), shopifyCustomer: null,
    });
  });

  // ---- create order ------------------------------------------------------------------------------------------------------------------------------------
  const dup = (res: Response, message: string, o: DemoOrder) => void res.status(409).json({ success: false, message, data: { code: "POSSIBLE_DUPLICATE_ORDER", orderNumber: o.orderNumber, orderId: o.id, supersedable: false } });

  router.post("/orders", sellers, (req, res) => {
    const world = w(req);
    const me = v(req);
    const b = body(req);
    const lead = views.findLead(world, me, text(b.leadId, 60));
    if (!lead) return void fail(res, 404, "Customer not found");
    // a retry with the same key returns the order it created, never a second one
    const key = text(b.idempotencyKey, 80);
    if (key) {
      const earlier = world.orders.find((o) => o.idemKey === key);
      if (earlier) return void ok(res, { order: views.orderDetail(world, me, earlier.id), shopify: { status: "skipped", reason: "Demo: Shopify is never contacted." }, paymentLink: null, whatsapp: { sent: false, via: null, provider: null, reason: "Not requested" } }, "Order already created (demo)", 200);
    }
    const lines = Array.isArray(b.items) ? (b.items as Record<string, any>[]) : [];
    if (!lines.length) return void fail(res, 400, "Add at least one item.");
    const items: NonNullable<DemoOrder["items"]> = [];
    for (const l of lines) {
      const qty = Number(l.quantity);
      const price = Number(l.unitPrice);
      if (!Number.isInteger(qty) || qty < 1 || qty > 100 || !(price >= 0)) return void fail(res, 400, "Each item needs a quantity of 1-100 and a valid price.");
      if (l.itemType === "CUSTOM") {
        if (!text(l.customName)) return void fail(res, 400, "A custom item needs a name.");
        items.push({ name: text(l.customName, 120), productId: null, quantity: qty, unitPrice: price, custom: true });
      } else {
        const p = world.products.find((x) => x.id === l.productId);
        if (!p) return void fail(res, 400, "Choose a product from the catalogue.");
        items.push({ name: p.name, productId: p.id, quantity: qty, unitPrice: price });
      }
    }
    const method = text(b.paymentMethod, 20);
    if (!["COD", "UPI", "CARD", "NET_BANKING", "WALLET", "PAYMENT_LINK", "CASH", "OTHER"].includes(method)) return void fail(res, 400, "Choose a payment method.");
    const cod = method === "COD";
    const a = (b.shippingAddress ?? {}) as Record<string, string>;
    const pin = text(a.pincode ?? b.shippingPincode, 6);
    if (!text(a.name) || !text(a.line1) || !text(a.city) || !text(a.state) || !/^\d{6}$/.test(pin)) return void fail(res, 400, "Enter the delivery name, address, city, state and a 6-digit pincode.");
    if (pin === PINCODE_NOT_SERVED) return void fail(res, 422, "No courier serves this pincode, so the order cannot be created (demo example).");
    const weight = Number(b.parcelWeightKg);
    if (!(weight > 0) || weight > 50) return void fail(res, 400, "Enter the packed parcel weight in kg.");
    const subtotal = items.reduce((s, i) => s + i.unitPrice * i.quantity, 0);
    // discount: the choice is validated and the amount computed here, never trusted from the browser
    let discount = 0;
    const d = (b.discount ?? {}) as Record<string, any>;
    if (d.couponCode) {
      const cp = world.extra.coupons.find((x) => x.code === String(d.couponCode).toUpperCase() && x.isActive);
      if (!cp) return void fail(res, 400, "That coupon is not valid.");
      if (cp.minOrderValue && subtotal < Number(cp.minOrderValue)) return void fail(res, 400, `This coupon needs an order of at least ₹${cp.minOrderValue}.`);
      discount = cp.discountType === "FIXED" ? Number(cp.discountValue) : (subtotal * Number(cp.discountValue)) / 100;
      if (cp.maxDiscount) discount = Math.min(discount, Number(cp.maxDiscount));
    } else if (d.type && d.value) {
      discount = d.type === "FIXED" ? Number(d.value) : (subtotal * Number(d.value)) / 100;
      if (d.type === "PERCENT" && Number(d.value) > 100) return void fail(res, 400, "A percentage cannot exceed 100.");
    }
    discount = Math.min(Math.round(discount * 100) / 100, subtotal);
    const shipping = Math.max(Number(b.shippingAmount) || 0, 0);
    const total = Math.round((subtotal - discount + shipping) * 100) / 100;
    if (b.expectedTotal !== undefined && Math.abs(Number(b.expectedTotal) - total) > 0.005) return void fail(res, 409, `The total changed to ₹${money(total)}. Review the order and submit again.`);
    // a matching order created a moment ago is probably a double submit (unless the person confirms it is separate)
    const recent = world.orders.find((o) => o.leadId === lead.id && Date.now() - o.at < 10 * 60_000 && o.total === total && (o.method === "COD") === cod);
    if (recent && b.acknowledgeDuplicate !== true) return void dup(res, "A matching order was already created for this customer a moment ago.", recent);

    const paidAlready = !cod && b.paymentAlreadyReceived === true;
    const n = world.orders.length + 1;
    const order: DemoOrder = {
      id: demoId(8, 1000 + ++world.extra.counter), orderNumber: `DEMO-${5000 + n}`, leadId: lead.id, sellerId: me.user.id, source: "SALESPERSON",
      status: cod || paidAlready ? "CONFIRMED" : "PENDING_PAYMENT", method: cod ? "COD" : "UPI", paymentStatus: paidAlready ? "SUCCESS" : "PENDING",
      productId: items.find((i) => i.productId)?.productId ?? world.products[0]!.id, quantity: items.reduce((s, i) => s + i.quantity, 0), total, at: Date.now(),
      items, discount, shipping, idemKey: key || undefined, address: { name: text(a.name), line1: text(a.line1), line2: text(a.line2) || null, city: text(a.city), state: text(a.state), pincode: pin, phone: text(a.phone) || lead.mobile },
    };
    world.orders.unshift(order);
    if (lead.workingStatus !== "CONVERTED") { lead.workingStatus = "CONVERTED"; lead.updatedAt = Date.now(); }
    logAudit(world, "ORDER_CREATED", `Order ${order.orderNumber} created (demo)`, me.user.id, order);

    const payId = demoId(15, Number(order.id.slice(-4)));
    const link = !cod && !paidAlready ? { status: "created", paymentId: payId, paymentUrl: `https://pay.example.invalid/demo/${order.orderNumber}`, expiresAt: iso(Date.now() + 2 * DAY) } : null;
    // simulated WhatsApp (COD: order confirmation; prepaid: the payment link, when asked for). A number ending in 7 "is not on WhatsApp", so the failure
    // state can be seen; the order is created either way
    let whatsapp: Record<string, unknown> = { sent: false, via: null, provider: null, reason: "Not requested" };
    if (cod || (link && b.sendPaymentLinkViaWhatsApp === true)) {
      whatsapp = lead.mobile.endsWith("7") ? { sent: false, via: null, provider: null, reason: "Simulated: this number is not registered on WhatsApp. The order was created either way." } : { sent: true, via: "TEMPLATE", provider: "demo", templateName: cod ? "demo_order_confirmation" : "demo_payment_link" };
      if (whatsapp.sent) logAudit(world, "WHATSAPP_MESSAGE_SENT", `${cod ? "Order confirmation" : "Payment link"} recorded for ${order.orderNumber} (simulated, nothing sent)`, me.user.id, order);
    }
    ok(res, { order: views.orderDetail(world, me, order.id), shopify: { status: cod || paidAlready ? "skipped" : "awaiting_payment", reason: "Demo: Shopify is never contacted." }, paymentLink: link, whatsapp, ...(paidAlready ? { manualPayment: { verification: "MANUAL_EXTERNAL", paymentId: payId, amount: money(total), paidAt: iso(Date.now()) } } : {}) }, "Order created (demo - nothing was sent anywhere)", 201);
  });
  void (null as unknown as DemoWorld);
}
