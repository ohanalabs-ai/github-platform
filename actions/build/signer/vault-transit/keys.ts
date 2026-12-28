// 🔑 Pinned public keys (node built-ins only, no other import) — shared by the vault-transit signer and
// actions/docker/attest (sign.ts round trip, verify.ts), so attest's sparse checkouts need only this directory.
import { createPublicKey } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";

const defaultFetchText = async (url: string): Promise<string> => {
  const r = await fetch(url, { redirect: "error" });
  if (!r.ok) throw new Error(`public-key ${url}: HTTP ${r.status}`);
  return r.text();
};

/** The pinned public key (a file path or an https URL) → PEM, checked to be a public key. */
export async function loadPublicKey(ref: string, fetchText: (url: string) => Promise<string> = defaultFetchText): Promise<string> {
  let pem: string;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(ref)) {
    if (!ref.startsWith("https://")) throw new Error("public-key URL must be https://");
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

