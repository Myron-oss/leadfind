import { backupDatabase } from "../src/lib/db-maintenance";

try {
  process.loadEnvFile(".env.local");
} catch {
  // Переменные окружения необязательны.
}
console.log(backupDatabase());
