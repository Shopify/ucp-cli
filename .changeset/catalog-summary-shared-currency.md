---
"@shopify/ucp-cli": patch
---

`catalog search --view :summary` now reports `price_min`/`price_max` only when every lower and upper bound in the result set shares one currency, and returns `null` for both when the page mixes currencies (#83). Sellers answer in their own market presentment currency, so the previous range compared minor units across currencies (e.g. EUR `3032` next to MMK `29400000`). `count` and `sellers` are unchanged, a valid `0` is still kept, and single-currency pages produce the same range as before.
