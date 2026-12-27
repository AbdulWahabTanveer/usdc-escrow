// Clicks through the running demo in Chrome and saves docs/screenshots. Start `npm run demo` first.
import { mkdir } from 'node:fs/promises';
import { chromium, type Page } from 'playwright-core';

const browser = await chromium.launch({ channel: 'chrome' });
await mkdir('docs/screenshots', { recursive: true });
const problems: string[] = [];

async function open(wallet: string, width: number, height: number): Promise<Page> {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 2,
    reducedMotion: 'reduce',
    locale: 'en-GB',
  });
  const page = await context.newPage();
  page.on('pageerror', (error) => problems.push(error.message));
  page.on('console', (message) => {
    // Asking who is signed in answers 401 until someone is, and Chrome logs that.
    if (message.type() === 'error' && !message.text().includes('401')) problems.push(message.text());
  });
  await page.goto('http://localhost:3200');
  await page.getByRole('button', { name: `Local ${wallet}` }).waitFor();
  await page.getByRole('button', { name: `Local ${wallet}` }).click();
  await page.getByRole('heading', { level: 1 }).filter({ hasNotText: 'before the work' }).waitFor();
  return page;
}

async function save(page: Page, name: string) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  if (overflow > 0) problems.push(`${name} is ${overflow}px too wide`);
  await page.screenshot({ path: `docs/screenshots/${name}.png`, fullPage: true });
}

const client = await open('client', 1280, 900);
await save(client, 'client');

await client.getByRole('button', { name: 'New agreement' }).click();
await client.getByLabel('Title').fill('Newsletter templates');
await client
  .getByLabel('What is being delivered')
  .fill('Three email templates, tested in the usual clients.');
await client.getByLabel('Milestone 1', { exact: true }).fill('First template');
await client.getByLabel('USDC').fill('300');
await client.getByRole('button', { name: 'Add milestone' }).click();
await client.getByLabel('Milestone 2', { exact: true }).fill('Other two');
await client.getByLabel('USDC').nth(1).fill('450.50');
await client.getByRole('button', { name: 'Save draft' }).click();
await client.getByRole('button', { name: /^Fund 750.50/ }).waitFor();
await save(client, 'funding');
await client.getByRole('button', { name: /^Fund 750.50/ }).click();
await client.getByText('Funded. Payee starts by').first().waitFor({ timeout: 30_000 });

await client.getByRole('button', { name: /Delivery app beta/ }).click();
await client.getByText('In dispute').waitFor();

const phone = await open('payee', 390, 844);
await phone.getByRole('button', { name: /Storefront rebuild/ }).click();
await phone.getByText('Handed over').waitFor();
await save(phone, 'payee-phone');

// The payee offers to stop here for 1,000, and the client takes the offer.
await phone.getByText('End this agreement early').click();
await phone.getByLabel('Payee gets').fill('1000');
await phone.getByRole('button', { name: 'Sign offer' }).click();
await phone.getByText('You offered 1,000.00').waitFor();
await client.getByRole('button', { name: /Storefront rebuild/ }).click();
await client.getByRole('button', { name: 'Accept and cancel' }).click();
await client.getByText('left in escrow. All 6,900.00').waitFor({ timeout: 30_000 });

await phone.getByRole('button', { name: /^Withdraw/ }).click();
await phone.getByRole('button', { name: /^Withdraw/ }).waitFor({ state: 'detached', timeout: 30_000 });

const arbiter = await open('arbiter', 390, 844);
await arbiter.getByRole('button', { name: /Delivery app beta/ }).click();
await arbiter.getByRole('button', { name: 'Settle dispute' }).waitFor();
await save(arbiter, 'arbiter-phone');
await arbiter.getByLabel('Payee gets').fill('1200');
await arbiter.getByRole('button', { name: 'Settle dispute' }).click();
await arbiter.getByText('Dispute settled, 1,188.00 to the payee').waitFor({ timeout: 30_000 });

await browser.close();
if (problems.length > 0) throw new Error(problems.join('\n'));
console.log('Saved docs/screenshots');
