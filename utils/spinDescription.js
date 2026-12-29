/**
 * Text for spin reward transactions: the amount is written once.
 * Prize labels often already carry it ("25 Coins"), so only add it when they don't.
 */

const labelWithAmount = (label, amount, unit) => {
  const name = String(label ?? "").trim();
  const amountText = `${amount} ${unit}`;
  const plain = name.replace(/(\d),(?=\d{3})/g, "$1"); // "1,000" -> "1000"

  if (!name || plain === String(amount)) return amountText;

  const unitPattern = unit.toLowerCase() === "xp" ? "xp" : "coins?";
  const saysAmount = new RegExp(
    `(?<![\\d.])${amount}\\s*${unitPattern}\\b`,
    "i",
  ).test(plain);

  return saysAmount ? name : `${name} (${amountText})`;
};

// XP keeps the multiplier breakdown only when a multiplier changed the amount.
const xpLabelWithAmount = (
  label,
  { base, vipMultiplier, tierMultiplier, tierName, total },
) => {
  const unchanged =
    total === base || (vipMultiplier === 1 && tierMultiplier === 1);

  if (unchanged) return labelWithAmount(label, total, "XP");

  return `${label} (Base: ${base} → VIP: ${vipMultiplier}x → Tier: ${tierMultiplier}x (${tierName}) → Total: ${total} XP)`;
};

module.exports = { labelWithAmount, xpLabelWithAmount };
