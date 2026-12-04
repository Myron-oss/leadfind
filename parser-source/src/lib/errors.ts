/** Ошибка API с понятным сообщением и действием для пользователя. */
export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
    public action?: string,
  ) {
    super(message);
  }
}
