/**
 * Program IDL in camelCase format in order to be used in JS/TS.
 *
 * Note that this is only a type helper and is not the actual IDL. The original
 * IDL can be found at `target/idl/coin_draw.json`.
 */
export type CoinDraw = {
  "address": "8CtYxApngpo6GBYEQKibzMZg98wnUBNkS4sMqU5TGvh2",
  "metadata": {
    "name": "coinDraw",
    "version": "0.1.0",
    "spec": "0.1.0"
  },
  "instructions": [
    {
      "name": "draw",
      "discriminator": [
        61,
        40,
        62,
        184,
        31,
        176,
        24,
        130
      ],
      "accounts": [
        {
          "name": "recipient",
          "writable": true,
          "signer": true
        },
        {
          "name": "inventory",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  105,
                  110,
                  118,
                  101,
                  110,
                  116,
                  111,
                  114,
                  121
                ]
              }
            ]
          }
        },
        {
          "name": "receipt",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  114,
                  101,
                  99,
                  101,
                  105,
                  112,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "recipient"
              },
              {
                "kind": "arg",
                "path": "requestId"
              }
            ]
          }
        },
        {
          "name": "asset",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  97,
                  115,
                  115,
                  101,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "receipt"
              }
            ]
          }
        },
        {
          "name": "coreProgram",
          "address": "CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "requestId",
          "type": {
            "array": [
              "u8",
              16
            ]
          }
        }
      ]
    },
    {
      "name": "drawPaid",
      "docs": [
        "Pays a signed quote and draws from the paid inventory in one instruction.",
        "The instruction immediately before this one must be an Ed25519 verification of `quote`."
      ],
      "discriminator": [
        197,
        166,
        28,
        93,
        82,
        132,
        77,
        231
      ],
      "accounts": [
        {
          "name": "buyer",
          "writable": true,
          "signer": true
        },
        {
          "name": "config",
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
          "name": "inventory",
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
                  105,
                  110,
                  118,
                  101,
                  110,
                  116,
                  111,
                  114,
                  121
                ]
              }
            ]
          }
        },
        {
          "name": "receipt",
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
                  114,
                  101,
                  99,
                  101,
                  105,
                  112,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "buyer"
              },
              {
                "kind": "arg",
                "path": "requestId"
              }
            ]
          }
        },
        {
          "name": "asset",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  97,
                  115,
                  115,
                  101,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "receipt"
              }
            ]
          }
        },
        {
          "name": "treasury",
          "writable": true
        },
        {
          "name": "paymentMint",
          "docs": [
            "Required only for SPL quotes."
          ],
          "optional": true
        },
        {
          "name": "buyerToken",
          "docs": [
            "Buyer's source token account. Required only for SPL quotes."
          ],
          "writable": true,
          "optional": true
        },
        {
          "name": "treasuryToken",
          "docs": [
            "Treasury's associated token account. Required only for SPL quotes."
          ],
          "writable": true,
          "optional": true
        },
        {
          "name": "tokenProgram",
          "optional": true
        },
        {
          "name": "instructions",
          "address": "Sysvar1nstructions1111111111111111111111111"
        },
        {
          "name": "coreProgram",
          "address": "CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "requestId",
          "type": {
            "array": [
              "u8",
              16
            ]
          }
        },
        {
          "name": "quote",
          "type": "bytes"
        }
      ]
    },
    {
      "name": "initialize",
      "discriminator": [
        175,
        175,
        109,
        31,
        13,
        152,
        155,
        237
      ],
      "accounts": [
        {
          "name": "payer",
          "writable": true,
          "signer": true
        },
        {
          "name": "inventory",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  105,
                  110,
                  118,
                  101,
                  110,
                  116,
                  111,
                  114,
                  121
                ]
              }
            ]
          }
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": []
    },
    {
      "name": "initializePaid",
      "docs": [
        "Creates the paid inventory and its quote settings. Only the program upgrade authority may call it."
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
          "name": "inventory",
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
                  105,
                  110,
                  118,
                  101,
                  110,
                  116,
                  111,
                  114,
                  121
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
      "name": "drawReceipt",
      "discriminator": [
        233,
        214,
        157,
        121,
        166,
        245,
        40,
        64
      ]
    },
    {
      "name": "inventory",
      "discriminator": [
        97,
        218,
        167,
        233,
        216,
        170,
        49,
        27
      ]
    },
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
    },
    {
      "name": "paidReceipt",
      "discriminator": [
        168,
        80,
        179,
        212,
        10,
        52,
        215,
        146
      ]
    }
  ],
  "errors": [
    {
      "code": 6000,
      "name": "soldOut",
      "msg": "All 32 coins have been drawn"
    },
    {
      "code": 6001,
      "name": "unauthorized",
      "msg": "Signer is not the paid draw admin"
    },
    {
      "code": 6002,
      "name": "malformedQuote",
      "msg": "Quote must be 168 bytes starting with LUSQUOT1"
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
      "name": "drawReceipt",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "recipient",
            "type": "pubkey"
          },
          {
            "name": "requestId",
            "type": {
              "array": [
                "u8",
                16
              ]
            }
          },
          {
            "name": "asset",
            "type": "pubkey"
          },
          {
            "name": "serial",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "inventory",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "available",
            "type": "u32"
          }
        ]
      }
    },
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
    },
    {
      "name": "paidReceipt",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "buyer",
            "type": "pubkey"
          },
          {
            "name": "requestId",
            "type": {
              "array": [
                "u8",
                16
              ]
            }
          },
          {
            "name": "asset",
            "type": "pubkey"
          },
          {
            "name": "serial",
            "type": "u8"
          },
          {
            "name": "paymentMint",
            "type": "pubkey"
          },
          {
            "name": "amount",
            "type": "u64"
          }
        ]
      }
    }
  ]
};
