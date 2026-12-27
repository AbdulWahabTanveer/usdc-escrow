// Writes the ABIs as typed constants for the API and the page. Run by `npm run build`.
import { writeFileSync } from 'node:fs';
import { artifacts } from 'hardhat';

let js = '';
let types = '';
for (const [contract, name] of [
  ['MilestoneEscrow', 'escrowAbi'],
  ['MockUSDC', 'usdcAbi'],
] as const) {
  const { abi } = await artifacts.readArtifact(contract);
  const json = JSON.stringify(abi);
  js += `export const ${name} = ${json};\n`;
  // viem infers argument types only from readonly tuples. Brackets inside strings ("tuple[]") stay.
  types += `export declare const ${name}: ${json.replace(/"[^"]*"|\[/g, (m) => (m === '[' ? 'readonly [' : m))};\n`;
}
writeFileSync(new URL('../abi/index.js', import.meta.url), js);
writeFileSync(new URL('../abi/index.d.ts', import.meta.url), types);
