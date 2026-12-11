// Bitlabs game add/sync: Publisher catalog fallback when the offer cache is empty.
// No real Bitlabs API calls: bitlabs.service and the offer cache are mocked.

jest.mock("../middleware/adminAuth", () => ({
  adminAuth: (req, res, next) => next(),
}));
jest.mock("../models/Game", () => {
  const Game = {
    findOne: jest.fn(),
    create: jest.fn(),
    findOneAndUpdate: jest.fn(),
    collection: { createIndex: jest.fn() },
  };
  return Game;
});
jest.mock("../utils/syncProviderTasks", () => ({
  syncProviderTasksForGame: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../services/bitlabs.service", () => ({
  getPublisherOffers: jest.fn(),
  getOffers: jest.fn(),
  isConfigured: jest.fn(() => true),
}));
jest.mock("../utils/bitlabsOfferCache", () => ({
  getOffers: jest.fn(),
  refreshOffers: jest.fn(),
}));

const Game = require("../models/Game");
const bitlabsService = require("../services/bitlabs.service");
const bitlabsOfferCache = require("../utils/bitlabsOfferCache");
const router = require("../routes/admin-game-offers");

const getHandler = (method, path) => {
  const layer = router.stack.find(
    (l) => l.route && l.route.path === path && l.route.methods[method]
  );
  const stack = layer.route.stack;
  return stack[stack.length - 1].handle;
};

const makeRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = (c) => {
    res.statusCode = c;
    return res;
  };
  res.json = (b) => {
    res.body = b;
    return res;
  };
  return res;
};

// Raw Publisher offer (same raw fields the cache offers carry)
const publisherOffer = {
  id: 1701919,
  anchor: "Phase 10",
  description: "<p>Play cards</p>",
  total_points: 1000,
  categories: ["CPE", "Free", "Card"],
  icon: "https://img/icon.png",
  creatives: { images: { "600x300": "https://img/large.png" } },
  product_id: "com.example.phase10",
  session_hours: 120,
  click_url: "https://click/1701919",
};

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, "error").mockImplementation(() => {});
  Game.findOne.mockReturnValue(Object.assign(Promise.resolve(null), { lean: () => Promise.resolve(null) }));
  Game.create.mockResolvedValue({});
  Game.findOneAndUpdate.mockImplementation(async (f, u) => ({ ...u, _id: "x" }));
});

const { findBitlabsGameOffers } = require("../utils/bitlabsGameLookup");

describe("offerCategoryName", () => {
  const { offerCategoryName } = require("../utils/bitlabsGameLookup");
  test("handles strings, objects, platform tags and empties", () => {
    expect(offerCategoryName({ categories: ["CPE", "Free", "Card"] })).toBe("Card");
    expect(offerCategoryName({ categories: [{ name: "Puzzle" }] })).toBe("Puzzle");
    expect(offerCategoryName({ categories: ["CPE", "Android"] })).toBeNull();
    expect(offerCategoryName({})).toBeNull();
  });
});

describe("findBitlabsGameOffers matcher", () => {
  test("primary id wins over secondary; found is deduped by offer", async () => {
    const secondary = { id: 5, product_id: "100", anchor: "secondary" };
    const primary = { id: 100, anchor: "primary" };
    bitlabsOfferCache.getOffers.mockResolvedValue([secondary, primary]);
    const r = await findBitlabsGameOffers({ ids: ["100"] });
    expect(r.found).toHaveLength(1);
    expect(r.found[0].anchor).toBe("primary");

    const both = { id: 7, product_id: "8" };
    bitlabsOfferCache.getOffers.mockResolvedValue([both]);
    const r2 = await findBitlabsGameOffers({ ids: ["7", "8"] });
    expect(r2.found).toHaveLength(1);
  });

  test("two ids hitting one publisher offer return it once", async () => {
    bitlabsOfferCache.getOffers.mockResolvedValue([]);
    bitlabsOfferCache.refreshOffers.mockResolvedValue([]);
    bitlabsService.getPublisherOffers.mockResolvedValue({
      success: true,
      data: [{ ...publisherOffer, product_id: "com.example.phase10" }],
    });
    const r = await findBitlabsGameOffers({ ids: ["1701919", "com.example.phase10"] });
    expect(r.found).toHaveLength(1);
    expect(r.missing).toEqual([]);
  });

  test("refreshOnMiss refreshes a stale non-empty cache; default does not", async () => {
    bitlabsOfferCache.getOffers.mockResolvedValue([{ id: 1 }]);
    bitlabsOfferCache.refreshOffers.mockResolvedValue([publisherOffer]);
    const r = await findBitlabsGameOffers({ ids: ["1701919"], refreshOnMiss: true });
    expect(r.found).toHaveLength(1);
    expect(bitlabsService.getPublisherOffers).not.toHaveBeenCalled();

    bitlabsService.getPublisherOffers.mockResolvedValue({ success: true, data: [] });
    await findBitlabsGameOffers({ ids: ["1701919"] });
    expect(bitlabsOfferCache.refreshOffers).toHaveBeenCalledTimes(1);
  });
});

