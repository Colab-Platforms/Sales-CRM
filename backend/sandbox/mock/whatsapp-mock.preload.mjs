// Loaded before the server by ai-adoption-local.mts. Answers for Meta, so no real WhatsApp message can be sent, and refuses every other outside address the server fetches.
const real = globalThis.fetch;
const say = (line) => console.log(`[pretend WhatsApp] ${line}`);
const templates = [
  { id: "LOCAL1", name: "local_hello", language: "en", status: "APPROVED", category: "MARKETING", components: [{ type: "BODY", text: "Hello, this is a local test message." }] },
  { id: "LOCAL2", name: "local_offer", language: "en", status: "APPROVED", category: "MARKETING", components: [{ type: "BODY", text: "This is a second local test message. Reply STOP to opt out." }] },
];
let sent = 0;

globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === "string" ? input : (input.url ?? input));
  if (["127.0.0.1", "localhost"].includes(url.hostname)) return real(input, init);
  if (url.hostname !== "graph.facebook.com") throw new Error(`The local test does not contact ${url.hostname}.`);
  if (url.pathname.endsWith("/message_templates")) return Response.json({ data: templates });
  if (url.pathname.endsWith("/messages")) {
    const body = JSON.parse(init.body);
    if (body.to) say(`to ${body.to}: ${body.template ? `template ${body.template.name}` : (body.text?.body ?? body.type)}`);
    return Response.json({ messages: [{ id: `wamid.LOCAL${Date.now()}${++sent}` }] });
  }
  return Response.json({});
};
