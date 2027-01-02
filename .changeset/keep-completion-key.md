---
"@shopify/ucp-cli": patch
---

`ucp checkout complete` names the idempotency key it sent when the connection drops or the business answers with a 5xx, and accepts that key again with `--idempotency-key <uuid>`. Before, a rerun always sent a new key, so a completion whose reply was lost could not be repeated safely.
