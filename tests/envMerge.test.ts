import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ENV_WRITE_FN, envB64, envDefaults, mergeEnv, pinEnv } from "../app/services/EnvFile.js";

// flux_write_env (bash + awk) run for real on a fake site home: the same
// function a deploy runs on the server. /home/$SITE_USER is the temp folder,
// and chown is a no-op (there is no such user here).
function site() {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "flux-env-"));
    const env = path.join(home, "acme.test", ".env");
    fs.mkdirSync(path.dirname(env), { recursive: true });
    const deploy = (saved: string, defaults = envDefaults({ domain: "acme.test" })) => {
        const fn = ENV_WRITE_FN.replaceAll("/home/$SITE_USER/", home + "/");
        const script = `SUDO=""; SITE_USER=acme; DOMAIN=acme.test\nchown() { :; }\n${fn}\nflux_write_env "$1" "$1"`;
        return execFileSync("bash", ["-c", script, "bash", env], {
            env: { PATH: process.env.PATH, ENV_B64: envB64(saved), ENV_DEFAULTS_B64: Buffer.from(defaults).toString("base64") },
            encoding: "utf8",
        });
    };
    const read = () => fs.readFileSync(env, "utf8");
    const keysFile = () => fs.readFileSync(path.join(home, ".flux-env-acme.test.keys"), "utf8").split("\n").filter(Boolean);
    return { home, env, deploy, read, keysFile, cleanup: () => fs.rmSync(home, { recursive: true, force: true }) };
}
const keys = (text: string) => text.split("\n").map((l) => l.split("=")[0]).filter(Boolean);
const DEFAULTS = "REVERB_APP_ID=1\nREVERB_HOST=acme.test\n";

test("first deploy: Flux's keys win, server-only lines are kept, defaults are added once", () => {
    const s = site();
    try {
        fs.writeFileSync(s.env, "APP_KEY=server\nMAIL_HOST=smtp.server\nexport REDIS_URL=redis://x\n");
        const out = s.deploy("APP_KEY=flux\nAPP_ENV=production\n", DEFAULTS);
        const text = s.read();
        assert.match(text, /^APP_KEY=flux$/m);
        assert.doesNotMatch(text, /APP_KEY=server/);
        assert.match(text, /^MAIL_HOST=smtp\.server$/m);
        assert.match(text, /^export REDIS_URL=redis:\/\/x$/m);
        assert.match(text, /^REVERB_APP_ID=1$/m);
        assert.match(out, /Kept 2 key\(s\).*MAIL_HOST, REDIS_URL/);
        assert.match(out, /Added default keys: REVERB_APP_ID, REVERB_HOST/);
        assert.deepEqual(s.keysFile(), ["APP_KEY", "APP_ENV", "@defaults"]);
        assert.equal(fs.statSync(s.env).mode & 0o777, 0o600);
    } finally {
        s.cleanup();
    }
});

test("a key deleted in Flux is deleted on the server; server-only keys stay; defaults aren't re-added", () => {
    const s = site();
    try {
        fs.writeFileSync(s.env, "");
        s.deploy("APP_KEY=flux\nOLD_FLAG=1\n", DEFAULTS);
        fs.appendFileSync(s.env, "ADDED_ON_SERVER=yes\n");
        // The user removes OLD_FLAG in Flux, and deletes a default on purpose.
        fs.writeFileSync(s.env, s.read().replace("REVERB_HOST=acme.test\n", ""));
        s.deploy("APP_KEY=flux\n", DEFAULTS);
        const text = s.read();
        assert.doesNotMatch(text, /OLD_FLAG/);
        assert.match(text, /^ADDED_ON_SERVER=yes$/m);
        assert.doesNotMatch(text, /REVERB_HOST/, "defaults are only written once per site");
        assert.match(text, /^REVERB_APP_ID=1$/m);
    } finally {
        s.cleanup();
    }
});

test("without a keys file (older sites) nothing on the server is dropped", () => {
    const s = site();
    try {
        fs.writeFileSync(s.env, "OLD_FLAG=1\nAPP_KEY=server\n");
        s.deploy("APP_KEY=flux\n", DEFAULTS);
        assert.match(s.read(), /^OLD_FLAG=1$/m);
    } finally {
        s.cleanup();
    }
});

test("an empty saved environment leaves the file as it is", () => {
    const s = site();
    try {
        const original = "APP_KEY=server\nREVERB_APP_ID=9\nREVERB_HOST=x\n";
        fs.writeFileSync(s.env, original);
        const out = s.deploy("", DEFAULTS);
        assert.equal(s.read(), original);
        assert.match(out, /left as it is/);
    } finally {
        s.cleanup();
    }
});

test("multi-line quoted values move as one line group", () => {
    const s = site();
    try {
        const cert = 'TLS_CERT="-----BEGIN CERT-----\nMIIBxyz\nAPP_KEY=not-a-key\n-----END CERT-----"\n';
        fs.writeFileSync(s.env, "APP_KEY=server\n" + cert);
        s.deploy("APP_KEY=flux\n", DEFAULTS);
        const text = s.read();
        assert.ok(text.includes(cert), "the certificate is kept whole");
        assert.equal(text.match(/^APP_KEY=/gm)?.length, 2, "Flux's APP_KEY plus the line inside the certificate");
        assert.match(text, /^APP_KEY=flux$/m);
    } finally {
        s.cleanup();
    }
});

test("pinEnv and mergeEnv", () => {
    const pinned = pinEnv("A=1\nREVERB_SERVER_PORT=8080\n", { REVERB_SERVER_PORT: "8081", B: "2" });
    assert.equal(pinned.text, "A=1\nREVERB_SERVER_PORT=8081\nB=2\n");
    assert.deepEqual(pinned.changed, [{ key: "REVERB_SERVER_PORT", from: "8080", to: "8081" }, { key: "B", from: "", to: "2" }]);
    assert.deepEqual(pinEnv("", { A: "1" }), { text: "", changed: [] }, "an empty env stays empty");
    assert.deepEqual(keys(mergeEnv("A=1\r\nB=2\n\n", ["B=3", "C=4", "bad"])), ["A", "B", "C"]);
    assert.match(mergeEnv("A=1\nB=2\n", ["B=3"]), /^B=3$/m);
});
