// A local chain and the contracts on it, for the API tests and the demo. Needs `npm run build` first.
import { readFile } from 'node:fs/promises';
import { createHardhatRuntimeEnvironment } from 'hardhat/hre';
import { createTestClient, http, publicActions, walletActions, type Abi, type Address, type Hex } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { hardhat } from 'viem/chains';
import config from './hardhat.config.ts';

/** Hardhat's public test mnemonic. Anyone can spend from these accounts, so local chains only. */
const MNEMONIC = 'test test test test test test test test test test test junk';
const account = (addressIndex: number) => mnemonicToAccount(MNEMONIC, { addressIndex });

export const accounts = {
  owner: account(0),
  client: account(1),
  payee: account(2),
  arbiter: account(3),
  stranger: account(4),
};

export async function startLocalChain(options: { port: number; startAt?: Date; blockIntervalMs?: number }) {
  const hre = await createHardhatRuntimeEnvironment(config, {}, import.meta.dirname);
  const override = {
    mining: { auto: true, interval: options.blockIntervalMs ?? 0 },
    ...(options.startAt && { initialDate: options.startAt }),
  };
  const server = await hre.network.createServer(
    { network: 'localChain', override },
    '127.0.0.1',
    options.port,
  );
  await server.listen();
  return { rpcUrl: `http://127.0.0.1:${options.port}`, stop: () => server.close() };
}

export type LocalChain = ReturnType<typeof connect>;

export function connect(rpcUrl: string) {
  return createTestClient({
    mode: 'hardhat',
    chain: hardhat,
    transport: http(rpcUrl),
    cacheTime: 0,
    pollingInterval: 50,
  })
    .extend(publicActions)
    .extend(walletActions);
}

export async function deploy(chain: LocalChain, source: string, args: unknown[] = []): Promise<Address> {
  const name = source.split('/').at(-1)!;
  const file = new URL(`./artifacts/contracts/${source}.sol/${name}.json`, import.meta.url);
  const { abi, bytecode } = JSON.parse(await readFile(file, 'utf8')) as { abi: Abi; bytecode: Hex };
  const hash = await chain.deployContract({ abi, bytecode, args, account: accounts.owner });
  return (await chain.waitForTransactionReceipt({ hash })).contractAddress!;
}

/** A fresh token and an escrow with a 1% fee. */
export async function deployEscrow(chain: LocalChain) {
  const usdc = await deploy(chain, 'mocks/MockUSDC');
  const escrow = await deploy(chain, 'MilestoneEscrow', [usdc, accounts.owner.address, 100]);
  return { usdc, escrow, block: Number(await chain.getBlockNumber()) };
}
