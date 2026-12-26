import { AppError } from "./errors.ts";

export const DIETS = ["veg", "jain", "eggetarian", "nonveg"] as const;
export type Diet = (typeof DIETS)[number];
export const ALLERGENS = ["dairy", "egg", "gluten", "peanut", "shellfish", "soy", "tree_nut"] as const;

const SYNONYMS: Record<string, string[]> = {
  peanut: ["peanut"], peanuts: ["peanut"], groundnut: ["peanut"], groundnuts: ["peanut"], moongphali: ["peanut"],
  nut: ["peanut", "tree_nut"], nuts: ["peanut", "tree_nut"], tree_nut: ["tree_nut"], tree_nuts: ["tree_nut"],
  treenut: ["tree_nut"], cashew: ["tree_nut"], cashews: ["tree_nut"], almond: ["tree_nut"], almonds: ["tree_nut"],
  walnut: ["tree_nut"], walnuts: ["tree_nut"], pistachio: ["tree_nut"],
  dairy: ["dairy"], milk: ["dairy"], lactose: ["dairy"], doodh: ["dairy"],
  egg: ["egg"], eggs: ["egg"], anda: ["egg"],
  gluten: ["gluten"], wheat: ["gluten"],
  soy: ["soy"], soya: ["soy"],
  shellfish: ["shellfish"], prawn: ["shellfish"], prawns: ["shellfish"], shrimp: ["shellfish"], crab: ["shellfish"],
};

/** Unknown allergens are an error: silently ignoring one would be unsafe. */
export function normalizeAllergens(input: readonly string[]): string[] {
  const out = new Set<string>();
  for (const raw of input) {
    const key = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
    if (!key || key === "none") continue;
    const hit = SYNONYMS[key];
    if (!hit) throw new AppError("UNKNOWN_ALLERGEN", `Unknown allergen "${raw}". Supported: ${ALLERGENS.join(", ")}.`);
    hit.forEach((a) => out.add(a));
  }
  return [...out].sort();
}

export interface Constraints {
  diets: Diet[]; // every listed diet must be satisfied
  allergens: string[];
}
export interface DishFacts {
  name: string;
  veg_type: "veg" | "egg" | "nonveg";
  jain_friendly: boolean;
  allergens: string[];
}

export function dietAllows(diet: Diet, d: DishFacts): boolean {
  switch (diet) {
    case "veg": return d.veg_type === "veg";
    case "jain": return d.veg_type === "veg" && d.jain_friendly;
    case "eggetarian": return d.veg_type !== "nonveg";
    case "nonveg": return true;
  }
}

/** The single definition of "may this user be served this dish". */
export function violations(d: DishFacts, c: Constraints): string[] {
  const out = c.diets.filter((diet) => !dietAllows(diet, d)).map((diet) => `breaks ${diet} diet`);
  for (const a of d.allergens) if (c.allergens.includes(a)) out.push(`contains ${a}`);
  return out;
}

export function assertAllowed(d: DishFacts, c: Constraints): void {
  const v = violations(d, c);
  if (v.length) throw new AppError("GUARDRAIL", `Blocked: ${d.name} ${v.join(", ")}.`, 422);
}
