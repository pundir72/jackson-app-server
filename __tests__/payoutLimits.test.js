// Payout limits helper tests
// Tests that getPayoutLimitsForProducts returns correct min/max from Tremendous products

const { getPayoutLimitsForProducts } = require("../routes/payouts");

describe("getPayoutLimitsForProducts", () => {
  const mockProducts = [
    { id: "prod_1", min_value: { denomination: 5 }, max_value: { denomination: 500 }, currency_code: "USD" },
    { id: "prod_2", min_value: { denomination: 10 }, max_value: { denomination: 1000 }, currency_code: "USD" },
    { id: "prod_3", min_value: { denomination: 25 }, max_value: { denomination: 2000 }, currency_code: "EUR" },
    { id: "prod_4", currency_code: "GBP" }, // No min/max values
  ];

  test("returns min/max from selected products", () => {
    const limits = getPayoutLimitsForProducts(mockProducts, ["prod_1", "prod_2"]);
    expect(limits.minAmount).toBe(5);
    expect(limits.maxAmount).toBe(1000);
    expect(limits.currency).toBe("USD");
  });

  test("returns single product limits when one selected", () => {
    const limits = getPayoutLimitsForProducts(mockProducts, ["prod_3"]);
    expect(limits.minAmount).toBe(25);
    expect(limits.maxAmount).toBe(2000);
    expect(limits.currency).toBe("EUR");
  });

  test("falls back to defaults when product has no min/max", () => {
    const limits = getPayoutLimitsForProducts(mockProducts, ["prod_4"]);
    expect(limits.minAmount).toBe(1);
    expect(limits.maxAmount).toBe(10000);
    expect(limits.currency).toBe("GBP");
  });

  test("falls back to defaults when no products match", () => {
    const limits = getPayoutLimitsForProducts(mockProducts, ["nonexistent"]);
    expect(limits.minAmount).toBe(1);
    expect(limits.maxAmount).toBe(10000);
    expect(limits.currency).toBe("USD");
  });

  test("falls back to defaults when products array is empty", () => {
    const limits = getPayoutLimitsForProducts([], ["prod_1"]);
    expect(limits.minAmount).toBe(1);
    expect(limits.maxAmount).toBe(10000);
    expect(limits.currency).toBe("USD");
  });

  test("falls back to defaults when selectedProductIds is empty", () => {
    const limits = getPayoutLimitsForProducts(mockProducts, []);
    expect(limits.minAmount).toBe(1);
    expect(limits.maxAmount).toBe(10000);
    expect(limits.currency).toBe("USD");
  });

  test("handles null products array", () => {
    const limits = getPayoutLimitsForProducts(null, ["prod_1"]);
    expect(limits.minAmount).toBe(1);
    expect(limits.maxAmount).toBe(10000);
    expect(limits.currency).toBe("USD");
  });

  test("handles null selectedProductIds", () => {
    const limits = getPayoutLimitsForProducts(mockProducts, null);
    expect(limits.minAmount).toBe(1);
    expect(limits.maxAmount).toBe(10000);
    expect(limits.currency).toBe("USD");
  });

  test("matches product ID strings against catalog objects by id", () => {
    const limits = getPayoutLimitsForProducts(mockProducts, ["prod_3"]);
    expect(limits.minAmount).toBe(25);
    expect(limits.maxAmount).toBe(2000);
    expect(limits.currency).toBe("EUR");
  });

  test("uses first product currency when multiple selected", () => {
    const limits = getPayoutLimitsForProducts(mockProducts, ["prod_2", "prod_3"]);
    expect(limits.minAmount).toBe(10);
    expect(limits.maxAmount).toBe(2000);
    expect(limits.currency).toBe("USD"); // First selected product's currency
  });
});