describe("POST /games/sync/bitlabs", () => {
  const handler = getHandler("post", "/games/sync/bitlabs");
  const body = {
    gameIds: ["1701919"],
    country: "US",
    devices: ["android"],
    gender: "all",
    uiSection: "Cash Coach Recommendation",
    ageGroup: "18-24",
  };

  test("cache empty, publisher has id: game created with requested segments", async () => {
    bitlabsOfferCache.getOffers.mockResolvedValue([]);
    bitlabsOfferCache.refreshOffers.mockResolvedValue([]);
    bitlabsService.getPublisherOffers.mockResolvedValue({
      success: true,
      data: [publisherOffer, { id: 999, anchor: "Other" }],
    });
    const res = makeRes();
    await handler({ body, user: { userId: "u1" } }, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.data.syncedCount).toBe(1);
    expect(bitlabsService.getPublisherOffers).toHaveBeenCalledWith(
      expect.objectContaining({ is_game: "true", type: "game", country: "US" })
    );
    const created = Game.create.mock.calls[0][0];
    expect(created).toMatchObject({
      gameId: "1701919",
      title: "Phase 10",
      sdkProvider: "bitlabs",
      uiSection: "Cash Coach Recommendation",
      ageGroup: "18-24",
      ageGroups: ["18-24"],
      gender: "all",
      deviceType: "android",
      countries: ["US"],
    });
    expect(created.rewards).toEqual({ xp: 500, coins: 1000 });
    expect(created.gameDetails.downloadUrl).toBe("https://click/1701919");
    expect(created.metadata.genre).toBe("Card");
    expect(created.metadata.imageUrl).toBe("https://img/icon.png");
    expect(created.metadata.thumbnail.url).toBe("https://img/icon.png");
    expect(created.gameDetails.image).toBe("https://img/icon.png");
    expect(created.gameDetails.square_image).toBe("https://img/icon.png");
    expect(created.gameDetails.large_image).toBe("https://img/large.png");
    expect(created.gameDetails.category).toBe("Card");
    expect(created.besitosRawData.provider).toBe("bitlabs");
  });

  test("id in neither cache nor publisher: 404", async () => {
    bitlabsOfferCache.getOffers.mockResolvedValue([]);
    bitlabsOfferCache.refreshOffers.mockResolvedValue([]);
    bitlabsService.getPublisherOffers.mockResolvedValue({ success: true, data: [] });
    const res = makeRes();
    await handler({ body, user: { userId: "u1" } }, res);
    expect(res.statusCode).toBe(404);
    expect(res.body.message).toBe("No game offers found from Bitlabs API");
    expect(Game.create).not.toHaveBeenCalled();
  });

  test("publisher has other games only: 404 no matching games", async () => {
    bitlabsOfferCache.getOffers.mockResolvedValue([]);
    bitlabsOfferCache.refreshOffers.mockResolvedValue([]);
    bitlabsService.getPublisherOffers.mockResolvedValue({
      success: true,
      data: [{ id: 999, anchor: "Other" }],
    });
    const res = makeRes();
    await handler({ body, user: { userId: "u1" } }, res);
    expect(res.statusCode).toBe(404);
    expect(res.body.message).toBe("No matching games found for the provided gameIds");
  });

  test("publisher throws: 503", async () => {
    bitlabsOfferCache.getOffers.mockResolvedValue([]);
    bitlabsOfferCache.refreshOffers.mockResolvedValue([]);
    bitlabsService.getPublisherOffers.mockRejectedValue(new Error("boom"));
    const res = makeRes();
    await handler({ body, user: { userId: "u1" } }, res);
    expect(res.statusCode).toBe(503);
    expect(res.body.error).toBe("boom");
  });

  test("publisher empty + error field (401/403): 503 with the error", async () => {
    bitlabsOfferCache.getOffers.mockResolvedValue([]);
    bitlabsOfferCache.refreshOffers.mockResolvedValue([]);
    bitlabsService.getPublisherOffers.mockResolvedValue({
      success: true,
      data: [],
      error: "403/401 Forbidden",
    });
    const res = makeRes();
    await handler({ body, user: { userId: "u1" } }, res);
    expect(res.statusCode).toBe(503);
    expect(res.body.error).toBe("403/401 Forbidden");
  });

  test("cache hit: publisher is not called", async () => {
    bitlabsOfferCache.getOffers.mockResolvedValue([publisherOffer]);
    const res = makeRes();
    await handler({ body, user: { userId: "u1" } }, res);
    expect(res.statusCode).toBe(200);
    expect(res.body.data.syncedCount).toBe(1);
    expect(bitlabsService.getPublisherOffers).not.toHaveBeenCalled();
  });
});

