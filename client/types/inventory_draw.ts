/**
 * Program IDL in camelCase format in order to be used in JS/TS.
 *
 * Note that this is only a type helper and is not the actual IDL. The original
 * IDL can be found at `target/idl/inventory_draw.json`.
 */
export type InventoryDraw = {
  "address": "23zgpnQBPdeDgmb4dukJE9zouBhx2JWpVzaEq6TNdUzf",
  "metadata": {
    "name": "inventoryDraw",
    "version": "0.1.0",
    "spec": "0.1.0"
  },
  "instructions": [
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
          "address": "23zgpnQBPdeDgmb4dukJE9zouBhx2JWpVzaEq6TNdUzf"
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
      "name": "request",
      "docs": [
        "Payment, queue reservation and creation of a fresh ORAO request are atomic."
      ],
      "discriminator": [
        46,
        101,
        67,
        11,
        76,
        137,
        12,
        173
      ],
      "accounts": [
        {
          "name": "buyer",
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
          "name": "receipt",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  114,
                  101,
                  113,
                  117,
                  101,
                  115,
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
          "name": "randomness",
          "writable": true
        },
        {
          "name": "network",
          "writable": true
        },
        {
          "name": "oracleTreasury",
          "writable": true
        },
        {
          "name": "vrfProgram",
          "address": "VRFzZoJdhFWL8rkvu87LpKM3RbcVezpMEc6X5GVDr7y"
        },
        {
          "name": "instructions",
          "address": "Sysvar1nstructions1111111111111111111111111"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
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
          "name": "paymentTreasury",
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
          "name": "treasuryToken",
          "writable": true,
          "optional": true
        },
        {
          "name": "tokenProgram",
          "optional": true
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
          "type": {
            "option": "bytes"
          }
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
      "name": "settle",
      "docs": [
        "Any payer can settle the head, even if the buyer is offline."
      ],
      "discriminator": [
        175,
        42,
        185,
        87,
        144,
        131,
        102,
        212
      ],
      "accounts": [
        {
          "name": "payer",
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
          "name": "receipt",
          "writable": true
        },
        {
          "name": "buyer",
          "relations": [
            "receipt"
          ]
        },
        {
          "name": "randomness",
          "relations": [
            "receipt"
          ]
        },
        {
          "name": "asset",
          "writable": true
        },
        {
          "name": "collection",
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
      "args": []
    }
  ],
  "accounts": [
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
      "name": "receipt",
      "discriminator": [
        39,
        154,
        73,
        106,
        80,
        102,
        145,
        153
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
      "code": 7004,
      "name": "missingPaidAccount",
      "msg": "Paid request is missing accounts"
    },
    {
      "code": 7005,
      "name": "waitForHead",
      "msg": "Only the oldest unsettled request may transfer"
    },
    {
      "code": 7006,
      "name": "oraclePending",
      "msg": "ORAO has not fulfilled the request"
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
    }
  ],
  "types": [
    {
      "name": "fulfilledRequest",
      "docs": [
        "Fulfilled request representation."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "client",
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
            "docs": [
              "Generated randomness.",
              "",
              "Please look into the account history logs to observe the individual components."
            ],
            "type": {
              "array": [
                "u8",
                64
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
      "name": "pendingRequest",
      "docs": [
        "Pending request representation."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "client",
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
            "name": "responses",
            "docs": [
              "Responses collected so far."
            ],
            "type": {
              "vec": {
                "defined": {
                  "name": "randomnessResponse"
                }
              }
            }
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
      "name": "randomnessResponse",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "pubkey",
            "type": "pubkey"
          },
          {
            "name": "randomness",
            "type": {
              "array": [
                "u8",
                64
              ]
            }
          }
        ]
      }
    },
    {
      "name": "randomnessV2",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "request",
            "type": {
              "defined": {
                "name": "requestAccount"
              }
            }
          }
        ]
      }
    },
    {
      "name": "receipt",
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
            "name": "sequence",
            "type": "u8"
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
            "name": "root",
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
            "name": "before",
            "type": "u128"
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
    },
    {
      "name": "requestAccount",
      "type": {
        "kind": "enum",
        "variants": [
          {
            "name": "pending",
            "fields": [
              {
                "defined": {
                  "name": "pendingRequest"
                }
              }
            ]
          },
          {
            "name": "fulfilled",
            "fields": [
              {
                "defined": {
                  "name": "fulfilledRequest"
                }
              }
            ]
          }
        ]
      }
    }
  ]
};
