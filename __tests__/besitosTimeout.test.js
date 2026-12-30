// Slow Besitos partner: screen calls give up early and the 503 reaches the phone.
// No DB: models are mocked. The partner is a local HTTP server.

jest.mock("../middleware/auth", () => (req, res, next) => {
  req.user = { userId: "u1", id: "u1" };
  next();
});
jest.mock("../models/User", () => ({ findById: jest.fn() }));
jest.mock("../models/Game", () => ({ find: jest.fn() }));
jest.mock("../models/Transaction", () => ({}));
jest.mock("../models/UserChallengeProgress", () => ({}));
jest.mock("../models/GameMessage", () => ({}));
jest.mock("../models/BoosterReward", () => ({}));
jest.mock("../models/AIChat", () => ({}));
jest.mock("openai", () => ({ OpenAI: function OpenAI() {} }));
jest.mock("../utils/snapshotGameOffer", () => ({
  attachSnapshots: jest.fn(),
  buildBitlabsSnapshotFromOffer: jest.fn(() => ({ goals: [{}] })),
  getCoinsPerDollar: jest.fn().mockResolvedValue(100),
}));
jest.mock("../services/bitlabs.service", () => ({
  getUserDownloadedGamesWithDetails: jest.fn(),
}));

const http = require("http");
const express = require("express");
const request = require("supertest");

const User = require("../models/User");
const Game = require("../models/Game");
const bitlabsService = require("../services/bitlabs.service");
const besitosService = require("../services/besitos.service");

let partner;
let reply; // null = never answer
let user;

const app = express();
app.use("/api/my-games", require("../routes/my-games"));

beforeAll(async () => {
  partner = http.createServer((req, res) => {
    if (!reply) return;
    res.writeHead(reply.status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(reply.body));
  });
  await new Promise((done) => partner.listen(0, "127.0.0.1", done));
  besitosService.client.defaults.baseURL = `http://127.0.0.1:${partner.address().port}`;
  besitosService.client.defaults.proxy = false;
  besitosService.baseURL = besitosService.client.defaults.baseURL;
  besitosService.partnerId = "p1";
  besitosService.token = "t1";
});

afterAll(async () => {
  partner.closeAllConnections();
  await new Promise((done) => partner.close(done));
});

const screenTimeout = besitosService.SCREEN_REQUEST.timeout;

beforeEach(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
  besitosService.SCREEN_REQUEST.timeout = 100;
  reply = null;
  user = { _id: "u1", games: [], isModified: () => false, save: jest.fn() };
  User.findById.mockReturnValue({ select: () => Promise.resolve(user) });
  bitlabsService.getUserDownloadedGamesWithDetails.mockResolvedValue([]);
  Game.find.mockReturnValue({
    lean: () => Promise.resolve([{ _id: "g1", gameId: "b1" }]),
  });
});

afterEach(() => jest.restoreAllMocks());

const sync = () => request(app).post("/api/my-games/sync");

test("screen calls give up after 8 s; other callers keep 30 s", () => {
  expect(screenTimeout).toBe(8000);
  expect(besitosService.client.defaults.timeout).toBe(30000);
});

test("slow partner: the call fails with 503 at its own limit", async () => {
  await expect(
    besitosService.getUserData("u1", {}, besitosService.SCREEN_REQUEST),
  ).rejects.toMatchObject({ status: 503 });
});

test("sync passes the 503 on with a plain message and saves nothing", async () => {
  const res = await sync();
  expect(res.status).toBe(503);
  expect(res.body).toEqual({
    success: false,
    error: "Game partner is not responding. Please try again.",
  });
  expect(user.save).not.toHaveBeenCalled();
});

test("sync does not pass a partner 401 to the phone", async () => {
  reply = { status: 401, body: { message: "bad token" } };
  const res = await sync();
  expect(res.status).toBe(502);
  expect(JSON.stringify(res.body)).not.toContain("bad token");
});

test("sync keeps the BitLabs games when Besitos is down", async () => {
  bitlabsService.getUserDownloadedGamesWithDetails.mockResolvedValue([{ id: "b1" }]);
  const res = await sync();
  expect(res.status).toBe(200);
  expect(res.body.data).toEqual({
    besitosUnavailable: true,
    synced: 1,
    bitlabsSynced: 1,
    total: 1,
  });
  expect(user.save).toHaveBeenCalledTimes(1);
});

test("normal answer is unchanged", async () => {
  reply = { status: 200, body: { in_progress: [{ id: "a1" }], completed: [] } };
  const res = await sync();
  expect(res.status).toBe(200);
  expect(res.body).toEqual({
    success: true,
    data: { synced: 1, bitlabsSynced: 0, total: 1 },
  });
});
