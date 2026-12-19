import { test } from "node:test";
import assert from "node:assert/strict";
import { createMask, parseEnv } from "../app/services/SecretMask.js";

const ENV = `
APP_NAME="Acme Shop"
APP_ENV=production
APP_URL=https://acme.test
APP_KEY=base64:q83vEjRWeJCrze8SNFZ4kKvN7xI0VniQq83vEjRWeJA=
DB_HOST=127.0.0.1
DB_PORT=3306
DB_DATABASE=acme_shop
DB_PASSWORD='p@ss w0rd#1'   # the live one
export STRIPE_SECRET=sk_live_abc123
DATABASE_URL=postgres://acme:hunter2secret@127.0.0.1:5432/acme
DATABASE_PASSWORD_TIMEOUT=10800
ConnectionStrings__Main=Server=db;User=acme;Password=dotnetpw99;
MAIL_PASSWORD="quo\\"ted-value"
PUSHER=AbCdEfGh1234567890AbCdEfGh12
VITE_MAPS_KEY=public-maps-key
REDIS_PASSWORD=null
CACHE_PASSWORD=secret
PRIVATE_KEY="-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASC
-----END PRIVATE KEY-----"
AFTER=still-read
`;
const mask = createMask([ENV], ["ghp_gittoken"]);

test("secret values are hidden wherever they turn up", () => {
    for (const secret of [
        "p@ss w0rd#1", encodeURIComponent("p@ss w0rd#1"), "sk_live_abc123", "hunter2secret", "dotnetpw99", 'quo"ted-value', 'quo\\"ted-value',
        "base64:q83vEjRWeJCrze8SNFZ4kKvN7xI0VniQq83vEjRWeJA=", "AbCdEfGh1234567890AbCdEfGh12", "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC", "ghp_gittoken",
    ]) {
        assert.equal(mask(`Error near "${secret}" (code 1)`), 'Error near "***" (code 1)', secret);
    }
});

test("ordinary values and output stay readable", () => {
    for (const line of [
        "Building Acme Shop for production at https://acme.test",
        "Connecting to 127.0.0.1:3306, database acme_shop",
        "cached 10800 modules, public-maps-key, still-read",
        "The secret is null",
        "added 512 packages in 3s",
        "src/parser.ts(3,1): error TS1005: Token: ';' expected",
        "APP_KEY was missing, so a new one was added to .env",
        "REVERB_PORT=8081",
        "  Local: http://localhost:5173/@vite/client",
        "git clone git@github.com:acme/shop.git",
    ]) assert.equal(mask(line), line);
});

test("assignments and URL passwords are hidden even when the value isn't in a .env", () => {
    const m = createMask([]);
    assert.equal(m("JWT_SECRET=abc"), "JWT_SECRET=***");
    assert.equal(m('export API_TOKEN="a b c" next'), 'export API_TOKEN="***" next');
    assert.equal(m("  'DB_PASSWORD' => 'x1',"), "  'DB_PASSWORD' => '***',");
    assert.equal(m('{"AWS_SECRET_ACCESS_KEY":"zz","REGION":"eu"}'), '{"AWS_SECRET_ACCESS_KEY":"***","REGION":"eu"}');
    assert.equal(m("redis://default:pw@cache:6379"), "redis://default:***@cache:6379");
});

test("the longer of two overlapping secrets is hidden whole", () => {
    const m = createMask(["A_SECRET=abcdef\nB_SECRET=abcdef-and-more\n"]);
    assert.equal(m("x abcdef-and-more y abcdef"), "x *** y ***");
});

test(".env parsing: quotes, comments, multi-line values", () => {
    const env = Object.fromEntries(parseEnv(ENV));
    assert.equal(env.DB_PASSWORD, "p@ss w0rd#1");
    assert.equal(env.STRIPE_SECRET, "sk_live_abc123");
    assert.equal(env.AFTER, "still-read");
    assert.match(env.PRIVATE_KEY, /^-----BEGIN[\s\S]+KEY-----$/);
    assert.deepEqual(parseEnv('BAD="never closed\nNEXT=1'), [["BAD", "never closed"], ["NEXT", "1"]]);
});
