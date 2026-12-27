import { Inject, Injectable } from '@nestjs/common';
import { escrowAbi, usdcAbi } from '@usdc-escrow/contracts/abi';
import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  defineChain,
  encodeFunctionData,
  http,
  type Abi,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';
import { CONFIG, type Config } from './config.js';
import { ApiError } from './errors.js';

export interface PreparedTransaction {
  chainId: number;
  to: Address;
  data: Hex;
  value: '0x0';
}

@Injectable()
export class Chain {
  readonly client: PublicClient;
  readonly escrow: { address: Address; abi: typeof escrowAbi };
  private tokenAddress?: Address;

  constructor(@Inject(CONFIG) private readonly config: Config) {
    this.client = createPublicClient({
      chain: defineChain({
        id: config.CHAIN_ID,
        name: `chain ${config.CHAIN_ID}`,
        nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
        rpcUrls: { default: { http: [config.RPC_URL] } },
      }),
      transport: http(config.RPC_URL, { timeout: 10_000 }),
      cacheTime: 0,
    });
    this.escrow = { address: config.ESCROW_ADDRESS, abi: escrowAbi };
  }

  async token(): Promise<{ address: Address; abi: typeof usdcAbi }> {
    this.tokenAddress ??= await this.client.readContract({ ...this.escrow, functionName: 'token' });
    return { address: this.tokenAddress, abi: usdcAbi };
  }

  /** Deadlines are compared with block time in the contract, so they are here too. */
  async now(): Promise<number> {
    return Number((await this.client.getBlock()).timestamp);
  }

  /**
   * Calldata for the user's wallet. It is simulated from their address first, so a call that would
   * revert comes back as a readable error and never reaches the wallet.
   */
  async prepare(
    account: Address,
    contract: { address: Address; abi: Abi | typeof escrowAbi | typeof usdcAbi },
    functionName: string,
    args: readonly unknown[],
  ): Promise<PreparedTransaction> {
    const call = { address: contract.address, abi: contract.abi as Abi, functionName, args };
    // Creating pulls USDC, so the reason for a revert can come from the token.
    const abi = [...escrowAbi, ...usdcAbi] as Abi;
    try {
      await this.client.simulateContract({ ...call, abi, account });
    } catch (error) {
      const revert =
        error instanceof BaseError && error.walk((e) => e instanceof ContractFunctionRevertedError);
      if (!(revert instanceof ContractFunctionRevertedError)) throw error;
      const reason = revert.data?.errorName ?? revert.reason ?? 'unknown';
      throw new ApiError(409, 'contract_would_revert', `The contract would reject this: ${reason}`, {
        contractError: reason,
        contractErrorArgs: revert.data?.args?.map(String) ?? [],
      });
    }
    return {
      chainId: this.config.CHAIN_ID,
      to: contract.address,
      data: encodeFunctionData(call),
      value: '0x0',
    };
  }
}
