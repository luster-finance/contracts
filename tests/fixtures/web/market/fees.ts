// The marketplace's settlement arithmetic, repeated here so the page shows the exact lamports the program will
// move (luster-finance/contracts docs/MARKETPLACE.md, programs/marketplace/src/payment.rs):
//   fee      = floor(price × fee_bps / 10000)
//   royalty  = floor(price × royalty_bps / 10000)
//   proceeds = price − fee − royalty
// Each creator before the last receives floor(royalty × percentage / 100); the last receives the remainder.
// Everything is bigint: a u64 price times basis points does not fit a JavaScript number.

export interface Creator {
  address: string
  /** Whole percent. The shares of a nonempty list sum to 100. */
  percentage: number
}
export interface Royalties {
  basisPoints: number
  creators: Creator[]
}
export interface Split {
  price: bigint
  fee: bigint
  royalty: bigint
  /** One entry per creator, in plugin order, including zero shares. */
  creators: { address: string; amount: bigint }[]
  proceeds: bigint
}

export const LAMPORTS_PER_SOL = 1_000_000_000n
export const MAX_U64 = (1n << 64n) - 1n

export function split(price: bigint, feeBps: number, royalties: Royalties | null): Split {
  if (price < 0n || price > MAX_U64) throw new RangeError("Price is outside u64")
  for (const bps of [feeBps, royalties?.basisPoints ?? 0])
    if (!Number.isInteger(bps) || bps < 0 || bps > 10_000)
      throw new RangeError("Basis points must be 0 to 10000")
  const fee = (price * BigInt(feeBps)) / 10_000n
  const list = royalties?.creators ?? []
  // Without creators the program pays no royalty, whatever the plugin's basis points say.
  const royalty = list.length ? (price * BigInt(royalties!.basisPoints)) / 10_000n : 0n
  let rest = royalty
  const creators = list.map((creator, i) => {
    const amount = i === list.length - 1 ? rest : (royalty * BigInt(creator.percentage)) / 100n
    rest -= amount
    return { address: creator.address, amount }
  })
  const proceeds = price - fee - royalty
  if (proceeds < 0n) throw new RangeError("Fee and royalty exceed the price")
  return { price, fee, royalty, creators, proceeds }
}

/** "0.25" → 250000000n. Null when the text is not a positive SOL amount with at most nine decimals. */
export function parseSol(text: string): bigint | null {
  const match = /^0*(\d{0,11})(?:\.(\d{0,9}))?$/.exec(text.trim())
  if (!match || (!match[1] && !match[2])) return null
  const lamports =
    BigInt(match[1] || "0") * LAMPORTS_PER_SOL + BigInt((match[2] ?? "").padEnd(9, "0"))
  return lamports > 0n && lamports <= MAX_U64 ? lamports : null
}

/** 250000000n → "0.25". Exact: trailing zeros are dropped, nothing is rounded. */
export function sol(lamports: bigint | string): string {
  const value = BigInt(lamports)
  const whole = (value / LAMPORTS_PER_SOL).toLocaleString("en-US")
  const fraction = (value % LAMPORTS_PER_SOL).toString().padStart(9, "0").replace(/0+$/, "")
  return fraction ? `${whole}.${fraction}` : whole
}
/** For headlines and chips: at most four decimals, rounded down, "<0.0001" for dust. */
export function solShort(lamports: bigint | string): string {
  const value = BigInt(lamports)
  if (value > 0n && value < 100_000n) return "<0.0001"
  return sol(value - (value % 100_000n))
}
/** For a chip on a card: "0.25", "12.5", "123", "12.3K", "4.5M". Rounded down, never more than five characters. */
export function solCompact(lamports: bigint | string): string {
  const value = BigInt(lamports)
  if (value > 0n && value < 100_000n) return "<0.0001"
  const whole = value / LAMPORTS_PER_SOL
  // Digits kept after the point shrink as the number grows.
  const cut = (unit: bigint, places: number) => {
    const scaled = (value * 10n ** BigInt(places)) / unit
    const text = scaled.toString().padStart(places + 1, "0")
    const head = text.slice(0, text.length - places)
    const tail = text.slice(text.length - places).replace(/0+$/, "")
    return tail ? `${head}.${tail}` : head
  }
  if (whole < 1n) return cut(LAMPORTS_PER_SOL, 4)
  if (whole < 100n) return cut(LAMPORTS_PER_SOL, 2)
  if (whole < 1000n) return cut(LAMPORTS_PER_SOL, 0)
  if (whole < 1_000_000n) return cut(LAMPORTS_PER_SOL * 1000n, whole < 100_000n ? 1 : 0) + "K"
  return cut(LAMPORTS_PER_SOL * 1_000_000n, whole < 100_000_000n ? 1 : 0) + "M"
}
export const bps = (value: number) => `${+(value / 100).toFixed(2)}%`
