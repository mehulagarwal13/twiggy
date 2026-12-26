import { normalizeAllergens, type Diet } from "../domain/guardrails.ts";
import type { Limits } from "../services/cart.ts";

// Limits the user states in plain words are enforced by code, not left to the model to remember.
// This reads common English and Hinglish phrasing; the profile remains the guaranteed floor.

function allergen(word: string): string[] {
  try { return normalizeAllergens([word]); } catch { return []; }
}

export function parseLimits(text: string): Limits {
  const t = text.toLowerCase().replace(/(\d),(\d{3})/g, "$1$2");
  const out: Limits = {};

  const money =
    t.match(/(?:under|below|within|less than|not more than|max(?:imum)?|up ?to|budget(?: of| is)?)\s*(?:₹|rs\.?|inr)?\s*(\d{2,6})\b(?!\s*(?:min|km|cal))/) ??
    t.match(/(?:₹|rs\.?\s*)?(\d{2,6})\s*(?:rupees|rs)?\s*(?:ke andar|se kam|tak)\b/);
  if (money) out.max_total = Number(money[1]);

  const eta = t.match(/(?:in|within|under)\s+(\d{2,3})\s*min/) ?? t.match(/(\d{2,3})\s*min(?:ute)?s?\s*(?:me(?:in)?\b|ke andar)/);
  if (eta) out.max_eta_minutes = Number(eta[1]);

  const found = new Set<string>();
  const add = (w: string) => allergen(w).forEach((a) => found.add(a));
  for (const m of t.matchAll(/\b(?:no|without|avoid|bina)\s+(?:any\s+)?([a-z_]+)/g)) add(m[1]);
  for (const m of t.matchAll(/\b([a-z_]+?)(?:[- ]free|\s+allerg(?:y|ies)|\s+se allergy|\s+nahi)\b/g)) add(m[1]);
  for (const m of t.matchAll(/allergic to\s+([a-z_ ,&]+)/g)) m[1].split(/[^a-z_]+/).forEach(add);
  if (found.size) out.exclude_allergens = [...found].sort();

  const diet =
    t.match(/\b(?:i am|i'm|im|main|mai)\s+(?:a\s+)?(?:strict(?:ly)?\s+|pure\s+)?(vegetarian|veg|jain|eggetarian)\b/)?.[1] ??
    t.match(/\b(vegetarian|veg|jain|eggetarian)\s+(?:food|lunch|dinner|breakfast|meal|snack|khana|only)\b/)?.[1];
  if (diet) out.diet = (diet === "vegetarian" ? "veg" : diet) as Diet;
  return out;
}

export function mergeLimits(a: Limits, b: Limits): Limits {
  const allergens = [...new Set([...(a.exclude_allergens ?? []), ...(b.exclude_allergens ?? [])])];
  return {
    ...a, ...b,
    exclude_allergens: allergens.length ? allergens : undefined,
    diet: a.diet === "jain" ? "jain" : (b.diet ?? a.diet),
  };
}

const YES = /^(?:(?:yes|y|yeah|yep|yup|sure|ok|okay|confirm(?:ed)?|go ahead|proceed|do it|place (?:it|the order|order|my order)|confirm (?:it|the order)|haan|han|haanji|ha|ji|theek hai|thik hai|kar do|kardo|order kar ?do|bhej do|please|pls)\s*)+$/;
const NO = /^(?:(?:no|n|nope|nah|cancel|stop|don'?t|do not|nahi|nahin|mat karo|rehne do|thanks|thank you)\s*)+$/;
const bare = (s: string) => s.toLowerCase().replace(/[^a-z' ]+/g, " ").replace(/\s+/g, " ").trim();

/** Deliberately strict: "yes but make it two" is an edit, not a yes. */
export const isYes = (s: string) => !/[?\d]/.test(s) && YES.test(bare(s));
export const isNo = (s: string) => !/[?\d]/.test(s) && NO.test(bare(s));
