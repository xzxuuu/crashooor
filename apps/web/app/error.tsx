"use client";

export default function ErrorPage({
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <main className="mx-auto flex min-h-screen max-w-3xl items-center justify-center px-4">
      <section className="panel w-full p-6" role="alert">
        <p className="eyebrow">Something went wrong</p>
        <h1 className="mt-3 text-2xl font-semibold text-ink">The table could not be rendered</h1>
        <p className="mt-2 text-sm text-ink-muted">
          Try reconnecting. Public round data remains unavailable until the client recovers.
        </p>
        <button className="button button-primary mt-5" type="button" onClick={reset}>
          Try again
        </button>
      </section>
    </main>
  );
}
