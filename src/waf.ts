/**
 * Aliyun WAF "acw_sc__v2" anti-bot challenge solver.
 *
 * When an unauthenticated client first hits the site, the WAF returns an
 * HTML page (NOT the real page) containing obfuscated JavaScript that:
 *
 *   1. Defines `var arg1 = '<40-char-hex>';`
 *   2. Runs a fixed permutation + XOR over `arg1`
 *   3. Stores the result as document.cookie `acw_sc__v2=<value>; path=/`
 *   4. Calls `document.location.reload()` so the next request includes the cookie
 *
 * Real browsers run this transparently. Workers / curl / Python requests
 * see only the challenge page and never the real content. To get through
 * we reproduce the algorithm in TS, set the cookie ourselves, and re-request.
 *
 * The algorithm is community-reversed and used by hundreds of scraping
 * projects; the magic tables are stable across most Aliyun WAF deployments.
 * If a future deployment changes them, override via env vars ACW_UNSBOX /
 * ACW_XOR_HEX (see env.ts).
 *
 * Returns null if the body doesn't look like a challenge (so callers can
 * treat the original response as the real page).
 */

// Default permutation table — 40 indices into arg1. Index i in the OUTPUT
// receives the character at unsbox[i] in the INPUT.
const DEFAULT_UNSBOX = [
  15, 35, 29, 24, 33, 16, 1, 38, 10, 9,
  19, 31, 40, 27, 22, 23, 25, 13, 6, 11,
  39, 18, 20, 8, 14, 21, 32, 26, 2, 30,
  7, 4, 17, 5, 3, 28, 34, 37, 12, 36,
];

// Default XOR key — 40 hex chars (20 bytes).
const DEFAULT_XOR_HEX = "3000176000856006061501533003690027800375";

/**
 * Extract the first `var arg1 = '<hex>';` value from a string of HTML/JS.
 * Returns null if not present.
 */
export function extractArg1(html: string): string | null {
  // The challenge page uses single quotes, but be flexible.
  const m = html.match(/var\s+arg1\s*=\s*['"]([0-9A-Fa-f]{40})['"]/);
  return m ? m[1]!.toUpperCase() : null;
}

/**
 * Given arg1, compute the acw_sc__v2 cookie value.
 *
 * The algorithm:
 *   1. Permute arg1's characters using unsbox: out[unsbox[i]-1] = arg1[i]
 *      (the -1 is because the table is 1-indexed in the original JS).
 *   2. Treat the result as 20 bytes (40 hex chars) and XOR with the 20-byte
 *      key derived from the xor hex string.
 *   3. Lowercase hex of the result is the cookie value.
 */
export function solveAcwScV2(
  arg1: string,
  unsbox: number[] = DEFAULT_UNSBOX,
  xorHex: string = DEFAULT_XOR_HEX,
): string {
  if (arg1.length !== 40) {
    throw new Error(`arg1 must be 40 chars, got ${arg1.length}`);
  }
  if (unsbox.length !== 40) {
    throw new Error(`unsbox table must have 40 entries, got ${unsbox.length}`);
  }
  if (xorHex.length !== 40) {
    throw new Error(`xorHex must be 40 chars, got ${xorHex.length}`);
  }

  // Step 1: permute. The original obfuscated JS does:
  //   for (i=0; i<arg1.length; i++)
  //     for (z=0; z<m.length; z++)
  //       if (m[z] == i+1) q[z] = arg1[i];
  //
  // i.e. for each input char arg1[i], find the table slot z whose value
  // equals i+1 and write the char there. This is the INVERSE permutation
  // compared to a naive "out[unsbox[i]-1] = arg1[i]" reading.
  //
  // Implementation: for each output position z, look up unsbox[z]-1 and
  // copy arg1 from there.
  const permuted: string[] = new Array(40).fill("0");
  for (let z = 0; z < 40; z++) {
    const src = unsbox[z]! - 1;
    if (src < 0 || src >= 40) {
      throw new Error(`unsbox[${z}]=${unsbox[z]} out of range`);
    }
    permuted[z] = arg1[src]!;
  }
  const arg2 = permuted.join("");

  // Step 2: XOR byte-by-byte. arg2 and xorHex are both hex; pair them as bytes.
  let out = "";
  for (let i = 0; i < 40; i += 2) {
    const a = parseInt(arg2.slice(i, i + 2), 16);
    const b = parseInt(xorHex.slice(i, i + 2), 16);
    if (Number.isNaN(a) || Number.isNaN(b)) {
      throw new Error(`Non-hex byte at offset ${i}: a2=${arg2.slice(i, i + 2)} xor=${xorHex.slice(i, i + 2)}`);
    }
    out += (a ^ b).toString(16).padStart(2, "0");
  }
  return out;
}

/**
 * Detect whether a response body is the WAF challenge rather than the real
 * page. We look for both a `var arg1=...` declaration and the absence of
 * any normal HTML structure (the challenge page is essentially nothing but
 * the script).
 */
export function isWafChallenge(body: string): boolean {
  if (body.length > 20_000) return false; // real anyrouter pages are much larger
  return /var\s+arg1\s*=\s*['"][0-9A-Fa-f]{40}['"]/.test(body);
}
