import { startLocalChain } from '@usdc-escrow/contracts/local';
import 'vitest';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  interface ProvidedContext {
    rpcUrl: string;
  }
}

export default async function setup(project: TestProject) {
  const { rpcUrl, stop } = await startLocalChain({ port: 8547 });
  project.provide('rpcUrl', rpcUrl);
  return stop;
}
