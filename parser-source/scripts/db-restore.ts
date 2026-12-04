import path from "node:path";
import { restoreDatabase } from "../src/lib/db-maintenance";

const [source, flag, destination] = process.argv.slice(2);
if (!source || flag !== "--to" || !destination) {
  console.error("Usage: npm run db:restore -- backup.db --to data/restored-leadfind.db");
  process.exitCode = 1;
} else {
  const restored = restoreDatabase(path.resolve(source), path.resolve(destination));
  console.log(`Verified restored database: ${restored}`);
  console.log("Stop LEADFIND, then restart with LEADFIND_DB pointing to this new file.");
}
