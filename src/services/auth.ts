import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { Db } from "../db/index.ts";
import { AppError } from "../domain/errors.ts";
import { DIETS, normalizeAllergens, type Diet } from "../domain/guardrails.ts";

const scryptAsync = promisify(scrypt) as (p: string, s: Buffer, n: number) => Promise<Buffer>;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

export interface User {
  id: string; email: string; name: string; address: string; city: string;
  lat: number; lng: number; diet: Diet; allergens: string[]; budget: number | null;
}
export interface ProfileInput {
  name?: string; address?: string; city: string; lat?: number; lng?: number;
  diet: Diet; allergens?: string[]; budget?: number | null;
}

const PUBLIC = "id,email,name,address,city,lat,lng,diet,allergens,budget";

async function hashPassword(password: string) {
  const salt = randomBytes(16);
  return `${salt.toString("hex")}:${(await scryptAsync(password, salt, 64)).toString("hex")}`;
}
async function verifyPassword(password: string, stored: string) {
  const [salt, hash] = stored.split(":");
  const actual = await scryptAsync(password, Buffer.from(salt, "hex"), 64);
  return timingSafeEqual(actual, Buffer.from(hash, "hex"));
}

/** Resolve city to its canonical name, defaulting coordinates to the centre of its restaurants. */
async function locate(db: Db, p: ProfileInput) {
  const [c] = await db.query<{ city: string; lat: number; lng: number }>(
    "SELECT city, avg(lat)::float8 AS lat, avg(lng)::float8 AS lng FROM restaurants WHERE lower(city)=lower($1) GROUP BY city",
    [p.city === "Bangalore" ? "Bengaluru" : p.city],
  );
  if (!c) {
    const cities = await db.query<{ city: string }>("SELECT DISTINCT city FROM restaurants ORDER BY city");
    throw new AppError("UNKNOWN_CITY", `We deliver in: ${cities.map((r) => r.city).join(", ")}.`);
  }
  return { city: c.city, lat: p.lat ?? c.lat, lng: p.lng ?? c.lng };
}

function checkProfile(p: ProfileInput) {
  if (!DIETS.includes(p.diet)) throw new AppError("BAD_PROFILE", `diet must be one of ${DIETS.join(", ")}.`);
  if (p.budget != null && !(Number.isInteger(p.budget) && p.budget > 0))
    throw new AppError("BAD_PROFILE", "budget must be a positive whole number of rupees.");
}

export async function issueToken(db: Db, userId: string): Promise<string> {
  const token = `tg_${randomBytes(24).toString("base64url")}`;
  await db.query("INSERT INTO tokens VALUES ($1,$2, now() + interval '30 days')", [sha(token), userId]);
  return token;
}

export async function userForToken(db: Db, token: string): Promise<User | undefined> {
  const [u] = await db.query<User>(
    `SELECT ${PUBLIC.split(",").map((c) => "u." + c).join(",")} FROM tokens t JOIN users u ON u.id=t.user_id
     WHERE t.token_hash=$1 AND t.expires_at > now()`,
    [sha(token)],
  );
  return u;
}

export async function signup(db: Db, input: ProfileInput & { email: string; password: string }): Promise<User> {
  checkProfile(input);
  const email = input.email.trim().toLowerCase();
  if (!/^\S+@\S+\.\S+$/.test(email)) throw new AppError("BAD_EMAIL", "Enter a valid email.");
  if ((input.password ?? "").length < 8) throw new AppError("WEAK_PASSWORD", "Password needs at least 8 characters.");
  const loc = await locate(db, input);
  const [u] = await db.query<User>(
    `INSERT INTO users (id,email,password_hash,name,address,city,lat,lng,diet,allergens,budget)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (email) DO NOTHING RETURNING ${PUBLIC}`,
    [randomUUID(), email, await hashPassword(input.password), input.name || email.split("@")[0],
     input.address || `${loc.city} city centre`, loc.city, loc.lat, loc.lng, input.diet,
     normalizeAllergens(input.allergens ?? []), input.budget ?? null],
  );
  if (!u) throw new AppError("EMAIL_TAKEN", "That email is already registered.", 409);
  return u;
}

export async function login(db: Db, email: string, password: string): Promise<string> {
  const [u] = await db.query<{ id: string; password_hash: string }>(
    "SELECT id,password_hash FROM users WHERE email=$1", [String(email).trim().toLowerCase()],
  );
  if (!u || !(await verifyPassword(String(password), u.password_hash)))
    throw new AppError("BAD_CREDENTIALS", "Wrong email or password.", 401);
  return issueToken(db, u.id);
}

export async function updateProfile(db: Db, user: User, patch: Partial<ProfileInput>): Promise<User> {
  const moved = patch.city && patch.city !== user.city;
  const next: ProfileInput = {
    name: patch.name ?? user.name, address: patch.address ?? user.address, city: patch.city ?? user.city,
    lat: patch.lat ?? (moved ? undefined : user.lat), lng: patch.lng ?? (moved ? undefined : user.lng),
    diet: patch.diet ?? user.diet, allergens: patch.allergens ?? user.allergens,
    budget: patch.budget === undefined ? user.budget : patch.budget,
  };
  checkProfile(next);
  const loc = await locate(db, next);
  const [u] = await db.query<User>(
    `UPDATE users SET name=$2,address=$3,city=$4,lat=$5,lng=$6,diet=$7,allergens=$8,budget=$9
     WHERE id=$1 RETURNING ${PUBLIC}`,
    [user.id, next.name, next.address, loc.city, loc.lat, loc.lng, next.diet,
     normalizeAllergens(next.allergens ?? []), next.budget ?? null],
  );
  return u;
}
