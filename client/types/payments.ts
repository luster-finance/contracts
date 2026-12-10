/**
 * Program IDL in camelCase format in order to be used in JS/TS.
 *
 * Note that this is only a type helper and is not the actual IDL. The original
 * IDL can be found at `target/idl/payments.json`.
 */
export type Payments = {
  "address": "8CtYxApngpo6GBYEQKibzMZg98wnUBNkS4sMqU5TGvh2",
  "metadata": {
    "name": "payments",
    "version": "0.1.0",
    "spec": "0.1.0"
  },
  "instructions": [
    {
      "name": "initializePaid",
      "docs": [
        "Creates the quote settings. Only the program upgrade authority may call it."
      ],
      "discriminator": [
        53,
        204,
        221,
        82,
        241,
        106,
        94,
        21
      ],
      "accounts": [
        {
          "name": "admin",
          "writable": true,
          "signer": true
        },
        {
          "name": "config",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  97,
                  105,
                  100,
                  45,
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "program",
          "address": "8CtYxApngpo6GBYEQKibzMZg98wnUBNkS4sMqU5TGvh2"
        },
        {
          "name": "programData"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "quoteSigner",
          "type": "pubkey"
        },
        {
          "name": "treasury",
          "type": "pubkey"
        }
      ]
    },
    {
      "name": "updatePaidConfig",
      "docs": [
        "Rotates the quote signing key or the treasury wallet."
      ],
      "discriminator": [
        204,
        64,
        59,
        55,
        212,
        73,
        118,
        152
      ],
      "accounts": [
        {
          "name": "admin",
          "signer": true,
          "relations": [
            "config"
          ]
        },
        {
          "name": "config",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  97,
                  105,
                  100,
                  45,
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        }
      ],
      "args": [
        {
          "name": "quoteSigner",
          "type": "pubkey"
        },
        {
          "name": "treasury",
          "type": "pubkey"
        }
      ]
    }
  ],
  "accounts": [
    {
      "name": "paidConfig",
      "discriminator": [
        183,
        63,
        63,
        10,
        81,
        222,
        36,
        7
      ]
    }
  ],
  "errors": [
    {
      "code": 6001,
      "name": "unauthorized",
      "msg": "Signer is not the paid draw admin"
    },
    {
      "code": 6002,
      "name": "malformedQuote",
      "msg": "Quote must be 168 bytes starting with LUSQUOTE"
    },
    {
      "code": 6003,
      "name": "missingQuoteSignature",
      "msg": "The previous instruction must verify the quote with Ed25519"
    },
    {
      "code": 6004,
      "name": "invalidQuoteSignature",
      "msg": "Ed25519 instruction must hold one inline signature"
    },
    {
      "code": 6005,
      "name": "wrongQuoteSigner",
      "msg": "Quote was not signed by the registered quote key"
    },
    {
      "code": 6006,
      "name": "quoteMismatch",
      "msg": "Signed message differs from the quote argument"
    },
    {
      "code": 6007,
      "name": "wrongProgram",
      "msg": "Quote is for another program"
    },
    {
      "code": 6008,
      "name": "wrongBuyer",
      "msg": "Quote is for another buyer"
    },
    {
      "code": 6009,
      "name": "wrongRequest",
      "msg": "Quote is for another request ID"
    },
    {
      "code": 6010,
      "name": "wrongTreasury",
      "msg": "Payment destination is not the configured treasury"
    },
    {
      "code": 6011,
      "name": "wrongMint",
      "msg": "Payment mint or token accounts do not match the quote"
    },
    {
      "code": 6012,
      "name": "quoteExpired",
      "msg": "Quote has expired"
    },
    {
      "code": 6013,
      "name": "insufficientPayment",
      "msg": "Treasury received less than the quoted amount"
    }
  ],
  "types": [
    {
      "name": "paidConfig",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "admin",
            "type": "pubkey"
          },
          {
            "name": "quoteSigner",
            "type": "pubkey"
          },
          {
            "name": "treasury",
            "type": "pubkey"
          }
        ]
      }
    }
  ]
};
