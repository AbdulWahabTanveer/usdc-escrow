import hardhatKeystore from '@nomicfoundation/hardhat-keystore';
import hardhatViem from '@nomicfoundation/hardhat-viem';
import { configVariable, defineConfig } from 'hardhat/config';

export default defineConfig({
  plugins: [hardhatViem, hardhatKeystore],
  solidity: {
    profiles: {
      default: {
        version: '0.8.30',
        settings: { evmVersion: 'cancun', optimizer: { enabled: true, runs: 1000 } },
      },
    },
  },
  paths: { tests: { solidity: './test' } },
  networks: {
    localChain: { type: 'edr-simulated', chainId: 31337 },
    sepolia: {
      type: 'http',
      chainId: 11155111,
      url: configVariable('SEPOLIA_RPC_URL'),
      accounts: [configVariable('SEPOLIA_PRIVATE_KEY')],
    },
  },
  test: {
    solidity: {
      fuzz: { runs: 256 },
      invariant: { runs: 64, depth: 64, failOnRevert: true },
    },
  },
});
