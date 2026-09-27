"use client";

import { useWallet } from "@solana/wallet-adapter-react";
import { useWalletModal } from "@solana/wallet-adapter-react-ui";
import { shortAddress } from "@/lib/format/amount";

export function WalletButton() {
  const wallet = useWallet();
  const modal = useWalletModal();
  if (wallet.connecting)
    return (
      <button className="button button-quiet" type="button" disabled>
        Connecting…
      </button>
    );
  if (wallet.connected && wallet.publicKey) {
    return (
      <div className="flex items-center gap-2">
        <button
          className="button button-quiet"
          type="button"
          onClick={() => void wallet.disconnect()}
          aria-label={`Disconnect ${shortAddress(wallet.publicKey.toBase58(), 5)}`}
        >
          {shortAddress(wallet.publicKey.toBase58(), 5)}
        </button>
      </div>
    );
  }
  return (
    <button className="button button-primary" type="button" onClick={() => modal.setVisible(true)}>
      Connect wallet
    </button>
  );
}
