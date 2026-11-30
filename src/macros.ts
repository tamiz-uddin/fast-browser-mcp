import fs from "node:fs";
import path from "node:path";
import { getMacrosDir } from "./config.js";

export type StepActionType =
  | "click"
  | "double_click"
  | "right_click"
  | "click_text"
  | "fill"
  | "fill_label"
  | "type"
  | "press"
  | "select"
  | "check"
  | "hover"
  | "drag"
  | "scroll"
  | "wait"
  | "wait_for"
  | "wait_for_human"
  | "wait_for_download"
  | "navigate"
  | "back"
  | "forward"
  | "upload";

export interface SelfHealingTarget {
  role?: string;
  label?: string;
  text?: string;
  placeholder?: string;
  name?: string;
  selector?: string;
}

export interface ActionStep {
  action: StepActionType;
  ref?: number;
  selector?: string;
  label?: string;
  target?: SelfHealingTarget;
  targetRef?: number;
  targetSelector?: string;
  targetLabel?: string;
  value?: string;
  filePath?: string;
  filePaths?: string[];
  clear?: boolean;
  submit?: boolean;
  checked?: boolean;
  direction?: "up" | "down" | "left" | "right" | "top" | "bottom";
  amount?: number;
  timeoutMs?: number;
}

export interface MacroDefinition {
  name: string;
  description?: string;
  startUrl?: string;
  steps: ActionStep[];
  updatedAt: string;
}

function validateMacroName(name: string): string {
  const trimmed = name.trim();
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(trimmed)) {
    throw new Error("Invalid macro name. Use 1-64 characters: letters, numbers, '-' or '_'.");
  }
  return trimmed;
}

function macroFilePath(name: string): string {
  return path.join(getMacrosDir(), `${validateMacroName(name)}.json`);
}

export function saveMacro(input: Omit<MacroDefinition, "updatedAt">): MacroDefinition {
  const safeName = validateMacroName(input.name);
  if (!Array.isArray(input.steps) || input.steps.length === 0) {
    throw new Error("Macro must include at least one step.");
  }
  const macro: MacroDefinition = {
    name: safeName,
    description: input.description,
    startUrl: input.startUrl,
    steps: input.steps,
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(macroFilePath(safeName), JSON.stringify(macro, null, 2) + "\n", {
    mode: 0o600,
  });
  return macro;
}

export function getMacro(name: string): MacroDefinition {
  const filePath = macroFilePath(name);
  if (!fs.existsSync(filePath)) {
    throw new Error(`Macro '${name}' not found.`);
  }
  return JSON.parse(fs.readFileSync(filePath, "utf8")) as MacroDefinition;
}

export function listMacros(): MacroDefinition[] {
  const dir = getMacrosDir();
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
  const macros: MacroDefinition[] = [];
  for (const file of files) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")) as MacroDefinition;
      macros.push(parsed);
    } catch {
      // Ignore malformed files
    }
  }
  return macros.sort((a, b) => a.name.localeCompare(b.name));
}

export function deleteMacro(name: string): boolean {
  const filePath = macroFilePath(name);
  if (!fs.existsSync(filePath)) {
    return false;
  }
  fs.unlinkSync(filePath);
  return true;
}

const VAR_PATTERN = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g;

function collectVarsFromValue(val: unknown, out: Set<string>): void {
  if (typeof val === "string") {
    for (const m of val.matchAll(VAR_PATTERN)) {
      if (m[1]) out.add(m[1]);
    }
  } else if (Array.isArray(val)) {
    for (const item of val) collectVarsFromValue(item, out);
  } else if (val && typeof val === "object") {
    for (const v of Object.values(val)) collectVarsFromValue(v, out);
  }
}

export function extractMacroVars(macro: Pick<MacroDefinition, "startUrl" | "steps">): string[] {
  const vars = new Set<string>();
  collectVarsFromValue(macro.startUrl, vars);
  collectVarsFromValue(macro.steps, vars);
  return Array.from(vars).sort();
}

function interpolateValue<T>(val: T, vars: Record<string, string>, missing: Set<string>): T {
  if (typeof val === "string") {
    return val.replace(VAR_PATTERN, (full, key: string) => {
      if (Object.prototype.hasOwnProperty.call(vars, key)) {
        return vars[key];
      }
      missing.add(key);
      return full;
    }) as unknown as T;
  }
  if (Array.isArray(val)) {
    return val.map((item) => interpolateValue(item, vars, missing)) as unknown as T;
  }
  if (val && typeof val === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = interpolateValue(v, vars, missing);
    }
    return out as T;
  }
  return val;
}

export function applyMacroVars(
  macro: MacroDefinition,
  vars?: Record<string, string>
): { startUrl?: string; steps: ActionStep[] } {
  const required = extractMacroVars(macro);
  if (required.length === 0) {
    return { startUrl: macro.startUrl, steps: macro.steps };
  }
  const provided = vars || {};
  const missing = new Set<string>();
  const startUrl = macro.startUrl
    ? interpolateValue(macro.startUrl, provided, missing)
    : undefined;
  const steps = interpolateValue(macro.steps, provided, missing);
  if (missing.size > 0) {
    throw new Error(
      `Macro '${macro.name}' requires variable(s): ${Array.from(missing)
        .sort()
        .join(", ")}. Pass them via 'vars'.`
    );
  }
  return { startUrl, steps };
}
