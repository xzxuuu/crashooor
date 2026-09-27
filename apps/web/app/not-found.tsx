import Link from "next/link";

export default function NotFound() {
  return (
    <main className="mx-auto flex min-h-screen max-w-xl items-center justify-center px-4">
      <section className="panel p-6 text-center">
        <p className="eyebrow">Not found</p>
        <h1 className="mt-3 text-2xl font-semibold text-ink">That round is not available</h1>
        <Link className="button button-primary mt-5" href="/">
          Return to the table
        </Link>
      </section>
    </main>
  );
}
