// Solana addresses are base58, 32-44 chars (no 0, O, I, l).
export const isSolanaAddress = (s) => typeof s === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);
