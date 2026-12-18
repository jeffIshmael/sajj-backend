// Creates .env with random secrets. Never overwrites an existing one.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

if (existsSync(".env")) {
  console.log(".env already exists, so nothing was changed.");
} else {
  const password = randomBytes(9).toString("base64url");
  const text = readFileSync(".env.example", "utf8")
    .replace(/^ADMIN_PASSWORD=$/m, `ADMIN_PASSWORD=${password}`)
    .replace(/^APP_SECRET=$/m, `APP_SECRET=${randomBytes(32).toString("hex")}`);
  writeFileSync(".env", text, { mode: 0o600 });
  console.log("Created .env. Your admin email and password are in it (ADMIN_EMAIL, ADMIN_PASSWORD).");
}
