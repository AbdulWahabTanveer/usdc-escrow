import type { Address, EIP1193Provider } from 'viem';

/**
 * Wallets for the local demo, so nobody has to load test keys into MetaMask. They announce themselves
 * through EIP-6963 like an extension does, and pass every request to the Hardhat node, which holds
 * the keys of its public test accounts. The rest of the page can't tell the difference.
 */
export function announceLocalWallets(wallets: Record<string, Address>, rpcUrl: string): void {
  for (const [name, address] of Object.entries(wallets)) {
    const info = {
      uuid: crypto.randomUUID(),
      name: `Local ${name}`,
      rdns: `local.${name}`,
      icon: 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"/>',
    };
    const detail = Object.freeze({ info, provider: provider(address, rpcUrl) });
    const announce = () => window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail }));
    window.addEventListener('eip6963:requestProvider', announce);
    announce();
  }
}

function provider(address: Address, rpcUrl: string): EIP1193Provider {
  const request = async ({ method, params }: { method: string; params?: unknown }) => {
    if (method === 'eth_requestAccounts') sessionStorage.setItem(address, 'connected');
    if (method === 'eth_requestAccounts' || method === 'eth_accounts') {
      return sessionStorage.getItem(address) ? [address] : [];
    }
    const response = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: params ?? [] }),
    });
    const { result, error } = (await response.json()) as { result: unknown; error?: { message: string } };
    if (error) throw new Error(error.message);
    return result;
  };
  return { request, on: () => undefined, removeListener: () => undefined } as unknown as EIP1193Provider;
}
