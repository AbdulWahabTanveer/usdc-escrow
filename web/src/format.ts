import { formatUnits } from 'viem';

/** "1500500000" to "1,500.50". Works on the string, so no amount goes through a float. */
export function usdc(baseUnits: string | bigint): string {
  const [whole = '0', fraction = ''] = formatUnits(BigInt(baseUnits), 6).split('.');
  return `${whole.replace(/\B(?=(\d{3})+$)/g, ',')}.${fraction.padEnd(2, '0')}`;
}

const day = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' });
const dayAndTime = new Intl.DateTimeFormat(undefined, {
  day: 'numeric',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
});

export const date = (seconds: number) => day.format(seconds * 1000);
export const dateTime = (seconds: number) => dayAndTime.format(seconds * 1000);
export const short = (hex: string) => `${hex.slice(0, 6)}…${hex.slice(-4)}`;
