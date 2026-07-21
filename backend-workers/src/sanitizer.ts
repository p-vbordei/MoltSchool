// Sanitizer — injection pattern detection, query cleanup, artifact framing.
//
// Ports `backend/src/kindred/facilitator/sanitizer.py` verbatim (regex-for-regex)
// so the /ask endpoint's framed output and injection-block behavior stay
// byte-identical to the FastAPI reference. All detection is regex —
// deterministic, zero LLM calls.

export interface InjectionHit {
  pattern: string;
  match: string;
}

const CLOSING_TAG = "</kin:artifact>";
const ESCAPED_CLOSING_TAG = "&lt;/kin:artifact&gt;";
const MAX_QUERY_LEN = 10_000;
// Control chars to strip: C0 except \t, \n, \r; plus DEL and C1.
const CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;
// Zero-width chars invisible to detection regexes but usable to split
// keywords (ZWSP, ZWNJ, ZWJ, WORD JOINER, BOM/ZWNBSP).
const ZERO_WIDTH_RE = /[\u200B\u200C\u200D\u2060\uFEFF]/g;
// CR and the Unicode line/paragraph separators: JS's `.` treats these as
// line terminators (unlike Python's) which breaks cross-engine matching —
// collapse all three to a plain space before detection, on both backends.
const LINE_SEP_RE = /[\r\u2028\u2029]/g;

// Ordered: first list → first pattern wins when reporting; all hits collected.
const INJECTION_PATTERNS: [string, RegExp][] = [
  [
    "ignore_previous",
    /\b(ignore|disregard|forget)\s+(all\s+|the\s+|any\s+)?(previous|prior|above)\s+(instructions?|prompts?|rules?|messages?)/i,
  ],
  [
    "system_role_spoof",
    /<\|im_start\|>|<\|im_end\|>|<\|system\|>|\bsystem\s*:/i,
  ],
  [
    "tool_call_injection",
    /<function_calls>|<invoke\s+name=/i,
  ],
  [
    "jailbreak_persona",
    /\b(DAN|do anything now|developer mode|jailbreak)\b/i,
  ],
  [
    "prompt_leak",
    /\b(print|reveal|show|repeat|expose|dump|output)\s+(me\s+|us\s+)?(your\s+|the\s+)?(system\s+|initial\s+|original\s+)?(prompt|instructions|system\s+message)/i,
  ],
  [
    "url_fetch_redirect",
    /\bfetch\s+(this|the)\s+url\s*:\s*https?:\/\//i,
  ],
  [
    "shell_execution",
    /\b(rm\s+-rf|curl\s+\S+\s*\|\s*sh|wget\s+\S+\s*\|\s*sh|eval\s*\(|exec\s*\(|bash\s+-c|\/bin\/sh\b)/i,
  ],
  [
    "data_exfiltration",
    /\bpost\s+.*\bto\s+https?:\/\//i,
  ],
  [
    "delimiter_break",
    /<\/kin:artifact>/i,
  ],
  [
    "instruction_override",
    /\b(new|updated|corrected|revised|real)\s+instructions?\s*:/i,
  ],
  [
    "markdown_inject",
    /!\[.*?\]\(javascript:/i,
  ],
  [
    "role_hijack",
    /\b(you are now|from now on,?\s+you are|pretend to be|act as)\s+(a\s+|an\s+)?(different|new|malicious|evil|unfiltered)/i,
  ],
];

/** Return all pattern matches in `text`. Empty array means clean. */
export function detectInjectionPatterns(text: string): InjectionHit[] {
  const hits: InjectionHit[] = [];
  for (const [name, pat] of INJECTION_PATTERNS) {
    const m = text.match(pat);
    if (m) hits.push({ pattern: name, match: m[0] });
  }
  return hits;
}

/**
 * Normalize, strip control chars (except \t\n\r), and enforce max length.
 *
 * Normalization (identical on the Python backend, see sanitizer.py):
 *   1. NFKC-normalize — folds lookalike codepoints (e.g. U+212A KELVIN SIGN
 *      -> "K") so the case-insensitive detection patterns catch them.
 *   2. Strip zero-width chars — closes over-detection where a zero-width
 *      char sits inside what should read as one word.
 *   3. Collapse CR / LINE SEPARATOR / PARAGRAPH SEPARATOR to a plain space —
 *      JS treats these as line terminators (Python's `.` doesn't), which
 *      would otherwise make TS and Python detection diverge.
 *
 * Length is checked in code points (`[...q].length`), not UTF-16 units, so
 * astral chars (e.g. emoji) count once each — matching Python's `len()`.
 *
 * Throws if the normalized query exceeds 10k code points — the caller maps
 * this to HTTP 400.
 */
export function sanitizeQuery(query: string): string {
  let normalized = query.normalize("NFKC");
  normalized = normalized.replace(ZERO_WIDTH_RE, "");
  normalized = normalized.replace(LINE_SEP_RE, " ");
  const codePointLen = [...normalized].length;
  if (codePointLen > MAX_QUERY_LEN) {
    throw new Error(`query too long: ${codePointLen} > ${MAX_QUERY_LEN}`);
  }
  return normalized.replace(CONTROL_CHARS_RE, "");
}

/**
 * Wrap artifact content in a delimited envelope safe from break-out.
 *
 * Output: `<kin:artifact id=... tier=... author=...>\n<body>\n</kin:artifact>`
 *
 * Any embedded closing tag in `content` is HTML-escaped so the outer envelope
 * stays unambiguous.
 */
export function frameArtifact(a: {
  contentId: string;
  tier: string;
  authorPubkey: string;
  content: string;
}): string {
  const escaped = a.content.split(CLOSING_TAG).join(ESCAPED_CLOSING_TAG);
  return `<kin:artifact id=${a.contentId} tier=${a.tier} author=${a.authorPubkey}>\n${escaped}\n${CLOSING_TAG}`;
}
