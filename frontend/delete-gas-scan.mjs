// delete-gas-scan.mjs — read deleteDocument gas from the local chain.
// Delete is browser-to-chain direct, so the Next.js server log never
// sees it. This scans recent Hardhat blocks for transactions to the
// DoctorPatient contract and prints method + gasUsed for each.
//
// USAGE (from C:\EHR\frontend, Hardhat node running):
//   node delete-gas-scan.mjs          (scans last 300 blocks)
//   node delete-gas-scan.mjs 1000     (scans last 1000 blocks)
import fs from 'node:fs';
import { ethers } from 'ethers';

const CONTRACT_ADDRESS = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
const PROVIDER_URL = 'http://localhost:8545';

const artifact = JSON.parse(
  fs.readFileSync('../artifacts/contracts/DoctorPatient.sol/DoctorPatient.json', 'utf8'),
);
const iface = new ethers.Interface(artifact.abi);
const provider = new ethers.JsonRpcProvider(PROVIDER_URL);

const span = parseInt(process.argv[2] || '300', 10);
const latest = await provider.getBlockNumber();
const from = Math.max(0, latest - span + 1);
console.log(`Scanning blocks ${from}..${latest} for txs to ${CONTRACT_ADDRESS}`);

let found = 0;
for (let b = from; b <= latest; b++) {
  const block = await provider.getBlock(b, true);
  if (!block) continue;
  for (const tx of block.prefetchedTransactions ?? []) {
    if (!tx.to || tx.to.toLowerCase() !== CONTRACT_ADDRESS.toLowerCase()) continue;
    const receipt = await provider.getTransactionReceipt(tx.hash);
    let method = '(unknown)';
    try { method = iface.parseTransaction({ data: tx.data, value: tx.value })?.name ?? method; } catch {}
    console.log(`[TX] block=${b} method=${method} gasUsed=${receipt.gasUsed} hash=${tx.hash}`);
    found++;
  }
}
console.log(`Done. ${found} contract transactions found.`);
