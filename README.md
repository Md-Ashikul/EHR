# EHR - Electronic Health Records (BioChain)

A decentralized Electronic Health Records (EHR) system that leverages blockchain technology, IPFS, client-side encryption, and biometric liveness verification to provide patients with secure, transparent, and patient-controlled access to their medical records.

Documents are **encrypted in the browser before upload** — IPFS only ever stores AES-256-GCM ciphertext, and the blockchain only stores access state, document IDs, and CIDs (with `"ENCRYPTED"` placeholders instead of disease/description text). Doctor registration is gated by a credential check, four randomised liveness gestures with presentation-attack detection (PAD), and face verification.

## 🎯 Overview

EHR is a blockchain-based healthcare application that enables:

- **Encrypted Medical Records**: Documents and their metadata are encrypted in the browser (per-document AES-256-GCM key, wrapped under a per-patient Access Key) before being pinned to IPFS as ciphertext only
- **Patient-Controlled Access**: Patients grant and revoke doctor access; revocation is enforced cryptographically (soft revoke deletes the doctor's sealed key envelope, hard revoke rotates the Access Key and re-wraps every document key)
- **Liveness-Gated Doctor Registration**: Doctor onboarding requires a credential-registry check, four randomised gestures (blink, look left, look right, smile) verified server-side with MiniFASNet PAD and a MediaPipe blendshape blink verifier, plus face verification against the reference photo
- **Patient Registration**: Admin registers patients on-chain
- **Document Management**: Authorised doctors upload encrypted documents; patients and authorised doctors decrypt them locally in the browser; the creating doctor can delete a document
- **Admin Panel**: Patient registration and system management

## 🏗️ Architecture

The project is structured as a monorepo with two main components:

### Root Directory
- **Smart Contracts** (`/contracts`): Solidity contract deployed on a Hardhat local network
- **Scripts** (`/scripts`): Contract deployment script
- **Hardhat Configuration**: Local blockchain setup (chain ID 1337, Solidity 0.8.0)
- **Biometric Evaluation** (`/biometric_evaluation`, `/lfw_images`): LFW face-verification threshold evaluation

### Frontend (`/frontend`)
- **Next.js Application**: React frontend using Next.js 15.1.7 with Pages Router
- **Pages**: User-facing pages for patients, doctors, and admin
- **API Routes**: Server handlers for the registration gate (credential check, liveness, PAD, face verification), key vault, IPFS pinning, and contract interaction
- **Utilities** (`/frontend/lib`): Liveness session/PAD/blink verification, browser-only cryptography, key-vault handler, database and contract helpers
- **Models**: Browser models in `frontend/public/models/` (face-api + MediaPipe `face_landmarker.task`); server models in `frontend/server_models/` (MiniFASNet PAD and blendshape ONNX models)

Trust split: the **browser** is trusted with plaintext and keys (encryption/decryption happen only there); the **server** is trusted as the registration gate and stores only public keys, salts, and sealed/wrapped key envelopes; the **contract** is trusted for access state, not confidentiality; **IPFS** is untrusted and holds ciphertext only.

## 🚀 Tech Stack

### Backend & Blockchain
- **Hardhat** ^2.27.0: Local Ethereum development environment
- **Solidity** 0.8.0: Smart contract language
- **Ethers.js** ^6.13.5: Ethereum library for contract interaction
- **IPFS** (ipfs-http-client ^60.0.1): Distributed storage for encrypted document payloads (local daemon, API port 5001, gateway port 8080)
- **ONNX Runtime** (onnxruntime-node ^1.31.1): Server-side MiniFASNet PAD and blendshape blink models
- **sharp** ^0.35.5 / **canvas** ^3.2.3: Server-side image processing for verification

### Frontend
- **Next.js** 15.1.7: React framework with Pages Router
- **React** 19.0.0: UI library
- **Tailwind CSS** ^3.4.1: Utility-first CSS framework
- **@vladmandic/face-api** ^1.7.15: Face detection, landmarks, expressions, and recognition descriptors
- **@mediapipe/tasks-vision** ^0.10.14: Face Landmarker eye-blink blendshapes (client blink sensor)
- **TensorFlow.js** 4.22.0: Model runtime
- **libsodium-wrappers-sumo** ^0.8.4: Argon2id key derivation, X25519 sealed boxes
- **React Webcam** ^7.2.0: Webcam access for liveness verification
- **bcryptjs** ^2.4.3: Doctor password hashing

## 📁 Project Structure

```
ehr/
├── contracts/
│   └── DoctorPatient.sol          # Main smart contract
├── frontend/
│   ├── pages/
│   │   ├── _app.js                # Next.js app wrapper
│   │   ├── index.js               # Home / role entry page
│   │   ├── admin.js               # Admin panel (patient registration)
│   │   ├── registerDoctor.js      # Doctor registration + liveness gestures
│   │   ├── loginDoctor.js         # Doctor login
│   │   ├── loginPatient.js        # Patient login
│   │   ├── doctorDashboard.js     # Doctor interface
│   │   ├── patientDashboard.js    # Patient interface
│   │   ├── giveAccess.js          # Patient access control (grant/revoke)
│   │   ├── uploadDocument.js      # Encrypted document upload
│   │   ├── getDocument.js         # Document viewer / local decryption / delete
│   │   ├── benchmark.js           # In-browser encryption benchmark
│   │   └── api/                   # API routes (see below)
│   │       └── keyvault/          # Key-vault routes (public keys, envelopes)
│   ├── lib/
│   │   ├── constants.js           # Contract address, RPC/IPFS endpoints
│   │   ├── db-handler.js          # Seeded doctor registry (db.json)
│   │   ├── ethClient.js           # Browser contract signing helpers
│   │   ├── face-api-server.js     # Server-side face models/descriptors
│   │   ├── liveness-session.js    # Randomised challenges, HMAC proof/grant
│   │   ├── liveness-utils.js      # MiniFASNet PAD, gesture metrics, crops
│   │   ├── blendshape-blink.js    # Server-side blink verifier (ONNX)
│   │   ├── keyvault-handler.js    # Public keys + sealed/wrapped envelopes
│   │   ├── node-util-shim.js      # Node util shim for browser bundle
│   │   └── crypto/
│   │       ├── keyManagement.js       # Argon2id → X25519, Access Key sealing
│   │       ├── documentEncryption.js  # AES-256-GCM document encryption
│   │       └── keySession.js          # In-browser key session lifecycle
│   ├── public/
│   │   ├── models/                # face-api models + face_landmarker.task
│   │   ├── mediapipe/wasm/        # MediaPipe tasks-vision WASM
│   │   └── photos/                # Seeded doctors' reference photos
│   ├── server_models/
│   │   ├── pad/                   # MiniFASNetV2_2.7.onnx, MiniFASNetV1SE_4.0.onnx
│   │   └── blendshape/            # BlazeFace / landmarks / blendshapes ONNX
│   ├── styles/                    # CSS files
│   ├── package.json
│   ├── tailwind.config.mjs
│   └── next.config.mjs
├── scripts/
│   └── deploy.js                  # Contract deployment (resets local state files)
├── biometric_evaluation/          # LFW threshold evaluation
├── hardhat.config.js              # Hardhat configuration
└── package.json
```

## 🔑 Key Features

### Doctor Registration Gate
Registration is a multi-step gate, not just a form:

1. **Credential check**: Doctor ID + exact name are checked against a local practitioner registry (`db.json`, seeded with 6 doctors) standing in for the BMDC register — no BMDC service is contacted in this prototype; live-register integration is future work
2. **Liveness gestures**: Four randomised challenges (blink, look left, look right, smile) in a 20-second window, captured as frame bursts and verified on the server:
   - **MiniFASNet PAD** (two models, fused score) must rate frontal frames as live (> 0.85)
   - **Blink** is verified server-side with MediaPipe eye-blink blendshapes (eyes open → closed → open), fail-closed
   - Gesture, continuity (same face throughout), and frame-hash replay checks must all pass
3. **Face verification**: The live face must match the doctor's reference photo (descriptor distance ≤ 0.60)
4. Passing liveness issues a single-use HMAC proof, exchanged after face match for a short-lived registration grant; only then is the doctor registered on-chain. The doctor also sets a password (bcrypt-hashed) and a wallet address

### Encryption Before IPFS
- Each user derives an **X25519 identity** in the browser from a separate encryption passphrase via **Argon2id**; the private key is never stored or sent to the server
- Each patient has a random **Access Key (AK)**, sealed per authorised viewer with X25519 sealed boxes; the server-side **key vault** stores only public keys, salts, sealed AK envelopes, and wrapped document-key envelopes
- Each document gets a fresh **data-encryption key (DEK)**; file and metadata (disease, description, file name, type) are encrypted with **AES-256-GCM** in the browser, the DEK is wrapped under the patient's AK, and only the ciphertext payload goes to IPFS
- On-chain, disease/description fields contain the literal `"ENCRYPTED"`; the chain stores the CID and access state only

### Access Control & Revocation
- **Grant**: The patient seals the AK to the doctor and stores the envelope in the key vault, then signs `giveAccess` on-chain from the browser
- **Soft revoke**: On-chain `revokeAccess` plus deletion of the doctor's AK envelope — fast, but a previously fetched envelope is not cryptographically invalidated
- **Hard revoke (secure re-key)**: The AK is rotated, every DEK is re-wrapped under the new AK, and the new AK is re-sealed only to viewers who keep access — the revoked doctor is cryptographically cut off, without re-uploading any IPFS file

### Smart Contract Features
- **Doctor Registration**: Pre-registered doctor data (`registerDoctorData`) plus gated `registerDoctor`
- **Patient Registration**: Patient onboarding with wallet address
- **Document Management**: Record encrypted-document CIDs, update, and delete (creating doctor only)
- **Access Control**: Patient-signed grant/revoke with a doctor→patients reverse index
- **Event Logging**: Events for registration, upload/update/delete, and access grant/revoke

### Login
- **Doctor**: ID + password (bcrypt), plus the separate encryption passphrase that derives their X25519 identity
- **Patient**: ID + exact name, plus the encryption passphrase (no password in this prototype — see Known Limitations)

There is **no MetaMask**: grant/revoke/delete are signed in the browser with a private key the user pastes in (it never leaves the browser), while registration and upload transactions are submitted by the server on the local Hardhat network.

## 🛠️ Installation & Setup

### Prerequisites
- Node.js (recent LTS; native dependencies such as onnxruntime-node, canvas, and sharp are used)
- npm
- **IPFS daemon** running locally (API on `localhost:5001`, gateway on `localhost:8080`), e.g. Kubo: `ipfs daemon`
- **Webcam of 720p or better** for doctor registration (see Camera Requirement below)

### Clone & Install

```bash
# Clone the repository
git clone https://github.com/Md-Ashikul/EHR.git
cd EHR

# Install root dependencies (for Hardhat)
npm install

# Install frontend dependencies
cd frontend
npm install
cd ..
```

### Environment Setup

Create a `.env.local` file in the `frontend` directory. One variable is required:

```env
# Required: secret for signing liveness proofs (random, at least 32 characters).
# Liveness fails closed without it. Generate one with: openssl rand -hex 32
LIVENESS_SECRET=replace-with-a-random-secret-of-at-least-32-characters
```

RPC and IPFS endpoints are configured in `frontend/lib/constants.js` (local Hardhat `http://localhost:8545`, local IPFS `localhost:5001`/`8080`), not via environment variables.

## 🚀 Getting Started

### 1. Start the Local Blockchain

```bash
# Start Hardhat node
npx hardhat node
```

This starts a local Ethereum network at `http://127.0.0.1:8545` (chain ID 1337).

### 2. Start the IPFS Daemon

```bash
ipfs daemon
```

### 3. Deploy Smart Contracts

In a new terminal, from the repository root:

```bash
# Deploy contracts to local network
npx hardhat run scripts/deploy.js --network localhost
```

This prints the deployed contract address and deletes the old local state files (`db.json`, `patients.json`, `keyvault.json`) so off-chain state matches the fresh chain. If the printed address differs from the default in `frontend/lib/constants.js`, paste it there (`contractAddress`). Deployment also produces the compiled artifact the frontend imports from `artifacts/`.

### 4. Start the Frontend

```bash
cd frontend

# Development server
npm run dev

# Build for production
npm run build

# Start production server
npm start
```

The frontend will be available at `http://localhost:3000`. **Run `npm run dev` from inside `frontend/`** — the server-side PAD/blendshape model paths are resolved relative to the working directory.

### 📷 Camera Requirement (Doctor Registration)

Doctor registration requires a **720p (1280×720) or better camera**, indoors with diffuse frontal light and a plain background. In testing under the same night LED light, a built-in VGA (640×480) webcam passed 0/18 genuine attempts while a 720p phone front camera passed 11/11 scored attempts; thresholds were deliberately not lowered to accommodate the weaker camera. A phone front camera (e.g. via DroidCam) meets the minimum.

## 🔗 Smart Contract Overview

### DoctorPatient.sol

The main smart contract manages identities, access state, and encrypted-document references:

**Key Structs:**
- `Doctor`: Doctor ID, name, wallet address
- `Patient`: Patient ID, name, wallet address, list of authorised doctor IDs
- `Document`: Patient/doctor IDs, stable client-minted `docId`, IPFS CID of the ciphertext payload, `"ENCRYPTED"` disease/description placeholders, timestamp

**Main Functions:**
- `registerDoctorData()`: Store pre-registration doctor ID/name
- `registerDoctor()`: Register a doctor who passed the server-side gate
- `registerPatient()`: Register a patient
- `uploadDocument()`: Record an encrypted document's CID (authorised doctors only)
- `updateDocument()`: Update a document reference (creating doctor only; contract-supported, no UI yet)
- `deleteDocument()`: Remove a document (creating doctor only)
- `giveAccess()`: Grant a doctor access (patient only)
- `revokeAccess()`: Remove a doctor's access (patient only)
- `getPatientDocuments()`: Retrieve a patient's documents (patient only)
- `getPateintDocumentsByDoctor()`: Retrieve documents for an authorised doctor
- `getPatientDoctorAccess()`: View a patient's authorised-doctor list
- `isDoctorAuthorized()`: Check doctor authorisation
- `patientVerification()`: Check whether the caller is the patient

## 💾 API Routes

Registration gate and authentication:
- `POST /api/checkDoctor` - Check doctor ID/name against the local registry
- `POST /api/startLiveness` - Start a randomised liveness session
- `POST /api/checkLiveness` - Verify a gesture burst (PAD, blink, continuity)
- `POST /api/verifyFace` - Match the live face against the reference photo
- `POST /api/completeDoctorRegistration` - Register the doctor on-chain (grant required)
- `POST /api/loginDoctor` - Doctor login (ID + password)
- `POST /api/validatePatient` - Patient login check (ID + name)
- `GET /api/getDoctors` - List seeded doctors

Patients and documents:
- `POST /api/registerPatient` - Register a new patient (admin panel)
- `GET /api/getPatientData?patientId=` - Fetch patient data
- `GET /api/getPatientDocuments?patientId=` - Fetch a patient's document references
- `GET /api/getDocumentsByDoctor?patientId=&doctorId=` - Fetch documents for an authorised doctor
- `POST /api/uploadDocument` - Pin the encrypted payload to IPFS and record its CID

Key vault (public keys and sealed/wrapped envelopes only — never plaintext keys):
- `GET /api/keyvault/publicKey?identity=` - Fetch a user's X25519 public key + salt
- `POST /api/keyvault/publicKey` - Publish a public key (write-once)
- `POST /api/keyvault/putEnvelope` - Store a sealed AK / wrapped DEK envelope
- `GET /api/keyvault/getEnvelope?patientId=&role=` - Fetch envelopes (doctor access checked on-chain)
- `POST /api/keyvault/deleteEnvelope` - Delete an AK envelope (soft revoke)
- `POST /api/keyvault/rotateAK` - Replace the envelope set after AK rotation (hard revoke)

Grant, revoke, and delete are **not** API routes — they are contract calls signed in the browser.

## 🔒 Security Features

- **Encryption Before IPFS**: AES-256-GCM ciphertext only on IPFS; obtaining a CID reveals no document content or metadata
- **Envelope Key Management**: Argon2id-derived X25519 identities, per-patient Access Keys sealed per viewer, per-document keys wrapped under the Access Key; private keys never leave the browser
- **Cryptographic Revocation**: Hard revoke rotates the Access Key and re-wraps document keys, cutting off the revoked doctor without re-uploading files
- **Liveness + PAD Gate**: Four randomised gestures, MiniFASNet presentation-attack detection, server-side blendshape blink verification, continuity and frame-replay checks, single-use HMAC liveness proof and registration grant
- **Face Verification**: Live face matched to the reference photo at a threshold chosen from an LFW evaluation (see below)
- **Patient-Controlled Access**: Only the patient can grant/revoke access on-chain; envelope release to a doctor is checked against on-chain authorisation
- **Contract Audit**: Slither (0 High, 0 Medium, 1 Low, 41 Informational) and Mythril (0 issues within its analysis limit) were run on the current contract

## 📊 Evaluation Highlights

Measured results from the project evaluation (single-subject live tests; see the paper for methods and limits):

- **Face-verification threshold**: 0.60 chosen from 5,105 evaluated LFW pairs — 97.71% accuracy, 0.475% false-accept rate, 4.07% false-reject rate (0.62 is slightly more accurate but nearly doubles the false-accept rate)
- **Anti-spoofing**: Video-replay presentations accepted 0/5 (gestures passed; PAD was the barrier) and printed-photo presentations accepted 0/4 on the 720p camera (rejected before PAD scoring) — reported per type, not pooled
- **Encryption cost**: Encrypted upload costs exactly +45,009 gas (+14.5%) over direct upload, with no detectable latency penalty

## ⚠️ Known Limitations

This is a research prototype running on a local Hardhat network, not a production deployment:

- The doctor credential check uses a **local seeded registry** as a stand-in for the BMDC register; no BMDC service is contacted
- Several **API endpoints are unauthenticated** (key-vault envelope write/delete/rotate, patient registration, document upload, patient document listing). Document confidentiality still holds — payloads are ciphertext and envelopes are sealed — but vault integrity/availability and upload attribution do not
- Patient login is ID + name plus the encryption passphrase (no password); doctor wallet ownership is not proven at registration
- Some contract functions lack caller access control (`registerDoctorData`, `registerPatient`), and `uploadDocument` checks authorisation but not the caller's wallet
- Off-chain state uses file-backed JSON stores (`db.json`, `patients.json`, `keyvault.json`) with a single Node process; local endpoints and the Hardhat default admin key are hard-coded for local development
- Reference photos are included for 4 of the 6 seeded doctors; the remaining seeded doctors cannot complete face verification until their photos are added to `frontend/public/photos/`
- `updateDocument` exists on-chain but has no UI yet

## 📝 License

ISC

## 👥 Contributing

Contributions are welcome! Please feel free to submit a Pull Request.

## 📧 Support

For issues and questions, please create an issue in the GitHub repository.

---