describe("POST /games (bitlabs)", () => {
  const handler = getHandler("post", "/games");
  const baseBody = {
    sdkProvider: "bitlabs",
    gameId: "1701919",
    title: "Phase 10",
    description: "d",
    country: "US",
    gender: "all",
    uiSection: "Cash Coach Recommendation",
    ageGroup: "18-24",
    deviceType: "android",
    isActive: "true",
    baseXP: "10",
    xpMultiplier: "1",
  };
  const req = (b) => ({
    body: b,
    query: {},
    user: { userId: "u1" },
    files: undefined,
    protocol: "http",
    get: () => "localhost",
  });

  test("cache empty, publisher has id: game created with requested segments", async () => {
    bitlabsOfferCache.getOffers.mockResolvedValue([]);
    bitlabsOfferCache.refreshOffers.mockResolvedValue([]);
    bitlabsService.getPublisherOffers.mockResolvedValue({
      success: true,
      data: [publisherOffer],
    });
    const res = makeRes();
    await handler(req({ ...baseBody }), res);

    expect(res.statusCode).toBe(201);
    expect(bitlabsService.getPublisherOffers).toHaveBeenCalled();
    const [filter, update] = Game.findOneAndUpdate.mock.calls[0];
    expect(filter).toMatchObject({
      gameId: "1701919",
      uiSection: "Cash Coach Recommendation",
      ageGroup: "18-24",
      gender: "all",
    });
    const doc = update.$set || update;
    expect(doc.deviceType).toBe("android");
    expect(String(doc.gameDetails.id)).toBe("1701919");
    expect(doc.gameDetails.name).toBe("Phase 10");
    expect(doc.gameDetails.category).toBe("Card");
    expect(doc.gameDetails.image).toBe("https://img/icon.png");
    expect(doc.gameDetails.square_image).toBe("https://img/icon.png");
    expect(doc.gameDetails.large_image).toBe("https://img/large.png");
    expect(doc.gameDetails.downloadUrl).toBe("https://click/1701919");
    expect(doc.besitosRawData.id).toBe(1701919);
  });

  test("id in neither: same 404 EXTERNAL_GAME_NOT_FOUND", async () => {
    bitlabsOfferCache.getOffers.mockResolvedValue([]);
    bitlabsOfferCache.refreshOffers.mockResolvedValue([]);
    bitlabsService.getPublisherOffers.mockResolvedValue({ success: true, data: [] });
    const res = makeRes();
    await handler(req({ ...baseBody }), res);
    expect(res.statusCode).toBe(404);
    expect(res.body.error).toBe("EXTERNAL_GAME_NOT_FOUND");
    expect(res.body.searchedGameId).toBe("1701919");
    expect(Game.findOneAndUpdate).not.toHaveBeenCalled();
  });

  test("cache hit: publisher is not called", async () => {
    bitlabsOfferCache.getOffers.mockResolvedValue([publisherOffer]);
    const res = makeRes();
    await handler(req({ ...baseBody }), res);
    expect(res.statusCode).toBe(201);
    expect(bitlabsService.getPublisherOffers).not.toHaveBeenCalled();
  });

  test("stale non-empty cache is refreshed before publisher fallback", async () => {
    bitlabsOfferCache.getOffers.mockResolvedValue([{ id: 1, anchor: "Other" }]);
    bitlabsOfferCache.refreshOffers.mockResolvedValue([publisherOffer]);
    const res = makeRes();
    await handler(req({ ...baseBody }), res);
    expect(res.statusCode).toBe(201);
    expect(bitlabsOfferCache.refreshOffers).toHaveBeenCalled();
    expect(bitlabsService.getPublisherOffers).not.toHaveBeenCalled();
  });

  test("publisher empty + error: 404 keeps shape and includes publisherError", async () => {
    bitlabsOfferCache.getOffers.mockResolvedValue([]);
    bitlabsOfferCache.refreshOffers.mockResolvedValue([]);
    bitlabsService.getPublisherOffers.mockResolvedValue({
      success: true,
      data: [],
      error: "403/401 Forbidden",
    });
    const res = makeRes();
    await handler(req({ ...baseBody }), res);
    expect(res.statusCode).toBe(404);
    expect(res.body.error).toBe("EXTERNAL_GAME_NOT_FOUND");
    expect(res.body.publisherError).toBe("403/401 Forbidden");
  });

  test("publisher throws: 404 keeps shape and includes the error message", async () => {
    bitlabsOfferCache.getOffers.mockResolvedValue([]);
    bitlabsOfferCache.refreshOffers.mockResolvedValue([]);
    bitlabsService.getPublisherOffers.mockRejectedValue(new Error("Bitlabs 500"));
    const res = makeRes();
    await handler(req({ ...baseBody }), res);
    expect(res.statusCode).toBe(404);
    expect(res.body.error).toBe("EXTERNAL_GAME_NOT_FOUND");
    expect(res.body.publisherError).toBe("Bitlabs 500");
  });

  test("missing gameId: 400", async () => {
    const res = makeRes();
    await handler(req({ ...baseBody, gameId: "" }), res);
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toBe("MISSING_GAME_ID");
  });
});
