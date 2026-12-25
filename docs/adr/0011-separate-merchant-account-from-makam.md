---
status: accepted
---

# Fund for Indonesia does not share a payment merchant account with Makam.co.id

The 18 September PRD asked whether payments would run through the same merchant account as Makam.co.id; the 19 September revision dropped the question without answering it. The answer is no: each platform holds its own merchant account at the Payment Provider. Both are built by the same team inside the same group, so sharing is the cheaper and more obvious path, which is exactly why this needs writing down.

## Considered options

- One shared Sumopod merchant account for both platforms. Rejected: donated money held for beneficiaries would settle into the same Provider Balance as another platform's revenue. `GATEWAY_CLEARING` in this repo's ledger is debited on every settlement and is meant to track that balance, so reconciliation would be comparing our books against a pot that is not all ours. The failure would be a quiet drift rather than a loud error.
- A merchant account per platform. Accepted.

## Consequences

- Two provider onboardings, two API keys, two webhook secrets. The active provider and its credentials are per deployment, never shared between the two products.
- Reconciliation can state a real invariant: the Provider Balance equals `GATEWAY_CLEARING` less what an Admin has withdrawn.

**Update, 27 September 2026 (prd-compliance 27):** the withdrawal is now modelled. `completePayout` (src/lib/money/payouts.ts) is the second Admin recording a transfer by hand, and it posts DEBIT `PAYOUT_CLEARING` / CREDIT `GATEWAY_CLEARING` — so the account that settlement debits is finally credited by something, and the invariant above can be asserted. What is still missing is the other half: `GATEWAY_CLEARING` is a single account, not one per provider, so a settlement against a second provider would still land in the same pot. That is a separate gap (a second provider, PRD FFI-18) and this paragraph is otherwise left unedited as the historical record.
- Commingled funds cannot be unwound after the fact. A settled provider balance carries no record of which platform each rupiah arrived for, so this decision has to hold from the first real payment, not from the first audit.

**Update, 10 November 2026 (pks-pemenuhan 04):** inside this platform's merchant account there are now two, `YAYASAN` and `BADAN_USAHA`, with a ledger tagged by entity and reconciliation per entity. See [ADR 0027](0027-two-merchant-accounts-inside-ffi.md). This record is otherwise left unedited.

**Update, 25 December 2026:** the invariant above left out the provider's own fee. Settlement debits `GATEWAY_CLEARING` with the Gross, while the provider credits the merchant account with the Gross less its fee, so the Provider Balance equals `GATEWAY_CLEARING` less `PROVIDER_FEE`, less what has been withdrawn, paid out or refunded. `providerBalances` (src/lib/money/ledger.ts) reads both accounts. No journal changed.
