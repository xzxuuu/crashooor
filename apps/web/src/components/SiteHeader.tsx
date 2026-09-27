"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { ConnectionBadge } from "@/components/ConnectionBadge";
import { NetworkSelector } from "@/components/wallet/NetworkSelector";
import { WalletButton } from "@/components/wallet/WalletButton";

const links = [
  { href: "/", label: "Play" },
  { href: "/bankroll", label: "Bankroll" },
  { href: "/activity", label: "Activity" },
  { href: "/verify", label: "Verify" },
  { href: "/settings", label: "Settings" },
];

export function SiteHeader() {
  const pathname = usePathname();
  return (
    <header className="sticky top-0 z-40 border-b border-hairline bg-void/70 backdrop-blur-xl">
      <div className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-magenta/60 to-transparent" />
      <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6 lg:px-8">
        <div className="flex items-center gap-6">
          <Link className="flex items-center gap-2.5" href="/" aria-label="crashooor home">
            <span className="brand-mark">C</span>
            <span className="readout text-sm font-bold tracking-[0.34em] text-ink">CRASHOOOR</span>
          </Link>
          <nav aria-label="Primary navigation" className="hidden items-center gap-1 md:flex">
            {links.map((link) => {
              const active = link.href === "/" ? pathname === "/" : pathname.startsWith(link.href);
              return (
                <Link
                  key={link.href}
                  className="nav-link text-ink-muted hover:bg-magenta/5 hover:text-ink"
                  data-active={active}
                  href={link.href}
                >
                  {link.label}
                </Link>
              );
            })}
          </nav>
        </div>
        <div className="flex items-center gap-2 sm:gap-3">
          <ConnectionBadge />
          <NetworkSelector />
          <WalletButton />
        </div>
      </div>
      <nav
        aria-label="Mobile navigation"
        className="nav-scroll mx-auto flex max-w-7xl gap-1 overflow-x-auto px-4 pb-3 md:hidden sm:px-6"
      >
        {links.map((link) => {
          const active = link.href === "/" ? pathname === "/" : pathname.startsWith(link.href);
          return (
            <Link
              key={link.href}
              className="nav-link text-ink-muted hover:bg-magenta/5 hover:text-ink"
              data-active={active}
              href={link.href}
            >
              {link.label}
            </Link>
          );
        })}
      </nav>
    </header>
  );
}
