// Загружается ПЕРВЫМ импортом worker/index.ts: ES-модули выполняются в порядке
// импортов, поэтому .env.local применяется до модулей БД и браузера.
// Значения, уже заданные в окружении процесса, имеют приоритет над файлом.

export function loadLocalEnv(file = ".env.local"): boolean {
  try {
    process.loadEnvFile(file);
    return true;
  } catch {
    return false; // файла нет — работаем со значениями по умолчанию
  }
}

loadLocalEnv();
