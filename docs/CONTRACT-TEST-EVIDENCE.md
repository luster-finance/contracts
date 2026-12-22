# LUS-92 local verification evidence

> **Historical record.** These results were measured on 2026-12-11, when the program still had the ORAO and MagicBlock routes. Those routes were removed after commit [`43de8d9`](https://github.com/luster-finance/contracts/tree/43de8d91f3f8f70b4b4a6d1606e2fbcfa7ffdb25). Links to removed files point to that commit. For the current tests, see [Contract test layers](CONTRACT-TESTS.md).

Executed on 2026-12-11 with Agave 4.4.2, Anchor 1.2.2, the pinned oracle fixtures and the SQLite-backed indexer. Each validator used ephemeral wallets. Signatures below identify transactions on those local ledgers. [Reproduction commands and coverage](https://github.com/luster-finance/contracts/blob/43de8d91f3f8f70b4b4a6d1606e2fbcfa7ffdb25/docs/CONTRACT-TESTS.md)

| Suite | Result |
| --- | --- |
| Signed LiteSVM | 5 tests passed. The deadline check covered three slots. |
| Standalone TypeScript marketplace | 7 cases passed. |
| `orao_upgrade_and_fifo_transactions` | 100 reservations, 4 fixed settlements, 1 weighted settlement, 2 weighted refunds. |
| `magicblock_purchases_outage_recovery_and_buyback` | 6 purchases, 6 official callbacks, 3 deliveries, 3 refunds, 1 buyback. |

The signed LiteSVM run recorded the following deadline outcomes.

```text
LiteSVM deadline=100 callback_slot=99 accepted=true principal=120000
LiteSVM deadline=100 callback_slot=100 accepted=false principal=120000
LiteSVM deadline=100 callback_slot=101 accepted=false principal=120000
```

In a disposable build, changing the callback guard to accept equality failed the same assertion at slot 100. The result stored `Some(100)` where the test expected `None`.

## Finalized observations

### ORAO

| Transaction | Slot | Signature | Observed result |
| --- | ---: | --- | --- |
| upgraded old SBF with pending ORAO orders | 302 | `MAwXm15Vfji5sQkZZ52Cq4VyJq2vbW9H3SknTsmFZB5twH4n96hHUq3LMdYMDD44ZYLE1s23kCYZDSeAKZi2KN7` | All ten watched accounts retained their bytes across the upgrade. |
| ORAO FIFO prize delivery | 883 | `3uugGnWoBxvjUVrmxU7ETd54TAdkzjPX4RiUAvd8UaDQ2CimtHcbB86KhW9oqzacBzQaWrgiRsy9DJj2HzMHXTcA` | Sequence 0. NFT `xAZym5xYg4Eq1dp8DSn3FhQ5WnNUQAjSxPNgj3Pb115` moved to `BPFcRpyyu7PQ5LmunysbPiCxyUhK1JxkPYgWRpp2sgej`. 99 assets remained. |
| ORAO FIFO prize delivery | 916 | `5qULRxaouhD3TX9efSLDNp8EoNw5oxje4E4ALBzbJrQgxdaWFG9SgFjTDBVADZGs9R11JGLz8UYx4Urk7LWbYiwx` | Sequence 1. NFT `66oekgU2tJNo6LV87zrYtkMLSiWYddBUq66n8fGMid4H` moved to `BPFcRpyyu7PQ5LmunysbPiCxyUhK1JxkPYgWRpp2sgej`. 98 assets remained. |
| ORAO FIFO prize delivery | 1158 | `4ktVPVDBvRcStFiSvw5jrGo24jvMrW4Ck7C16RKgwz3Y6QqQXbb7BcznWf8D11fJSKDAeYRxAhhpJ1jXTE1LWbKz` | Sequence 2. NFT `GMo6i4CCn9iBbhgQsog2Z54U9yhnM38KP5S6449bQHCG` moved to `BPFcRpyyu7PQ5LmunysbPiCxyUhK1JxkPYgWRpp2sgej`. 97 assets remained. |
| ORAO FIFO prize delivery | 1223 | `2MK5FmKTbQ6d4Ah2urq43BwE8dUYR3mCT3Sy2B9WBp84wBLE6TjvqEto9tVHhxDBoMMePRNSXnR9qQ1GFERms5tV` | Sequence 3. NFT `GNgRkaQFDNRsUr8KRG9cmPY9N72xkQgEhmUca6uUaoZp` moved to `BPFcRpyyu7PQ5LmunysbPiCxyUhK1JxkPYgWRpp2sgej`. 96 assets remained. |
| SPL purchase | 998 | `4pGYrQMqzgs3BVzDLXgDELW4Vfh5AAw1d6kGmFMdXyUmz4wt8yEw9RZQfrjbsqAC5jN4ZuQU2CdMGiZZ4fDmtahS` | Treasury received 2,500,000 base units. Mint `9CRSZwV6Wu2AGZHEMcxMGTe1eVKFWJBghnZAvj63QbQZ`. |
| Token-2022 purchase | 1030 | `BaMZRwLUgu4qUXsfZ9Sov4SncXMBR8dDkQkWazqAUpiBoVyWMzisbJ4YHACxrT1Gyw1rmdkbUBkVsFfZifkC3Qc` | Treasury received 2,500,000 base units. Mint `G8boR4DoEFjUPXfwAKf886wpJmDmWgUG51FhhDGkbprk`. |
| Token-2022 transfer-fee rollback | 966 | `ayLam8eiiwgJ3Xg7RSRkpY7Nfai5SjyLEEV32McGsp7iwVbKchPsSBEFmYerHohNeVcGsbKY8S7g6SYPbYaGPRr` | Program error `{"InstructionError":[2,{"Custom":6013}]}`. Payment and inventory stayed unchanged. |
| ORAO weighted delivery | 373 | `2RrE6cWLAmoZMGSLcxqgk1bMwZjVKCcCR9JUERVb25hB8xazgLkWSoRDWgoNa6UYd1XVUHTDrUQuKWmqvNvrgeu7` | The carried-over ticket transferred NFT `3AGpuq3FSorrVDnuSHhfDZpcXzFcrbYqZSg9zyveR5Sm` to `BPFcRpyyu7PQ5LmunysbPiCxyUhK1JxkPYgWRpp2sgej`. |

### MagicBlock

| Transaction | Slot | Signature | Observed result |
| --- | ---: | --- | --- |
| MagicBlock purchase blocked by old ORAO head | 156 | `37qhoKEcRGe6FwYopgR2ZwEUXtqiBGA9AR8EQWosDWxu1N95EmLzgfQT5S1wseQgFEJrdWFmb6wRYhoUwxAKSRvy` | Program error 7005. Payment and the FIFO head stayed unchanged. |
| Fixed SOL purchase | 224 | `4TFkqLjrwNf7kMKs6M5fZMXX92xVUUNPDkvnXHFFgjXXt6psLHqcBSd1PyUopJoASS4yfuGjAerv4LLjLNzE3ssd` | 120,000 base units in escrow. 2,296,800 + 3,542,640 lamports in result and receipt rent, 500,000 lamports in oracle fees and 10,000 lamports in transaction fees. |
| Weighted SPL purchase | 225 | `3MvbibuWCbGBQmvexfSuTRTqr7YLcnhWXbGmj8Qrvespsuvrq1BjzdmnAvok1DZfn9bHw9FBRR7Cg5e6KozgNuki` | 120,000 base units in escrow. 2,296,800 + 3,542,640 lamports in result and receipt rent, 500,000 lamports in oracle fees and 10,000 lamports in transaction fees. |
| Fixed Token-2022 purchase during outage | 580 | `2uLscE7YKCs3WoFTqSGEkNxV9StSREBomutsLXBk6sJJN71P7g6KdFF6ZYrMJcuwC2TE2KQiwtixsXmEWcsPiJ2T` | 120,000 base units in escrow. 2,296,800 + 3,542,640 lamports in result and receipt rent, 500,000 lamports in oracle fees and 10,000 lamports in transaction fees. |
| Fixed SOL purchase during outage | 581 | `2Rc9zawavkgvKGG7TqmFHooPEHFosGWdGj1Zjg26pg4b1Q4vge979h9mjaSw61zNhPTBY5h84Y8wneCGY4zYHVkB` | 120,000 base units in escrow. 2,296,800 + 3,542,640 lamports in result and receipt rent, 500,000 lamports in oracle fees and 10,000 lamports in transaction fees. |
| Weighted Token-2022 purchase during outage | 583 | `5TkC92yrFLF6XWKfqZni7imAabKVKicUm1AC3CVDEFNr9MkygNLKNBVaMafVavGn5d2T3NSawsZW4CHSRK65Vn7N` | 120,000 base units in escrow. 2,296,800 + 3,542,640 lamports in result and receipt rent, 500,000 lamports in oracle fees and 10,000 lamports in transaction fees. |
| Fixed SOL purchase after restart | 904 | `4DyfyZpWxmuzGN13xBhBBA6DjnY2ABFtDoYNqkkaNcEsyfxLJEtHdWphfBjMbdbjx2iYSjYT4sCaD73bvoxCsrAx` | 120,000 base units in escrow. 2,296,800 + 3,542,640 lamports in result and receipt rent, 500,000 lamports in oracle fees and 10,000 lamports in transaction fees. |
| Accepted official callback | 225 | `4mZ1PUnm3x439SsW3RoJPH3p6tZynuaWJcbUVDfXNcLxkKmMhWrty7nLrVjQe1aam5MWkC3FPJZVpxcJ5j8CgLjo` | Deadline 320. Result accepted. Receipt `9qFviBaGtnF6MZDeCoTm6ykjBQoP3wZtGuwXKTXjgncF`. |
| Accepted official callback | 226 | `3RzZmM7FA1cBZP9vtXzpvPHLhzRTMQ1C2PQ4i1GL4iQHXaVU96zXd6F9tyzv2S8wqJJTNct2S6Dcn5piHrBFBvH4` | Deadline 312. Result accepted. Receipt `AzGLzV2aye5L6FobMkHTHo5cYWX7H7a3Ff2yioWwf9jR`. |
| Late official callback | 680 | `5HBtcdb3xeT4uMDpJn9wNVGUEZG9iCUKyQAptHngkPnt4srDbon4hybXx4MzEEFDcZ48JmRZqy442TxvDCz9EBpF` | Deadline 676. Result ignored. Receipt `FPEdXMvbUBPrSpQzjB2MiuYjWMj7KPrLrWAVb4dUHjxF`. |
| Late official callback | 680 | `45QbQ1vUUpxp6eHZtMhwwxPWTxDyFyaNU9SYJdfVzaH1pCygqh5KZ34VJN7UVKjUu6vz9vY3mUY4qPHLoirGGYxE` | Deadline 677. Result ignored. Receipt `35uZ8uLYkt5YkYcqGGWdKfQsCRxxVvc1dZbKo3FBBbQb`. |
| Late official callback | 680 | `y2AGiGTWbCVZFqVkzcJkSotuwKSPgrFLT7YqGfvW9P5MzSanmv66ov7m8LDp46ftAbk8pWKUX3ci7DFiJrbNM2t` | Deadline 670. Result ignored. Receipt `HHV648kSs7hwKLFtfRHN9c8TBWRU3nU2B8Cp4aRB78Tc`. |
| Accepted official callback | 905 | `4bXbDWMpUaSVnyVNshPhbGdmWYHN4NvMHkqWF7TSjnTo427WAMuGRPndAAc6S85gGN6NjXkeaoHEsv9vaWrgpKQT` | Deadline 1000. Result accepted. Receipt `sweVBBu5rooh5XTPnvPiSLR3GWnUT2G2cSEz7PWcvnY`. |
| MagicBlock prize delivery | 323 | `4R2NpqDArJWBX5wfNRrCh3Da4yudLqtKFFYMfUuByBhniEv3dZ6P6zpPPYgLk2fvoyRxG3q48wjNqgw8QxkAatqf` | NFT `B8gR6TH7s3yK8kChCBmEJxWRef31qPvUuKUS4F1Hfot5` moved to `DbHsof7CeMoSpcTUXjozZSvAraThgYXP3hVHvW3bmX7p`. The replay at slot 355 failed. |
| MagicBlock prize delivery | 387 | `EAzr1jFXbgwyP2ELmpPTyFY5v6La5KTeCYEWVjGcbzkN7jbKZ386rCNSttEMeANFxkhfyTfACRkutbVqumcFXbv` | NFT `5UNtV7Dzpib5s9ej4wgvoZcwAcSbmBVZ2RfGE7tmJi36` moved to `DbHsof7CeMoSpcTUXjozZSvAraThgYXP3hVHvW3bmX7p`. The replay at slot 419 failed. |
| MagicBlock prize delivery | 1066 | `5Hd76J4PHejpCM6aKcbhtopptjzCMRZxnUUENnx1ixGLHER5QXxxB1cqfatpX3Dcwm6sG1goJa7uaG1XzWL8UbTD` | NFT `GcqjcS4nhesBaAcuvb4e83QuLMicsJ5FCJJczfKWS2cL` moved to `DbHsof7CeMoSpcTUXjozZSvAraThgYXP3hVHvW3bmX7p`. The replay at slot 1098 failed. |
| proceeds claim | 451 | `4jvhxnYjFN99czD7dpVqaesSZ4VJ2U2LKiQ96qbjDt4c8sTtvLpNeYgbg29goX6odHT8dh9V3ZYPQ7wkS9ruzBFi` | Recipient `11157t3sqMV725NVRLrVQbAu98Jjfk1uCKehJnXXQs` balance rose from 2,000,300,000 to 2,000,420,000 base units. The replay at slot 483 failed. |
| proceeds claim | 515 | `5D6r93hQEHxUB1kkeJGxyZWwveUg9tDysvA2k59Ds9quoU2jHxVSu6i1pSy8WGDUjXPUF3vKKRDgG7GtxH6a3WgW` | Recipient `11157t3sqMV725NVRLrVQbAu98Jjfk1uCKehJnXXQs` balance rose from 0 to 120,000 base units. The replay at slot 547 failed. |
| principal refund | 744 | `2T9g7YmMU6PuU5s9Xeco5BSh7Eg3KH7meVs2r9tr9HQfPHY1TBe65mFekdjMqgDU5EECXUog8FKw4ycRR6vs3T3T` | Recipient `DbHsof7CeMoSpcTUXjozZSvAraThgYXP3hVHvW3bmX7p` balance rose from 4,965,550,200 to 4,965,670,200 base units. The replay at slot 776 failed. |
| principal refund | 840 | `49CneDv2LZJm7V7BSaJYYg94LH46Pq2fTP1uUPmhAL8Tk8RYSCLryDmdK26VgfsVDcQSagtB4JYSavY2ghBmkr55` | Recipient `DbHsof7CeMoSpcTUXjozZSvAraThgYXP3hVHvW3bmX7p` balance rose from 9,760,000 to 9,880,000 base units. The replay at slot 872 failed. |
| principal refund | 1002 | `5GksY8vkKDXnsRXQJobhubQhsQCEvZHb6SoRStbeXhw2wZ6EhDazv3CfXGiJ5eD9QjmmbasKusyVHdTd5Utg2yXb` | Recipient `DbHsof7CeMoSpcTUXjozZSvAraThgYXP3hVHvW3bmX7p` balance rose from 9,880,000 to 10,000,000 base units. The replay at slot 1034 failed. |
| proceeds claim | 1130 | `2WngFcqf5TBz1WcP2WQmu8aSo3vVYqXsMfpbCfonTU1Amotd8od1Zu8njycch3uWtBthQY4EqexxUFmo5qvf8yep` | Recipient `11157t3sqMV725NVRLrVQbAu98Jjfk1uCKehJnXXQs` balance rose from 2,000,420,000 to 2,000,540,000 base units. The replay at slot 1162 failed. |
| weighted buyback | 1194 | `522iWPGhJmPdhX58dcr1g94bvTmgzgTzQrSf8f1C1aMDeedW2PZgH1cutPiQMRbXS2hfjf9ypjZLUtt2P9nevwCx` | The buyer received 50,000 base units and NFT `5UNtV7Dzpib5s9ej4wgvoZcwAcSbmBVZ2RfGE7tmJi36` returned to `6rdmi9FEN9oNvkxxg3PvxzRWpLU82asoGRh8P3p1XaG4`. |

The upstream oracle exited after SIGTERM at observed confirmed slot 578 (PID 16574). The restarted process reached websocket readiness at observed confirmed slot 679 (PID 27188). The three late callbacks left the terminal refunds and the remaining pending ticket unchanged. The recovery draw completed when the head reservation was refunded.

CI retains the JSON transaction observations, suite names and counts in the `contracts-verification-<run-attempt>` artifact.

## Live SDK contract checks

The isolated SDK rerun used official Agave 4.4.2 with 32 ticks per slot. Rust checked each emitted program ID, ordered account list and instruction payload against its own construction. It signed and sent the matching instructions to the validator. MagicBlock logged 26 successful SDK checks and ORAO logged 22.

```text
SDK PASS initialize inventory and payments
SDK PASS seed inventory
SDK PASS magic purchase
SDK PASS orao purchase
SDK PASS magic rejects pending ORAO
SDK PASS fixed settlement
SDK PASS weighted magic delivery
SDK PASS claim ticket
SDK PASS magic refund
SDK PASS buyback quote
SDK PASS rotate payments
SDK PASS orao machine quote
```

The SDK rejected a new purchase while the older ORAO reservation was pending. An instruction built earlier also failed on-chain with error 7005 and left the buyer funds and reservation queue intact. The first fixed SOL purchase prepared after the ORAO head settled finalized with the SDK-built instructions.

| Transaction | Finalized slot | Signature | Observed result |
| --- | ---: | --- | --- |
| Prebuilt purchase rejected on-chain | 181 | `57LaGrkZB7yr3xEF5c8tnSSjvMUrCUWaoeyMaR9eiEAyAzqJQaBudFYnmZGKgwGpNw6jKboV36NEqFR9gYFV4YsT` | Error 7005 |
| ORAO head settled | 213 | `2Rp9YMTLkCpDmECqjce3pxET6d5uerq8qCMtRL6kwCZANKoLiqL9cBWg8HVUN8QZ88SyipN1u5maa6oKCDpae4kn` | NFT transferred to buyer |
| SDK-built fixed SOL purchase | 251 | `3e84drRjZ6xerPVteZ2yRqfT9eT9sszafb1NdHPCTrBCRL9Re9MZVDg2VhqWgUwRjS21FeqEAh5SNwsjsjxRxNr7` | 120,000 lamports of principal |
| SDK-built weighted SPL purchase | 253 | `2ciPuArghwTWEmvspx5fmb9SgWK5iF7L3iJ735bVVMSqWba6VtNzUisB6MrZjuHeBWAJJnif5XdjQKRG37m9ijrZ` | 120,000 token base units of principal |
| SDK-built weighted delivery | 414 | `4exE1SW7CDaxqRUwc2Yo3y76UfPkPEYYFC8uB2e63VsEt6WDpfQdy3YP3poti49BHYgPqhQbRxi6jM2hajUUNmcE` | NFT transferred to buyer |
| SDK-built Token-2022 refund | 879 | `3HPwRAUQMYm91S8YsdjouA7wTAhohjwc17uyoxSs4efonbmLRhHCfYJr7j1LCvb3y6ZKBQpvtUDE8pm5tE3eYyzK` | 120,000 token base units returned |
| SDK-built SPL proceeds claim | 544 | `2GY6KrBjTj2KYHf1hqzkV4GvZuPH7stEbdyeKwfHQGXjqvLr5a54kxCnmdeREBPm8RBBwVSvyZHGieVsLz6Nzg2v` | 120,000 token base units credited to treasury |
