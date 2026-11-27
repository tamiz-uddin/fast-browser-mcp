import fs from "node:fs";
import path from "node:path";
import { getMacrosDir } from "./config.js";

export type StepActionType =
  | "click"
  | "click_text"
  | "fill"
  | "fill_label"
  | "type"
  | "press"
  | "select"
  | "check"
  | "hover"
  | "scroll"
  | "wait_for"
  | "wait_for_human"
  | "wait_for_download"
  | "navigate"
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
  value?: string;
  filePath?: string;
  clear?: boolean;
  submit?: boolean;
  checked?: boolean;
  direction?: "up" | "down" | "top" | "bottom";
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
