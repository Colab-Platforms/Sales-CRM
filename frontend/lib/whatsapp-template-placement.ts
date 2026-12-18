// Meta rejects a template body that starts or ends with a variable, has variables side by side, or has too little text around them (the earlier Daily Sales Report template was refused for this).
// This mirrors the server's checkVariablePlacement (backend whatsapp.template.variables.ts), which blocks the submission; here it only warns while the user types.

export interface PlacementIssue {
  code: "STARTS_WITH_VARIABLE" | "ENDS_WITH_VARIABLE" | "ADJACENT_VARIABLES" | "NO_SURROUNDING_TEXT";
  message: string;
}

const VAR = "\\{\\{\\s*[^{}]*?\\s*\\}\\}";

export function checkVariablePlacement(body: string): PlacementIssue[] {
  const text = body.trim();
  const vars = (text.match(new RegExp(VAR, "g")) ?? []).length;
  if (vars === 0) return [];
  const issues: PlacementIssue[] = [];
  if (new RegExp(`^${VAR}`).test(text)) issues.push({ code: "STARTS_WITH_VARIABLE", message: 'The message starts with a variable. Meta rejects this - begin with some text (for example "Hello," or "Report for").' });
  if (new RegExp(`${VAR}$`).test(text)) issues.push({ code: "ENDS_WITH_VARIABLE", message: "The message ends with a variable. Meta rejects this - end with some text (for example a closing line or a full stop)." });
  if (/\}\}\s*\{\{/.test(text)) issues.push({ code: "ADJACENT_VARIABLES", message: "Two variables are next to each other. Put meaningful text between them." });
  const words = text.replace(new RegExp(VAR, "g"), " ").split(/\s+/).filter(Boolean).length;
  if (words < vars * 2) issues.push({ code: "NO_SURROUNDING_TEXT", message: "There is too little text around the variables. Meta expects meaningful text around them (about two words per variable)." });
  return issues;
}

/** Meta refuses a send whose variable name is longer than this (the server blocks the submission and the send; this is the instant warning). */
export const MAX_PARAMETER_NAME_LENGTH = 20;

export const parameterNameProblems = (names: readonly string[]): string[] =>
  names.filter((n) => n.length > MAX_PARAMETER_NAME_LENGTH).map((n) => `Variable {{${n}}} is ${n.length} characters long; Meta allows at most ${MAX_PARAMETER_NAME_LENGTH} in a variable name. Use a shorter name.`);
