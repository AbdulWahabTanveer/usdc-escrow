# Security

This is a demo. The contract has not been audited, and nothing here is deployed or holds money.

If you find a hole, please use **Report a vulnerability** on the Security tab instead of a public issue.

What can go wrong with the contract, and who has to be trusted for what, is in [docs/contract.md](docs/contract.md#what-can-go-wrong). The limits on what the page accepts from the API are in [docs/decisions.md](docs/decisions.md#the-api-prepares-the-wallet-signs).

The keys in `contracts/local.ts` come from Hardhat's public test mnemonic. Anyone can spend from those accounts.
