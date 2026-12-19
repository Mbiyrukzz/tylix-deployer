/**
 * Whether this process may run background loops (the deploy queue, alerts).
 * Yes, except in a tylix CLI tool (routes, check, migrate, build, make:*,
 * channels:work...), which loads the routes and so the loops, but must never
 * start work and then exit in the middle of it.
 */
export function mayRunBackgroundWork(): boolean {
    const script = String(process.argv[1] ?? "");
    const viaCli = /[\\/]@tylix[\\/]cli[\\/]src[\\/]index\.js$|[\\/]tylix$/.test(script);
    const command = process.argv.slice(2).find((a) => !a.startsWith("-")) ?? "";
    return !viaCli || ["dev", "start", "queue:work", "schedule:work"].includes(command);
}
