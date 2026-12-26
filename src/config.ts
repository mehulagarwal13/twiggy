const num = (v: string | undefined, d: number) => (v ? Number(v) : d);

export const config = {
  port: num(process.env.PORT, 3000),
  databaseUrl: process.env.DATABASE_URL || "",
  pgDataDir: process.env.PGDATA_DIR || ".pgdata",
  llm: {
    baseURL: process.env.LLM_BASE_URL || "https://generativelanguage.googleapis.com/v1beta/openai/",
    apiKey: process.env.LLM_API_KEY || "",
    model: process.env.LLM_MODEL || "",
    priceIn: num(process.env.LLM_PRICE_IN, 0),
    priceOut: num(process.env.LLM_PRICE_OUT, 0),
  },
  simStepSeconds: num(process.env.SIM_STEP_SECONDS, 20),
  confirmationTtlSeconds: num(process.env.CONFIRMATION_TTL_SECONDS, 600),
  enforceOpenHours: process.env.ENFORCE_OPEN_HOURS === "true",
  highValueThreshold: 2000,
  riderKmPerHour: 25,
};
