export const LOCK_ID: number;
export const DEFAULT_DIR: string;
export const CREATE_TABLE: string;
export class MigrateError extends Error {}
export function planQueries(sql: string): string[];
export function readMigrations(dir?: string): { name: string; sql: string; checksum: string }[];
export function connectionSettings(url: string): {
  schema: string | undefined;
  sslmode: string;
  ssl: false | { rejectUnauthorized: boolean };
  connectionString: string;
};
export function migrate(options: {
  url: string;
  dir?: string;
  log?: (line: string) => void;
  lockTimeoutMs?: number;
}): Promise<string[]>;
export function status(options: { url: string; dir?: string }): Promise<{
  applied: string[];
  pending: string[];
  failed: string[];
  missing: string[];
  changed: string[];
}>;
