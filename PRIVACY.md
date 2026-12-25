# CipherDesk — Privacy Model & Threat Model

This document explicitly states **what is encrypted**, **who can decrypt what**, **what remains public on BNB Chain**, and **what CipherDesk does not try to hide**. Honest privacy accounting is critical for FHE applications.

## 1. Who Can Decrypt Each Value?

| Encrypted Handle          | Type                                              | ACL Decrypt Authorities                                                                                                    | When Granted                                                                                                                                               |
| ------------------------- | ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Quote.amount` (slot `i`) | `euint64` (actual escrowed bid)                   | CipherDesk contract + Maker `i` (`quotes[dealId][i].maker`)                                                                | At `submitQuote` via `FHE.allow(escrowed, msg.sender)`.                                                                                                    |
| `Deal.bestAmount`         | `euint64` (winning quote amount / clearing price) | CipherDesk contract **only** during `Open` / `AwaitingReveal`; plus **Taker and Winner** after `resolveDeal`               | `FHE.allowThis` during bidding; `FHE.allow(bestAmount, w)` and `FHE.allow(bestAmount, d.taker)` in `resolveDeal`. **Never** `FHE.makePubliclyDecryptable`. |
| `Deal.bestSlot`           | `euint32` (winning slot index, 1..quoteCount)     | CipherDesk contract during bidding; **publicly decryptable** after `closeDeal` (when `quoteCount > 0`)                     | `FHE.makePubliclyDecryptable(d.bestSlot)` in `closeDeal`. Cleartext verified on-chain by `FHE.checkSignatures` in `resolveDeal`.                           |
| ERC-7984 token balances   | `euint64`                                         | Token contract + each token holder (`FHE.allow(bal, account)`); plus `FHE.allow(paid, w)` on payout handles where relevant | Handled by the ERC-7984 token on mint/transfer.                                                                                                            |

> **Handle visibility note:** Raw `bytes32` handles are stored on-chain and returned by view functions. Possessing a ciphertext handle is **not** equivalent to reading its plaintext — decryption requires satisfying Zama's on-chain ACL and KMS re-encryption to an authorized user's transport public key (bound by an EIP-712 permit signed by that user's wallet).

## 2. Information Intentionally Left Public

CipherDesk is **not** a network-level anonymity mixer. The following metadata is publicly visible on BNB Chain (and indexed in events):

- Taker address, base token address, quote token address.
- **Base lot size** (`baseAmount`) — public block size being auctioned.
- Number of quotes (`quoteCount`) and the address of each Maker who submitted a quote (`QuoteSubmitted` event emits `dealId`, `slot`, `maker` — **never** an amount).
- Submission time (block timestamp) and `closeTime`.
- Winner address and `winnerSlot` after `resolveDeal`.
- Encrypted handles of quotes and bestAmount (opaque ciphertext pointers, useful for debugging and verifiability).

## 3. Economic & Adversarial Guarantees

1. **Underfunded bid attack (phantom whale):** A Maker encrypting `900,000` with zero token balance cannot win. `submitQuote` escrows via `confidentialTransferFrom(msg.sender, address(this), offer)` and uses the **returned actual-transferred handle** in `FHE.gt(escrowed, d.bestAmount)`. In our `MockConfidentialToken` (and ERC-7984 semantics), insufficient funds transfer an encrypted `0`. Verified in test `poorW` scenario.
2. **Forged public reveal or replayed proof:** `resolveDeal` passes `d.bestSlot` handle (not attacker-supplied handles) and `abiEncodedCleartexts` into `FHE.checkSignatures`. Mismatched cleartexts, out-of-bounds slot indices, or replayed proofs revert. Tested in test #3.
3. **Double-spending refunds and settlement:** `settle` sets `q.refunded = true` before transferring; `claimRefund` checks `q.refunded` and `msg.sender != d.winner` and flips `q.refunded` before calling the token. All token flows use `nonReentrant` and checks-effects-interactions (CEI).
4. **Self-bidding and Sybil within one EOA:** One quote per Maker EOA (`makerSlot` mapping) and Taker cannot quote on their own deal. Note: a Taker could use a second EOA to submit a dummy quote — economic Sybil resistance beyond per-address caps is an open mechanism-design topic and disclosed here honestly. The Taker is never shown losing bid amounts or the live best price _before_ resolution (clearing price ACL is granted only after bidding closes), which mitigates classic bid-shopping.

## 4. What a Competing Maker Knows During Bidding

- How many quotes have already been submitted (`quoteCount`).
- Who the other Maker addresses are.
- **What they cannot know:** any other Maker's bid amount, whether their own quote is currently winning, or which slot currently leads. During bidding, the `bestAmount` handle's ACL is granted **only to the CipherDesk contract itself** — neither the Taker nor any Maker can decrypt it.
- After `closeDeal`: the winner slot index becomes publicly decryptable via KMS (so external observers learn _which slot_ won, and since maker addresses per slot are public, they learn _who_ won — **but still not the winning amount**). After `resolveDeal`, Taker and Winner decrypt the clearing price; losing Makers can still only decrypt their own losing quote.

## 5. Toolchain & Crypto Stack Notes

- Contracts built on `@fhevm/solidity@0.14.9` (`ZamaBscConfig`, automatically uses local mock addresses on `chainId 31337` and official BSC Testnet addresses on `chainId 97`).
- Client encryption / decryption via official `@zama-fhe/sdk@3.10.0`:
  - Browser: `@zama-fhe/sdk/web` `web({ offloadWorker: "/encrypt.worker.js" })` — ZK input proofs generated in a dedicated Web Worker.
  - Node E2E: `@zama-fhe/sdk/node` `node()` on BSC Testnet (real Zama testnet KMS relayer) and `cleartext()` on local Hardhat cleartext node.
- On local Hardhat (`chainId 31337`, cleartext relayer), KMS network ACL denial is bypassed by the local cleartext backend — ACL enforcement is verified by Hardhat's permissioned mock decrypt tests (`fhevm.helpers.decryptUint64` with `assert.rejects` for unauthorized users) and on BSC Testnet with the live KMS relayer (`npm run flow:bsc`).
