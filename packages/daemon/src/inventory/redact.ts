// Hiding secrets in what the tools inventory shows. The inventory reads the agent tools' own configuration,
// which often holds tokens (in env, in headers, and sometimes in a command's arguments, e.g.
// `--access-token sbp_…`). Nothing here returns a value from env or headers at all, only their names; arguments
// and URLs are shown with anything that looks secret replaced.

export const HIDDEN = '••••';

/** A flag or setting name that announces a secret: --access-token, --api-key, password=, Authorization… */
const SECRET_NAME = /(token|secret|passw(or)?d|pwd|api[-_]?key|access[-_]?key|private[-_]?key|client[-_]?secret|credential|auth(orization)?|bearer|cookie|session|pat)$/i;

/** Values that look like a credential whatever they are next to. */
const SECRET_SHAPES: RegExp[] = [
  /^(sbp|sbs|sb_secret|sb_publishable)_[A-Za-z0-9_-]{10,}/, // Supabase
  /^sk-(ant-|proj-|live_|test_)?[A-Za-z0-9_-]{16,}/, // Anthropic, OpenAI, Stripe-style
  /^(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/, // GitHub
  /^github_pat_[A-Za-z0-9_]{20,}/,
  /^glpat-[A-Za-z0-9_-]{16,}/, // GitLab
  /^xox[abposr]-[A-Za-z0-9-]{10,}/, // Slack
  /^AIza[0-9A-Za-z_-]{30,}/, // Google API key
  /^ya29\.[0-9A-Za-z_-]{20,}/, // Google OAuth
  /^ntn_[A-Za-z0-9]{20,}/, // Notion
  /^secret_[A-Za-z0-9]{20,}/,
  /^eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/, // JWT
  /^(AKIA|ASIA)[0-9A-Z]{16}$/, // AWS access key id
  /^npm_[A-Za-z0-9]{30,}/,
  /^hf_[A-Za-z0-9]{30,}/,
];

/** Long, high-entropy text with no path or URL shape: most likely a key. */
function looksRandom(v: string): boolean {
  if (v.length < 32 || /[\\/:.@\s]/.test(v)) return false;
  if (!/^[A-Za-z0-9_+=-]+$/.test(v)) return false;
  const kinds = [/[a-z]/, /[A-Z]/, /[0-9]/].filter((r) => r.test(v)).length;
  return kinds >= 2 || /^[0-9a-f]{40,}$/i.test(v);
}

export function looksSecret(value: string): boolean {
  const v = value.trim().replace(/^Bearer\s+/i, '');
  return SECRET_SHAPES.some((r) => r.test(v)) || looksRandom(v);
}

/** The same shapes found anywhere inside a longer string ("Authorization: Bearer sk-…", "key:ghp_…"). */
const SECRET_INSIDE: RegExp[] = SECRET_SHAPES.map((r) => new RegExp(`(?<![A-Za-z0-9])${r.source.replace(/^\^/, '').replace(/\$$/, '')}`, 'g'));

/** A header or setting name whose value is a secret whatever it looks like: Authorization, X-API-Key, Cookie, a token… */
const SECRET_HEADER = /(auth|token|secret|passw|api[-_]?key|access[-_]?key|cookie|session|credential|signature|^x-.*key$)/i;

/** Hide every credential-shaped piece of a free text, and the word after "Bearer"/"Basic"/"token". */
function scrub(text: string): string {
  let out = text.replace(/\b(Bearer|Basic|token)(\s+)\S+/gi, (_m, kind: string, gap: string) => `${kind}${gap}${HIDDEN}`);
  // A password in a URL anywhere in the text (postgresql://user:password@host, redis://:password@host).
  out = out.replace(/\b([a-z][a-z0-9+.-]*:\/\/[^\s:@/]*:)[^\s@/]+@/gi, (_m, start: string) => `${start}${HIDDEN}@`);
  for (const r of SECRET_INSIDE) out = out.replace(r, HIDDEN);
  return out;
}

/** Hide secret-looking parts of one string (an argument, a header line, a command word). */
function redactWord(word: string): string {
  // NAME=value and --name=value
  const eq = /^(-{0,2}[A-Za-z0-9_.-]+)=(.*)$/s.exec(word);
  if (eq) {
    const [, name, value] = eq as unknown as [string, string, string];
    if (SECRET_NAME.test(name.replace(/^-+/, '')) || SECRET_HEADER.test(name.replace(/^-+/, '')) || looksSecret(value)) return `${name}=${HIDDEN}`;
    return `${name}=${scrub(value)}`;
  }
  // A header line, as passed to --header / -H: "Name: value"
  // Not a URL (scheme://) and not a Windows path (C:\ or C:/); host:port stays as it is unless its value is hidden.
  const header = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/s.exec(word);
  if (header && !/^[a-z][a-z0-9+.-]*:\/\//i.test(word) && !/^[A-Za-z]:[\\/]/.test(word)) {
    const [, name, value] = header as unknown as [string, string, string];
    if (SECRET_HEADER.test(name) || looksSecret(value)) return `${name}: ${HIDDEN}`;
    const clean = scrub(value);
    return clean === value ? word : word.slice(0, word.length - value.length) + clean;
  }
  return looksSecret(word) ? HIDDEN : scrub(word);
}

/** Does this argument announce that the next one is a secret? (--api-key, --token, -p …, or the word Bearer) */
const announcesSecret = (a: string): boolean => (/^-{1,2}[A-Za-z0-9_.-]+$/.test(a) && SECRET_NAME.test(a.replace(/^-+/, ''))) || /^(bearer|basic)$/i.test(a);

/** A command's arguments, with secret values hidden (including the value after a secret-named flag). */
export function redactArgs(args: readonly unknown[]): string[] {
  const out: string[] = [];
  let hideNext = false;
  for (const raw of args) {
    const a = String(raw);
    if (hideNext && !a.startsWith('-')) {
      out.push(HIDDEN);
      hideNext = false;
      continue;
    }
    hideNext = announcesSecret(a);
    out.push(redactWord(a));
  }
  return out;
}

/** A whole command line: the same as its words one by one, keeping the spacing. */
export function redactCommand(command: string): string {
  const parts = command.split(/(\s+)/);
  const words = redactArgs(parts.filter((p) => p !== '' && !/^\s+$/.test(p)));
  let i = 0;
  return parts.map((p) => (p === '' || /^\s+$/.test(p) ? p : words[i++]!)).join('');
}

/** key=value pairs (a query or a fragment such as #access_token=…), with secret values hidden. */
function redactPairs(text: string): string {
  return text
    .split('&')
    .map((pair) => {
      const at = pair.indexOf('=');
      if (at < 0) return looksSecret(safeDecode(pair)) ? HIDDEN : pair;
      const k = safeDecode(pair.slice(0, at));
      const v = safeDecode(pair.slice(at + 1));
      return SECRET_NAME.test(k) || /key|token|sig/i.test(k) || looksSecret(v) || scrub(v) !== v ? `${pair.slice(0, at)}=${HIDDEN}` : pair;
    })
    .join('&');
}

/** decodeURIComponent that never throws (a stray % is kept as it is). */
function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '));
  } catch {
    return s;
  }
}

/** A URL without credentials: user info, secret-looking query and fragment values, and key-like path parts are hidden; the address itself stays. */
export function redactUrl(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return redactCommand(url);
  }
  if (u.username || u.password) {
    u.username = u.username ? HIDDEN : '';
    u.password = u.password ? HIDDEN : '';
  }
  const query = u.search.slice(1);
  const hash = u.hash.slice(1);
  // Path segments can carry a key too (e.g. .../mcp/<key>).
  const path = u.pathname
    .split('/')
    .map((seg) => (looksSecret(safeDecode(seg)) || scrub(safeDecode(seg)) !== safeDecode(seg) ? HIDDEN : seg))
    .join('/');
  // Put together by hand: URL setters would percent-encode the dots that mark what was hidden.
  return `${u.protocol}//${u.username ? `${u.username}${u.password ? `:${u.password}` : ''}@` : ''}${u.host}${path}${query ? `?${redactPairs(query)}` : ''}${hash ? `#${redactPairs(hash)}` : ''}`.replace(/%E2%80%A2/g, '•');
}
