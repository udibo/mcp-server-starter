import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const example = readFileSync(".env.example", "utf8");
const settings = example.replace(
  /^SESSION_SECRET=$/m,
  () => `SESSION_SECRET=${randomBytes(32).toString("base64url")}`,
);

try {
  writeFileSync(".env", settings, { flag: "wx", mode: 0o600 });
  process.stdout.write(
    "Created .env. Fill in your tenant settings and check DATABASE_URL before running pnpm db:migrate.\n",
  );
} catch (error) {
  if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
  process.stdout.write("Kept your existing .env. Compare it with .env.example for new settings.\n");
}
