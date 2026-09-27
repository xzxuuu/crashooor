"use client";

export default function GlobalError({
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <html lang="en">
      <body>
        <main className="mx-auto flex min-h-screen max-w-3xl items-center justify-center px-4">
          <section className="panel w-full p-6" role="alert">
            <p className="eyebrow">crashooor</p>
            <h1 className="mt-3 text-2xl font-semibold text-ink">Unexpected application error</h1>
            <button className="button button-primary mt-5" type="button" onClick={reset}>
              Reload application
            </button>
          </section>
        </main>
      </body>
    </html>
  );
}
