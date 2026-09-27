export default function Loading() {
  return (
    <main className="mx-auto flex min-h-screen max-w-7xl items-center justify-center px-4">
      <div className="panel w-full max-w-md p-6 text-center" aria-busy="true" aria-live="polite">
        <p className="eyebrow">crashooor</p>
        <h1 className="mt-3 text-xl font-semibold text-ink">Loading the live table</h1>
        <p className="mt-2 text-sm text-ink-muted">
          Connecting to public round and bankroll services.
        </p>
      </div>
    </main>
  );
}
