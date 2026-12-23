import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPhases } from "../app/services/SiteProvisioner.js";
import { defaultDeployScript } from "../app/services/SiteDeployer.js";

// A Tylix build needs the environment (APP_URL, AUTH_SECRET), which can only be
// added once the site exists. Creating the site must not build or start it.

const site = (over: Record<string, unknown> = {}) =>
    ({
        id: 1, user_id: 1, team_id: 1, server_id: 1, source_control_id: 1,
        type: "tylix", domain: "acme.test", aliases: "[]", isolated_user: "acme",
        php_version: "8.4", port: 3001, repository: "acme/site", branch: "main",
        web_directory: "", app_directory: "", backend_directory: "",
        build_command: "npm run build", start_command: "npm start", install_deps: 1,
        ...over,
    }) as Parameters<typeof buildPhases>[0];
const source = { kind: "github", token: "ghp_test" };
const phase = (list: ReturnType<typeof buildPhases>, step: string) => list.find((p) => p.step === step);

test("creating a Tylix site clones it and sets up its service, but doesn't build or start it", () => {
    const phases = buildPhases(site(), source);
    assert.deepEqual(phases.map((p) => p.step), ["user", "clone", "install", "service", "webserver"]);
    assert.equal(phase(phases, "install")!.title, "Checking Node.js");
    assert.match(phase(phases, "install")!.script, /command -v npm[\s\S]*Node\.js isn't installed on this server/);
    for (const p of phases) assert.doesNotMatch(p.script, /npm ci|npm install|eval "\$2"/, p.title);

    const service = phase(phases, "service")!;
    assert.equal(service.title, "Creating the app service");
    assert.match(service.script, /systemctl enable "\$UNIT"/);
    assert.doesNotMatch(service.script, /systemctl restart/);
    assert.match(service.script, /add your \.env on the Deployment tab first/);
});

test("the first deploy installs and builds it", () => {
    const script = defaultDeployScript(site() as never);
    assert.match(script, /npm ci/);
    assert.match(script, /^npm run build$/m);
});

test("other types are set up as before", () => {
    for (const type of ["nextjs", "nodejs"]) {
        const phases = buildPhases(site({ type }), source);
        assert.deepEqual(phases.map((p) => p.step), ["user", "clone", "install", "build", "service", "webserver"], type);
        assert.match(phase(phases, "service")!.script, /systemctl restart "\$UNIT"/, type);
    }
    assert.equal(phase(buildPhases(site({ type: "tylix-go" }), source), "install")!.title, "Checking Node.js and Go");
    // No repository: nothing to install or run yet.
    assert.deepEqual(buildPhases(site({ source_control_id: 0, repository: "" }), null).map((p) => p.step), ["user", "webserver"]);
});
