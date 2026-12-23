/**
 * Program IDL in camelCase format in order to be used in JS/TS.
 *
 * Note that this is only a type helper and is not the actual IDL. The original
 * IDL can be found at `target/idl/gacha.json`.
 */
export type Gacha = {
  "address": "GgRzFpvF1PGi93duTHQewroTukCY7NhBQR6ruo92NCy6",
  "metadata": {
    "name": "gacha",
    "version": "0.1.0",
    "spec": "0.1.0"
  },
  "instructions": [
    {
      "name": "buyback",
      "discriminator": [
        106,
        117,
        64,
        30,
        56,
        69,
        7,
        45
      ],
      "accounts": [
        {
          "name": "buyer",
          "writable": true,
          "signer": true,
          "relations": [
            "receipt"
          ]
        },
        {
          "name": "pool",
          "writable": true,
          "relations": [
            "receipt"
          ]
        },
        {
          "name": "receipt",
          "writable": true
        },
        {
          "name": "prize",
          "writable": true
        },
        {
          "name": "core",
          "accounts": [
            {
              "name": "asset",
              "writable": true
            },
            {
              "name": "coreProgram",
              "address": "CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d"
            },
            {
              "name": "collection",
              "optional": true
            }
          ]
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        },
        {
          "name": "payout",
          "accounts": [
            {
              "name": "currencyMint"
            },
            {
              "name": "vault",
              "writable": true
            },
            {
              "name": "destination",
              "writable": true
            },
            {
              "name": "tokenProgram",
              "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
            }
          ]
        },
        {
          "name": "instructions",
          "address": "Sysvar1nstructions1111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "position",
          "type": "u8"
        },
        {
          "name": "expiresSlot",
          "type": "u64"
        }
      ]
    },
    {
      "name": "claimPayment",
      "discriminator": [
        69,
        112,
        250,
        167,
        37,
        156,
        200,
        30
      ],
      "accounts": [
        {
          "name": "pool",
          "relations": [
            "receipt"
          ]
        },
        {
          "name": "receipt",
          "writable": true
        },
        {
          "name": "buyer",
          "writable": true,
          "relations": [
            "receipt"
          ]
        },
        {
          "name": "recipient",
          "writable": true
        },
        {
          "name": "paymentMint",
          "optional": true
        },
        {
          "name": "escrowToken",
          "writable": true,
          "optional": true
        },
        {
          "name": "recipientToken",
          "writable": true,
          "optional": true
        },
        {
          "name": "tokenProgram",
          "optional": true
        }
      ],
      "args": []
    },
    {
      "name": "closeEcvrfTicket",
      "discriminator": [
        34,
        84,
        235,
        88,
        14,
        133,
        50,
        90
      ],
      "accounts": [
        {
          "name": "receipt",
          "writable": true,
          "relations": [
            "record"
          ]
        },
        {
          "name": "record",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  101,
                  99,
                  118,
                  114,
                  102,
                  45,
                  114,
                  101,
                  99,
                  111,
                  114,
                  100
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
          "name": "buyer",
          "writable": true,
          "relations": [
            "receipt"
          ]
        },
        {
          "name": "eventAuthority"
        },
        {
          "name": "program"
        }
      ],
      "args": []
    },
    {
      "name": "configureEcvrf",
      "discriminator": [
        36,
        229,
        249,
        244,
        187,
        15,
        212,
        103
      ],
      "accounts": [
        {
          "name": "admin",
          "writable": true,
          "signer": true,
          "relations": [
            "inventory",
            "machine"
          ]
        },
        {
          "name": "ecvrfConfig",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  101,
                  99,
                  118,
                  114,
                  102,
                  45,
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              },
              {
                "kind": "account",
                "path": "pool"
              }
            ]
          }
        },
        {
          "name": "pool"
        },
        {
          "name": "inventory",
          "optional": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  111,
                  111,
                  108
                ]
              }
            ]
          }
        },
        {
          "name": "machine",
          "optional": true
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "deployment",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        },
        {
          "name": "publicKey",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        }
      ]
    },
    {
      "name": "createMachine",
      "discriminator": [
        68,
        24,
        217,
        254,
        119,
        181,
        215,
        57
      ],
      "accounts": [
        {
          "name": "payer",
          "writable": true,
          "signer": true
        },
        {
          "name": "authority",
          "signer": true
        },
        {
          "name": "program",
          "address": "GgRzFpvF1PGi93duTHQewroTukCY7NhBQR6ruo92NCy6"
        },
        {
          "name": "programData"
        },
        {
          "name": "pool",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  97,
                  99,
                  104,
                  105,
                  110,
                  101
                ]
              },
              {
                "kind": "arg",
                "path": "poolId"
              }
            ]
          }
        },
        {
          "name": "currencyMint"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "poolId",
          "type": "u64"
        },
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
        },
        {
          "name": "price",
          "type": "u64"
        },
        {
          "name": "policy",
          "type": {
            "defined": {
              "name": "policy"
            }
          }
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
          "name": "admin",
          "writable": true,
          "signer": true
        },
        {
          "name": "pool",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  111,
                  111,
                  108
                ]
              }
            ]
          }
        },
        {
          "name": "collection",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  108,
                  108,
                  101,
                  99,
                  116,
                  105,
                  111,
                  110
                ]
              }
            ]
          }
        },
        {
          "name": "program",
          "address": "GgRzFpvF1PGi93duTHQewroTukCY7NhBQR6ruo92NCy6"
        },
        {
          "name": "programData"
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
      "args": []
    },
    {
      "name": "refundEcvrf",
      "discriminator": [
        147,
        89,
        91,
        157,
        222,
        242,
        157,
        214
      ],
      "accounts": [
        {
          "name": "receipt",
          "writable": true,
          "relations": [
            "record"
          ]
        },
        {
          "name": "record",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  101,
                  99,
                  118,
                  114,
                  102,
                  45,
                  114,
                  101,
                  99,
                  111,
                  114,
                  100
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
          "name": "inventory",
          "writable": true,
          "optional": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  111,
                  111,
                  108
                ]
              }
            ]
          }
        },
        {
          "name": "machine",
          "writable": true,
          "optional": true
        }
      ],
      "args": []
    },
    {
      "name": "registerPrize",
      "discriminator": [
        38,
        50,
        62,
        216,
        115,
        205,
        215,
        92
      ],
      "accounts": [
        {
          "name": "payer",
          "writable": true,
          "signer": true
        },
        {
          "name": "admin",
          "signer": true,
          "relations": [
            "pool"
          ]
        },
        {
          "name": "pool",
          "writable": true
        },
        {
          "name": "prize",
          "writable": true
        },
        {
          "name": "core",
          "accounts": [
            {
              "name": "asset",
              "writable": true
            },
            {
              "name": "coreProgram",
              "address": "CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d"
            },
            {
              "name": "collection",
              "optional": true
            }
          ]
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "tier",
          "type": "u8"
        },
        {
          "name": "position",
          "type": "u8"
        },
        {
          "name": "declaredValue",
          "type": "u64"
        }
      ]
    },
    {
      "name": "removePrize",
      "discriminator": [
        254,
        86,
        163,
        155,
        13,
        184,
        84,
        106
      ],
      "accounts": [
        {
          "name": "payer",
          "writable": true,
          "signer": true
        },
        {
          "name": "admin",
          "signer": true,
          "relations": [
            "pool"
          ]
        },
        {
          "name": "pool",
          "writable": true,
          "relations": [
            "prize"
          ]
        },
        {
          "name": "prize",
          "writable": true
        },
        {
          "name": "rentPayer",
          "writable": true,
          "relations": [
            "prize"
          ]
        },
        {
          "name": "core",
          "accounts": [
            {
              "name": "asset",
              "writable": true
            },
            {
              "name": "coreProgram",
              "address": "CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d"
            },
            {
              "name": "collection",
              "optional": true
            }
          ]
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": []
    },
    {
      "name": "requestEcvrf",
      "discriminator": [
        168,
        128,
        211,
        64,
        86,
        180,
        175,
        209
      ],
      "accounts": [
        {
          "name": "buyer",
          "writable": true,
          "signer": true
        },
        {
          "name": "receipt",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  116,
                  105,
                  99,
                  107,
                  101,
                  116
                ]
              },
              {
                "kind": "arg",
                "path": "poolKey"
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
          "name": "record",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  101,
                  99,
                  118,
                  114,
                  102,
                  45,
                  114,
                  101,
                  99,
                  111,
                  114,
                  100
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
          "name": "ecvrfConfig",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  101,
                  99,
                  118,
                  114,
                  102,
                  45,
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              },
              {
                "kind": "arg",
                "path": "poolKey"
              }
            ]
          }
        },
        {
          "name": "instructions",
          "address": "Sysvar1nstructions1111111111111111111111111"
        },
        {
          "name": "inventory",
          "writable": true,
          "optional": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  111,
                  111,
                  108
                ]
              }
            ]
          }
        },
        {
          "name": "config",
          "optional": true,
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
            ],
            "program": {
              "kind": "const",
              "value": [
                107,
                13,
                124,
                116,
                136,
                234,
                42,
                43,
                100,
                119,
                57,
                34,
                177,
                22,
                61,
                89,
                113,
                35,
                166,
                37,
                64,
                40,
                161,
                163,
                143,
                66,
                142,
                36,
                36,
                102,
                224,
                189
              ]
            }
          }
        },
        {
          "name": "machine",
          "writable": true,
          "optional": true
        },
        {
          "name": "paymentMint",
          "optional": true
        },
        {
          "name": "buyerToken",
          "writable": true,
          "optional": true
        },
        {
          "name": "escrowToken",
          "writable": true,
          "optional": true
        },
        {
          "name": "tokenProgram",
          "optional": true
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "poolKey",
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
          "name": "quote",
          "type": "bytes"
        }
      ]
    },
    {
      "name": "seed",
      "docs": [
        "Sequential creation makes the sealed inventory hash independently reproducible."
      ],
      "discriminator": [
        255,
        178,
        140,
        239,
        113,
        22,
        214,
        231
      ],
      "accounts": [
        {
          "name": "admin",
          "writable": true,
          "signer": true,
          "relations": [
            "pool"
          ]
        },
        {
          "name": "pool",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  111,
                  111,
                  108
                ]
              }
            ]
          }
        },
        {
          "name": "asset",
          "writable": true
        },
        {
          "name": "collection",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  108,
                  108,
                  101,
                  99,
                  116,
                  105,
                  111,
                  110
                ]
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
          "name": "serial",
          "type": "u8"
        },
        {
          "name": "name",
          "type": "string"
        },
        {
          "name": "metadataHash",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        }
      ]
    },
    {
      "name": "setTicketPrice",
      "discriminator": [
        70,
        245,
        168,
        157,
        133,
        153,
        167,
        234
      ],
      "accounts": [
        {
          "name": "admin",
          "signer": true,
          "relations": [
            "pool"
          ]
        },
        {
          "name": "pool",
          "writable": true
        }
      ],
      "args": [
        {
          "name": "price",
          "type": "u64"
        }
      ]
    },
    {
      "name": "settleEcvrf",
      "discriminator": [
        239,
        77,
        18,
        221,
        216,
        220,
        175,
        175
      ],
      "accounts": [
        {
          "name": "payer",
          "writable": true,
          "signer": true
        },
        {
          "name": "receipt",
          "writable": true,
          "relations": [
            "record"
          ]
        },
        {
          "name": "record",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  101,
                  99,
                  118,
                  114,
                  102,
                  45,
                  114,
                  101,
                  99,
                  111,
                  114,
                  100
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
          "name": "buyer",
          "relations": [
            "receipt"
          ]
        },
        {
          "name": "inventory",
          "writable": true,
          "optional": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  111,
                  111,
                  108
                ]
              }
            ]
          }
        },
        {
          "name": "machine",
          "writable": true,
          "optional": true
        },
        {
          "name": "prize",
          "writable": true,
          "optional": true
        },
        {
          "name": "rentPayer",
          "writable": true,
          "optional": true
        },
        {
          "name": "core",
          "accounts": [
            {
              "name": "asset",
              "writable": true
            },
            {
              "name": "coreProgram",
              "address": "CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d"
            },
            {
              "name": "collection",
              "optional": true
            }
          ]
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "proof",
          "type": {
            "array": [
              "u8",
              80
            ]
          }
        }
      ]
    },
    {
      "name": "updateMachine",
      "discriminator": [
        107,
        38,
        205,
        118,
        194,
        110,
        169,
        123
      ],
      "accounts": [
        {
          "name": "admin",
          "signer": true,
          "relations": [
            "pool"
          ]
        },
        {
          "name": "pool",
          "writable": true
        }
      ],
      "args": [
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
        },
        {
          "name": "policy",
          "type": {
            "defined": {
              "name": "policy"
            }
          }
        },
        {
          "name": "paused",
          "type": "bool"
        }
      ]
    },
    {
      "name": "withdrawTreasury",
      "discriminator": [
        40,
        63,
        122,
        158,
        144,
        216,
        83,
        96
      ],
      "accounts": [
        {
          "name": "admin",
          "signer": true,
          "relations": [
            "pool"
          ]
        },
        {
          "name": "pool"
        },
        {
          "name": "payout",
          "accounts": [
            {
              "name": "currencyMint"
            },
            {
              "name": "vault",
              "writable": true
            },
            {
              "name": "destination",
              "writable": true
            },
            {
              "name": "tokenProgram",
              "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
            }
          ]
        }
      ],
      "args": [
        {
          "name": "amount",
          "type": "u64"
        }
      ]
    }
  ],
  "accounts": [
    {
      "name": "ecvrfConfig",
      "discriminator": [
        200,
        55,
        36,
        4,
        227,
        185,
        82,
        236
      ]
    },
    {
      "name": "ecvrfRecord",
      "discriminator": [
        69,
        172,
        195,
        91,
        56,
        191,
        49,
        224
      ]
    },
    {
      "name": "machine",
      "discriminator": [
        25,
        102,
        22,
        13,
        58,
        243,
        138,
        79
      ]
    },
    {
      "name": "pool",
      "discriminator": [
        241,
        154,
        109,
        4,
        17,
        177,
        109,
        188
      ]
    },
    {
      "name": "prize",
      "discriminator": [
        207,
        94,
        143,
        55,
        253,
        127,
        70,
        211
      ]
    },
    {
      "name": "ticket",
      "discriminator": [
        41,
        228,
        24,
        165,
        78,
        90,
        235,
        200
      ]
    }
  ],
  "events": [
    {
      "name": "buybackExecuted",
      "discriminator": [
        150,
        109,
        157,
        10,
        124,
        24,
        38,
        189
      ]
    },
    {
      "name": "drawFulfilled",
      "discriminator": [
        138,
        36,
        80,
        239,
        103,
        138,
        220,
        222
      ]
    },
    {
      "name": "drawRefunded",
      "discriminator": [
        121,
        66,
        214,
        154,
        105,
        30,
        250,
        66
      ]
    },
    {
      "name": "drawRequested",
      "discriminator": [
        59,
        172,
        219,
        42,
        28,
        94,
        93,
        75
      ]
    },
    {
      "name": "ecvrfBound",
      "discriminator": [
        179,
        84,
        215,
        200,
        126,
        98,
        8,
        219
      ]
    },
    {
      "name": "ecvrfConfigured",
      "discriminator": [
        106,
        210,
        100,
        16,
        66,
        112,
        54,
        159
      ]
    },
    {
      "name": "ecvrfDelivered",
      "discriminator": [
        15,
        224,
        217,
        1,
        88,
        45,
        136,
        32
      ]
    },
    {
      "name": "ecvrfTicketClosed",
      "discriminator": [
        215,
        47,
        7,
        23,
        191,
        34,
        106,
        11
      ]
    },
    {
      "name": "paymentClaimed",
      "discriminator": [
        238,
        86,
        136,
        254,
        229,
        217,
        63,
        80
      ]
    },
    {
      "name": "poolCreated",
      "discriminator": [
        202,
        44,
        41,
        88,
        104,
        220,
        157,
        82
      ]
    },
    {
      "name": "poolUpdated",
      "discriminator": [
        218,
        43,
        210,
        231,
        127,
        214,
        72,
        245
      ]
    },
    {
      "name": "priceChanged",
      "discriminator": [
        251,
        22,
        83,
        247,
        153,
        87,
        138,
        30
      ]
    },
    {
      "name": "prizeRegistered",
      "discriminator": [
        159,
        245,
        242,
        143,
        111,
        29,
        52,
        225
      ]
    },
    {
      "name": "prizeRemoved",
      "discriminator": [
        25,
        202,
        31,
        24,
        203,
        50,
        58,
        220
      ]
    },
    {
      "name": "treasuryWithdrawn",
      "discriminator": [
        143,
        181,
        157,
        169,
        87,
        155,
        170,
        46
      ]
    }
  ],
  "errors": [
    {
      "code": 7000,
      "name": "invalidSerial",
      "msg": "Expected next unminted serial"
    },
    {
      "code": 7001,
      "name": "invalidMetadata",
      "msg": "Invalid coin name"
    },
    {
      "code": 7002,
      "name": "poolNotSealed",
      "msg": "Inventory seeding is incomplete"
    },
    {
      "code": 7003,
      "name": "soldOut",
      "msg": "All inventory is reserved"
    },
    {
      "code": 7005,
      "name": "waitForHead",
      "msg": "Only the oldest unsettled request may transfer"
    },
    {
      "code": 7007,
      "name": "wrongProof",
      "msg": "Oracle data does not match the request"
    },
    {
      "code": 7008,
      "name": "wrongAsset",
      "msg": "Incorrect selected asset"
    },
    {
      "code": 7009,
      "name": "invalidPolicy",
      "msg": "Invalid configuration, authority, or ticket price"
    },
    {
      "code": 7010,
      "name": "drawInProgress",
      "msg": "This pool has a committed draw"
    },
    {
      "code": 7011,
      "name": "paused",
      "msg": "The pool is paused"
    },
    {
      "code": 7012,
      "name": "empty",
      "msg": "There are no available prizes"
    },
    {
      "code": 7013,
      "name": "invalidPrize",
      "msg": "Invalid tier, position, asset, or declared value"
    },
    {
      "code": 7014,
      "name": "unsafeAsset",
      "msg": "Unsafe Core authority, collection, plugin, or custody"
    },
    {
      "code": 7015,
      "name": "overflow",
      "msg": "State arithmetic overflow"
    },
    {
      "code": 7016,
      "name": "samplingExhausted",
      "msg": "All unbiased sampling words were rejected"
    },
    {
      "code": 7017,
      "name": "invalidState",
      "msg": "Oracle or ticket state does not allow this operation"
    },
    {
      "code": 7018,
      "name": "invalidPayment",
      "msg": "Payment mint or account is unsupported"
    },
    {
      "code": 7019,
      "name": "noBuyback",
      "msg": "Buyback offer unavailable"
    },
    {
      "code": 7020,
      "name": "entropyUnavailable",
      "msg": "The admission slot hash is unavailable"
    },
    {
      "code": 7021,
      "name": "invalidRequestId",
      "msg": "The request ID does not encode the quote expiry"
    },
    {
      "code": 7022,
      "name": "quoteTtlTooLong",
      "msg": "The quote expires more than one hour from the current chain time"
    },
    {
      "code": 7023,
      "name": "closeNotReady",
      "msg": "The ticket is still within its closing grace period"
    }
  ],
  "types": [
    {
      "name": "buybackExecuted",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "pool",
            "type": "pubkey"
          },
          {
            "name": "receipt",
            "type": "pubkey"
          },
          {
            "name": "buyer",
            "type": "pubkey"
          },
          {
            "name": "prize",
            "type": "pubkey"
          },
          {
            "name": "asset",
            "type": "pubkey"
          },
          {
            "name": "tier",
            "type": "u8"
          },
          {
            "name": "position",
            "type": "u8"
          },
          {
            "name": "declaredValue",
            "type": "u64"
          },
          {
            "name": "currencyMint",
            "type": "pubkey"
          },
          {
            "name": "amount",
            "type": "u64"
          },
          {
            "name": "version",
            "type": "u64"
          }
        ]
      }
    },
    {
      "name": "drawFulfilled",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "pool",
            "type": "pubkey"
          },
          {
            "name": "receipt",
            "type": "pubkey"
          },
          {
            "name": "buyer",
            "type": "pubkey"
          },
          {
            "name": "seed",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "randomness",
            "type": "pubkey"
          },
          {
            "name": "oddsVersion",
            "type": "u64"
          },
          {
            "name": "version",
            "type": "u64"
          },
          {
            "name": "tier",
            "type": "u8"
          },
          {
            "name": "position",
            "type": "u8"
          },
          {
            "name": "prize",
            "type": "pubkey"
          },
          {
            "name": "asset",
            "type": "pubkey"
          },
          {
            "name": "declaredValue",
            "type": "u64"
          },
          {
            "name": "buybackAmount",
            "type": "u64"
          },
          {
            "name": "availableBefore",
            "type": {
              "array": [
                "u128",
                4
              ]
            }
          }
        ]
      }
    },
    {
      "name": "drawRefunded",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "pool",
            "type": "pubkey"
          },
          {
            "name": "receipt",
            "type": "pubkey"
          },
          {
            "name": "buyer",
            "type": "pubkey"
          },
          {
            "name": "randomness",
            "type": "pubkey"
          },
          {
            "name": "seed",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "paymentMint",
            "type": "pubkey"
          },
          {
            "name": "amount",
            "type": "u64"
          },
          {
            "name": "deadlineSlot",
            "type": "u64"
          }
        ]
      }
    },
    {
      "name": "drawRequested",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "pool",
            "type": "pubkey"
          },
          {
            "name": "receipt",
            "type": "pubkey"
          },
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
            "name": "seed",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "randomness",
            "type": "pubkey"
          },
          {
            "name": "version",
            "type": "u64"
          },
          {
            "name": "paymentMint",
            "type": "pubkey"
          },
          {
            "name": "amount",
            "type": "u64"
          },
          {
            "name": "ticketPrice",
            "type": "u64"
          },
          {
            "name": "deadlineSlot",
            "type": "u64"
          }
        ]
      }
    },
    {
      "name": "ecvrfBound",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "receipt",
            "type": "pubkey"
          },
          {
            "name": "deployment",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "publicKey",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "root",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "snapshot",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "available",
            "type": {
              "array": [
                "u128",
                4
              ]
            }
          },
          {
            "name": "weights",
            "type": {
              "array": [
                "u32",
                4
              ]
            }
          },
          {
            "name": "quoteBinding",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "quoteDigest",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "acceptedSlot",
            "type": "u64"
          },
          {
            "name": "timeout",
            "type": "u64"
          },
          {
            "name": "proceeds",
            "type": "pubkey"
          },
          {
            "name": "poolMint",
            "type": "pubkey"
          },
          {
            "name": "poolPrice",
            "type": "u64"
          },
          {
            "name": "quoteSigner",
            "type": "pubkey"
          }
        ]
      }
    },
    {
      "name": "ecvrfConfig",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "deployment",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "publicKey",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          }
        ]
      }
    },
    {
      "name": "ecvrfConfigured",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "pool",
            "type": "pubkey"
          },
          {
            "name": "deployment",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "publicKey",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          }
        ]
      }
    },
    {
      "name": "ecvrfDelivered",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "receipt",
            "type": "pubkey"
          },
          {
            "name": "asset",
            "type": "pubkey"
          },
          {
            "name": "prize",
            "type": "pubkey"
          },
          {
            "name": "tier",
            "type": "u8"
          },
          {
            "name": "position",
            "type": "u8"
          },
          {
            "name": "proof",
            "type": {
              "array": [
                "u8",
                80
              ]
            }
          },
          {
            "name": "output",
            "type": {
              "array": [
                "u8",
                64
              ]
            }
          },
          {
            "name": "commitment",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "slotHash",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          }
        ]
      }
    },
    {
      "name": "ecvrfRecord",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "receipt",
            "type": "pubkey"
          },
          {
            "name": "deployment",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "publicKey",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "root",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "snapshot",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "quoteDigest",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "acceptedSlot",
            "type": "u64"
          },
          {
            "name": "timeout",
            "type": "u64"
          },
          {
            "name": "poolMint",
            "type": "pubkey"
          },
          {
            "name": "poolPrice",
            "type": "u64"
          },
          {
            "name": "settlement",
            "type": {
              "option": {
                "defined": {
                  "name": "ecvrfSettlement"
                }
              }
            }
          }
        ]
      }
    },
    {
      "name": "ecvrfSettlement",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "proof",
            "type": {
              "array": [
                "u8",
                80
              ]
            }
          },
          {
            "name": "output",
            "type": {
              "array": [
                "u8",
                64
              ]
            }
          },
          {
            "name": "commitment",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "prize",
            "type": "pubkey"
          },
          {
            "name": "slot",
            "type": "u64"
          },
          {
            "name": "slotHash",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          }
        ]
      }
    },
    {
      "name": "ecvrfTicketClosed",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "version",
            "type": "u8"
          },
          {
            "name": "ticketData",
            "type": "bytes"
          },
          {
            "name": "recordData",
            "type": "bytes"
          },
          {
            "name": "returnedLamports",
            "type": "u64"
          }
        ]
      }
    },
    {
      "name": "machine",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "poolId",
            "type": "u64"
          },
          {
            "name": "bump",
            "type": "u8"
          },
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
          },
          {
            "name": "currencyMint",
            "type": "pubkey"
          },
          {
            "name": "decimals",
            "type": "u8"
          },
          {
            "name": "price",
            "type": "u64"
          },
          {
            "name": "policy",
            "type": {
              "defined": {
                "name": "policy"
              }
            }
          },
          {
            "name": "paused",
            "type": "bool"
          },
          {
            "name": "version",
            "type": "u64"
          },
          {
            "name": "pending",
            "type": {
              "option": "pubkey"
            }
          },
          {
            "name": "available",
            "type": {
              "array": [
                "u128",
                4
              ]
            }
          },
          {
            "name": "remaining",
            "type": {
              "array": [
                "u16",
                4
              ]
            }
          },
          {
            "name": "totalValue",
            "type": {
              "array": [
                "u128",
                4
              ]
            }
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
      "name": "paymentClaimed",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "pool",
            "type": "pubkey"
          },
          {
            "name": "receipt",
            "type": "pubkey"
          },
          {
            "name": "buyer",
            "type": "pubkey"
          },
          {
            "name": "recipient",
            "type": "pubkey"
          },
          {
            "name": "paymentMint",
            "type": "pubkey"
          },
          {
            "name": "amount",
            "type": "u64"
          },
          {
            "name": "refunded",
            "type": "bool"
          }
        ]
      }
    },
    {
      "name": "policy",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "weights",
            "type": {
              "array": [
                "u32",
                4
              ]
            }
          },
          {
            "name": "buybackBps",
            "type": "u16"
          },
          {
            "name": "timeoutSlots",
            "type": "u64"
          }
        ]
      }
    },
    {
      "name": "pool",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "admin",
            "type": "pubkey"
          },
          {
            "name": "seeded",
            "type": "u8"
          },
          {
            "name": "settled",
            "type": "u8"
          },
          {
            "name": "root",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "available",
            "type": "u128"
          },
          {
            "name": "queue",
            "type": {
              "vec": "pubkey"
            }
          }
        ]
      }
    },
    {
      "name": "poolCreated",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "pool",
            "type": "pubkey"
          },
          {
            "name": "poolId",
            "type": "u64"
          },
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
          },
          {
            "name": "currencyMint",
            "type": "pubkey"
          },
          {
            "name": "decimals",
            "type": "u8"
          },
          {
            "name": "ticketPrice",
            "type": "u64"
          },
          {
            "name": "weights",
            "type": {
              "array": [
                "u32",
                4
              ]
            }
          },
          {
            "name": "buybackBps",
            "type": "u16"
          },
          {
            "name": "timeoutSlots",
            "type": "u64"
          },
          {
            "name": "version",
            "type": "u64"
          },
          {
            "name": "paused",
            "type": "bool"
          }
        ]
      }
    },
    {
      "name": "poolUpdated",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "pool",
            "type": "pubkey"
          },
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
          },
          {
            "name": "weights",
            "type": {
              "array": [
                "u32",
                4
              ]
            }
          },
          {
            "name": "buybackBps",
            "type": "u16"
          },
          {
            "name": "timeoutSlots",
            "type": "u64"
          },
          {
            "name": "version",
            "type": "u64"
          },
          {
            "name": "paused",
            "type": "bool"
          }
        ]
      }
    },
    {
      "name": "priceChanged",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "pool",
            "type": "pubkey"
          },
          {
            "name": "admin",
            "type": "pubkey"
          },
          {
            "name": "currencyMint",
            "type": "pubkey"
          },
          {
            "name": "oldPrice",
            "type": "u64"
          },
          {
            "name": "ticketPrice",
            "type": "u64"
          },
          {
            "name": "version",
            "type": "u64"
          }
        ]
      }
    },
    {
      "name": "prize",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "pool",
            "type": "pubkey"
          },
          {
            "name": "asset",
            "type": "pubkey"
          },
          {
            "name": "tier",
            "type": "u8"
          },
          {
            "name": "position",
            "type": "u8"
          },
          {
            "name": "declaredValue",
            "type": "u64"
          },
          {
            "name": "rentPayer",
            "type": "pubkey"
          }
        ]
      }
    },
    {
      "name": "prizeRegistered",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "pool",
            "type": "pubkey"
          },
          {
            "name": "prize",
            "type": "pubkey"
          },
          {
            "name": "asset",
            "type": "pubkey"
          },
          {
            "name": "admin",
            "type": "pubkey"
          },
          {
            "name": "tier",
            "type": "u8"
          },
          {
            "name": "position",
            "type": "u8"
          },
          {
            "name": "declaredValue",
            "type": "u64"
          },
          {
            "name": "version",
            "type": "u64"
          }
        ]
      }
    },
    {
      "name": "prizeRemoved",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "pool",
            "type": "pubkey"
          },
          {
            "name": "prize",
            "type": "pubkey"
          },
          {
            "name": "asset",
            "type": "pubkey"
          },
          {
            "name": "admin",
            "type": "pubkey"
          },
          {
            "name": "tier",
            "type": "u8"
          },
          {
            "name": "position",
            "type": "u8"
          },
          {
            "name": "declaredValue",
            "type": "u64"
          },
          {
            "name": "version",
            "type": "u64"
          }
        ]
      }
    },
    {
      "name": "ticket",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "pool",
            "type": "pubkey"
          },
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
            "name": "bump",
            "type": "u8"
          },
          {
            "name": "oddsVersion",
            "type": "u64"
          },
          {
            "name": "seed",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "randomness",
            "type": "pubkey"
          },
          {
            "name": "deadlineSlot",
            "type": "u64"
          },
          {
            "name": "paymentMint",
            "type": "pubkey"
          },
          {
            "name": "amount",
            "type": "u64"
          },
          {
            "name": "treasury",
            "type": "pubkey"
          },
          {
            "name": "claimed",
            "type": "bool"
          },
          {
            "name": "state",
            "type": {
              "defined": {
                "name": "ticketState"
              }
            }
          },
          {
            "name": "asset",
            "type": "pubkey"
          },
          {
            "name": "tier",
            "type": "u8"
          },
          {
            "name": "position",
            "type": "u8"
          },
          {
            "name": "declaredValue",
            "type": "u64"
          },
          {
            "name": "buybackAmount",
            "type": "u64"
          },
          {
            "name": "buybackUntil",
            "type": "u64"
          },
          {
            "name": "availableBefore",
            "type": {
              "array": [
                "u128",
                4
              ]
            }
          },
          {
            "name": "weights",
            "type": {
              "array": [
                "u32",
                4
              ]
            }
          }
        ]
      }
    },
    {
      "name": "ticketState",
      "type": {
        "kind": "enum",
        "variants": [
          {
            "name": "pending"
          },
          {
            "name": "won"
          },
          {
            "name": "refunded"
          },
          {
            "name": "boughtBack"
          }
        ]
      }
    },
    {
      "name": "treasuryWithdrawn",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "pool",
            "type": "pubkey"
          },
          {
            "name": "admin",
            "type": "pubkey"
          },
          {
            "name": "treasury",
            "type": "pubkey"
          },
          {
            "name": "currencyMint",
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
