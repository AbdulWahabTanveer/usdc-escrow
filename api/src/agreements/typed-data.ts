import type { Address, TypedDataDomain } from 'viem';

/** The same shape JSON clients get, with the big numbers as strings (see ./agreements.controller.ts). */
export function permitTypedData(
  domain: TypedDataDomain,
  message: { owner: Address; spender: Address; value: bigint; nonce: bigint; deadline: number },
) {
  return {
    domain,
    types: {
      Permit: [
        { name: 'owner', type: 'address' },
        { name: 'spender', type: 'address' },
        { name: 'value', type: 'uint256' },
        { name: 'nonce', type: 'uint256' },
        { name: 'deadline', type: 'uint256' },
      ],
    },
    primaryType: 'Permit',
    message: { ...message, deadline: BigInt(message.deadline) },
  } as const;
}

export function cancelTypedData(
  chainId: number,
  verifyingContract: Address,
  message: {
    agreementId: bigint;
    payeeAmount: bigint;
    clientAmount: bigint;
    nonce: bigint;
    deadline: number;
  },
) {
  return {
    domain: { name: 'MilestoneEscrow', version: '1', chainId, verifyingContract },
    types: {
      MutualCancel: [
        { name: 'agreementId', type: 'uint256' },
        { name: 'payeeAmount', type: 'uint256' },
        { name: 'clientAmount', type: 'uint256' },
        { name: 'nonce', type: 'uint256' },
        { name: 'deadline', type: 'uint256' },
      ],
    },
    primaryType: 'MutualCancel',
    message: { ...message, deadline: BigInt(message.deadline) },
  } as const;
}
