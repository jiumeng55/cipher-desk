# CipherDesk — Confidential RFQ Block Trading on BNB Chain

> **Track:** Zama — Confidential Onchain Finance · BNB Privacy Hackathon 2026
> **Stack:** FHEVM (`@fhevm/solidity@0.14.9`), `@zama-fhe/sdk@3.10.0`, Solidity 0.8.30, React 18 + viem + Vite

CipherDesk is a **sealed-bid block-trading desk** for large OTC-style orders on BNB Chain. A Taker escrows a public lot of a base token and collects **encrypted buy quotes** from Makers. While bidding is open, **nobody — not even the Taker or other Makers — can read individual bids or the live best price**. After the bidding window closes, Zama's KMS publicly reveals **only the winning slot index**; the Taker and the winning Maker alone can decrypt the **clearing price** and settle trustlessly on-chain, while losing Makers automatically recover their escrow.

## Live BSC Testnet Deployment (Chain ID 97 — verified with live Zama KMS)

- **CipherDesk:** [`0x9b55190b3c183fe66df8c1a601502754288c7a9c`](https://testnet.bscscan.com/address/0x9b55190b3c183fe66df8c1a601502754288c7a9c)
- **Mock base token (`mUSDT`):** [`0x65472f0eb1231e0c0b43b5eca6a61461236b3329`](https://testnet.bscscan.com/address/0x65472f0eb1231e0c0b43b5eca6a61461236b3329)
- **Mock confidential quote token (`cUSD`):** [`0x302606ccc98396841e5030e258ad13dea3bb6c0b`](https://testnet.bscscan.com/address/0x302606ccc98396841e5030e258ad13dea3bb6c0b)
- **Live E2E trace (`dealId = 1`):** `deployments/e2e-97.json` (full `transactions` list with BscScan URLs). Highlights:
  - Create deal: [`0x2f732b65...0045b`](https://testnet.bscscan.com/tx/0x2f732b658050a4430c4fb5507f66f0d2f6f119decaf85eedd1dd8e2d2d80045b)
  - Close deal: [`0x16ad0435...d05af`](https://testnet.bscscan.com/tx/0x16ad04353a4f20109f6235a545df763bfb0798f5f5fbd473723c3b6e54bd05af)
  - KMS-verified `resolveDeal` (`FHE.checkSignatures`): [`0x42e8657d...c690e`](https://testnet.bscscan.com/tx/0x42e8657d0467452804c06ec0db973476732e22d879369982044c1e552c5c690e)
  - Permissionless `settle`: [`0xecaea6df...ad5f`](https://testnet.bscscan.com/tx/0xecaea6dfa283790c3c19aeadfedbf11d1ac9d75b8aa7e771a89fb8a26069ad5f)
- Verified live on-chain with Zama's testnet KMS relayer (`relayer.testnet.zama.org`):
  - Each Maker decrypted **only their own** quote (`1,500 / 2,300 / 1,800`); **cross-Maker decrypt rejected by KMS ACL** (`crossMakerDecryptBlocked: true`).
  - KMS publicly revealed **only** winner slot `2`; `resolveDeal` verified the proof on-chain; Taker and Winner decrypted clearing price `2,300`; **losing Maker blocked from clearing price** (`losingMakerBlockedFromPrice: true`).
  - Settlement transferred base lot to Maker 2 and `2,300` encrypted quote tokens to Taker; losing Makers claimed 100% escrow refunds.

## Why CipherDesk fits Confidential Onchain Finance

| Dimension                           | Public DEX / OTC order book             | CipherDesk (FHE)                                                                     |
| ----------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------ |
| Bid amounts                         | Fully visible in mempool and on-chain   | Encrypted `euint64` quotes; never decrypted on-chain                                 |
| Live best price during auction      | Public (enables sniping / bid-shopping) | Encrypted handle with ACL restricted to `CipherDesk` only                            |
| Winner's clearing price after close | Public forever                          | Only **Taker** and **Winner** can decrypt (`FHE.allow`)                              |
| Losing bids                         | Public forever                          | Permanently private; escrow refunded via confidential transfer                       |
| Settlement integrity                | Relies on escrow agent honesty          | On-chain KMS signature check (`FHE.checkSignatures`) + `nonReentrant` CEI settlement |

## Privacy model at a glance

- **Bidding open (`Open`):** Makers submit `externalEuint64` quotes encrypted client-side in a Web Worker. Comparison uses `FHE.gt` + `FHE.select` on the **actual escrowed amount handle** returned by `confidentialTransferFrom`, preventing phantom/underfunded whale bids.
- **Bidding closed (`AwaitingReveal`):** Only the **slot index** (`bestSlot`, `uint32`) is marked `makePubliclyDecryptable`. The winning **amount** stays encrypted and is never publicly revealed.
- **Resolved (`Resolved`) & Settled (`Settled`):** `resolveDeal` verifies the KMS decryption proof via `FHE.checkSignatures`, stores the clearing price as an encrypted handle with ACL only for Taker and Winner, and lets anyone trigger `settle` (clearing price stays confidential — settlement moves the escrowed assets, not plaintext price).
- Full ACL matrix, public metadata disclosure, and Sybil discussion: see **[PRIVACY.md](./PRIVACY.md)**.

## Architecture & lifecycle

```text
Maker A/B/C (Browser / Node)
   │  sdk.encrypt(euint64 bid) + ZK inputProof          (Web Worker / Node relayer)
   ▼
CipherDesk.sol (ZamaBscConfig, BSC Testnet chainId 97)
   1. createDeal(baseToken, quoteToken, baseAmount, closeTime)
        └─ Taker escrows baseAmount (confidentialTransferFrom)
   2. submitQuote(dealId, externalEuint64, proof)
        └─ escrow quote → escrowed handle → FHE.gt / FHE.select updates bestAmount, bestSlot
   3. closeDeal(dealId)  [Taker, after closeTime]
        └─ FHE.makePubliclyDecryptable(bestSlot)   (bestAmount stays private!)
   4. resolveDeal(dealId, abiEncodedCleartexts, decryptionProof)  [permissionless]
        └─ FHE.checkSignatures → FHE.allow(bestAmount, taker) + FHE.allow(bestAmount, winner)
   5. settle(dealId)  [permissionless, nonReentrant]
        └─ base → winner, winning quote escrow → taker
      claimRefund(dealId)  [losing Makers recover quote escrow]
```

## Repository layout

- `contracts/CipherDesk.sol` — core sealed-bid RFQ auction & settlement logic.
- `contracts/mocks/MockERC20.sol` — 6-decimal base asset with free test faucet (no real funds needed).
- `contracts/mocks/MockConfidentialToken.sol` — ERC-7984-style confidential quote token with `setOperator` and `faucet`.
- `test/CipherDesk.ts` — Hardhat + FHEVM permissioned-decrypt test suite (5 scenarios, including unauthorized decrypt rejection and underfunded bid rejection).
- `scripts/sdk-flow.ts` — official `@zama-fhe/sdk` end-to-end runner (local Hardhat cleartext node **or** BSC Testnet with live KMS relayer). Writes verifiable traces to `deployments/e2e-*.json` and frontend `e2e-*.json`.
- `web/` — React 18 + TypeScript + Vite dApp using `@zama-fhe/sdk/web` with `offloadWorker: "/encrypt.worker.js"` for in-browser FHE encryption and user decryption.
- `PRIVACY.md` — threat model, ACL matrix, and honest disclosure of public metadata.

## Quick start

### Requirements

- Node.js **22.23.4+**
- BSC Testnet tBNB for deployment and relayer interactions (get test BNB from <https://www.bnbchain.org/en/testnet-faucet> and bridge/transfer a small amount to a dedicated test wallet).

### 1. Install & unit tests

```bash
npm install
npm run compile
npm test
```

### 2. Run the official-SDK end-to-end flow

**Local Hardhat cleartext FHEVM node (zero gas, deterministic):**

```bash
npm run flow:local
# equivalent: node scripts/sdk-flow.ts local
```

**BSC Testnet (real Zama testnet KMS relayer, chainId 97):**

Set `DEPLOYER_PRIVATE_KEY` in environment or `.env` (never commit keys), or place a test-only key in `../.secrets/bsc-test-wallet.json` (`{"privateKey": "0x..."}`). The script funds four fresh ephemeral participant EOAs with tBNB from the deployer and verifies cross-Maker KMS ACL rejection on-chain.

```bash
DEPLOYER_PRIVATE_KEY=0x... npm run flow:bsc
# equivalent: node scripts/sdk-flow.ts bsc
```

The script also deploys fresh `MockERC20` (base), `MockConfidentialToken` (quote), and `CipherDesk` contracts, records their addresses in `deployments/<chainId>.json`, and — on BSC Testnet — updates `web/src/deployments.json` and `web/public/e2e-bsc.json` so the Web app loads the live deployment and transaction proof links automatically.

### 3. Run the Web dApp

```bash
cd web
npm install
# copy the Zama Web Worker bundle (already in public/ for this repo checkout)
cp ../node_modules/@zama-fhe/sdk/dist/esm/encrypt.worker.js public/encrypt.worker.js
npm run dev      # development
npm run build    # type-check + production bundle in web/dist/
```

In the UI: connect a BSC Testnet wallet → click **Faucet** on the mock base/quote tokens → **Approve & set operator** for CipherDesk → create a deal as Taker or submit an encrypted quote as Maker → after close time, reveal the winner slot and resolve → settle or claim refund. You can also decrypt your own escrowed quote and (if Taker or Winner) the clearing price directly in the browser.

## Compatibility with official Zama BSC test tokens

`CipherDesk.sol` accepts **any ERC-20 base token** and **any ERC-7984-style confidential quote token** exposing `confidentialTransferFrom`, `confidentialTransfer`, `setOperator`, and `confidentialBalanceOf`. For judging with Zama's official BSC Testnet wrapper tokens (e.g. `cUSDCMock` at `0xbD875FBC6048461f703691793049Da082CeF9e78`), deploy a fresh `CipherDesk` instance pointing at those token addresses (constructor/addresses are passed per deal, so no redeploy of CipherDesk is needed — pass the official token addresses to `createDeal`, ensuring the token contract grants operators via `setOperator` and that `decimals()` fits `uint64` amounts; CipherDesk itself scales raw token units with 6-decimal mocks by default).
