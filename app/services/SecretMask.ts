/**
 * Hides secrets in a deployment's output before it is stored or shown. A build
 * that prints its environment (a failed config check, `env`, a stack trace with
 * a connection string) would otherwise leave passwords and keys in the log for
 * good, and a failed deploy's reason is also sent out in alerts.
 *
 * Hidden:
 *   - values given as secrets (the Git token)
 *   - values in the site's .env that are secret: by the name of their key
 *     (PASSWORD, SECRET, TOKEN, KEY...), the password inside a connection
 *     string, or text that looks like a generated key
 *   - KEY=value lines whose key is named like a secret, and passwords in URLs,
 *     whatever the value is
 *
 * Left readable: the other .env values (APP_ENV, DB_HOST, ports...) and values
 * under six characters. Hiding "production" or "3000" everywhere would ruin
 * the log without protecting anything.
 */

const HIDDEN = "***";
const MIN_LENGTH = 6;

/** Keys whose value is a secret, matched on whole words: MONKEY_NAME isn't a KEY. */
const SECRET_WORD =
    /(^|_)(\w*SECRETS?|\w*PASSWORD|PASSWD|PASSPHRASE|PASS|PWD|\w*TOKENS?|\w*APIKEY|KEYS?|CREDENTIALS?|PRIVATE|SALT|DSN|WEBHOOK)(_|$)/;
/** ...unless the key only describes one (PASSWORD_TIMEOUT, SSL_KEY_PATH). */
const ABOUT_A_SECRET = /_(PREFIX|DRIVER|TTL|TIMEOUT|LIFETIME|EXPIRE|EXPIRES|EXPIRY|EXPIRATION|LENGTH|PATH|FILE|DIR|BROKER|TABLE|ALGORITHM|ALGO|ROUNDS)$/;
/** Built into the front end, so everyone can read them anyway. */
const PUBLIC_KEY = /^(VITE|NEXT_PUBLIC|NUXT_PUBLIC|REACT_APP|PUBLIC|EXPO_PUBLIC)_/;

/** Ordinary words that are sometimes a placeholder value, and appear all over logs. */
const COMMON = new Set([
    "production", "development", "staging", "testing", "default", "password", "secret", "enabled", "disabled",
    "localhost", "laravel", "postgres", "example", "changeme", "database", "sqlite",
]);

export const isSecretKey = (key: string) => {
    const k = key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[^A-Za-z0-9]+/g, "_").toUpperCase();
    return SECRET_WORD.test(k) && !ABOUT_A_SECRET.test(k) && !PUBLIC_KEY.test(k);
};

/** A generated key: long hex, or long mixed letters and digits without separators. */
export const looksGenerated = (v: string) =>
    /^[a-f0-9]{32,}$/i.test(v) || (/^[A-Za-z0-9+/=_]{24,}$/.test(v) && /[a-z]/.test(v) && /[A-Z]/.test(v) && /\d/.test(v));

/** The [key, value] pairs of a .env file. Quoted values may span lines. */
export function parseEnv(text: string): [string, string][] {
    const out: [string, string][] = [];
    const lines = text.replace(/\r\n?/g, "\n").split("\n");

    for (let i = 0; i < lines.length; i++) {
        const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/.exec(lines[i]);
        if (!m) continue;
        let value = m[2];
        const quote = value[0];

        if (quote === '"' || quote === "'") {
            // The closing quote: the next one that isn't escaped (only " can be).
            const end = (t: string) => {
                for (let at = 1; at < t.length; at++) {
                    if (quote === '"' && t[at] === "\\") at++;
                    else if (t[at] === quote) return at;
                }
                return -1;
            };
            let last = i;
            let whole = value;
            while (end(whole) < 0 && last + 1 < lines.length) whole += "\n" + lines[++last];
            if (end(whole) >= 0) {
                value = whole.slice(1, end(whole));
                i = last;
            } else {
                value = value.slice(1); // never closed: just this line
            }
        } else {
            value = value.replace(/\s+#.*$/, "").trim();
        }
        out.push([m[1], value]);
    }
    return out;
}

/** The passwords inside connection strings: scheme://user:PASSWORD@host and ...;Password=PASSWORD;... */
function embeddedPasswords(value: string): string[] {
    const out: string[] = [];
    const url = /^[a-z][a-z0-9+.-]*:\/\/[^/?#\s]*?:([^/?#\s]+)@/i.exec(value);
    if (url) out.push(url[1]);
    for (const m of value.matchAll(/(?:^|[;?&\s])(?:password|pwd|secret|accountkey|sharedaccesskey)=([^;&\s]+)/gi)) out.push(m[1]);
    return out;
}

/** The values in a .env that must not appear in a log. */
export function secretValues(envText: string): string[] {
    const found = new Set<string>();

    const add = (value: string) => {
        const v = value.trim();
        // A reference such as ${DB_PASSWORD}: the key it names has the value.
        if (v.includes("${")) return;
        if (v.length < MIN_LENGTH || COMMON.has(v.toLowerCase()) || /^(true|false|null|none)$/i.test(v)) return;
        found.add(v);
        // The same value as it appears in a URL or in JSON.
        try {
            found.add(encodeURIComponent(v));
            const plain = decodeURIComponent(v);
            if (plain.length >= MIN_LENGTH) found.add(plain);
        } catch {
            // not URL-encoded
        }
        found.add(JSON.stringify(v).slice(1, -1));
    };

    for (const [key, raw] of parseEnv(envText)) {
        // As written, and with the escapes of a double-quoted value read.
        const read = raw.replace(/\\n/g, "\n").replace(/\\(["\\$])/g, "$1");
        for (const value of new Set([raw, read])) {
            for (const password of embeddedPasswords(value)) add(password);
            if (!isSecretKey(key) && !looksGenerated(value)) continue;
            // The log is masked line by line, so each line of a private key counts on its own.
            if (value.includes("\n")) {
                for (const line of value.split("\n")) if (line.trim().length >= 16 && !/^-----/.test(line.trim())) add(line);
            } else {
                add(value);
            }
        }
    }
    return [...found];
}

const ASSIGNMENT = /(^|[\s"'{,(])((?:export\s+)?["']?([A-Za-z_][A-Za-z0-9_.-]*)["']?\s*(?:=>|[=:])\s*)("[^"]*"|'[^']*'|[^\s"',;)}]+)/g;
const URL_PASSWORD = /\b([a-z][a-z0-9+.-]*:\/\/[^\s:@/]*:)[^\s@/]+@/gi;

export type Mask = (text: string) => string;

/**
 * A function that hides the secrets of these .env files, and `always`, in text.
 * Secrets that contain each other are replaced longest first.
 */
export function createMask(envTexts: string[], always: string[] = []): Mask {
    const values = new Set(always.filter((v) => v !== ""));
    for (const text of envTexts) for (const v of secretValues(text)) values.add(v);

    const escaped = [...values].sort((a, b) => b.length - a.length).map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    const known = escaped.length > 0 ? new RegExp(escaped.join("|"), "g") : null;

    return (text) => {
        const out = known ? text.replace(known, HIDDEN) : text;
        return out
            .replace(URL_PASSWORD, `$1${HIDDEN}@`)
            .replace(ASSIGNMENT, (all, before: string, head: string, key: string, value: string) => {
                // Only names written like environment variables: "Token: expected }" is a compiler talking.
                if (!/^[A-Z][A-Z0-9_]*$/.test(key) || !isSecretKey(key)) return all;
                const quote = value[0] === '"' || value[0] === "'" ? value[0] : "";
                return `${before}${head}${quote}${HIDDEN}${quote}`;
            });
    };
}
