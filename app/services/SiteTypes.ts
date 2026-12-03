/**
 * The site types the deployer can create. One place for labels, defaults and
 * runtime kind, so the validator, controller, provisioner and the create form
 * (via GET /api/site-types) all agree.
 *
 *   php     PHP-FPM pool per site (laravel, php, wordpress)
 *   node    one Node process behind an nginx proxy (tylix, nextjs, nuxt, nodejs)
 *   mern    React build served by nginx + Node API on a port, /api proxied
 *   static  files served by nginx, optionally built first (angular, vue, static)
 *   python  virtualenv + gunicorn/uvicorn on a port behind an nginx proxy (fastapi, django)
 *   java    a built jar (Maven or Gradle) on a port behind an nginx proxy (java)
 *   go      a binary built with go build, on a port behind an nginx proxy (go)
 *   ruby    Bundler gems + puma (or any Rack server) on a port behind an nginx proxy (ruby)
 *   dotnet  dotnet publish output on a port behind an nginx proxy (dotnet)
 *   rust    a binary built with cargo build --release, on a port behind an nginx proxy (rust, tylix-rust)
 *   docker  a container (Dockerfile or docker compose) published on 127.0.0.1:<port>
 *           behind an nginx proxy. Docker owns the process, so there is no systemd
 *           app service and no start command.
 */

export type Runtime =
    | "php"
    | "node"
    | "mern"
    | "static"
    | "python"
    | "java"
    | "go"
    | "ruby"
    | "dotnet"
    | "rust"
    | "docker";

export interface SiteTypeDefaults {
    web_directory: string;
    app_directory: string;
    backend_directory: string;
    build_command: string;
    start_command: string;
}

export interface SiteTypeInfo {
    id: string;
    label: string;
    description: string;
    runtime: Runtime;
    usesRepository: boolean;
    defaults: SiteTypeDefaults;
}

const blank: SiteTypeDefaults = {
    web_directory: "",
    app_directory: "",
    backend_directory: "",
    build_command: "",
    start_command: "",
};

const defaults = (over: Partial<SiteTypeDefaults>): SiteTypeDefaults => ({ ...blank, ...over });

