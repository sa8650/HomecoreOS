import { generateSlugSuffix } from "./crypto";

/**
 * Account names are server-owned: neither Create Account form asks for one
 * anymore. The name is derived from the owner's full name, e.g.
 * `Alex Rivera` → `Alex Rivera's Homecore`.
 */
export function buildDefaultAccountName(fullName: string): string {
  const name = fullName.trim().replace(/\s+/g, " ");
  return `${name}'s Homecore`;
}

/** Unique slug derived from the account name (existing HomecoreOS utility). */
export function slugifyAccountName(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return `${base || "home"}-${generateSlugSuffix(6)}`;
}
