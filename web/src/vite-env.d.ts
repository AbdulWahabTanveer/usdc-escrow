interface ImportMetaEnv {
  readonly VITE_ESCROW_ADDRESS: `0x${string}`;
  readonly VITE_CHAIN_ID?: string;
  readonly VITE_RPC_URL?: string;
  /** JSON of name to address. Local demo only. */
  readonly VITE_LOCAL_WALLETS?: string;
}
