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

/** Hide secret-looking parts of one string (an argument, a header line, a command). */
function redactWord(word: string): string {
  // NAME=value and --name=value
  const eq = /^(-{0,2}[A-Za-z0-9_.-]+)=(.*)$/s.exec(word);
  if (eq) {
    const [, name, value] = eq as unknown as [string, string, string];
    if (SECRET_NAME.test(name.replace(/^-+/, '')) || looksSecret(value)) return `${name}=${HIDDEN}`;
    return word;
  }
  if (/^Bearer\s+\S+/i.test(word)) return `Bearer ${HIDDEN}`;
  return looksSecret(word) ? HIDDEN : word;
}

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
    hideNext = /^-{1,2}[A-Za-z0-9_.-]+$/.test(a) && SECRET_NAME.test(a.replace(/^-+/, ''));
    out.push(redactWord(a));
  }
  return out;
}

export function redactCommand(command: string): string {
  return command
    .split(/(\s+)/)
    .map((part) => (/^\s+$/.test(part) ? part : redactWord(part)))
    .join('');
}

/** A URL without credentials: user info and secret-looking query values are hidden; the address itself stays. */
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
  for (const [k, v] of [...u.searchParams]) {
    if (SECRET_NAME.test(k) || /key|token|sig/i.test(k) || looksSecret(v)) u.searchParams.set(k, HIDDEN);
  }
  // Path segments can carry a key too (e.g. .../mcp/<key>).
  u.pathname = u.pathname
    .split('/')
    .map((seg) => (looksSecret(decodeURIComponent(seg)) ? encodeURIComponent(HIDDEN) : seg))
    .join('/');
  return u.toString().replace(/%E2%80%A2/g, '•');
}
