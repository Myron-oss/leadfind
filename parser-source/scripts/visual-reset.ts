import { backupDatabase } from "../src/lib/db-maintenance";
import { getDb } from "../src/lib/db";
import { resetVisibleResults } from "../src/lib/visual-reset";

try { process.loadEnvFile(".env.local"); } catch { /* Необязательная конфигурация. */ }

// Пользователь запускает сброс явно. Копия проверяется до изменения рабочей БД.
const backup = backupDatabase();
try {
  const result = resetVisibleResults();
  console.log(JSON.stringify({ backup, ...result }, null, 2));
} finally { getDb().close(); }
