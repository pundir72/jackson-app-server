const { labelWithAmount, xpLabelWithAmount } = require('../utils/spinDescription');

describe('labelWithAmount', () => {
  it('writes the amount once when the label already states it', () => {
    expect(labelWithAmount('25 Coins', 25, 'coins')).toBe('25 Coins');
    expect(labelWithAmount('Win 25coins!', 25, 'coins')).toBe('Win 25coins!');
    expect(labelWithAmount('1,000 Coins', 1000, 'coins')).toBe('1,000 Coins');
    expect(labelWithAmount('20 XP', 20, 'XP')).toBe('20 XP');
  });

  it('adds the amount when the label does not state it', () => {
    expect(labelWithAmount('Jackpot', 100, 'coins')).toBe('Jackpot (100 coins)');
    expect(labelWithAmount('Day 5 prize', 5, 'coins')).toBe('Day 5 prize (5 coins)');
    expect(labelWithAmount('25 Coins', 37, 'coins')).toBe('25 Coins (37 coins)');
    expect(labelWithAmount('125 Coins', 25, 'coins')).toBe('125 Coins (25 coins)');
    expect(labelWithAmount('2.25 Coins', 25, 'coins')).toBe('2.25 Coins (25 coins)');
    expect(labelWithAmount('25 XP', 25, 'coins')).toBe('25 XP (25 coins)');
  });

  it('writes only the amount when the label is empty or just the number', () => {
    expect(labelWithAmount(undefined, 25, 'coins')).toBe('25 coins');
    expect(labelWithAmount('25', 25, 'coins')).toBe('25 coins');
  });
});

describe('xpLabelWithAmount', () => {
  const plain = { base: 20, vipMultiplier: 1, tierMultiplier: 1, tierName: 'Junior', total: 20 };

  it('drops the breakdown when no multiplier changed the amount', () => {
    expect(xpLabelWithAmount('20 XP', plain)).toBe('20 XP');
    expect(xpLabelWithAmount('XP Boost', plain)).toBe('XP Boost (20 XP)');
  });

  it('keeps the breakdown when a multiplier changed the amount', () => {
    expect(xpLabelWithAmount('20 XP', { ...plain, vipMultiplier: 1.5, total: 30 })).toBe(
      '20 XP (Base: 20 → VIP: 1.5x → Tier: 1x (Junior) → Total: 30 XP)'
    );
  });
});
