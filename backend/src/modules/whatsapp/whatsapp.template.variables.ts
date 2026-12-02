// Extracts and validates the named placeholders in a template body, e.g. "Hi {{customer_name}},
// your order {{order_number}} is on its way." Never executes anything - a placeholder is just a
// name pulled out with a regex; E7.3's sender is responsible for substituting real values (and
// for mapping these named placeholders onto whatever positional {{1}}/{{2}} syntax a provider's
// actual approved template actually uses).

const VALID_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
// Matches {{ name }} (whitespace around the name is allowed), and separately catches anything
// brace-shaped so malformed cases can be reported instead of silently ignored.
const PLACEHOLDER = /\{\{\s*([^{}]*?)\s*\}\}/g;

export interface VariableExtractionResult {
  /** Ordered by first appearance in the body, de-duplicated. */
  variables: string[];
  errors: string[];
}

export function extractTemplateVariables(body: string): VariableExtractionResult {
  const errors: string[] = [];
  const seen = new Set<string>();
  const variables: string[] = [];

  // Unbalanced braces: more opens than closes or vice versa, outside of matched pairs.
  const opens = (body.match(/\{\{/g) ?? []).length;
  const closes = (body.match(/\}\}/g) ?? []).length;
  if (opens !== closes) errors.push("Template body has an unclosed or unmatched {{ }} placeholder.");

  for (const match of body.matchAll(PLACEHOLDER)) {
    const raw = match[1];
    if (!raw) {
      errors.push("Template body has an empty placeholder: {{}}.");
      continue;
    }
    if (!VALID_NAME.test(raw)) {
      errors.push(`"{{${raw}}}" is not a valid placeholder name - use letters, numbers and underscores, starting with a letter or underscore.`);
      continue;
    }
    if (!seen.has(raw)) {
      seen.add(raw);
      variables.push(raw);
    }
  }

  return { variables, errors };
}

/** True if every name in `provided` is a real placeholder in the template, and every placeholder has a value - for E7.3's sender to reuse. */
export function validateVariableValues(templateVariables: string[], provided: Record<string, string>): string[] {
  const errors: string[] = [];
  const missing = templateVariables.filter((v) => !(v in provided) || provided[v].trim() === "");
  if (missing.length > 0) errors.push(`Missing a value for: ${missing.join(", ")}`);
  const unknown = Object.keys(provided).filter((k) => !templateVariables.includes(k));
  if (unknown.length > 0) errors.push(`Not a placeholder in this template: ${unknown.join(", ")}`);
  return errors;
}

/**
 * E7.3: substitutes every {{name}} in body with values[name], using the exact same placeholder
 * syntax extractTemplateVariables recognises - never a template engine, never executes anything.
 * Only ever called after every extracted variable already has a resolved value (whatsapp.variable-
 * resolver.ts's job), so a name missing from `values` here would be a caller bug; it is still
 * handled safely by leaving that one placeholder untouched rather than throwing.
 */
export function renderTemplateBody(body: string, values: Record<string, string>): string {
  return body.replace(PLACEHOLDER, (match, rawName: string) => (rawName in values ? values[rawName] : match));
}

export interface PlacementIssue { code: "STARTS_WITH_VARIABLE" | "ENDS_WITH_VARIABLE" | "ADJACENT_VARIABLES" | "NO_SURROUNDING_TEXT"; message: string }

/**
 * Meta rejects a template whose body begins or ends with a variable, has variables next to each other, or is little more than variables (the earlier Daily Sales Report template was refused for
 * a variable at the start/end). Returns every issue found, so the form can warn before anything is submitted. An empty list means the placement is acceptable - it does not mean Meta will approve.
 */
export function checkVariablePlacement(body: string): PlacementIssue[] {
  const issues: PlacementIssue[] = [];
  const text = body.trim();
  const vars = (text.match(/\{\{\s*[^{}]*?\s*\}\}/g) ?? []).length;
  if (vars === 0) return issues;
  if (/^\{\{\s*[^{}]*?\s*\}\}/.test(text)) issues.push({ code: "STARTS_WITH_VARIABLE", message: "The message starts with a variable. Meta rejects this - begin with some text (for example \"Hello,\" or \"Report for\")." });
  if (/\{\{\s*[^{}]*?\s*\}\}$/.test(text)) issues.push({ code: "ENDS_WITH_VARIABLE", message: "The message ends with a variable. Meta rejects this - end with some text (for example a closing line or a full stop)." });
  if (/\}\}\s*\{\{/.test(text)) issues.push({ code: "ADJACENT_VARIABLES", message: "Two variables are next to each other. Put meaningful text between them." });
  const words = text.replace(/\{\{\s*[^{}]*?\s*\}\}/g, " ").split(/\s+/).filter(Boolean).length;
  if (words < vars * 2) issues.push({ code: "NO_SURROUNDING_TEXT", message: "There is too little text around the variables. Meta expects meaningful text around them (about two words per variable)." });
  return issues;
}

// ------------------------------------------------------------------------------------------------ Meta's parameter-name limit

/** Meta rejects a send whose `parameter_name` is longer than this: "Param template.components.parameters.parameter_name must be at most 20 characters long" (code 100). */
export const MAX_PARAMETER_NAME_LENGTH = 20;

export const overlongParameterNames = (names: readonly string[]): { name: string; length: number }[] =>
  names.filter((n) => n.length > MAX_PARAMETER_NAME_LENGTH).map((n) => ({ name: n, length: n.length }));

/** One clear sentence per variable that is too long, naming it and its length. Empty when every name is within the limit. */
export const parameterNameProblems = (names: readonly string[]): string[] =>
  overlongParameterNames(names).map((t) => `Variable {{${t.name}}} is ${t.length} characters long; Meta allows at most ${MAX_PARAMETER_NAME_LENGTH} in a variable name. Use a shorter name in the template (in Meta too) and get it approved again.`);

// ------------------------------------------------------------------------------------------------ placeholders that would be left out

/** Every placeholder written in the body that has NO matching variable name (numbered like {{1}}, or a name the CRM cannot read such as {{Total-Amount}}), in order, each once. A send built only from
 *  "names" would silently leave these out, so a template with any of them must not be sent. */
export function uncoveredPlaceholders(body: string, names: readonly string[]): string[] {
  const known = new Set(names);
  const out: string[] = [];
  for (const match of body.matchAll(/\{\{\s*([^{}]*?)\s*\}\}/g)) {
    const raw = match[1] ?? "";
    if (!(known.has(raw) && /^[a-zA-Z_]/.test(raw)) && !out.includes(raw)) out.push(raw);
  }
  return out;
}

export function uncoveredPlaceholderProblem(placeholders: readonly string[]): string | null {
  if (placeholders.length === 0) return null;
  const list = placeholders.map((p) => "{{" + p + "}}").join(", ");
  const numbered = placeholders.every((p) => /^\d+$/.test(p));
  return (numbered ? "This template uses numbered placeholders (" + list + "). Customer Message can send only named variables." : "These placeholders cannot be read as variable names: " + list + ". A name must start with a letter or underscore and use only letters, numbers and underscores.")
    + " Nothing can be left out of a message, so change them to named variables in Meta, get the template approved again and press Sync from Meta.";
}

