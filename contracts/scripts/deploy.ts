// hardhat run scripts/deploy.ts --network sepolia
import { network } from 'hardhat';
import { getAddress } from 'viem';

const token = process.env.TOKEN_ADDRESS;
const owner = process.env.OWNER_ADDRESS;
const feeBps = Number(process.env.FEE_BPS ?? 100);
if (!token || !owner) throw new Error('Set TOKEN_ADDRESS (USDC on this chain) and OWNER_ADDRESS');

const { viem } = await network.create();
const publicClient = await viem.getPublicClient();
const escrow = await viem.deployContract('MilestoneEscrow', [getAddress(token), getAddress(owner), feeBps]);
console.log(`MilestoneEscrow ${escrow.address}, block ${await publicClient.getBlockNumber()}`);
