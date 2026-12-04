// Озвучивание смены состояния для скринридеров. Визуально скрыт, но не aria-hidden.

export function LiveRegion({ message }: { message: string }) {
  return (
    <span role="status" aria-live="polite" aria-atomic="true" className="sr-only">
      {message}
    </span>
  );
}
