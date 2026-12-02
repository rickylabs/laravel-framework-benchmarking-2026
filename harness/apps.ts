import { dirname, fromFileUrl, resolve } from "jsr:@std/path@1";

export type DbKind = "mysql" | "postgres";

export interface IncrementalConfig {
  dir: string;
  kind: "rust" | "go" | "deno" | "ts" | "php" | "python" | "ruby";
  prepareCmd?: string[];
  cleanTarget?: string;
  buildCmd: string[];
  editCheckCmd: string[];
}

export interface AppSpec {
  id: string;
  label: string;
  category: "upstream" | "challenger" | "challenger-pg" | "canonical";
  db: DbKind;
  image: string;
  dockerfile: string;
  buildContext: string;
  port: number;
  proxyForwardedProto: "http" | "https";
  env: Record<string, string>;
  migrateCmd: string[] | null;
  tableNames: { authors: string; chirps: string };
  healthPath: string;
  requiresDbOnBoot: boolean;
  incremental?: IncrementalConfig;
}

export interface AppsConfig {
  apps: Record<string, AppSpec>;
}

export const REPO_ROOT = resolve(dirname(fromFileUrl(import.meta.url)), "..");

export async function loadApps(): Promise<Record<string, AppSpec>> {
  const path = resolve(REPO_ROOT, "harness/apps.json");
  const raw = await Deno.readTextFile(path);
  const parsed = JSON.parse(raw) as AppsConfig;
  return parsed.apps;
}

export async function getAppSpec(id: string): Promise<AppSpec> {
  const apps = await loadApps();
  const spec = apps[id];
  if (!spec) {
    throw new Error(
      `Unknown app '${id}'. Available: ${Object.keys(apps).join(", ")}`,
    );
  }
  return spec;
}

export function resolveAppIds(
  appArg: string,
  apps: Record<string, AppSpec>,
): string[] {
  if (
    appArg === "upstream" ||
    appArg === "canonical" ||
    appArg === "challenger" ||
    appArg === "challenger-pg"
  ) {
    return Object.values(apps).filter((a) => a.category === appArg).map((a) =>
      a.id
    );
  }
  if (appArg === "all") {
    return Object.keys(apps);
  }
  return appArg.split(",").map((s) => s.trim()).filter(Boolean);
}

export interface DbConnectionDetails {
  host: string;
  port: number;
  name: string;
  user: string;
  password: string;
  databaseUrl: string;
  mysql2Url: string;
}

export function renderEnv(
  templateEnv: Record<string, string>,
  db: DbConnectionDetails,
  appUrl: string,
): Record<string, string> {
  const replacements: Record<string, string> = {
    "{DATABASE_URL}": db.databaseUrl,
    "{MYSQL2_URL}": db.mysql2Url,
    "{DB_HOST}": db.host,
    "{DB_PORT}": String(db.port),
    "{DB_NAME}": db.name,
    "{DB_USER}": db.user,
    "{DB_PASSWORD}": db.password,
    "{APP_URL}": appUrl,
  };

  const resolved: Record<string, string> = {};
  for (const [key, value] of Object.entries(templateEnv)) {
    let out = value;
    for (const [token, val] of Object.entries(replacements)) {
      out = out.replaceAll(token, val);
    }
    resolved[key] = out;
  }
  return resolved;
}
