import { handle, idParam } from "@/lib/api";
import { checkClientPhone } from "@/lib/telegram-phone";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

// Ставит проверку номера в очередь моста и сразу отвечает. Проверку выполняет
// очередь моста отдельно (не чаще раза в 3 с); свежий результат берётся из кеша.
export const POST = (req: Request, { params }: Ctx) =>
  handle(async () => {
    const text = await req.text();
    let input: unknown = {};
    if (text.trim()) {
      try {
        input = JSON.parse(text);
      } catch {
        input = null;
      }
    }
    return checkClientPhone(idParam((await params).id), input);
  });
