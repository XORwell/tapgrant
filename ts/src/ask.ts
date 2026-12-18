/**
 * Request kind `ask`: a structured question to the human (options or free text).
 * Mirrors tapgrant/ask.py; limits come from spec/protocol.json.
 */

import { ASK_LIMITS } from "./spec.ts";

export class AskError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AskError";
  }
}

export interface AskOption {
  id: string;
  label: string;
}

export interface AskSpec {
  question: string;
  options: AskOption[];
  multi_select: boolean;
  free_text: boolean;
  context: string;
}

export type AskAnswer = { text: string } | { selected: string[] };

// Length is counted in Unicode code points to match Python's len().
function length(value: string): number {
  return Array.from(value).length;
}

function checkText(value: unknown, name: string, max: number, required = true): string {
  if (value === undefined || value === null || value === "") {
    if (required) throw new AskError(`${name} is required`);
    return "";
  }
  if (typeof value !== "string") throw new AskError(`${name} must be a string`);
  if (length(value) > max) throw new AskError(`${name} must be at most ${max} characters`);
  return value;
}

export function askFromDict(data: unknown): AskSpec {
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new AskError("ask must be an object");
  }
  const raw = data as Record<string, unknown>;
  const rawOptions = raw["options"] ?? [];
  if (!Array.isArray(rawOptions)) throw new AskError("options must be a list");
  const options: AskOption[] = rawOptions.map((item) => {
    if (typeof item === "string") return { id: item, label: item };
    if (item !== null && typeof item === "object" && !Array.isArray(item)) {
      const o = item as Record<string, unknown>;
      return { id: o["id"] as string, label: o["label"] as string };
    }
    throw new AskError("each option must be a string or object");
  });
  const spec: AskSpec = {
    question: raw["question"] as string,
    options,
    multi_select: raw["multi_select"] === true,
    free_text: raw["free_text"] === true,
    context: (raw["context"] as string | undefined) || "",
  };
  checkText(spec.question, "question", ASK_LIMITS.question_max);
  checkText(spec.context, "context", ASK_LIMITS.context_max, false);
  if (spec.free_text === options.length > 0) {
    throw new AskError("provide either options or free_text, not both or neither");
  }
  if (spec.free_text) {
    if (spec.multi_select) throw new AskError("multi_select requires options");
    return spec;
  }
  if (options.length < ASK_LIMITS.options_min || options.length > ASK_LIMITS.options_max) {
    throw new AskError(
      `options must contain ${ASK_LIMITS.options_min} to ${ASK_LIMITS.options_max} entries`,
    );
  }
  const ids = new Set<string>();
  for (const option of options) {
    checkText(option.id, "option id", ASK_LIMITS.option_id_max);
    checkText(option.label, "option label", ASK_LIMITS.option_label_max);
    if (ids.has(option.id)) throw new AskError("option ids must be unique");
    ids.add(option.id);
  }
  return spec;
}

export function askToDict(spec: AskSpec): Record<string, unknown> {
  const out: Record<string, unknown> = { question: spec.question };
  if (spec.context) out["context"] = spec.context;
  if (spec.free_text) {
    out["free_text"] = true;
  } else {
    out["options"] = spec.options.map((o) => ({ id: o.id, label: o.label }));
    if (spec.multi_select) out["multi_select"] = true;
  }
  return out;
}

/** Return the normalised answer or throw {@link AskError}. */
export function validateAnswer(spec: AskSpec, raw: unknown): AskAnswer {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new AskError("answer must be an object");
  }
  const obj = raw as Record<string, unknown>;
  if (spec.free_text) {
    const text = obj["text"];
    if (typeof text !== "string" || text.trim() === "") throw new AskError("answer text is required");
    if (length(text) > ASK_LIMITS.free_text_max) {
      throw new AskError(`answer text must be at most ${ASK_LIMITS.free_text_max} characters`);
    }
    return { text };
  }
  const selected = obj["selected"];
  if (!Array.isArray(selected) || !selected.every((s) => typeof s === "string")) {
    throw new AskError("selected must be a list of option ids");
  }
  const known = new Set(spec.options.map((o) => o.id));
  if (new Set(selected).size !== selected.length || selected.some((s) => !known.has(s))) {
    throw new AskError("selected contains unknown or duplicate option ids");
  }
  if (selected.length < 1 || (selected.length > 1 && !spec.multi_select)) {
    throw new AskError("invalid number of selected options");
  }
  return { selected: spec.options.map((o) => o.id).filter((id) => selected.includes(id)) };
}