export const SITE_TYPES: SiteTypeInfo[] = [
    {
        id: "tylix",
        label: "Tylix",
        description: "A Tylix app: built, then run as a service behind nginx.",
        runtime: "node",
        usesRepository: true,
        defaults: defaults({ build_command: "npm run build", start_command: "npm start" }),
    },
    {
        // A Tylix app with backend: "rust" (create-tylix --backend rust).
        // tylix build compiles the pages, then cargo builds one release binary
        // with them inside; tylix start runs it. Runtime "rust": the first
        // deploy does the build (nothing is started at creation), and the
        // deploy script keeps cargo's output in a cache shared by releases.
        id: "tylix-rust",
        label: "Tylix (Rust)",
        description:
            "A Tylix app with backend: \"rust\": tylix build compiles the pages and one release binary with cargo, run as a service behind nginx. Needs Node.js and Rust on the server.",
        runtime: "rust",
        usesRepository: true,
        defaults: defaults({ build_command: "npm run build", start_command: "npm start" }),
    },
    {
        id: "laravel",
        label: "Laravel",
        description: "Laravel with its own PHP-FPM pool. Web root is public/.",
        runtime: "php",
        usesRepository: true,
        defaults: defaults({ web_directory: "public" }),
    },
    {
        id: "php",
        label: "PHP",
        description: "Plain PHP site with its own PHP-FPM pool.",
        runtime: "php",
        usesRepository: true,
        defaults: defaults({}),
    },
    {
        id: "nodejs",
        label: "Node.js (npm)",
        description: "Any Node app started with an npm script, proxied by nginx.",
        runtime: "node",
        usesRepository: true,
        defaults: defaults({ start_command: "npm start" }),
    },
    {
        id: "nextjs",
        label: "Next.js",
        description: "Next.js: built, then run as a service behind nginx.",
        runtime: "node",
        usesRepository: true,
        defaults: defaults({ build_command: "npm run build", start_command: "npm start" }),
    },
    {
        id: "nuxt",
        label: "Nuxt",
        description: "Nuxt (server rendered): built, then run by Node as a service behind nginx. Listens on $PORT.",
        runtime: "node",
        usesRepository: true,
        defaults: defaults({
            build_command: "npm run build",
            start_command: "HOST=127.0.0.1 node .output/server/index.mjs",
        }),
    },
    {
        id: "fastapi",
        label: "FastAPI",
        description: "FastAPI in its own virtualenv, run by uvicorn as a service behind nginx.",
        runtime: "python",
        usesRepository: true,
        defaults: defaults({
            start_command: ".venv/bin/uvicorn main:app --host 127.0.0.1 --port $PORT --proxy-headers --forwarded-allow-ips 127.0.0.1",
        }),
    },
    {
        id: "django",
        label: "Django",
        description: "Django in its own virtualenv, run by gunicorn behind nginx. nginx serves /static/ from STATIC_ROOT.",
        runtime: "python",
        usesRepository: true,
        defaults: defaults({
            web_directory: "staticfiles",
            build_command: ".venv/bin/python manage.py migrate --noinput && .venv/bin/python manage.py collectstatic --noinput",
            start_command: ".venv/bin/gunicorn config.wsgi:application --bind 127.0.0.1:$PORT --workers 3",
        }),
    },
    {
        id: "java",
        label: "Java API (Spring Boot)",
        description: "A Java API built with Maven or Gradle and run as a jar service behind nginx.",
        runtime: "java",
        usesRepository: true,
        defaults: defaults({
            start_command: "java -Xmx512m -jar target/*.jar --server.port=$PORT",
        }),
    },
    {
        id: "go",
        label: "Go",
        description:
            "A Go app built on the server with go build (plus npm run build when there's a package.json) and run as a service behind nginx. Listen on $PORT. Laravel-style Go apps get their migrations run on every deploy; use ./app serve as the start command.",
        runtime: "go",
        usesRepository: true,
        defaults: defaults({
            build_command: "go build -o app .",
            start_command: "./app",
        }),
    },
    {
        id: "ruby",
        label: "Ruby (Rails / Rack)",
        description: "A Ruby app with gems installed by Bundler, run by puma as a service behind nginx.",
        runtime: "ruby",
        usesRepository: true,
        defaults: defaults({
            start_command: "bundle exec puma -b tcp://127.0.0.1:$PORT -e production",
        }),
    },
    {
        id: "dotnet",
        label: ".NET (ASP.NET Core)",
        description: "An ASP.NET Core app published with dotnet publish and run as a service behind nginx.",
        runtime: "dotnet",
        usesRepository: true,
        defaults: defaults({
            build_command: "dotnet publish -c Release -o publish",
            start_command: "dotnet publish/YourApp.dll --urls http://127.0.0.1:$PORT",
        }),
    },
    {
        id: "rust",
        label: "Rust",
        description:
            "A Rust app built with cargo build --release (plus npm run build when there's a package.json) and run as a service behind nginx. It must listen on $PORT: pass it in the start command if your framework doesn't read it (laravel-rust: ./target/release/your-app serve --port $PORT).",
        runtime: "rust",
        usesRepository: true,
        defaults: defaults({
            build_command: "cargo build --release",
            start_command: "./target/release/your-app",
        }),
    },
    {
        id: "docker",
        label: "Docker",
        description:
            "Any app with a Dockerfile or compose file. One-click deploy builds the image and swaps the container. The app listens on $PORT, published on 127.0.0.1 behind nginx.",
        runtime: "docker",
        usesRepository: true,
        defaults: defaults({}),
    },
    {
        id: "wordpress",
        label: "WordPress",
        description: "Downloads the latest WordPress and creates its database.",
        runtime: "php",
        usesRepository: false,
        defaults: defaults({}),
    },
    {
        id: "mern",
        label: "MERN",
        description: "React client (client/) served by nginx, Node API (server/) on a port.",
        runtime: "mern",
        usesRepository: true,
        defaults: defaults({
            app_directory: "client",
            backend_directory: "server",
            build_command: "npm run build",
            start_command: "npm start",
        }),
    },
    {
        id: "angular",
        label: "Angular",
        description: "Angular app built on the server and served as a single-page app.",
        runtime: "static",
        usesRepository: true,
        defaults: defaults({ build_command: "npm run build" }),
    },
    {
        id: "vue",
        label: "Vue",
        description: "Vue (Vite) app built on the server and served as a single-page app.",
        runtime: "static",
        usesRepository: true,
        defaults: defaults({ build_command: "npm run build" }),
    },
    {
        id: "static",
        label: "Static HTML",
        description: "Plain files served by nginx.",
        runtime: "static",
        usesRepository: true,
        defaults: defaults({}),
    },
];

export const PHP_VERSIONS = ["8.1", "8.2", "8.3", "8.4", "8.5"];

/** Runtimes that run a process on a port behind an nginx proxy (mern's API and docker included). */
const APP_RUNTIMES: Runtime[] = ["node", "mern", "python", "java", "go", "ruby", "dotnet", "rust", "docker"];

export function getType(id: string): SiteTypeInfo | undefined {
    return SITE_TYPES.find((t) => t.id === id);
}

export const isPhp = (id: string) => getType(id)?.runtime === "php";

export const isPython = (id: string) => getType(id)?.runtime === "python";

export const isJava = (id: string) => getType(id)?.runtime === "java";

/** Docker sites: Docker owns the process, so there is no app-<user> systemd service. */
export const isDocker = (id: string) => getType(id)?.runtime === "docker";

/** Single-page apps: nginx falls back to /index.html for unknown paths. */
export const isSpa = (id: string) => id === "angular" || id === "vue";

export const isAppRuntime = (runtime: Runtime) => APP_RUNTIMES.includes(runtime);

/** Types that run a process on a port (node, mern API, python, java, go, ruby, dotnet, rust, docker). */
export const needsPort = (id: string) => {
    const runtime = getType(id)?.runtime;
    return runtime !== undefined && isAppRuntime(runtime);
};
/**
 * The binary a Go site runs, relative to its app folder, from the start
 * command: "./app serve" -> "app", "exec ./bin/server" -> "bin/server".
 * "app" (what the default build command writes) when it can't tell.
 * Only names made of safe characters are returned, since they go into bash.
 */
export function goBinaryOf(startCommand: unknown): string {
    const m = /^\s*(?:exec\s+)?\.\/([A-Za-z0-9._\/-]+)/.exec(String(startCommand ?? ""));
    const name = m?.[1] ?? "";
    return name && !name.split("/").includes("..") ? name : "app";
}
