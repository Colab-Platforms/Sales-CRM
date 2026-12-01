// A short, safe description of a server-side error for the logs: its type, code and a scrubbed first line, plus the code locations. The error OBJECT is never logged - it can carry the request body,
// query values (customer data), HTTP headers (tokens) or connection strings.

const SECRETS: [RegExp, string][] = [
  // first: the credential after "Bearer" / "Basic" itself (the key=value rule below would only swallow the word "Bearer" after "Authorization:")
  [/\b(bearer|basic)\s+(?!\[)[A-Za-z0-9._~+/=-]+/gi, "$1 [redacted]"],
  [/\b(?:postgres(?:ql)?|redis|amqps?|mongodb(?:\+srv)?):\/\/\S+/gi, "[connection-string]"],
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g, "[token]"],
  [/\bEAA[A-Za-z0-9]{10,}/g, "[token]"],
  [/(authorization|bearer|access[_ -]?token|refresh[_ -]?token|token|secret|password|api[_ -]?key|cookie)(["']?\s*[:=]\s*|\s+)["']?[^\s"',;}]+/gi, "$1 [redacted]"],
  [/[\w.+-]+@[\w-]+\.[\w.-]+/g, "[email]"],
  [/\+?\d[\d\s-]{7,}\d/g, "[number]"],
];

export const scrub = (text: string): string => SECRETS.reduce((out, [pattern, replacement]) => out.replace(pattern, replacement), text);

export function describeError(error: unknown): { name: string; code: string | null; message: string; at: string[] } {
  const e = (error ?? {}) as { name?: unknown; code?: unknown; message?: unknown; stack?: unknown };
  // Prisma messages start with blank lines and then quote the failing query (with its values): only the LAST non-empty line says what went wrong.
  const lines = String(e.message ?? error).split("\n").map((l) => l.trim()).filter(Boolean);
  const prisma = /^PrismaClient/.test(String(e.name ?? ""));
  const message = scrub((prisma ? lines[lines.length - 1] : lines[0]) ?? "").slice(0, 300);
  const at = String(e.stack ?? "").split("\n").map((l) => l.trim()).filter((l) => l.startsWith("at ") && !l.includes("node_modules") && !l.includes("node:")).slice(0, 5).map((l) => scrub(l).slice(0, 200));
  return { name: String(e.name ?? "Error").slice(0, 60), code: typeof e.code === "string" ? e.code.slice(0, 30) : null, message, at };
}
