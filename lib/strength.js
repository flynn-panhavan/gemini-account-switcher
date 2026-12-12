// Rough passphrase strength estimate for the setup meter. Pure, shared with the tests.
// This is an estimate from length and character variety only, not a guarantee.

export const MIN_PASSPHRASE = 6;

// -> { score: 0-4, label, bits }
export function passphraseStrength(pass) {
  const p = String(pass || "");
  if (!p) return { score: 0, label: "", bits: 0 };
  let pool = 0;
  if (/[a-z]/.test(p)) pool += 26;
  if (/[A-Z]/.test(p)) pool += 26;
  if (/\d/.test(p)) pool += 10;
  if (/[^A-Za-z0-9]/.test(p)) pool += 33;
  // Repeated characters add little: count distinct ones at full weight, repeats at a quarter.
  const distinct = new Set(p).size;
  const eff = distinct + (p.length - distinct) * 0.25;
  const bits = Math.round(eff * Math.log2(Math.max(pool, 2)));
  if (p.length < MIN_PASSPHRASE) return { score: 1, label: "Too short", bits };
  if (bits < 36) return { score: 1, label: "Weak", bits };
  if (bits < 52) return { score: 2, label: "Fair", bits };
  if (bits < 70) return { score: 3, label: "Good", bits };
  return { score: 4, label: "Strong", bits };
}
