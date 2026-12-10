/**
 * The connection settings for a database, written the way each kind of app
 * reads them. Laravel reads DB_*, Tylix DATABASE_*, most other stacks one
 * DATABASE_URL, Spring Boot SPRING_DATASOURCE_*, .NET a connection string and
 * WordPress define() lines in wp-config.php.
 *
 * Used by the Databases page (Connection details) and by "Add to site",
 * which merges the lines into the site's saved environment. Passwords are
 * generated URL-safe (letters, digits, "-" and "_"), so they go into a URL
 * or a connection string as they are.
 */

export type DbEngine = "mysql" | "postgres";

export const DB_ENGINES: { id: DbEngine; label: string; port: number }[] = [
    { id: "mysql", label: "MySQL", port: 3306 },
    { id: "postgres", label: "PostgreSQL", port: 5432 },
];

export const engineOf = (value: unknown): DbEngine => (value === "postgres" ? "postgres" : "mysql");
export const engineLabel = (engine: DbEngine) => (engine === "postgres" ? "PostgreSQL" : "MySQL");
const portOf = (engine: DbEngine) => (engine === "postgres" ? 5432 : 3306);

export interface EnvFormat {
    id: string;
    label: string;
    /** Lines for a .env file (WordPress's are PHP, so they can't be added to a site's environment). */
    env: boolean;
    engines: DbEngine[];
}

export const ENV_FORMATS: EnvFormat[] = [
    { id: "laravel", label: "Laravel (DB_*)", env: true, engines: ["mysql", "postgres"] },
    { id: "tylix", label: "Tylix (DATABASE_*)", env: true, engines: ["mysql", "postgres"] },
    { id: "url", label: "DATABASE_URL", env: true, engines: ["mysql", "postgres"] },
    { id: "spring", label: "Spring Boot", env: true, engines: ["mysql", "postgres"] },
    { id: "dotnet", label: ".NET connection string", env: true, engines: ["mysql", "postgres"] },
    { id: "wordpress", label: "WordPress (wp-config.php)", env: false, engines: ["mysql"] },
];

/**
 * The format a site type reads. DATABASE_URL is the default: Node (Prisma,
 * Drizzle, Knex), Next.js, Rails, Django (dj-database-url), FastAPI, Go and
 * Rust apps read it.
 */
export function formatForSiteType(type: string): string {
    if (type === "laravel" || type === "laravel-go" || type === "laravel-rust" || type === "php") return "laravel";
    if (type === "tylix" || type === "tylix-rust" || type === "tylix-go") return "tylix";
    if (type === "wordpress") return "wordpress";
    if (type === "java") return "spring";
    if (type === "dotnet") return "dotnet";
    return "url";
}

export interface Connection {
    engine: DbEngine;
    database: string;
    user: string;
    password: string;
    host?: string;
}

/** The settings as text in the given format (one per line). Unknown formats give DATABASE_URL. */
export function connectionText(format: string, c: Connection): string {
    const host = c.host ?? "127.0.0.1";
    const port = portOf(c.engine);
    const pg = c.engine === "postgres";

    switch (format) {
        case "laravel":
            return [
                `DB_CONNECTION=${pg ? "pgsql" : "mysql"}`,
                `DB_HOST=${host}`,
                `DB_PORT=${port}`,
                `DB_DATABASE=${c.database}`,
                `DB_USERNAME=${c.user}`,
                `DB_PASSWORD=${c.password}`,
            ].join("\n");
        case "tylix":
            return [
                `DATABASE_DRIVER=${pg ? "postgres" : "mysql"}`,
                `DATABASE_HOST=${host}`,
                `DATABASE_PORT=${port}`,
                `DATABASE_NAME=${c.database}`,
                `DATABASE_USER=${c.user}`,
                `DATABASE_PASSWORD=${c.password}`,
            ].join("\n");
        case "spring":
            return [
                `SPRING_DATASOURCE_URL=jdbc:${pg ? "postgresql" : "mysql"}://${host}:${port}/${c.database}`,
                `SPRING_DATASOURCE_USERNAME=${c.user}`,
                `SPRING_DATASOURCE_PASSWORD=${c.password}`,
            ].join("\n");
        case "dotnet":
            // The double underscore is how .NET reads ConnectionStrings:DefaultConnection from the environment.
            return pg
                ? `ConnectionStrings__DefaultConnection=Host=${host};Port=${port};Database=${c.database};Username=${c.user};Password=${c.password}`
                : `ConnectionStrings__DefaultConnection=Server=${host};Port=${port};Database=${c.database};User=${c.user};Password=${c.password}`;
        case "wordpress":
            return [
                `define( 'DB_NAME', '${c.database}' );`,
                `define( 'DB_USER', '${c.user}' );`,
                `define( 'DB_PASSWORD', '${c.password}' );`,
                `define( 'DB_HOST', '${host}' );`,
            ].join("\n");
        default:
            return `DATABASE_URL=${pg ? "postgresql" : "mysql"}://${c.user}:${c.password}@${host}:${port}/${c.database}`;
    }
}
