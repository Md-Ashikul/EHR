// direct-upload-ab.mjs — ABLATION ONLY: direct (unencrypted) upload leg.
//
// Mirrors frontend/pages/api/uploadDocument.js exactly, except it pins the
// RAW file to IPFS instead of the encrypted payload, and calls
// uploadDocument with the real filename. Same IPFS node, same chain, same
// signer, same file as the encrypted leg — only the payload differs.
// Prints the same [METRIC] lines as the app, for Table XIII.
//
// USAGE (from C:\EHR\frontend, Hardhat node + IPFS daemon running):
//   node direct-upload-ab.mjs <file> <patientId> <doctorId> <docId>
//   e.g. node direct-upload-ab.mjs test-report.txt 1 2 ab-direct-1
//
// SAFETY: use a HARMLESS test file, never a real medical record — this leg
// puts plaintext on IPFS. Use a fresh docId each run, and delete the
// direct-upload document afterwards (UI delete flow). Run 3x direct +
// 3x encrypted (normal UI flow), same file, same conditions, alternating.
import fs from 'node:fs';
import path from 'node:path';
import { create } from 'ipfs-http-client';
import { ethers } from 'ethers';

// Same values as frontend/lib/constants.js — edit if your deployment differs.
const CONTRACT_ADDRESS = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
const PROVIDER_URL = 'http://localhost:8545';
const IPFS = { host: 'localhost', port: 5001, protocol: 'http' };
const ETH_USD = 3000;

const [filePath, patientIdRaw, doctorIdRaw, docId] = process.argv.slice(2);
if (!filePath || !patientIdRaw || !doctorIdRaw || !docId) {
  console.error('Usage: node direct-upload-ab.mjs <file> <patientId> <doctorId> <docId>');
  process.exit(1);
}
const patientId = parseInt(patientIdRaw, 10);
const doctorId = parseInt(doctorIdRaw, 10);
const fileBytes = fs.readFileSync(filePath);
const fileName = path.basename(filePath);

// ABI: read from the compiled artifact, same file constants.js imports.
const artifact = JSON.parse(
  fs.readFileSync('../artifacts/contracts/DoctorPatient.sol/DoctorPatient.json', 'utf8'),
);
const abi = artifact.abi;

const t0 = performance.now();
const ipfs = create(IPFS);
const tIpfs0 = performance.now();
const added = await ipfs.add(fileBytes);
const ipfsLatency = (performance.now() - tIpfs0).toFixed(2);
console.log(`[METRIC] IPFS Upload Latency: ${ipfsLatency} ms`);
const cid = added.path;

const provider = new ethers.JsonRpcProvider(PROVIDER_URL);
const contract = new ethers.Contract(CONTRACT_ADDRESS, abi, provider);
const doctor = await contract.doctors(doctorId);
if (!doctor.wallet || doctor.id == 0) throw new Error('Doctor not found');
const accounts = await provider.listAccounts();
const match = accounts.find((a) => a.address.toLowerCase() === doctor.wallet.toLowerCase());
if (!match) throw new Error('Doctor wallet not found locally.');
const signer = await provider.getSigner(match.address);
const withSigner = new ethers.Contract(CONTRACT_ADDRESS, abi, signer);

const tBc0 = performance.now();
const tx = await withSigner.uploadDocument(
  patientId,
  doctorId,
  docId,
  cid,
  fileName, // direct leg: real filename on chain (vs "ENCRYPTED")
  'direct-upload ablation',
  cid,
);
const receipt = await tx.wait();
const blockchainLatency = (performance.now() - tBc0).toFixed(2);
const totalLatency = (performance.now() - t0).toFixed(2);
const gasUsed = receipt.gasUsed;
const feeData = await provider.getFeeData();
const gasPrice = feeData.gasPrice || 1000000000n;
const costEth = ethers.formatEther(gasUsed * gasPrice);
const costUsd = (parseFloat(costEth) * ETH_USD).toFixed(4);
console.log(`[METRIC] Blockchain Write Latency: ${blockchainLatency} ms`);
console.log(`[METRIC] Total End-to-End Latency: ${totalLatency} ms`);
console.log(`[METRIC] Gas Used: ${gasUsed} | Cost: ${costEth} ETH ($${costUsd} USD)`);
console.log(`[METRIC] Direct-upload CID: ${cid} | tx: ${tx.hash}`);
