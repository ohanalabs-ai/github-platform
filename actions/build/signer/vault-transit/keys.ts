// 🔑 Pinned public keys (node built-ins only, no other import) — shared by the vault-transit signer and
// actions/docker/attest (sign.ts round trip, verify.ts), so attest's sparse checkouts need only this directory.
import { createPublicKey } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";

const defaultFetchText = async (url: string): Promise<string> => {
  const r = await fetch(url, { redirect: "error" });
  if (!r.ok) throw new Error(`public-key ${url}: HTTP ${r.status}`);
  return r.text();
};

/**
 * An https URL is a trust anchor only when it cannot move: it must name a commit by its full 40-hex SHA as a
 * path segment (e.g. https://raw.githubusercontent.com/<o>/<r>/<sha>/.github/keys/x.pub). A branch or tag URL
 * is refused; prefer a path in the caller's checkout (committed in git).
 */
export function publicKeyUrlProblem(u: string): string {
  let url: URL;
  try { url = new URL(u); } catch { return "public-key URL is not a URL"; }
  if (url.protocol !== "https:") return "public-key URL must be https://";
  if (url.username || url.password || url.search || url.hash) return "public-key URL must not carry credentials, a query or a fragment";
  if (!url.pathname.split("/").some((seg) => /^[0-9a-f]{40}$/.test(seg)))
    return "public-key URL must be pinned to a commit (a 40-hex SHA path segment) — a branch or tag URL can change after review; or use a path in the checkout";
  return "";
}

/** The pinned public key (a file path or a commit-pinned https URL) → PEM, checked to be a public key. */
export async function loadPublicKey(ref: string, fetchText: (url: string) => Promise<string> = defaultFetchText): Promise<string> {
  let pem: string;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(ref)) {
    const p = publicKeyUrlProblem(ref);
    if (p) throw new Error(p);
    pem = await fetchText(ref);
  } else {
    if (!existsSync(ref)) throw new Error(`public-key file ${ref} does not exist`);
    pem = readFileSync(ref, "utf8");
  }
  try {
    const k = createPublicKey(pem);
    if (k.type !== "public") throw new Error("not a public key");
  } catch {
    throw new Error(`public-key ${ref} is not a PEM public key`);
  }
  return pem;
}

/** Same key? (SPKI DER comparison; formatting of the PEM does not matter.) */
export function sameKey(a: string, b: string): boolean {
  try {
    const der = (p: string) => createPublicKey(p).export({ type: "spki", format: "der" });
    return der(a).equals(der(b));
  } catch { return false; }
}

