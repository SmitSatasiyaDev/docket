import { existsSync } from "node:fs";

if (existsSync(".env")) {
  process.loadEnvFile();
}

async function main() {
  const email = process.argv[2];
  if (!email) {
    console.error("Usage: pnpm make:admin <email>");
    process.exit(1);
  }

  const { normalizeEmail, promoteToAdmin } = await import(
    "@/lib/bootstrap-admin"
  );
  const updated = await promoteToAdmin(email);

  if (!updated) {
    // Emails are stored lower-cased, so say which spelling was looked up.
    console.error(`No user found with email: ${normalizeEmail(email)}`);
    process.exit(1);
  }

  console.log(`${updated.email} is now an Orbit admin.`);
  process.exit(0);
}

main().catch((error) => {
  console.error("Failed:", error);
  process.exit(1);
});
