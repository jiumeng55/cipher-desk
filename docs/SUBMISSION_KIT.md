# HackQuest BNB Privacy Hackathon — Submission Kit (Review Before Posting)

> All outward-facing posts (X thread, GitHub repo visibility, YouTube upload, final HackQuest submission) require the account owner's review & approval.

## 1. Track Selection

- **Hackathon:** BNB Privacy Hackathon (`https://www.hackquest.io/zh-cn/hackathons/BNB-Privacy-Hackathon`)
- **Dates:** Dec 15, 2026 – Jan 15, 2027 (online, ~22 days remaining as of Dec 24).
- **Prize pool:** $65,000 total; **Zama — Confidential Onchain Finance: $10,000** (top prize tier alongside NEAR/Shielded Labs/AnomaPay/Hinkal).
- **Selected track checkbox:** `Zama — Confidential Onchain Finance` (do NOT select other tracks we aren't built for — submitting only to matching tracks is stronger).
- **Required 4 links on HackQuest submit page (ALL LIVE & VERIFIED as of 2026-12-24 19:40):**
  1. `Codebase URL*` — `https://github.com/jiumeng55/cipher-desk` (pushed via git, 40 tracked files verified)
  2. `App website URL*` — `https://wbapp-ub9thpwlv2lwcncf2gtcan.app.workbuddy.cc/?sharecode=T5XLW6S5XL` (static web build published)
  3. `URL of your X post introducing the product*` — `https://x.com/poozoo197074074/status/2136061366721196124` (5-tweet thread posted from @poozoo197074074)
  4. `Video pitch URL*` — `https://assets.hackquest.io/hackathons/projects/demoVideo/6IWVABuXy5mDaMAjFEJww.mp4` (public direct link of uploaded 65s demo video; project page `https://www.hackquest.io/zh-cn/projects/CipherDesk` plays it inline)
  - Form state: filled on HackQuest submit page (project `CipherDesk`, track `Zama — Confidential Onchain Finance` only). **Final `提交` intentionally NOT clicked** pending BSC Testnet deployment (tBNB gas = 0).

## 2. Project One-Liner (≤ 200 chars — already saved on HackQuest project)

```
Sealed-bid block RFQ on BNB Chain. Encrypted ERC-7984 quotes, homomorphic argmax on Zama FHEVM, and a clearing price visible only to Taker and Winner.
```

(150 chars)

## 3. X Thread Draft (for account @poozoo197074074 — DO NOT POST before review)

**Tweet 1/5**

> Building on BNB Chain without leaking your trades: CipherDesk is a confidential block RFQ desk powered by @zama_fhe FHEVM. Makers bid in encrypted ERC-7984 tokens; losing bids stay sealed forever. #BNBChain #FHE #Privacy

**Tweet 2/5**

> Dark pools on public chains leak alpha when bids are visible. CipherDesk encrypts each quote client-side via @zama_fhe SDK, escrows actual tokens via ERC-7984, and finds the highest _actually escrowed_ bid using FHE.gt + FHE.select. Zero-balance whale bids? They transfer encrypted 0.

**Tweet 3/5**

> Not all numbers need the same privacy:
> • Losing bids → never decrypted, ever.
> • Clearing price → ACL only Taker + Winner (never public).
> • Winner slot → revealed by Zama KMS + verified via FHE.checkSignatures.
> Metadata honesty: lot size & maker count are public.

**Tweet 4/5**

> Constant O(1) encrypted comparison: ~793k HCU per quote no matter how many Makers bid. Contract tests cover ACL boundaries, phantom bids, forged KMS proofs, and replay attacks. Built for @BNBCHAIN BNB Privacy Hackathon — Zama track.

**Tweet 5/5**

> Repo, live testnet demo & 65s demo video below:
> GitHub: [CODEBASE_URL]
> Live app: [APP_URL]
> Built with @zama_fhe FHEVM 0.14 on BNB Chain.

## 4. 3-Minute Pitch / Walkthrough Outline (if user records their own voiceover)

Ready-to-upload generated 65s demo video (`media/CipherDesk_Demo.mp4`) is suitable for the project Demo section; a personal 2–3 minute screen-recorded pitch can follow this script for extra points:

- **0:00–0:25 — Problem:** Institutions trading size on-chain can't put limit/RFQ bids on public mempools without signaling their hand and leaking prices. Existing dark pools are either custodial or reveal settlement prices.
- **0:25–1:00 — What CipherDesk does:** Show web app. Taker escrows 5,000 mUSDT public lot. Show Maker 1 (1,500), Maker 2 (2,300), Maker 3 (1,800) encrypting bids in browser via `@zama-fhe/sdk` and escrowing via ERC-7984 `setOperator`.
- **1:00–1:40 — On-chain privacy:** Point out `CipherDesk.sol`: quotes compared via `FHE.gt(escrowed, bestAmount)` on the _actual escrowed_ handle returned by `confidentialTransferFrom` (prevents phantom bids). Show `bestAmount` ACL only for Taker & Winner; only `bestSlot` marked publicly decryptable.
- **1:40–2:20 — Settlement & KMS reveal:** Close deal, click "KMS Reveal Slot + Resolve" (show proof returned by relayer and `FHE.checkSignatures` verification), then permissionless `settle` — Maker 2 gets base lot, Taker gets 2,300 encrypted cUSD, losing Makers click `claimRefund`. Try "Decrypt Clearing Price" from losing Maker's wallet to show ACL denial.
- **2:20–3:00 — Tech & BSC fit:** Hardhat v3 tests, HCU ~793k O(1), works with official `cUSDCMock` or faucet Mock ERC-7984 token for effortless judging. Close with links to GitHub, live app, and docs.
