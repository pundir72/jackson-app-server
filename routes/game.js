const express = require("express");
const router = express.Router();
const mongoose = require("mongoose");
const protect = require("../middleware/auth");
const {
  standardIntegrityVerification,
} = require("../middleware/integrityVerification");
const User = require("../models/User");
const Game = require("../models/Game");
const Transaction = require("../models/Transaction");
const GameTask = require("../models/GameTask");
const WelcomeBonusTimer = require("../models/WelcomeBonusTimer");
const TaskProgressionRule = require("../models/TaskProgressionRule");
const XPTier = require("../models/XPTier");
const BatchClaim = require("../models/BatchClaim");
const ConversionSettings = require("../models/ConversionSettings");
const { applyTierMultiplierToXP } = require("../utils/xpTierMultiplier");
const {
  getUserXpTier,
  getUserMembershipTier,
  meetsXpTierRequirement,
  meetsMembershipTierRequirement,
} = require("../utils/taskProgression");
const besitosController = require("../controllers/besitos.controller");
const { trackAchievements } = require("../utils/achievements");
const { attachSnapshots } = require("../utils/snapshotGameOffer");

function calculateStepwiseXP(taskNumber, baseXP, multiplier) {
  if (taskNumber <= 1) {
    return baseXP;
  }
  // Task N = Base XP × (Multiplier ^ (N-1))
  return baseXP * Math.pow(multiplier, taskNumber - 1);
}

/**
 * UI sections that are a superset of another section.
 *
 * "Most Played Screen" is the full screen reached by tapping "See All" on the
 * home page's "Most Played" row. Admin exposed the two as independently
 * configurable sections, so the screen could show a different set of games than
 * the row that opened it - and in practice showed none at all, because games
 * were only ever tagged "Most Played". Tapping "See All" opened an empty screen.
 *
 * The screen is now always a superset of its row: it returns the row's games
 * plus anything tagged for the screen itself, so one configuration drives both
 * while extra screen-only games remain possible.
 *
 * Keys are normalized (trimmed, lowercased, whitespace collapsed); values are
 * the exact strings stored on Game.uiSection.
 */
const UI_SECTION_SUPERSETS = {
  "most played screen": ["Most Played Screen", "Most Played"],
};

const normalizeUiSection = (section) =>
  String(section || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");

/**
 * Builds the Mongo filter value for a requested uiSection - a plain string for
 * normal sections, or an $in over the whole set for a superset section.
 */
const uiSectionFilterValue = (section) => {
  const sections = UI_SECTION_SUPERSETS[normalizeUiSection(section)];
  return sections ? { $in: sections } : section;
};

/**
 * The same game can exist as several Game documents - one per
 * (gameId, gender, uiSection, ageGroup) variant - so widening the query to more
 * than one section can return the same game twice. Keep one document per
 * gameId, preferring the variant tagged for the requested section over the one
 * inherited from the section it supersets.
 */
const dedupeGamesByGameId = (games, requestedSection) => {
  const normalizedRequested = normalizeUiSection(requestedSection);
  const byGameId = new Map();

  for (const game of games) {
    const key = String(game.gameId || game._id);
    const existing = byGameId.get(key);
    if (!existing) {
      byGameId.set(key, game);
      continue;
    }
    const isExactMatch =
      normalizeUiSection(game.uiSection) === normalizedRequested;
    const existingIsExactMatch =
      normalizeUiSection(existing.uiSection) === normalizedRequested;
    if (isExactMatch && !existingIsExactMatch) {
      byGameId.set(key, game);
    }
  }

  return [...byGameId.values()];
};

/**
 * Check if a game is currently available from its SDK provider
 * @param {Object} game - Game document from database
 * @param {Object} userProfile - User profile for API calls
 * @returns {Promise<boolean>} True if game is available, false otherwise
 */
function matchBesitosOffer(offer, externalId, gameTitle, gameBundleId) {
  const offerId = offer.id || offer.offer_id || offer.game_id;
  const bundleId = offer.bundle_id;
  const offerTitle = offer.title?.toLowerCase().trim();

  const matchByOfferId = String(offerId) === String(externalId);
  const matchByBundleId = bundleId && gameBundleId && String(bundleId) === String(gameBundleId);
  const matchByTitle = offerTitle && gameTitle && offerTitle === gameTitle;

  return matchByOfferId || matchByBundleId || matchByTitle;
}

function findMatchingBesitosOffer(offers, externalId, gameTitle, gameBundleId) {
  return offers.find((offer) => matchBesitosOffer(offer, externalId, gameTitle, gameBundleId));
}

async function checkUserBesitosAvailability(userId, externalId, platform) {
  if (!userId) return true;

  const besitosService = require("../services/besitos.service");
  const userCheckPlatform = platform === "ios" ? "ios" : "android";

  try {
    const userData = await besitosService.getUserData(
      userId,
      { device_platform: userCheckPlatform },
      besitosService.SCREEN_REQUEST,
    );
    const userDataResponse = userData.data || userData;

    const inProgressGames = userDataResponse.in_progress || userDataResponse.data?.in_progress || [];
    const availableGames = userDataResponse.available || userDataResponse.data?.available || [];

    const gameIds = [externalId];
    const hasInProgress = inProgressGames.some((g) => gameIds.includes(String(g.id || g.game_id || g.offer_id)));
    const hasAvailable = availableGames.some((g) => gameIds.includes(String(g.id || g.game_id || g.offer_id)));

    if (!hasAvailable && !hasInProgress) return false;
  } catch (_) {
    // Besitos user API unavailable — fall through to budget-only availability
  }

  return true;
}

async function checkBesitosAvailability(game, userProfile, userId) {
  const besitosService = require("../services/besitos.service");
  const externalId = game.gameDetails?.id || game.gameId;
  if (!externalId) return false;

  const platformValue = (userProfile.platform || "android").toLowerCase();
  const finalPlatform = platformValue === "mobile" ? "android" : platformValue;
  const requestParams = {
    device_platform: finalPlatform,
    country: userProfile.country || "US",
    _t: Date.now(),
  };

  const response = await besitosService.getOffers(
    requestParams,
    besitosService.SCREEN_REQUEST,
  );
  const offers = Array.isArray(response) ? response : response?.data || [];
  if (!Array.isArray(offers) || offers.length === 0) return false;

  const gameTitle = game.title?.toLowerCase().trim() || game.gameDetails?.name?.toLowerCase().trim();
  const gameBundleId = game.gameDetails?.bundle_id;
  const matchingOffer = findMatchingBesitosOffer(offers, externalId, gameTitle, gameBundleId);

  if (!matchingOffer || matchingOffer.budget_status !== "Active") return false;

  return checkUserBesitosAvailability(userId, externalId, finalPlatform);
}

async function checkBitlabsAvailability(game, userProfile, userId) {
  const bitlabsService = require("../services/bitlabs.service");
  const gameIdToFind = game.gameId?.toString().trim();
  if (!gameIdToFind) return false;

  let devices = [];
  const platform = userProfile.platform || "mobile";
  if (platform === "ios" || platform === "iphone") {
    devices = ["iphone"];
  } else if (platform === "android") {
    devices = ["android"];
  } else if (platform === "mobile") {
    devices = ["iphone", "android"];
  }

  const queryParams = {
    is_game: true,
    devices: devices.length > 0 ? devices : ["android", "iphone"],
    sdk: "CUSTOM",
  };
  const result = await bitlabsService.getPublisherOffers(queryParams);
  const offers = Array.isArray(result?.data) ? result.data : [];
  if (!offers.length) return false;

  const matchesGameId = (offer) => {
    const offerId =
      offer.id?.toString().trim() ||
      offer.offer_id?.toString().trim() ||
      offer.game_id?.toString().trim() ||
      "";
    const productId =
      offer.product_id?.toString().trim() ||
      offer.productId?.toString().trim() ||
      "";
    const appId = offer.app_metadata?.app_id?.toString().trim() || "";

    return (
      offerId === gameIdToFind ||
      productId === gameIdToFind ||
      appId === gameIdToFind
    );
  };

  const matchingOffer = offers.find(matchesGameId);
  if (!matchingOffer) return false;

  if (userId && matchingOffer.click_url) {
    let clickUrl = matchingOffer.click_url;
    if (clickUrl.includes("s1=")) {
      clickUrl = clickUrl.replace(/s1=[^&]*/, `s1=${userId}`);
    } else {
      const separator = clickUrl.includes("?") ? "&" : "?";
      clickUrl = `${clickUrl}${separator}s1=${userId}`;
    }
    return { available: true, clickUrl };
  }
  return { available: true, clickUrl: matchingOffer.click_url || null };
}

async function checkGameAvailability(game, userProfile, userId = null, isRetry = false) {
  try {
    const normalizedProvider = (game.sdkProvider || "").toLowerCase();

    if (normalizedProvider === "besitos") {
      return await checkBesitosAvailability(game, userProfile, userId);
    } else if (normalizedProvider === "bitlabs") {
      return await checkBitlabsAvailability(game, userProfile, userId);
    } else if (normalizedProvider === "adjust") {
      // Client games have no partner feed; they are playable once their
      // Adjust setup is complete (the same check /direct-games/:id/launch makes)
      const { adjustAppToken, trackerUrl } = game.directIntegration || {};
      return Boolean(adjustAppToken && trackerUrl);
    } else {
      return false;
    }
  } catch (error) {
    console.error(
      `Error checking availability for game ${game.gameId}:`,
      error,
    );
    return false;
  }
}

// Get user's games (downloaded/installed games list)
router.get("/", protect, async (req, res) => {
  try {
    const { page = 1, limit = 20 } = req.query;
    const pageNum = Math.max(parseInt(page) || 1, 1);
    const pageSize = Math.min(Math.max(parseInt(limit) || 20, 1), 100);

    const user = await User.findById(req.user.userId).select("games createdAt");
    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    // CRITICAL FIX: Sync games from Besitos API to user.games array
    try {
      const besitosService = require("../services/besitos.service");
      if (besitosService.isConfigured()) {
        // console.log(`[GAME-LIST] 🔄 Starting sync from Besitos for user: ${user._id.toString()}`);
        const besitosResponse = await besitosService.getUserData(
          user._id.toString(),
          {},
          besitosService.SCREEN_REQUEST,
        );
        // console.log(`[GAME-LIST] Besitos response structure:`, {
        //   hasData: !!besitosResponse.data,
        //   hasInProgress: !!(besitosResponse.data?.in_progress || besitosResponse.in_progress),
        //   hasCompleted: !!(besitosResponse.data?.completed || besitosResponse.completed),
        //   responseKeys: Object.keys(besitosResponse)
        // });

        const besitosData = besitosResponse.data || besitosResponse;

        const inProgressGames =
          besitosData.in_progress || besitosData.data?.in_progress || [];
        const completedGames =
          besitosData.completed || besitosData.data?.completed || [];
        const accountCreatedAt = user.createdAt || new Date(0);
        const allBesitosGames = [...inProgressGames, ...completedGames].filter(g => {
          const installedAt = g.downloaded_at ? new Date(g.downloaded_at) : null;
          if (!installedAt) return true; // no date = treat as new install, allow it
          return installedAt >= accountCreatedAt;
        });

        console.log(
          `[GAME-LIST] Found ${inProgressGames.length} in_progress and ${completedGames.length} completed games from Besitos (${allBesitosGames.length} after account-date filter)`,
        );

        if (allBesitosGames.length > 0) {
          console.log(`[GAME-LIST] Sample game structure:`, allBesitosGames[0]);
          console.log(
            `[GAME-LIST] Syncing ${allBesitosGames.length} games from Besitos to user.games array`,
          );

          if (!user.games) user.games = [];

          const existingGameIds = new Set(
            (user.games || []).map((g) => String(g.gameId)),
          );
          console.log(
            `[GAME-LIST] Current user.games count: ${user.games.length}, existing IDs:`,
            Array.from(existingGameIds),
          );

          let syncedCount = 0;
          const newlyAddedGameIds = [];
          for (const besitosGame of allBesitosGames) {
            const gameId = String(
              besitosGame.id || besitosGame.offer_id || besitosGame.game_id,
            );
            if (!gameId || gameId === "undefined" || gameId === "null") {
              console.log(
                `[GAME-LIST] ⚠️ Skipping game with invalid ID:`,
                besitosGame,
              );
              continue;
            }

            if (!existingGameIds.has(gameId)) {
              const newGame = {
                gameId: gameId,
                offerId: besitosGame.offer_id || besitosGame.id || null,
                installedAt: besitosGame.downloaded_at
                  ? new Date(besitosGame.downloaded_at)
                  : new Date(),
                status: completedGames.some(
                  (g) => String(g.id || g.offer_id || g.game_id) === gameId,
                )
                  ? "completed"
                  : "installed",
                completed: completedGames.some(
                  (g) => String(g.id || g.offer_id || g.game_id) === gameId,
                ),
                completedAt: completedGames.find(
                  (g) => String(g.id || g.offer_id || g.game_id) === gameId,
                )?.completed_at
                  ? new Date(
                      completedGames.find(
                        (g) =>
                          String(g.id || g.offer_id || g.game_id) === gameId,
                      ).completed_at,
                    )
                  : null,
                date: besitosGame.downloaded_at
                  ? new Date(besitosGame.downloaded_at)
                  : new Date(),
              };
              user.games.push(newGame);
              syncedCount++;
              newlyAddedGameIds.push(gameId);
              console.log(
                `[GAME-LIST] ➕ Added game: ${gameId} (${newGame.status})`,
              );
            }
          }

          if (syncedCount > 0) {
            await attachSnapshots(user, newlyAddedGameIds);
          }

          if (syncedCount > 0 || user.isModified("games")) {
            await user.save();
            console.log(
              `[GAME-LIST] ✅ Synced ${syncedCount} new games. Total: ${user.games.length}`,
            );
          } else {
            console.log(
              `[GAME-LIST] ℹ️ No new games to sync (all games already in user.games)`,
            );
          }
        } else {
          console.log(`[GAME-LIST] ⚠️ No games found in Besitos response`);
        }
      } else {
        console.log(`[GAME-LIST] ⚠️ Besitos service not configured`);
      }
    } catch (syncError) {
      console.error("[GAME-LIST] ❌ Error syncing games from Besitos:", {
        message: syncError.message,
        stack: syncError.stack,
        status: syncError.status,
        data: syncError.data,
      });
    }

    const gamesArr = Array.isArray(user.games) ? user.games.slice() : [];
    gamesArr.sort(
      (a, b) =>
        new Date(b.installedAt || b.date || 0) -
        new Date(a.installedAt || a.date || 0),
    );

    const start = (pageNum - 1) * pageSize;
    const slice = gamesArr.slice(start, start + pageSize);

    // Enrich with game metadata from Game collection
    const enriched = await Promise.all(
      slice.map(async (g) => {
        const meta = await Game.findOne({ gameId: g.gameId })
          .select(
            "title description category uiSection gender ageGroup metadata gameDetails rewards",
          )
          .lean()
          .catch(() => null);

        return {
          gameId: g.gameId,
          offerId: g.offerId || null,
          installedAt: g.installedAt || g.date || null,
          status: g.status || "installed",
          completed: g.completed || false,
          progress: g.progress || 0,
          score: g.score || 0,
          playCount: g.playCount || 0,
          lastPlayed: g.lastPlayed || null,
          level: g.level || 1,
          // Game metadata
          title: meta?.title || null,
          description: meta?.description || null,
          category: meta?.category || null,
          uiSection: meta?.uiSection || null,
          gender: meta?.gender || null,
          ageGroup: meta?.ageGroup || null,
          rewards: meta?.rewards || { coins: 0, xp: 0 },
          icon:
            meta?.metadata?.thumbnail?.url ||
            meta?.gameDetails?.square_image ||
            meta?.gameDetails?.image ||
            "",
          gameDetails: meta?.gameDetails || null,
        };
      }),
    );

    res.json({
      success: true,
      data: {
        games: enriched,
        pagination: {
          page: pageNum,
          limit: pageSize,
          total: gamesArr.length,
          pages: Math.ceil(gamesArr.length / pageSize),
        },
      },
    });
  } catch (error) {
    console.error("Error getting user games:", error);
    res.status(500).json({
      success: false,
      message: "Server error",
      error: error.message,
    });
  }
});

// Start new game
router.post("/start", protect, async (req, res) => {
  try {
    const { gameId } = req.body;

    const user = await User.findById(req.user.userId);

    // Add new game
    user.games.push({
      gameId,
      score: 0,
      completed: false,
      progress: 0,
      date: new Date(),
    });

    await user.save();

    res.json({
      message: "Game started successfully",
      game: user.games[user.games.length - 1],
    });
  } catch (error) {
    res.status(500).json({ message: "Server error" });
  }
});

// Update game score
router.put("/score", protect, async (req, res) => {
  try {
    const { gameId, score } = req.body;

    const user = await User.findById(req.user.userId);

    // Find game and update score
    const game = user.games.find((g) => g.gameId === gameId);
    if (!game) {
      return res.status(404).json({ message: "Game not found" });
    }

    game.score = score;
    // Update progress based on score (assuming 100 is max score)
    game.progress = Math.min(100, Math.max(0, (score / 100) * 100));
    await user.save();

    // Track achievements for game score updates
    setImmediate(async () => {
      try {
        await trackAchievements(req.user.userId, "games", {
          score: score,
          gameId: gameId,
          category: "game_score",
        });
      } catch (error) {
        console.error("Error tracking game score achievements:", error);
      }
    });

    res.json({
      message: "Score updated successfully",
      game,
    });
  } catch (error) {
    res.status(500).json({ message: "Server error" });
  }
});

// Complete game
router.put(
  "/complete",
  protect,
  standardIntegrityVerification,
  async (req, res) => {
    try {
      const { gameId } = req.body;

      const user = await User.findById(req.user.userId);

      // Find game and mark as completed
      const game = user.games.find((g) => g.gameId === gameId);
      if (!game) {
        return res.status(404).json({ message: "Game not found" });
      }

      game.completed = true;
      // Set progress to 100% when game is completed
      game.progress = 100;
      await user.save();

      // Track achievements for game completion
      setImmediate(async () => {
        try {
          await trackAchievements(req.user.userId, "games", {
            completed: true,
            gameId: gameId,
            category: "game_completion",
          });
        } catch (error) {
          console.error("Error tracking game completion achievements:", error);
        }
      });

      res.json({
        message: "Game completed successfully",
        game,
      });
    } catch (error) {
      res.status(500).json({ message: "Server error" });
    }
  },
);

// Track a game install/download (internal tracking, not Besitos)
router.post("/install", protect, async (req, res) => {
  try {
    const { gameId, offerId } = req.body;

    console.log(
      `[GAME-INSTALL] ========== INSTALL REQUEST (game.js) ==========`,
    );
    console.log(`[GAME-INSTALL] User ID: ${req.user.userId}`);
    console.log(`[GAME-INSTALL] Request body:`, { gameId, offerId });

    if (!gameId) {
      console.log(`[GAME-INSTALL] ❌ ERROR: gameId is missing!`);
      return res
        .status(400)
        .json({ success: false, message: "gameId is required" });
    }

    const user = await User.findById(req.user.userId).select("games createdAt");
    if (!user) {
      console.log(`[GAME-INSTALL] ❌ ERROR: User not found!`);
      return res
        .status(404)
        .json({ success: false, message: "User not found" });
    }

    console.log(`[GAME-INSTALL] User found. Current games array:`, {
      hasGames: !!user.games,
      isArray: Array.isArray(user.games),
      length: user.games?.length || 0,
    });

    const idx = Array.isArray(user.games)
      ? user.games.findIndex((g) => String(g.gameId) === String(gameId))
      : -1;
    if (idx >= 0) {
      user.games[idx].installedAt = new Date();
      if (offerId) user.games[idx].offerId = offerId;
      user.games[idx].status = "installed";
    } else {
      user.games = user.games || [];
      user.games.push({
        gameId,
        offerId,
        installedAt: new Date(),
        status: "installed",
      });
    }

    console.log(`[GAME-INSTALL] Saving game to user.games:`, {
      userId: user._id.toString(),
      gameId: gameId,
      offerId: offerId,
      gamesArrayLength: user.games.length,
      savedGame: user.games[user.games.length - 1],
    });

    await user.save();

    console.log(
      `[GAME-INSTALL] ✅ Game saved successfully. User now has ${user.games.length} games in array.`,
    );

    // CRITICAL: Sync from Besitos API after installation to ensure we have latest data
    // This handles cases where user downloads directly from Besitos without calling our install endpoint
    try {
      const besitosService = require("../services/besitos.service");
      if (besitosService.isConfigured()) {
        console.log(
          `[GAME-INSTALL] 🔄 Syncing games from Besitos after installation...`,
        );
        const besitosResponse = await besitosService.getUserData(
          user._id.toString(),
          {},
          besitosService.SCREEN_REQUEST,
        );
        const besitosData = besitosResponse.data || besitosResponse;

        const inProgressGames =
          besitosData.in_progress || besitosData.data?.in_progress || [];
        const completedGames =
          besitosData.completed || besitosData.data?.completed || [];
        const accountCreatedAt = user.createdAt || new Date(0);
        const allBesitosGames = [...inProgressGames, ...completedGames].filter(g => {
          const installedAt = g.downloaded_at ? new Date(g.downloaded_at) : null;
          if (!installedAt) return true; // no date = treat as new install, allow it
          return installedAt >= accountCreatedAt;
        });

        if (allBesitosGames.length > 0) {
          if (!user.games) user.games = [];
          const existingGameIds = new Set(
            (user.games || []).map((g) => String(g.gameId)),
          );
          let syncedCount = 0;

          for (const besitosGame of allBesitosGames) {
            const besitosGameId = String(
              besitosGame.id || besitosGame.offer_id || besitosGame.game_id,
            );
            if (
              !besitosGameId ||
              besitosGameId === "undefined" ||
              besitosGameId === "null"
            )
              continue;

            if (!existingGameIds.has(besitosGameId)) {
              user.games.push({
                gameId: besitosGameId,
                offerId: besitosGame.offer_id || besitosGame.id || null,
                installedAt: besitosGame.downloaded_at
                  ? new Date(besitosGame.downloaded_at)
                  : new Date(),
                status: completedGames.some(
                  (g) =>
                    String(g.id || g.offer_id || g.game_id) === besitosGameId,
                )
                  ? "completed"
                  : "installed",
                completed: completedGames.some(
                  (g) =>
                    String(g.id || g.offer_id || g.game_id) === besitosGameId,
                ),
                completedAt: completedGames.find(
                  (g) =>
                    String(g.id || g.offer_id || g.game_id) === besitosGameId,
                )?.completed_at
                  ? new Date(
                      completedGames.find(
                        (g) =>
                          String(g.id || g.offer_id || g.game_id) ===
                          besitosGameId,
                      ).completed_at,
                    )
                  : null,
                date: besitosGame.downloaded_at
                  ? new Date(besitosGame.downloaded_at)
                  : new Date(),
              });
              syncedCount++;
            }
          }

          if (syncedCount > 0) {
            await user.save();
            console.log(
              `[GAME-INSTALL] ✅ Synced ${syncedCount} additional games from Besitos. Total: ${user.games.length}`,
            );
          }
        }
      }
    } catch (syncError) {
      console.error(
        "[GAME-INSTALL] ⚠️ Error syncing from Besitos (non-critical):",
        syncError.message,
      );
      // Don't fail the install if sync fails
    }

    // Invalidate profile cache so GET /api/profile reflects latest games
    try {
      const { invalidateUserCaches } = require("../utils/optimizedProfile");
      invalidateUserCaches(req.user.userId);
    } catch (e) {
      console.warn(
        "Failed to invalidate user caches after game installation:",
        e.message,
      );
    }

    return res.json({ success: true, message: "Game installation recorded" });
  } catch (error) {
    console.error("Error recording game installation:", error);
    res.status(500).json({
      success: false,
      message: "Failed to record installation",
      error: error.message,
    });
  }
});

// Get downloaded/installed games history
router.get("/downloads", protect, async (req, res) => {
  try {
    const { page = 1, limit = 20 } = req.query;
    const pageNum = Math.max(parseInt(page) || 1, 1);
    const pageSize = Math.min(Math.max(parseInt(limit) || 20, 1), 100);

    const user = await User.findById(req.user.userId).select("games");
    if (!user) {
      return res
        .status(404)
        .json({ success: false, message: "User not found" });
    }

    const gamesArr = Array.isArray(user.games) ? user.games.slice() : [];
    gamesArr.sort(
      (a, b) => new Date(b.installedAt || 0) - new Date(a.installedAt || 0),
    );

    const start = (pageNum - 1) * pageSize;
    const slice = gamesArr.slice(start, start + pageSize);

    // Enrich minimal metadata from Game collection if possible
    const enriched = await Promise.all(
      slice.map(async (g) => {
        const meta = await Game.findOne({ gameId: g.gameId })
          .select(
            "title category uiSection gender ageGroup metadata.thumbnail gameDetails",
          )
          .lean()
          .catch(() => null);
        return {
          gameId: g.gameId,
          offerId: g.offerId || null,
          installedAt: g.installedAt || null,
          status: g.status || "installed",
          title: meta?.title || null,
          category: meta?.category || null,
          uiSection: meta?.uiSection || null,
          gender: meta?.gender || null,
          ageGroup: meta?.ageGroup || null,
          icon:
            meta?.metadata?.thumbnail?.url ||
            meta?.gameDetails?.square_image ||
            meta?.gameDetails?.image ||
            "",
        };
      }),
    );

    res.json({
      success: true,
      data: {
        downloads: enriched,
        pagination: {
          page: pageNum,
          limit: pageSize,
          total: gamesArr.length,
          pages: Math.ceil(gamesArr.length / pageSize),
        },
      },
    });
  } catch (error) {
    console.error("Error fetching downloads:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch downloads",
      error: error.message,
    });
  }
});

function validateEarnInputs({ gameId, coins, xp, batchNumber, batchesClaimed }) {
  const coinsNum = Number(coins);
  const baseXpNum = Number(xp);
  const errors = [];

  if (isNaN(coinsNum) || coinsNum < 0 || isNaN(baseXpNum) || baseXpNum < 0) {
    errors.push("coins and xp must be non-negative numbers");
  }
  if (!gameId) {
    errors.push("gameId is required for earnings claim");
  }
  if (coinsNum > 100000 || baseXpNum > 100000) {
    errors.push("coins/xp exceed per-call cap");
  }
  if (batchNumber !== undefined) {
    if (!Number.isInteger(batchNumber) || batchNumber < 1) {
      errors.push("batchNumber must be a positive integer");
    }
    if (!Number.isInteger(batchesClaimed) || batchesClaimed < 1) {
      errors.push("batchesClaimed must be a positive integer");
    }
  }

  return { coinsNum, baseXpNum, errors };
}

async function checkAlreadyClaimed(userId, safeGameId, batchNumber, batchesClaimed, safeTaskIds) {
  if (batchNumber !== undefined) {
    const batchNumbersToCheck = Array.from({ length: batchesClaimed }, (_, i) => batchNumber + i);
    const existingClaim = await BatchClaim.findOne({
      userId, gameId: safeGameId, batchNumber: { $in: batchNumbersToCheck },
    });
    if (existingClaim) {
      return { message: `Batch ${existingClaim.batchNumber} already claimed for this game`, alreadyClaimed: true, claimedBatchNumber: existingClaim.batchNumber };
    }
  }

  if (safeTaskIds.length > 0) {
    const alreadyClaimedTask = await BatchClaim.findOne({
      userId, gameId: safeGameId, taskIds: { $in: safeTaskIds },
    }).select('taskIds batchNumber').lean();

    if (alreadyClaimedTask) {
      const dupTaskId = safeTaskIds.find(tid => alreadyClaimedTask.taskIds?.includes(tid));
      return { message: `Task ${dupTaskId} was already claimed in batch ${alreadyClaimedTask.batchNumber}`, alreadyClaimed: true, duplicateTaskId: dupTaskId, claimedInBatch: alreadyClaimedTask.batchNumber };
    }
  }

  return null;
}

async function validateBatchProgression(user, safeGameId, batchNumber, batchesClaimed) {
  if (batchNumber === undefined) return null;

  const progression = user.taskProgression?.get?.(safeGameId);
  const completedTasks = progression?.completedTasks || 0;
  const endBatch = batchNumber + batchesClaimed - 1;

  const userMembershipTier = getUserMembershipTier(user);
  const gamesPlayed = user.games?.length || 0;
  const progressionRule = await TaskProgressionRule.findBestMatchForUser({
    xp: user.xp?.current || 0, gamesPlayed, membershipTier: userMembershipTier || 'free',
  });

  if (!progressionRule) return null;

  const firstBatchSize = progressionRule.firstBatchSize || 1;
  const nextBatchSize = progressionRule.nextBatchSize || 0;
  const lastClaimed = await BatchClaim.findOne({
    userId: user._id, gameId: safeGameId,
  }).sort({ batchNumber: -1 }).select('batchNumber').lean();
  const maxClaimedBatch = lastClaimed?.batchNumber || 0;

  if (batchNumber > maxClaimedBatch + 1) {
    return `Cannot skip batches. Next claimable batch is ${maxClaimedBatch + 1}`;
  }

  let maxClaimableBatch = 0;
  if (completedTasks >= firstBatchSize) {
    maxClaimableBatch = 1;
    if (nextBatchSize === 0 || progression?.rewardTransferred) {
      maxClaimableBatch = 1 + (completedTasks - firstBatchSize);
    }
  }

  if (endBatch > maxClaimableBatch) {
    return `Insufficient completed tasks for batch ${endBatch}. Maximum claimable: ${maxClaimableBatch} (tasks completed: ${completedTasks})`;
  }

  return null;
}

// Credit earned XP and coins to the authenticated user
router.post("/earn", protect, async (req, res) => {
  try {
    const {
      gameId: rawGameId,
      offerId,
      coins = 0,
      xp = 0,
      reason,
      batchNumber,
      batchesClaimed,
      gameTitle,
      taskIds: rawTaskIds = [],
    } = req.body;

    const safeGameId = String(rawGameId || "");
    const safeTaskIds = Array.isArray(rawTaskIds) ? rawTaskIds.map(String) : [];
    const { coinsNum, baseXpNum, errors } = validateEarnInputs({
      gameId: safeGameId, coins, xp, batchNumber, batchesClaimed,
    });

    if (errors.length > 0) {
      return res.status(400).json({ success: false, message: errors.join("; ") });
    }

    const userId = req.user.userId;
    const user = await User.findById(userId).select("wallet xp games vip taskProgression");
    if (!user) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    const gameDoc = await Game.findOne({ gameId: safeGameId }).select("_id sdkProvider title").lean();
    if (!gameDoc) {
      return res.status(404).json({ success: false, message: "Game not found" });
    }

    // Client game milestones are credited only from verified Adjust callbacks
    if (gameDoc.sdkProvider === "adjust") {
      return res.status(403).json({
        success: false,
        message: "This task completes automatically when the game reports the milestone",
      });
    }

    const alreadyClaimed = await checkAlreadyClaimed(user._id, safeGameId, batchNumber, batchesClaimed, safeTaskIds);
    if (alreadyClaimed) {
      return res.status(400).json({ success: false, ...alreadyClaimed });
    }

    const progressionError = await validateBatchProgression(user, safeGameId, batchNumber, batchesClaimed);
    if (progressionError) {
      return res.status(400).json({ success: false, message: progressionError });
    }

    // STEP 1: Insert BatchClaim records first (atomic lock via unique index)
    // Recovery: mark old stuck pending claims (>5 min old) as failed so user can retry
    const batchClaims = [];
    if (batchNumber !== undefined) {
      await BatchClaim.updateMany(
        {
          userId: user._id,
          gameId: safeGameId,
          status: 'pending',
          claimedAt: { $lt: new Date(Date.now() - 5 * 60 * 1000) },
        },
        { $set: { status: 'failed' } },
      );

      for (let i = 0; i < batchesClaimed; i++) {
        batchClaims.push({
          userId: user._id,
          gameId: safeGameId,
          batchNumber: batchNumber + i,
          coins: coinsNum / batchesClaimed,
          xp: baseXpNum / batchesClaimed,
          gameTitle: gameTitle || null,
          claimedAt: new Date(),
          taskIds: safeTaskIds,
          idempotencyKey: `earn-${userId}-${safeGameId}-${batchNumber + i}`,
          status: 'pending',
        });
      }

      try {
        await BatchClaim.insertMany(batchClaims, { ordered: true });
      } catch (insertErr) {
        if (insertErr.code === 11000) {
          return res.status(409).json({
            success: false,
            message: 'These batches/tasks have already been claimed',
            alreadyClaimed: true,
          });
        }
        throw insertErr;
      }
    }

    // STEP 2: Apply XP tier multiplier
    const { finalXP, multiplier: tierMultiplier } =
      await applyTierMultiplierToXP(user, baseXpNum);

    user.wallet = user.wallet || {};
    user.wallet.balance = Number(user.wallet.balance || 0) + coinsNum;
    user.wallet.lastUpdated = new Date();

    user.xp = user.xp || {};
    user.xp.current = Number(user.xp.current || 0) + finalXP;
    user.xp.total = Number(user.xp.total || 0) + finalXP;

    if (Array.isArray(user.games)) {
      const idx = user.games.findIndex(
        (g) => String(g.gameId) === safeGameId,
      );
      if (idx >= 0) {
        user.games[idx].lastEarnedAt = new Date();
        user.games[idx].lastEarned = {
          coins: coinsNum,
          xp: finalXP,
          baseXp: baseXpNum,
          tierMultiplier,
          offerId: offerId || null,
          reason: reason || null,
        };
      }
    }

    // STEP 3: Save user first, then create transaction record
    await user.save();

    const batchSuffixStr = batchNumber ? ` - Batch ${batchNumber}` : "";
    const transaction = new Transaction({
      user: user._id,
      type: "credit",
      amount: coinsNum,
      balanceType: "coins",
      description: `Game earnings - ${gameDoc.title || (typeof gameTitle === "string" && gameTitle.trim()) || safeGameId}${batchSuffixStr}`,
      status: "completed",
      referenceId: `GAME-EARN-${safeGameId}-${Date.now()}`,
      gameId: safeGameId,
      game: gameDoc._id,
      metadata: {
        gameId: safeGameId,
        offerId: offerId || null,
        reason: reason || null,
        source: "game_earn",
        xpEarned: finalXP,
        baseXp: baseXpNum,
        tierMultiplier,
        batchNumber: batchNumber || null,
        batchesClaimed: batchesClaimed || null,
        gameTitle: gameTitle || null,
        idempotencyKey: batchClaims.length > 0 ? batchClaims[0].idempotencyKey : `earn-${userId}-${safeGameId}-manual`,
      },
    });

    await transaction.save();

    // STEP 4: Mark BatchClaims as completed
    if (batchClaims.length > 0) {
      const batchNumbers = batchClaims.map(b => b.batchNumber);
      await BatchClaim.updateMany(
        { userId: user._id, gameId: safeGameId, batchNumber: { $in: batchNumbers } },
        { $set: { transactionId: transaction._id, status: 'completed' } },
      );
    }

    // Track achievements async
    setImmediate(async () => {
      try {
        await trackAchievements(userId, "wallet", {
          coins: coinsNum,
          xp: finalXP,
          category: "game_earn",
          gameId: safeGameId,
          reason,
        });

        await trackAchievements(userId, "xp", {
          xp: finalXP,
          category: "game_earn",
        });
      } catch (error) {
        console.error("Error tracking game earn achievements:", error);
      }
    });

    return res.json({
      success: true,
      data: {
        wallet: { balance: user.wallet.balance },
        xp: { current: user.xp.current, total: user.xp.total },
        batchesClaimed: batchClaims.length,
        batchNumbers: batchClaims.map((b) => b.batchNumber),
      },
    });
  } catch (error) {
    console.error("Error crediting earnings:", error);
    res.status(500).json({
      success: false,
      message: "Failed to credit earnings",
      error: error.message,
    });
  }
});

// Get batch claim status for a game
router.get("/batch-status", protect, async (req, res) => {
  try {
    const { gameId } = req.query;
    const userId = req.user.userId; // From auth middleware

    if (!gameId) {
      return res.status(400).json({
        success: false,
        message: "gameId is required",
      });
    }

    // Find all claimed batches for this user + game
    const claimedBatches = await BatchClaim.find({
      userId: userId,
      gameId: gameId,
    })
      .sort({ batchNumber: 1 }) // Sort by batch number ascending
      .select("batchNumber coins xp claimedAt taskIds status")
      .lean();

    // Calculate totals
    const totalCoinsClaimed = claimedBatches.reduce(
      (sum, b) => sum + (b.coins || 0),
      0,
    );
    const totalXPClaimed = claimedBatches.reduce(
      (sum, b) => sum + (b.xp || 0),
      0,
    );
    const batchNumbers = claimedBatches.map((b) => b.batchNumber);
    const lastClaimedAt =
      claimedBatches.length > 0
        ? claimedBatches[claimedBatches.length - 1].claimedAt
        : null;

    return res.json({
      success: true,
      data: {
        gameId: gameId,
        userId: userId,
        claimedBatches: batchNumbers,
        totalBatchesClaimed: batchNumbers.length,
        lastClaimedAt: lastClaimedAt,
        totalCoinsClaimed: totalCoinsClaimed,
        totalXPClaimed: totalXPClaimed,
        batchDetails: claimedBatches, // Optional: include full details
      },
    });
  } catch (error) {
    console.error("Error fetching batch status:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch batch status",
      error: error.message,
    });
  }
});

/**
 * GET /api/game/discover
 * Query games for user by uiSection, ageGroup, gender
 * Applies Game Display Rules, Bonus Task eligibility, and Task Progression Rules
 * Query params: uiSection, ageGroup, gender, page=1, limit=20, country (optional)
 */
router.get("/discover", protect, async (req, res) => {
  try {
    const {
      uiSection,
      ageGroup,
      gender,
      tier,
      membership,
      page = 1,
      limit = 20,
      country,
      status,
      platform,
    } = req.query;

    const userId = req.user.userId;

    // Load user
    const user = await User.findById(userId)
      .select("games profile onboarding location xp vip taskProgression device blockedOffers")
      .lean();

    if (!user) {
      return res.status(401).json({
        success: false,
        message: "User not found",
      });
    }

    // Fetch conversion settings for coin reward calculation
    let coinsPerDollar = 100;
    try {
      const settings = await ConversionSettings.getActiveSettings("USD");
      if (settings?.coinsPerDollar) coinsPerDollar = settings.coinsPerDollar;
    } catch (err) {
      console.warn("Could not fetch conversion settings, using default:", err.message);
    }

    // Calculate user profile for display rules
    const gamesDownloaded =
      user.games?.filter((g) => {
        return (
          g.installedAt || g.status === "installed" || (g.date && !g.completed)
        );
      }).length || 0;

    // Get user's VIP tier
    let membershipTier = "free";
    if (user.vip?.tier) {
      membershipTier = user.vip.tier;
    } else if (user.vip?.level && user.vip.level !== "free") {
      membershipTier = user.vip.level;
    }

    // Build user profile for display rules
    const userProfile = {
      age:
        user.profile?.age ||
        (user.onboarding?.ageRange
          ? parseInt(user.onboarding.ageRange.split("-")[0])
          : null) ||
        25,
      gender:
        user.profile?.gender || user.onboarding?.gender || gender || "other",
      country:
        user.location?.current?.country ||
        user.location?.country ||
        country ||
        "US",
      xp: user.xp?.current || 0,
      gamesPlayed: gamesDownloaded,
      membershipTier: membershipTier,
    };

    // Get active display rules and apply to user
    const GameDisplayRule = require("../models/GameDisplayRule");
    const activeRules = await GameDisplayRule.findActive()
      .populate("xpTier", "tierName xpMin xpMax")
      .lean();

    // Find matching display rule
    let matchingRule = null;
    let maxGamesFromRule = null;
    for (const rule of activeRules) {
      const ruleModel = new GameDisplayRule(rule);
      const result = await ruleModel.applyToUser(userProfile);
      if (result) {
        if (
          !matchingRule ||
          (rule.metadata?.priority || 0) >
            (matchingRule.metadata?.priority || 0)
        ) {
          matchingRule = rule;
          maxGamesFromRule = result.maxGames;
        }
      }
    }

    // Build base filter
    // Handle status filter: active (default), inactive, or all
    const filter = {};
    if (status) {
      const normalizedStatus = status.toLowerCase();
      if (normalizedStatus === "active" || normalizedStatus === "true") {
        filter.isActive = true;
      } else if (
        normalizedStatus === "inactive" ||
        normalizedStatus === "false"
      ) {
        filter.isActive = false;
      } else if (normalizedStatus === "all") {
        // Don't filter by isActive - show all games
      } else {
        // Default to active if invalid status provided
        filter.isActive = true;
      }
    } else {
      // Default behavior: only show active games
      filter.isActive = true;
    }

    if (uiSection) filter.uiSection = uiSectionFilterValue(uiSection);

    // A superset section queries more than one uiSection, so its results need
    // de-duplicating by gameId afterwards.
    const isSupersetSection = Boolean(
      UI_SECTION_SUPERSETS[normalizeUiSection(uiSection)]
    );

    // Device platform filter
    const userDeviceType = user.device?.type?.toLowerCase();
    const filterPlatform = platform?.toLowerCase() || "android";
    if (filterPlatform && (filterPlatform === "ios" || filterPlatform === "android")) {
      filter.deviceType = filterPlatform;
    }

    // Check if user has Google ID
    const isGoogleUser = !!user.social?.googleId;

    // If user logged in with Google, fetch all age groups and all genders
    // Otherwise, apply ageGroup and gender filters as normal
    if (!isGoogleUser) {
      if (ageGroup) filter.ageGroups = { $in: [ageGroup] };
      if (gender) {
        const normalizedGender = gender.toLowerCase();
        const genderVariations = [
          normalizedGender,
          normalizedGender.charAt(0).toUpperCase() + normalizedGender.slice(1),
          normalizedGender.toUpperCase(),
        ];

        if (normalizedGender === "all" || normalizedGender === "any") {
          genderVariations.push("Any", "all", "ANY", "any");
        } else {
          genderVariations.push("Any", "all", "ANY", "any");
        }

        filter.gender = {
          $in: genderVariations.filter((v, i, arr) => arr.indexOf(v) === i),
        };
      }
    }

    // XP Tier filter
    if (tier) {
      const normalizedTier =
        tier.charAt(0).toUpperCase() + tier.slice(1).toLowerCase();
      filter.$or = filter.$or || [];
      filter.$or.push(
        {
          xpTiers: {
            $in: [normalizedTier, tier, tier.toLowerCase(), tier.toUpperCase()],
          },
        },
        { xpTiers: { $exists: false } },
        { xpTiers: { $size: 0 } },
      );
    }

    // Membership tier filter
    const membershipForFilter = membership || membershipTier || "free";
    if (membershipForFilter) {
      const normalizedMembership = String(membershipForFilter).toLowerCase();
      const tierOrder = ["free", "bronze", "gold", "platinum"];
      const membershipIndex = tierOrder.indexOf(normalizedMembership);

      if (membershipIndex !== -1) {
        // Use case-insensitive regex for "all" to handle "All", "ALL", "all", etc.
        const allRegex = { $regex: /^all$/i };
        const membershipFilter = {
          $or: [
            { tierRestrictions: { $exists: false } },
            { "tierRestrictions.minTier": { $exists: false } },
            { "tierRestrictions.maxTier": { $exists: false } },
            { "tierRestrictions.minTier": allRegex },
            { "tierRestrictions.maxTier": allRegex },
            {
              $and: [
                {
                  "tierRestrictions.minTier": {
                    $in: tierOrder.slice(0, membershipIndex + 1),
                  },
                },
                {
                  "tierRestrictions.maxTier": {
                    $in: tierOrder.slice(membershipIndex),
                  },
                },
              ],
            },
          ],
        };

        if (filter.$and) {
          filter.$and.push(membershipFilter);
        } else {
          filter.$and = [membershipFilter];
        }
      }
    }

    // Note: countries field was removed, so we skip country filter from Game model

    // Count games for analysis
    const totalActiveGames = await Game.countDocuments({ isActive: true });

    // Check games matching user profile instead
    const userProfileFilter = { isActive: true };
    if (uiSection) userProfileFilter.uiSection = uiSectionFilterValue(uiSection);
    // Use user's actual gender if query param doesn't match
    if (userProfile.gender && userProfile.gender !== "other") {
      userProfileFilter.gender = userProfile.gender;
    }
    // Try to match ageGroup based on user's age
    if (userProfile.age) {
      let matchedAgeGroup = null;
      if (userProfile.age >= 13 && userProfile.age <= 17)
        matchedAgeGroup = "13-17";
      else if (userProfile.age >= 18 && userProfile.age <= 24)
        matchedAgeGroup = "18-24";
      else if (userProfile.age >= 25 && userProfile.age <= 34)
        matchedAgeGroup = "25-34";
      else if (userProfile.age >= 35 && userProfile.age <= 44)
        matchedAgeGroup = "35-44";
      else if (userProfile.age >= 45 && userProfile.age <= 54)
        matchedAgeGroup = "45-54";
      else if (userProfile.age >= 55 && userProfile.age <= 64)
        matchedAgeGroup = "55-64";
      else if (userProfile.age >= 65) matchedAgeGroup = "65+";

      if (matchedAgeGroup) {
        userProfileFilter.ageGroup = matchedAgeGroup;
      }
    }

    const userProfileGamesCount = await Game.countDocuments(userProfileFilter);

    const pageNum = Math.max(parseInt(page) || 1, 1);
    const pageSize = Math.min(Math.max(parseInt(limit) || 20, 1), 100);

    // Get all matching games first (before pagination)
    // Sort by createdAt (same as survey/non-gaming sync pattern)
    let allGames = await Game.find(filter).sort({ createdAt: -1 }).lean();

    if (isSupersetSection) {
      allGames = dedupeGamesByGameId(allGames, uiSection);
    }

    // Hide already downloaded/installed games from discovery listings
    // This ensures games the user has already downloaded are not shown again
    // CRITICAL FIX: This must happen BEFORE any other filtering to ensure downloaded games are excluded
    if (Array.isArray(user.games) && user.games.length > 0) {
      // Get all downloaded game IDs from user.games
      const downloadedGames = user.games.filter((g) => {
        return (
          g.installedAt || g.status === "installed" || (g.date && !g.completed)
        );
      });

      console.log(
        `[DISCOVER] User has ${downloadedGames.length} downloaded games out of ${user.games.length} total games`,
      );

      // Collect all possible identifiers for downloaded games
      const downloadedGameIds = new Set(); // For gameId (string) comparisons
      const downloadedGameObjectIds = new Set(); // For _id (ObjectId) comparisons

      // Step 1: Collect gameIds directly from user.games
      downloadedGames.forEach((g) => {
        if (g.gameId) {
          const gameIdStr = String(g.gameId).trim();
          // Add both normalized (lowercase) and original versions
          downloadedGameIds.add(gameIdStr.toLowerCase());
          downloadedGameIds.add(gameIdStr);
        }
        if (g._id) {
          const idStr = g._id.toString ? g._id.toString() : String(g._id);
          downloadedGameObjectIds.add(idStr);
        }
      });

      // Step 2: Lookup Game documents to get their _id and ensure we have all identifiers
      // CRITICAL: For Bitlabs/Besitos games, gameId might be stored in gameDetails.id
      if (downloadedGameIds.size > 0) {
        const gameIdArray = Array.from(downloadedGameIds);
        // Try to find games by gameId OR gameDetails.id (for Bitlabs/Besitos games)
        const gameDocs = await Game.find({
          $or: [
            { gameId: { $in: gameIdArray } },
            { "gameDetails.id": { $in: gameIdArray } },
            { "metadata.externalId": { $in: gameIdArray } },
          ],
        })
          .select("_id gameId gameDetails metadata")
          .lean();

        console.log(
          `[DISCOVER] Found ${gameDocs.length} Game documents matching downloaded gameIds`,
        );

        gameDocs.forEach((doc) => {
          // Add Game's _id to exclusion set
          if (doc._id) {
            downloadedGameObjectIds.add(String(doc._id));
          }
          // Ensure Game's gameId is in the exclusion set
          if (doc.gameId) {
            const gameIdStr = String(doc.gameId).trim();
            downloadedGameIds.add(gameIdStr.toLowerCase());
            downloadedGameIds.add(gameIdStr);
          }
          // CRITICAL: Also add gameDetails.id (for Bitlabs/Besitos games)
          if (doc.gameDetails?.id) {
            const externalIdStr = String(doc.gameDetails.id).trim();
            downloadedGameIds.add(externalIdStr.toLowerCase());
            downloadedGameIds.add(externalIdStr);
          }
          // Also check metadata.externalId
          if (doc.metadata?.externalId) {
            const externalIdStr = String(doc.metadata.externalId).trim();
            downloadedGameIds.add(externalIdStr.toLowerCase());
            downloadedGameIds.add(externalIdStr);
          }
        });

        // Also check if any downloaded gameIds are actually ObjectIds pointing to Game._id
        const objectIdPattern = /^[0-9a-fA-F]{24}$/;
        const potentialObjectIds = gameIdArray.filter((id) =>
          objectIdPattern.test(id),
        );
        if (potentialObjectIds.length > 0) {
          const gameDocsByObjectId = await Game.find({
            _id: {
              $in: potentialObjectIds.map(
                (id) => new mongoose.Types.ObjectId(id),
              ),
            },
          })
            .select("_id gameId gameDetails metadata")
            .lean();

          gameDocsByObjectId.forEach((doc) => {
            if (doc._id) {
              downloadedGameObjectIds.add(String(doc._id));
            }
            if (doc.gameId) {
              const gameIdStr = String(doc.gameId).trim();
              downloadedGameIds.add(gameIdStr.toLowerCase());
              downloadedGameIds.add(gameIdStr);
            }
            // Also add gameDetails.id
            if (doc.gameDetails?.id) {
              const externalIdStr = String(doc.gameDetails.id).trim();
              downloadedGameIds.add(externalIdStr.toLowerCase());
              downloadedGameIds.add(externalIdStr);
            }
            if (doc.metadata?.externalId) {
              const externalIdStr = String(doc.metadata.externalId).trim();
              downloadedGameIds.add(externalIdStr.toLowerCase());
              downloadedGameIds.add(externalIdStr);
            }
          });
        }
      }

      // Step 3: Filter out downloaded games
      if (downloadedGameIds.size > 0 || downloadedGameObjectIds.size > 0) {
        const beforeHideCount = allGames.length;
        allGames = allGames.filter((g) => {
          // Client (Adjust) games stay listed after launch: My Games only shows
          // Besitos in-progress games, so this is the player's way back to the
          // task list
          if (String(g.sdkProvider || "").toLowerCase() === "adjust") return true;

          // Check by gameId (both normalized and original)
          let gameIdMatch = false;
          if (g.gameId) {
            const gameIdStr = String(g.gameId).trim();
            gameIdMatch =
              downloadedGameIds.has(gameIdStr.toLowerCase()) ||
              downloadedGameIds.has(gameIdStr);
          }

          // CRITICAL: Also check gameDetails.id (for Bitlabs/Besitos games)
          // When games come from Bitlabs, the id (e.g., 1671214) is stored in gameDetails.id
          if (!gameIdMatch && g.gameDetails?.id) {
            const externalIdStr = String(g.gameDetails.id).trim();
            gameIdMatch =
              downloadedGameIds.has(externalIdStr.toLowerCase()) ||
              downloadedGameIds.has(externalIdStr);
          }

          // Also check metadata.externalId
          if (!gameIdMatch && g.metadata?.externalId) {
            const externalIdStr = String(g.metadata.externalId).trim();
            gameIdMatch =
              downloadedGameIds.has(externalIdStr.toLowerCase()) ||
              downloadedGameIds.has(externalIdStr);
          }

          // Check by _id
          let objectIdMatch = false;
          if (g._id) {
            objectIdMatch = downloadedGameObjectIds.has(String(g._id));
          }

          // Exclude if either matches
          const shouldExclude = gameIdMatch || objectIdMatch;

          if (shouldExclude) {
            console.log(
              `[DISCOVER] Excluding downloaded game: gameId=${g.gameId}, gameDetails.id=${g.gameDetails?.id}, _id=${g._id}`,
            );
          }

          return !shouldExclude;
        });
        const afterHideCount = allGames.length;
        console.log(
          `[DISCOVER] Filtered downloaded games: ${beforeHideCount} -> ${afterHideCount} (excluded ${beforeHideCount - afterHideCount})`,
        );
        console.log(
          `[DISCOVER] Downloaded gameIds set size: ${downloadedGameIds.size}`,
        );
        console.log(
          `[DISCOVER] Downloaded ObjectIds set size: ${downloadedGameObjectIds.size}`,
        );
      } else {
        console.log(
          `[DISCOVER] ⚠️ No downloaded games to filter (user.games might be empty or no installed games)`,
        );
      }
    } else {
    console.log(
      `[DISCOVER] ⚠️ User has no games array or it's empty - SKIPPING FILTERING`,
    );
    console.log(
      `[DISCOVER] This means ALL games will be shown, even if they're downloaded!`,
    );
    console.log(
      `[DISCOVER] If games are showing that should be filtered, check if games are being saved to user.games when installed.`,
    );
    }

    // Get user's XP tier from admin configuration (XPTier model)
    const userXp = user.xp?.current || 0;

    // Fetch XP tier from admin configuration
    let userXpTierDoc = null;
    let userXpTier = "junior"; // fallback

    try {
      userXpTierDoc = await XPTier.findByXpValue(userXp);
      if (userXpTierDoc) {
        // Map tier names to lowercase for matching
        const tierNameMap = {
          Junior: "junior",
          Middle: "mid",
          Senior: "senior",
        };
        userXpTier =
          tierNameMap[userXpTierDoc.tierName] ||
          userXpTierDoc.tierName.toLowerCase();
      } else {
        // Fallback to old method
        userXpTier = getUserXpTier(user);
      }
    } catch (error) {
      console.error("Error fetching XP tier from admin config:", error);
      // Fallback to old method
      userXpTier = getUserXpTier(user);
    }

    // Get user's membership tier
    const userMembershipTier = getUserMembershipTier(user) || "free";

    // Get user's XP tier multiplier for discover display
    const { multiplier: discoverTierMultiplier, tier: discoverTierKey } =
      await applyTierMultiplierToXP(user, 1);

    // Filter games by XP tier and VIP tier requirements (before pagination)

    const filteredGames = allGames.filter((g) => {
      let passesXpTier = true;
      let passesMembershipTier = true;

      // Check XP tier requirement
      if (g.xpTiers && Array.isArray(g.xpTiers) && g.xpTiers.length > 0) {
        // Game has XP tier requirements - check if user's tier matches
        // Normalize tier names for comparison
        const normalizeTierName = (tier) => {
          const tierMap = {
            Junior: "junior",
            Middle: "mid",
            Senior: "senior",
            junior: "junior",
            mid: "mid",
            senior: "senior",
          };
          return tierMap[tier] || tier.toLowerCase();
        };

        const userTierNormalized = normalizeTierName(userXpTier);
        const gameTiersNormalized = g.xpTiers.map((tier) =>
          normalizeTierName(tier),
        );

        passesXpTier = gameTiersNormalized.includes(userTierNormalized);
      } else {
        // Game has no XP tier restrictions - available to all tiers
      }

      // Check VIP/membership tier requirement
      if (g.tierRestrictions) {
        const minTier = (g.tierRestrictions.minTier || "free").toLowerCase();
        const maxTier = (
          g.tierRestrictions.maxTier || "platinum"
        ).toLowerCase();
        // Segment "all" config by admin: game applies to free, bronze, gold, platinum
        if (minTier === "all" || maxTier === "all") {
          passesMembershipTier = true;
        } else {
          const userTierLower = userMembershipTier.toLowerCase();
          const tierOrder = ["free", "bronze", "gold", "platinum"];
          const userTierIndex = tierOrder.indexOf(userTierLower);
          const minTierIndex = tierOrder.indexOf(minTier);
          const maxTierIndex = tierOrder.indexOf(maxTier);

          // User must have tier >= minTier and <= maxTier
          if (userTierIndex < minTierIndex || userTierIndex > maxTierIndex) {
            passesMembershipTier = false;
          }
        }
      } else {
        // Game has no membership tier restrictions - available to all tiers
      }

      return passesXpTier && passesMembershipTier;
    });

    // Update allGames with filtered results
    allGames = filteredGames;

    // ===== REAL-TIME AVAILABILITY CHECKING =====
    let platformCheck = req.query.platform || "android";
    const userAgent = req.headers["user-agent"] || "";
    if (!req.query.platform) {
      if (
        userAgent.toLowerCase().includes("iphone") ||
        userAgent.toLowerCase().includes("ipad")
      ) {
        platformCheck = "ios";
      } else if (userAgent.toLowerCase().includes("android")) {
        platformCheck = "android";
      }
    }

    const userProfileForAPI = {
      platform: platformCheck,
      country: userProfile.country || "US",
      age: userProfile.age,
      gender: userProfile.gender,
    };

    // Check availability for all games in parallel (with concurrency limit)
    const availabilityChecks = [];
    const BATCH_SIZE = 10;

    for (let i = 0; i < allGames.length; i += BATCH_SIZE) {
      const batch = allGames.slice(i, i + BATCH_SIZE);
      const batchChecks = await Promise.all(
        batch.map(async (game) => {
          const availabilityResult = await checkGameAvailability(
            game,
            userProfileForAPI,
            userId,
          );
          const isAvailable =
            availabilityResult &&
            (availabilityResult.available === true ||
              availabilityResult === true);
          const clickUrl =
            availabilityResult && availabilityResult.clickUrl
              ? availabilityResult.clickUrl
              : null;
          return { game, isAvailable, clickUrl };
        }),
      );
      availabilityChecks.push(...batchChecks);
    }

    // Filter to only include available games
    const availableGames = availabilityChecks.filter(
      ({ isAvailable }) => isAvailable,
    );

    allGames = availableGames.map(({ game, clickUrl }) => ({
      ...game,
      clickUrl,
    }));
    // ===== END REAL-TIME AVAILABILITY CHECKING =====

    // Filter out BitLabs games blocked for this user (LOCATION_NOT_ALLOWED / DEVICE_NOT_ALLOWED)
    if (user.blockedOffers && user.blockedOffers.length > 0) {
      const blockedGameIds = new Set(
        user.blockedOffers.map(b => String(b.gameId || b.offerId).trim().toLowerCase())
      );
      const beforeBlockedCount = allGames.length;
      allGames = allGames.filter(g => {
        const gameId = g.gameId || g.gameDetails?.id || g.metadata?.externalId;
        return gameId ? !blockedGameIds.has(String(gameId).trim().toLowerCase()) : true;
      });
      console.log(`[DISCOVER] Filtered blocked BitLabs games: ${beforeBlockedCount} -> ${allGames.length} (excluded ${beforeBlockedCount - allGames.length})`);
    }

    // Apply country filter for BitLabs offers
    // Games from BitLabs may have a countries array; only show if user's country matches
    const userCountry = userProfile.country;
    if (userCountry) {
      const beforeCountryCount = allGames.length;
      allGames = allGames.filter(g => {
        // Only apply country filter for BitLabs games that have a countries array
        const isBitlabsGame = g.sdkProvider && String(g.sdkProvider).toLowerCase() === 'bitlabs';
        const hasCountries = Array.isArray(g.countries) && g.countries.length > 0;
        if (isBitlabsGame && hasCountries) {
          return g.countries.some(c => String(c).trim().toUpperCase() === String(userCountry).trim().toUpperCase());
        }
        return true; // Non-BitLabs games or games without country restrictions pass through
      });
      console.log(`[DISCOVER] Filtered by country (${userCountry}): ${beforeCountryCount} -> ${allGames.length} (excluded ${beforeCountryCount - allGames.length})`);
    }

    // Apply display rule limit AFTER availability check
    const UI_SECTIONS_SKIP_DISPLAY_RULE_LIMIT = [
      "gametips",
      "highest earning",
      "leadership",
      "most played",
      "most played screen",
      "cash coach recommendation",
    ];
    const normalizedUiSection = (uiSection || "")
      .trim()
      .toLowerCase()
      .replace(/\s+/g, " ");
    const skipLimitForSection =
      normalizedUiSection &&
      UI_SECTIONS_SKIP_DISPLAY_RULE_LIMIT.includes(normalizedUiSection);

    if (
      maxGamesFromRule &&
      !skipLimitForSection &&
      allGames.length > maxGamesFromRule
    ) {
      allGames = allGames.slice(0, maxGamesFromRule);
    }

    // Apply pagination
    const total = allGames.length;
    const paginatedGames = allGames.slice(
      (pageNum - 1) * pageSize,
      pageNum * pageSize,
    );

    // Add sequential position number (1, 2, 3, 4...) like survey/non-gaming sync display
    // Position is based on current page results (not total count)
    const gamesWithPosition = paginatedGames.map((game, index) => ({
      ...game,
      position: index + 1, // Sequential: 1, 2, 3, 4, 5, 6, 7...
    }));

    if (isGoogleUser) {
      // Pagination behaviour for Google users (debug logging removed)
    }

    // Get user's first N games for bonus task eligibility
    const userGames = user.games || [];
    const sortedUserGames = [...userGames].sort((a, b) => {
      const dateA = new Date(a.installedAt || a.date || a.firstPlayed || 0);
      const dateB = new Date(b.installedAt || b.date || b.firstPlayed || 0);
      return dateA - dateB;
    });

    const bonusRule = await WelcomeBonusTimer.findOne({
      isActive: true,
    }).lean();
    const maxGamesWithBonus = bonusRule?.maxGamesWithBonusTasks || 3;
    const eligibleGameIdsForBonus = sortedUserGames
      .slice(0, maxGamesWithBonus)
      .map((g) => String(g.gameId));

    // Get user-based task progression rule
    const progressionRule =
      await TaskProgressionRule.findBestMatchForUser(userProfile);

    const userTaskProgression = user.taskProgression || {};

    // Enrich games with additional information
    const games = await Promise.all(
      gamesWithPosition.map(async (g) => {
        const gameIdString = String(g._id);

        // Check if game is eligible for bonus tasks
        const isEligibleForBonus = eligibleGameIdsForBonus.some((id) => {
          if (id === gameIdString) return true;
          if (
            mongoose.Types.ObjectId.isValid(id) &&
            mongoose.Types.ObjectId.isValid(gameIdString)
          ) {
            return id === gameIdString;
          }
          return false;
        });

        // Get user's progression data for this game (taskProgression is a Map in schema, becomes object with lean)
        const gameProgression = userTaskProgression[gameIdString] || {};
        const completedTasks = gameProgression.completedTasks || 0;
        const thresholdReached = gameProgression.thresholdReached || false;
        const rewardTransferred = gameProgression.rewardTransferred || false;

        // Calculate progression status
        let progressionStatus = null;
        if (progressionRule) {
          // Check if first batch is completed (threshold reached)
          const firstBatchCompleted =
            completedTasks >= progressionRule.firstBatchSize;
          const canUnlockNextBatches = firstBatchCompleted && (!progressionRule.nextBatchSize || rewardTransferred);

          progressionStatus = {
            hasProgressionRule: true,
            firstBatchSize: progressionRule.firstBatchSize,
            nextBatchSize: progressionRule.nextBatchSize,
            maxBatches: progressionRule.maxBatches,
            completedTasks: completedTasks,
            thresholdReached: thresholdReached, // First batch completed
            rewardTransferred: rewardTransferred,
            canUnlockNextTasks: canUnlockNextBatches,
          };
        }

        // Same format for Besitos and Bitlabs: use raw SDK data to fill icon, images, details
        const raw = g.besitosRawData || {};
        const isBitlabsGame =
          g.sdkProvider && String(g.sdkProvider).toLowerCase() === "bitlabs";

        // Helper: inject userId into a URL's named parameter placeholder (e.g. partner_user_id=)
        const injectUserIdParam = (url, paramName) => {
          if (!url || !userId) return url;
          try {
            const urlObj = new URL(url);
            if (urlObj.searchParams.has(paramName)) {
              urlObj.searchParams.set(paramName, userId);
              return urlObj.toString();
            }
          } catch {
            const re = new RegExp(`${paramName}=[^&]*`);
            if (re.test(url)) {
              return url.replace(re, `${paramName}=${encodeURIComponent(userId)}`);
            }
          }
          return url;
        };

        const iconFromRaw =
          raw.creatives?.icon || raw.icon || raw.icon_url || "";
        const bannerFromRaw =
          raw.creatives?.images?.["600x300"] ||
          raw.creatives?.icon ||
          raw.icon ||
          "";

        // For Besitos games, inject userId into partner_user_id in the raw URL
        const besitosUrl = !isBitlabsGame && raw.url
          ? injectUserIdParam(raw.url, "partner_user_id")
          : raw.url;

        const detailsFromRaw = {
          id: raw.id || g.gameDetails?.id || g.gameId,
          name: raw.anchor || raw.name || g.gameDetails?.name || g.title,
          description:
            raw.description || g.gameDetails?.description || g.description,
          image: raw.creatives?.icon || raw.icon || g.gameDetails?.image || "",
          square_image:
            raw.creatives?.icon ||
            raw.icon ||
            g.gameDetails?.square_image ||
            "",
          large_image:
            raw.creatives?.images?.["600x300"] ||
            raw.creatives?.icon ||
            g.gameDetails?.large_image ||
            "",
          category:
            raw.categories && raw.categories[0]
              ? typeof raw.categories[0] === "string"
                ? raw.categories[0]
                : raw.categories[0]?.name
              : g.gameDetails?.category || g.category || "",
          downloadUrl:
            besitosUrl || raw.click_url || g.clickUrl || g.gameDetails?.downloadUrl || "",
        };

        // All third-party data stored in g.besitosRawData (Mixed type) for both providers
        // Calculate coin rewards per task/event/goal
        let enrichedBesitosRawData = g.besitosRawData ? { ...g.besitosRawData } : null;
        if (enrichedBesitosRawData) {
          if (isBitlabsGame && Array.isArray(enrichedBesitosRawData.events)) {
            const totalPoints = parseFloat(enrichedBesitosRawData.total_points) || 0;
            const amount = totalPoints > 0 ? totalPoints / 1000 : 0;
            const totalCoins = totalPoints > 0 && amount > 0 ? Math.round(amount * coinsPerDollar) : 0;
            console.log(`[DISCOVER BITLABS] gameId=${g.gameId} amount=${amount} totalPoints=${totalPoints} coinsPerDollar=${coinsPerDollar} totalCoins=${totalCoins}`);
            enrichedBesitosRawData.events = enrichedBesitosRawData.events.map((event) => {
              const eventPoints = parseInt(event.promised_points || event.points) || 0;
              const coinReward = totalPoints > 0 && eventPoints > 0
                ? Math.round((eventPoints / totalPoints) * totalCoins)
                : 0;
              const ttcMinutes = parseInt(event.ttc_minutes) || 0;
              const daysLeft = ttcMinutes > 0 ? Math.ceil(ttcMinutes / 1440) : null;
              console.log(`[DISCOVER BITLABS EVENT] name="${event.name}" points=${eventPoints} coinReward=${coinReward} daysLeft=${daysLeft}`);
              return { ...event, coinReward, days_left: daysLeft };
            });
            enrichedBesitosRawData.totalCoins = totalCoins;
          } else if (!isBitlabsGame && Array.isArray(enrichedBesitosRawData.goals)) {
            const totalAmount = parseFloat(enrichedBesitosRawData.amount) || 0;
            const totalCoins = Math.round(totalAmount * coinsPerDollar);
            console.log(`[DISCOVER BESITOS] gameId=${g.gameId} totalAmount=${totalAmount} coinsPerDollar=${coinsPerDollar} totalCoins=${totalCoins}`);
            enrichedBesitosRawData.goals = enrichedBesitosRawData.goals.map((goal) => {
              const goalAmount = parseFloat(goal.amount) || 0;
              const coinReward = Math.round(goalAmount * coinsPerDollar);
              console.log(`[DISCOVER BESITOS GOAL] name="${goal.text || goal.name}" amount=${goalAmount} coinReward=${coinReward}`);
              return { ...goal, coinReward };
            });
            enrichedBesitosRawData.totalCoins = totalCoins;
          }
        }

        // Build besitosRawData with userId injected into Besitos URL
        const besitosRawDataOut = isBitlabsGame
          ? null
          : enrichedBesitosRawData
            ? { ...enrichedBesitosRawData, url: besitosUrl }
            : null;

        // Build normalized goals array (SDK-agnostic per-task coin/XP rewards)
        const normalizedGoals = (() => {
          const rawBaseXP = g.xpRewardConfig?.baseXP ?? 0;
          const baseXP = Math.round(rawBaseXP * discoverTierMultiplier);
          const multiplier = g.xpRewardConfig?.multiplier ?? 1;
          if (isBitlabsGame && Array.isArray(enrichedBesitosRawData?.events)) {
            return enrichedBesitosRawData.events.map((event, index) => ({
              goalId: event.uuid || event.hash || `event-${index}`,
              title: event.name || event.title || `Task ${index + 1}`,
              coinReward: event.coinReward || 0,
              xpReward: Math.round(baseXP * Math.pow(multiplier, index)),
              position: index + 1,
              days_left: event.days_left ?? null,
            }));
          }
          if (!isBitlabsGame && Array.isArray(enrichedBesitosRawData?.goals)) {
            return enrichedBesitosRawData.goals.map((goal, index) => ({
              goalId: goal.goal_id || goal.id || `goal-${index}`,
              title: goal.text || goal.name || goal.title || `Task ${index + 1}`,
              coinReward: goal.coinReward || 0,
              xpReward: Math.round(baseXP * Math.pow(multiplier, index)),
              position: index + 1,
              days_left: goal.days_left ?? null,
            }));
          }
          return [];
        })();

        return {
          gameId: g.gameId,
          title: g.title,
          description: g.description,
          category: g.category,
          uiSection: g.uiSection,
          gender: g.gender,
          ageGroup: g.ageGroup,
          goals: normalizedGoals,
          rewards: {
            coins: enrichedBesitosRawData?.totalCoins ?? g.rewards?.coins ?? 0,
            xp: g.rewards?.xp ?? 0,
            gold: enrichedBesitosRawData?.totalCoins ?? g.rewards?.coins ?? g.rewards?.gold ?? 0,
          },
          clickUrl: g.clickUrl || null,
          icon:
            g.metadata?.thumbnail?.url ||
            g.gameDetails?.square_image ||
            g.gameDetails?.image ||
            iconFromRaw ||
            "",
          images: {
            icon:
              g.metadata?.images?.icon ||
              g.gameDetails?.square_image ||
              iconFromRaw ||
              "",
            banner:
              g.metadata?.images?.banner ||
              g.gameDetails?.large_image ||
              bannerFromRaw ||
              "",
          },
          details: { ...(g.gameDetails || {}), ...detailsFromRaw },
          besitosRawData: besitosRawDataOut,
          bitlabsRawData: isBitlabsGame ? enrichedBesitosRawData : null,
          sdkProvider: g.sdkProvider || null,
          xpRewardConfig: (() => {
            const rawBaseXP = g.xpRewardConfig?.baseXP ?? 0;
            // Apply XP tier multiplier into baseXP
            const baseXP = Math.round(rawBaseXP * discoverTierMultiplier);
            const multiplier = g.xpRewardConfig?.multiplier ?? 1;
            return { baseXP, multiplier };
          })(),
          _id: g._id,
          userXpTier: userXpTier,
          // Bonus task eligibility - check if this game is in user's downloaded games
          bonusTasks: (() => {
            const userGameMatch = sortedUserGames.findIndex((ug) => {
              const ugGameId = String(ug.gameId);
              // Match by _id (MongoDB ID) or gameId (external game ID)
              return (
                ugGameId === gameIdString ||
                ugGameId === String(g._id) ||
                ugGameId === String(g.gameId) ||
                (mongoose.Types.ObjectId.isValid(ugGameId) &&
                  mongoose.Types.ObjectId.isValid(gameIdString) &&
                  ugGameId === gameIdString)
              );
            });

            return {
              eligible: isEligibleForBonus,
              maxGamesWithBonus: maxGamesWithBonus,
              userDownloadOrder: userGameMatch >= 0 ? userGameMatch + 1 : null,
            };
          })(),
          // Task progression rule info
          taskProgression: progressionStatus,
        };
      }),
    );

    games.forEach(g => {
      console.log(`[DISCOVER RESPONSE] gameId=${g.gameId} rewards.coins=${g.rewards?.coins} goalsCount=${g.goals?.length} goalsTotalCoins=${g.goals?.reduce((s, gl) => s + (gl.coinReward || 0), 0)}`);
    });

    // Exclude blank/missing section names: a game saved with an empty
    // uiSection put "" into this list, which drove the iOS game-list screen
    // into an infinite fetch loop (BUG_017 freeze).
    const uiSections = (await Game.distinct("uiSection")).filter(
      (s) => typeof s === "string" && s.trim() !== ""
    );

    // Set cache-control headers to prevent 304 Not Modified responses
    res.set({
      "Cache-Control": "no-cache, no-store, must-revalidate",
      Pragma: "no-cache",
      Expires: "0",
    });

    res.json({
      success: true,
      data: games,
      pagination: {
        page: pageNum,
        limit: pageSize,
        total,
        pages: Math.ceil(total / pageSize),
      },
      uiSections,
      // User's XP tier (also included in each game object)
      userXpTier: userXpTier,
      // Display rule info
      displayRule: matchingRule
        ? {
            ruleId: matchingRule._id,
            ruleName: matchingRule.ruleName,
            maxGames: maxGamesFromRule,
            appliedMilestones: matchingRule.userMilestones,
          }
        : null,
    });
  } catch (error) {
    console.error("=== ERROR FETCHING DISCOVER GAMES ===");
    console.error("Error:", error);
    console.error("Error Stack:", error.stack);
    console.error("Error Message:", error.message);
    console.error("Query Params:", req.query);
    console.error("User ID:", req.user?.userId);
    console.error("=== END ERROR ===");
    res.status(500).json({
      success: false,
      message: "Failed to fetch games",
      error: error.message,
    });
  }
});

// Get single game by ID (supports both MongoDB _id and gameId string)
router.get("/get-game-by-id/:id", protect, async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.userId;

    // Try to find by MongoDB _id first
    let game = null;
    if (mongoose.Types.ObjectId.isValid(id)) {
      game = await Game.findById(id)
        .select(
          "gameId title description category uiSection gender ageGroup metadata gameDetails sdkProvider rewards",
        )
        .lean();
    }

    // If not found by _id, try to find by gameId
    if (!game) {
      game = await Game.findOne({ gameId: id })
        .select(
          "gameId title description category uiSection gender ageGroup metadata gameDetails sdkProvider rewards",
        )
        .lean();
    }

    if (!game) {
      return res.status(404).json({
        success: false,
        message: "Game not found",
      });
    }

    // Get user's game data if this game is in their downloaded games
    const user = await User.findById(userId).select("games").lean();
    const userGame = user?.games?.find(
      (g) => String(g.gameId) === String(game.gameId),
    );

    // If game is from Besitos, get external details
    if (game.sdkProvider === "besitos") {
      const externalId = game.gameDetails?.id;
      if (!externalId) {
        return res.status(400).json({
          success: false,
          message: "Missing external game id for besitos mapping",
        });
      }

      // Try to get from Besitos
      try {
        req.query.offer_id = externalId;
        const captureResponse = () => {
          let payload = null;
          let statusCode = 200;
          return {
            res: {
              status(code) {
                statusCode = code;
                return this;
              },
              json(obj) {
                payload = obj;
                return this;
              },
            },
            get() {
              return { payload, statusCode };
            },
          };
        };
        const cap = captureResponse();
        req.partnerTimeoutMs =
          require("../services/besitos.service").SCREEN_REQUEST.timeout;
        await besitosController.getOffers(req, cap.res);
        const result = cap.get();

        if (
          result.statusCode === 200 &&
          result.payload?.success &&
          result.payload?.data?.length > 0
        ) {
          const besitosGame = result.payload.data[0];
          return res.json({
            success: true,
            data: {
              ...game,
              gameDetails: {
                ...game.gameDetails,
                ...besitosGame,
              },
              userGame: userGame || null,
              isDownloaded: !!userGame,
            },
          });
        }
      } catch (besitosError) {
        console.error("Error fetching from Besitos:", besitosError);
        // Fall through to return game data without Besitos details
      }
    }

    res.json({
      success: true,
      data: {
        ...game,
        userGame: userGame || null,
        isDownloaded: !!userGame,
      },
    });
  } catch (error) {
    console.error("Error while fetching game:", error);
    res.status(500).json({
      success: false,
      message: "An error occurred while fetching the game.",
      error: error.message,
    });
  }
});

// Get single downloaded game by gameId (from user's downloaded games)
router.get("/downloaded/:gameId", protect, async (req, res) => {
  try {
    const { gameId } = req.params;
    const userId = req.user.userId;

    const user = await User.findById(userId).select("games");
    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    // Find game in user's downloaded games
    const userGame = user.games?.find(
      (g) => String(g.gameId) === String(game._id),
    );
    if (!userGame) {
      return res.status(404).json({
        success: false,
        message: "Game not found in your downloaded games",
      });
    }

    // Get full game metadata
    const game = await Game.findOne({ gameId })
      .select(
        "title description category uiSection gender ageGroup metadata gameDetails sdkProvider rewards",
      )
      .lean();

    // Enrich with game metadata
    const enrichedGame = {
      gameId: userGame.gameId,
      offerId: userGame.offerId || null,
      installedAt: userGame.installedAt || userGame.date || null,
      status: userGame.status || "installed",
      completed: userGame.completed || false,
      progress: userGame.progress || 0,
      score: userGame.score || 0,
      playCount: userGame.playCount || 0,
      lastPlayed: userGame.lastPlayed || null,
      level: userGame.level || 1,
      firstPlayed: userGame.firstPlayed || null,
      completedAt: userGame.completedAt || null,
      // Game metadata
      title: game?.title || null,
      description: game?.description || null,
      category: game?.category || null,
      uiSection: game?.uiSection || null,
      gender: game?.gender || null,
      ageGroup: game?.ageGroup || null,
      rewards: game?.rewards || { coins: 0, xp: 0 },
      icon:
        game?.metadata?.thumbnail?.url ||
        game?.gameDetails?.square_image ||
        game?.gameDetails?.image ||
        "",
      gameDetails: game?.gameDetails || null,
      sdkProvider: game?.sdkProvider || null,
    };

    res.json({
      success: true,
      data: enrichedGame,
    });
  } catch (error) {
    console.error("Error getting downloaded game:", error);
    res.status(500).json({
      success: false,
      message: "Failed to get downloaded game",
      error: error.message,
    });
  }
});

// ==================== GAME TASKS ENDPOINTS ====================

// Get normal tasks for a game (excluding bonus tasks)
router.get("/:gameId/tasks", protect, async (req, res) => {
  try {
    const { gameId } = req.params;
    const userId = req.user.userId;

    // Verify game exists
    const game = await Game.findById(gameId);
    if (!game) {
      return res.status(404).json({
        success: false,
        message: "Game not found",
      });
    }

    // Get user data to check if game is in first 3 (for bonus tasks exclusion)
    const user = await User.findById(userId)
      .select("games tasks taskProgression xp vip")
      .lean();

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    const userGames = user?.games || [];
    const installedEntry = userGames.find(
      (g) => String(g.gameId) === String(game._id),
    );
    const sortedGames = [...userGames].sort((a, b) => {
      const dateA = new Date(a.installedAt || a.date || a.firstPlayed || 0);
      const dateB = new Date(b.installedAt || b.date || b.firstPlayed || 0);
      return dateA - dateB; // Oldest first
    });

    // Get maxGamesWithBonusTasks from configuration (need to fetch rule first)
    const bonusRule = await WelcomeBonusTimer.findOne({
      isActive: true,
    }).lean();
    const maxGames = bonusRule?.maxGamesWithBonusTasks || 3;
    const eligibleGameIds = sortedGames
      .slice(0, maxGames)
      .map((g) => String(g.gameId));
    const currentGameIdString = String(gameId);
    const isInFirstThree = eligibleGameIds.some((id) => {
      if (id === currentGameIdString) return true;
      if (
        mongoose.Types.ObjectId.isValid(id) &&
        mongoose.Types.ObjectId.isValid(currentGameIdString)
      ) {
        return id === currentGameIdString;
      }
      return false;
    });

    // Get global bonus tasks configuration (only if game is in first 3)
    const rule = isInFirstThree
      ? await WelcomeBonusTimer.findOne({
          isActive: true,
          "gameBonusTasks.bonusTasks.0": { $exists: true },
          "gameBonusTasks.isEnabled": true,
        })
      : null;

    // Provider-synced tasks exist so challenges can count goal completions;
    // they are bookkeeping, not curated content. A game can carry 20+ of them
    // against a handful of real tasks, so they are never shown to players.
    let query = {
      gameId: gameId,
      isActive: true,
      isProviderSynced: { $ne: true },
    };

    // Exclude bonus tasks from normal task list (only if game is in first 3)
    if (rule && isInFirstThree) {
      // Get the first enabled gameBonusTasks config as global template
      const gameBonusConfig = rule.gameBonusTasks.find(
        (config) =>
          config.isEnabled && config.bonusTasks && config.bonusTasks.length > 0,
      );

      if (gameBonusConfig && gameBonusConfig.bonusTasks.length > 0) {
        const bonusTaskIds = gameBonusConfig.bonusTasks.map((bt) => bt.taskId);
        query._id = { $nin: bonusTaskIds };
      }
    }
    const completedTaskIds =
      user?.tasks?.filter((t) => t.completed).map((t) => t.taskId) || [];

    // Build user profile for progression rule matching
    const gamesDownloaded =
      user.games?.filter((g) => {
        return (
          g.installedAt || g.status === "installed" || (g.date && !g.completed)
        );
      }).length || 0;

    let membershipTier = "free";
    if (user.vip?.tier) {
      membershipTier = user.vip.tier;
    } else if (user.vip?.level && user.vip.level !== "free") {
      membershipTier = user.vip.level;
    }

    const userProfile = {
      xp: user.xp?.current || 0,
      gamesPlayed: gamesDownloaded,
      membershipTier: membershipTier,
    };

    // Get user-based progression rule (applies to user, not specific game)
    const progressionRule =
      await TaskProgressionRule.findBestMatchForUser(userProfile);

    // Get user's progression data for this game
    const gameIdString = gameId.toString();
    let progression = user?.taskProgression?.get?.(gameIdString);

    // If progression doesn't exist but rule exists, initialize from existing completed tasks
    if (!progression && progressionRule) {
      // Count all existing completed tasks for this game
      const allGameTasks = await GameTask.find({
        gameId: gameId,
        isActive: true,
      })
        .select("_id")
        .lean();
      const allGameTaskIds = allGameTasks.map((t) => t._id.toString());
      const completedGameTasks =
        user?.tasks?.filter(
          (t) => t.completed && allGameTaskIds.includes(t.taskId),
        ) || [];

      progression = {
        completedTasks: completedGameTasks.length,
        thresholdReached: false,
        rewardTransferred: false,
        coinBoxBalance: 0,
      };
    }

    // Fallback to default if still no progression
    if (!progression) {
      progression = {
        completedTasks: 0,
        thresholdReached: false,
        rewardTransferred: false,
        coinBoxBalance: 0,
      };
    }

    const completedTasksCount = progression.completedTasks || 0;
    const thresholdReached = progression.thresholdReached || false;
    const rewardTransferred = progression.rewardTransferred || false;

    // Fetch normal tasks
    const tasks = await GameTask.find(query)
      .sort({ order: 1, createdAt: 1 })
      .lean();

    // Get game's XP reward config for stepwise calculation
    const gameDoc = await Game.findById(gameId).select("xpRewardConfig").lean();
    const baseXP = gameDoc?.xpRewardConfig?.baseXP || 0;
    const multiplier = gameDoc?.xpRewardConfig?.multiplier || 1.0;
    const hasStepwiseConfig = baseXP > 0;

    // Format tasks with completion status and unlock status
    const formattedTasks = tasks.map((task, index) => {
      const taskNumber = index + 1; // 1-based task number
      // Calculate stepwise XP if configured
      let calculatedRewardValue = task.rewardValue || 0;
      if (task.rewardType === "xp" && hasStepwiseConfig) {
        calculatedRewardValue = calculateStepwiseXP(
          taskNumber,
          baseXP,
          multiplier,
        );
      }
      const taskIdString = task._id.toString();
      const isCompleted = completedTaskIds.includes(taskIdString);

      // Determine unlock status
      let isUnlocked = true;
      let unlockReason = "";

      // If task is already completed, it's always unlocked
      if (isCompleted) {
        isUnlocked = true;
        unlockReason = "Completed";
      } else if (progressionRule) {
        // Use the new batch-based canUnlockTask method
        const taskOrder = index + 1; // 1-based task order
        const unlockCheck = progressionRule.canUnlockTask(
          completedTasksCount,
          taskOrder,
          rewardTransferred,
        );
        isUnlocked = unlockCheck.canUnlock;
        unlockReason = unlockCheck.reason || "Unlocked";
      } else {
        // No progression rule - simple sequential unlock
        if (index === 0) {
          isUnlocked = true;
          unlockReason = "First task";
        } else {
          // Check if previous task is completed
          const previousTask = tasks[index - 1];
          const previousTaskCompleted = completedTaskIds.includes(
            previousTask._id.toString(),
          );
          if (!previousTaskCompleted) {
            isUnlocked = false;
            unlockReason = "Complete previous task first";
          } else {
            isUnlocked = true;
            unlockReason = "Unlocked";
          }
        }
      }

      return {
        _id: task._id,
        name: task.name,
        description: task.description,
        completionRule: task.completionRule,
        rewardType: task.rewardType,
        rewardValue: calculatedRewardValue, // Use calculated value
        baseRewardValue: task.rewardValue, // Original value from task
        order: task.order,
        taskNumber: taskNumber,
        isCompleted: isCompleted,
        isBonusTask: false,
        isUnlocked: isUnlocked,
        unlockReason: unlockReason,
        stepwiseApplied: task.rewardType === "xp" && hasStepwiseConfig,
      };
    });

    res.json({
      success: true,
      data: {
        tasks: formattedTasks,
        totalTasks: formattedTasks.length,
        installed: !!installedEntry,
        installedAt: installedEntry?.installedAt || null,
      },
    });
  } catch (error) {
    console.error("Error getting game tasks:", error);
    res.status(500).json({
      success: false,
      message: "Failed to get game tasks",
      error: error.message,
    });
  }
});

// Get bonus tasks for a game with unlock status
router.get("/:gameId/bonus-tasks", protect, async (req, res) => {
  try {
    const { gameId } = req.params;
    const userId = req.user.userId;

    // Verify game exists
    const game = await Game.findById(gameId);
    if (!game) {
      return res.status(404).json({
        success: false,
        message: "Game not found",
      });
    }

    // Get user data
    const user = await User.findById(userId).select("games tasks").lean();
    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    // Get user's game data
    const userGame = user.games?.find((g) => {
      // Try to match by MongoDB _id if gameId is ObjectId
      if (mongoose.Types.ObjectId.isValid(gameId)) {
        return g.gameId === gameId || String(g.gameId) === String(gameId);
      }
      return String(g.gameId) === String(gameId);
    });

    if (!userGame) {
      return res.status(404).json({
        success: false,
        message: "Game not found in user's games",
      });
    }

    // NEW: Check if this game is in user's first 3 downloaded games
    const userGames = user.games || [];
    // Sort by installedAt/date (oldest first) to get download order
    const sortedGames = [...userGames].sort((a, b) => {
      const dateA = new Date(a.installedAt || a.date || a.firstPlayed || 0);
      const dateB = new Date(b.installedAt || b.date || b.firstPlayed || 0);
      return dateA - dateB; // Oldest first
    });

    // Get global bonus tasks configuration first to get maxGamesWithBonusTasks
    const rule = await WelcomeBonusTimer.findOne({
      isActive: true,
      "gameBonusTasks.bonusTasks.0": { $exists: true }, // Has at least one bonus task
      "gameBonusTasks.isEnabled": true,
    })
      .populate(
        "gameBonusTasks.bonusTasks.taskId",
        "name description completionRule rewardType rewardValue",
      )
      .lean();

    // Get maxGamesWithBonusTasks from configuration
    const maxGames = rule?.maxGamesWithBonusTasks || 3;
    const eligibleGames = sortedGames.slice(0, maxGames);
    const eligibleGameIds = eligibleGames.map((g) => String(g.gameId));

    // Check if current game is in eligible games
    const currentGameIdString = String(gameId);
    const isInFirstThree = eligibleGameIds.some((id) => {
      // Handle both string and ObjectId comparisons
      if (id === currentGameIdString) return true;
      if (
        mongoose.Types.ObjectId.isValid(id) &&
        mongoose.Types.ObjectId.isValid(currentGameIdString)
      ) {
        return id === currentGameIdString;
      }
      return false;
    });

    if (!isInFirstThree) {
      // Game is not in eligible games - no bonus tasks
      return res.json({
        success: true,
        data: {
          hasBonusTasks: false,
          bonusTasks: [],
          message: `Bonus tasks are only available for your first ${maxGames} downloaded games`,
          isEligible: false,
          maxGamesWithBonusTasks: maxGames,
          userDownloadOrder: sortedGames.map((g, idx) => ({
            gameId: String(g.gameId),
            position: idx + 1,
            installedAt: g.installedAt || g.date || g.firstPlayed,
          })),
        },
      });
    }

    if (!rule || !rule.gameBonusTasks || rule.gameBonusTasks.length === 0) {
      return res.json({
        success: true,
        data: {
          hasBonusTasks: false,
          bonusTasks: [],
          message: "No bonus tasks configured",
        },
      });
    }

    // Get maxBonusTasksPerGame from configuration
    const maxTasksPerGame = rule?.maxBonusTasksPerGame || 3;

    // Get the first enabled gameBonusTasks config as global template
    const gameBonusConfig = rule.gameBonusTasks.find(
      (config) =>
        config.isEnabled && config.bonusTasks && config.bonusTasks.length > 0,
    );

    if (
      !gameBonusConfig ||
      !gameBonusConfig.bonusTasks ||
      gameBonusConfig.bonusTasks.length === 0
    ) {
      return res.json({
        success: true,
        data: {
          hasBonusTasks: false,
          bonusTasks: [],
          message: "No bonus tasks configured",
        },
      });
    }

    // Get user's completed tasks and unlock timestamps
    const userTasks = user.tasks || [];
    const completedTaskIds = userTasks
      .filter((t) => t.completed)
      .map((t) => t.taskId.toString());

    // Get bonus task unlock timestamps from user's tasks
    const bonusTaskUnlocks = {};
    userTasks.forEach((t) => {
      if (t.isBonusTask && t.unlockedAt) {
        bonusTaskUnlocks[t.taskId] = t.unlockedAt;
      }
    });

    // Calculate user's internal events (this should be tracked separately - using playCount as placeholder)
    // TODO: Replace with actual internal events tracking
    const userInternalEvents = userGame.playCount || 0;
    const minimumEventThreshold = gameBonusConfig.minimumEventThreshold;
    const completionDeadlineHours =
      gameBonusConfig.completionDeadlineHours || 24;

    // Get game download/install time
    const gameDownloadTime =
      userGame.installedAt ||
      userGame.firstPlayed ||
      userGame.date ||
      new Date();

    // Get Task 1 unlock time (this will be the start time for the shared deadline)
    const firstTask = gameBonusConfig.bonusTasks
      .filter((bt) => bt.isEnabled)
      .sort((a, b) => a.order - b.order)[0];
    const firstTaskId = firstTask
      ? (firstTask.taskId._id || firstTask.taskId).toString()
      : null;
    const firstTaskUnlockTime = firstTaskId
      ? bonusTaskUnlocks[firstTaskId] || null
      : null;

    // Calculate shared deadline: All tasks share the same deadline starting from Task 1 unlock time
    // If Task 1 hasn't unlocked yet, we'll set it when Task 1 unlocks
    let sharedDeadlineStartTime = firstTaskUnlockTime;
    if (!sharedDeadlineStartTime && firstTaskId) {
      // Task 1 will unlock now, so set the start time
      sharedDeadlineStartTime = new Date();
    }

    // Format bonus tasks with unlock status
    const formattedBonusTasks = gameBonusConfig.bonusTasks
      .filter((bt) => bt.isEnabled)
      .sort((a, b) => a.order - b.order)
      .map((bt, index) => {
        const taskId = bt.taskId._id || bt.taskId;
        const taskIdString = taskId.toString();
        const userTask = userTasks.find((t) => t.taskId === taskIdString);
        const isCompleted = userTask?.completed || false;
        const completedAt = userTask?.completedAt || null;

        // Calculate unlock status based on ACTUAL completion
        let isUnlocked = false;
        let unlockReason = "";
        let unlockTime = bonusTaskUnlocks[taskIdString] || null;

        if (index === 0) {
          // Task 1: Unlocks immediately (check if already unlocked or unlock now)
          if (!unlockTime) {
            // First time viewing - unlock it
            isUnlocked = true;
            unlockTime = new Date();
            unlockReason = "Unlocks immediately";
            // Update shared deadline start time
            if (!sharedDeadlineStartTime) {
              sharedDeadlineStartTime = unlockTime;
            }
          } else {
            isUnlocked = true;
            unlockReason = "Unlocked";
          }
        } else {
          // Task 2 and 3: Require previous task completion AND event threshold
          const previousTask = gameBonusConfig.bonusTasks.find(
            (t) => t.order === bt.order - 1,
          );
          const previousTaskId =
            previousTask?.taskId._id || previousTask?.taskId;
          const previousTaskIdString = previousTaskId.toString();
          const previousUserTask = userTasks.find(
            (t) => t.taskId === previousTaskIdString,
          );
          const previousTaskCompleted = previousUserTask?.completed || false;
          const eventThresholdMet = userInternalEvents >= minimumEventThreshold;

          if (unlockTime) {
            // Already unlocked
            isUnlocked = true;
            unlockReason = "Unlocked";
          } else if (previousTaskCompleted && eventThresholdMet) {
            // Should unlock now
            isUnlocked = true;
            unlockTime = new Date();
            unlockReason = "Previous task completed and event threshold met";
          } else if (!previousTaskCompleted) {
            unlockReason = `Complete Bonus Task ${bt.order - 1} first`;
          } else if (!eventThresholdMet) {
            unlockReason = `Reach ${minimumEventThreshold} internal events (current: ${userInternalEvents})`;
          }
        }

        // Calculate shared completion deadline: All tasks share the same deadline
        // Deadline starts from when Task 1 unlocks (sharedDeadlineStartTime)
        const completionDeadline = sharedDeadlineStartTime
          ? new Date(
              sharedDeadlineStartTime.getTime() +
                completionDeadlineHours * 60 * 60 * 1000,
            )
          : null;
        const now = new Date();
        const isExpired = completionDeadline ? now > completionDeadline : false;
        const timeRemaining = completionDeadline
          ? Math.max(0, completionDeadline.getTime() - now.getTime())
          : null;

        return {
          taskId: taskIdString,
          order: bt.order,
          name: bt.taskId.name || null,
          description: bt.taskId.description || null,
          completionRule: bt.taskId.completionRule || null,
          rewardType: bt.taskId.rewardType || null,
          rewardValue: bt.taskId.rewardValue || null,
          unlockCondition:
            bt.unlockCondition ||
            "Unlock this Bonus Task after Minimum Event Threshold is met.",
          isUnlocked: isUnlocked,
          isCompleted: isCompleted,
          completedAt: completedAt,
          isExpired: isExpired,
          unlockReason: unlockReason,
          unlockTime: unlockTime,
          completionDeadlineHours: completionDeadlineHours,
          completionDeadline: completionDeadline,
          timeRemaining: timeRemaining,
          minimumEventThreshold: minimumEventThreshold,
          userInternalEvents: userInternalEvents,
        };
      });

    // Save unlock timestamps for newly unlocked tasks
    const userDoc = await User.findById(userId);
    let needsSave = false;

    formattedBonusTasks.forEach((bt) => {
      if (bt.isUnlocked && bt.unlockTime && !bonusTaskUnlocks[bt.taskId]) {
        // Newly unlocked - save the unlock timestamp
        const existingTask = userDoc.tasks.find((t) => t.taskId === bt.taskId);
        if (existingTask) {
          existingTask.unlockedAt = bt.unlockTime;
          existingTask.isBonusTask = true;
          existingTask.gameId = gameId;
        } else {
          if (!userDoc.tasks) {
            userDoc.tasks = [];
          }
          userDoc.tasks.push({
            taskId: bt.taskId,
            type: "bonus",
            completed: false,
            isBonusTask: true,
            gameId: gameId,
            unlockedAt: bt.unlockTime,
          });
        }
        needsSave = true;
      }
    });

    if (needsSave) {
      await userDoc.save();
    }

    res.json({
      success: true,
      data: {
        hasBonusTasks: true,
        gameId: gameId,
        minimumEventThreshold: minimumEventThreshold,
        completionDeadlineHours: completionDeadlineHours,
        taskLogic: "sequential",
        bonusTasks: formattedBonusTasks,
        userProgress: {
          internalEvents: userInternalEvents,
          eventThresholdMet: userInternalEvents >= minimumEventThreshold,
          gameDownloadTime: gameDownloadTime,
        },
      },
    });
  } catch (error) {
    console.error("Error getting bonus tasks:", error);
    res.status(500).json({
      success: false,
      message: "Failed to get bonus tasks",
      error: error.message,
    });
  }
});

// Complete a game task (normal or bonus)
router.post("/:gameId/tasks/:taskId/complete", protect, async (req, res) => {
  try {
    const { gameId, taskId } = req.params;
    const userId = req.user.userId;

    // Verify game exists
    const game = await Game.findById(gameId);
    if (!game) {
      return res.status(404).json({
        success: false,
        message: "Game not found",
      });
    }

    // Client game milestones are verified by Adjust and credited from its
    // callback; letting the app report them would bypass that verification.
    if (game.sdkProvider === "adjust") {
      return res.status(403).json({
        success: false,
        message:
          "This task completes automatically when the game reports the milestone",
      });
    }

    // Verify task exists and belongs to game
    const task = await GameTask.findOne({
      _id: taskId,
      gameId: gameId,
      isActive: true,
    });
    if (!task) {
      return res.status(404).json({
        success: false,
        message: "Task not found or inactive",
      });
    }

    // Get all tasks for this game to determine task number for stepwise XP calculation
    const allTasks = await GameTask.find({ gameId: gameId, isActive: true })
      .sort({ order: 1, createdAt: 1 })
      .lean();

    const taskIndex = allTasks.findIndex(
      (t) => t._id.toString() === taskId.toString(),
    );
    const taskNumber = taskIndex + 1; // 1-based task number

    // Calculate stepwise XP if game has XP reward config
    let calculatedXP = task.rewardValue || 0;
    if (
      task.rewardType === "xp" &&
      game.xpRewardConfig &&
      game.xpRewardConfig.baseXP > 0
    ) {
      calculatedXP = calculateStepwiseXP(
        taskNumber,
        game.xpRewardConfig.baseXP,
        game.xpRewardConfig.multiplier || 1.0,
      );
    }

    // Get user data
    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    // Check if task is already completed
    const existingTask = user.tasks?.find(
      (t) => t.taskId === taskId.toString(),
    );
    if (existingTask && existingTask.completed) {
      return res.status(400).json({
        success: false,
        message: "Task already completed",
      });
    }

    // Build user profile for progression rule matching
    const gamesDownloaded =
      user.games?.filter((g) => {
        return (
          g.installedAt || g.status === "installed" || (g.date && !g.completed)
        );
      }).length || 0;

    let membershipTier = "free";
    if (user.vip?.tier) {
      membershipTier = user.vip.tier;
    } else if (user.vip?.level && user.vip.level !== "free") {
      membershipTier = user.vip.level;
    }

    const userProfile = {
      xp: user.xp?.current || 0,
      gamesPlayed: gamesDownloaded,
      membershipTier: membershipTier,
    };

    // Get user-based progression rule (applies to user, not specific game)
    const progressionRule =
      await TaskProgressionRule.findBestMatchForUser(userProfile);

    // Check if task is unlocked before allowing completion
    if (progressionRule) {
      const gameIdString = gameId.toString();
      const progression = user.taskProgression?.get(gameIdString) || {
        completedTasks: 0,
        thresholdReached: false,
        rewardTransferred: false,
        coinBoxBalance: 0,
      };

      const completedTasksCount = progression.completedTasks || 0;
      const rewardTransferred = progression.rewardTransferred || false;

      // Check if this is a post-threshold task with tier requirements
      const postThresholdTask = progressionRule.postThresholdTasks.find(
        (pt) => pt.taskId.toString() === taskId.toString() && pt.isEnabled,
      );

      if (postThresholdTask) {
        // Post-threshold task - check all unlock conditions
        const unlockCheck = progressionRule.canUnlockTask(
          user,
          taskId.toString(),
          completedTasksCount,
          rewardTransferred,
        );

        if (!unlockCheck.canUnlock) {
          return res.status(403).json({
            success: false,
            message: unlockCheck.reason || "Task is locked",
            unlockReason: unlockCheck.reason,
          });
        }
      } else {
        // Regular task - check sequential unlock
        // Get all tasks for this game to check previous tasks
        const allTasks = await GameTask.find({ gameId: gameId, isActive: true })
          .sort({ order: 1, createdAt: 1 })
          .lean();

        const taskIndex = allTasks.findIndex(
          (t) => t._id.toString() === taskId.toString(),
        );
        if (taskIndex > 0) {
          // Check if all previous tasks are completed
          const completedTaskIds =
            user.tasks?.filter((t) => t.completed).map((t) => t.taskId) || [];
          for (let i = 0; i < taskIndex; i++) {
            const prevTaskId = allTasks[i]._id.toString();
            if (!completedTaskIds.includes(prevTaskId)) {
              return res.status(403).json({
                success: false,
                message: "Complete all previous tasks first",
                unlockReason: "Complete all previous tasks first",
              });
            }
          }

          // Use the new batch-based canUnlockTask method
          const taskOrder = taskIndex + 1; // 1-based task order
          const unlockCheck = progressionRule.canUnlockTask(
            completedTasksCount,
            taskOrder,
            rewardTransferred,
          );

          if (!unlockCheck.canUnlock) {
            return res.status(403).json({
              success: false,
              message: unlockCheck.reason || "Task is locked",
              unlockReason: unlockCheck.reason || "Task is locked",
            });
          }
        }
      }
    }

    // Get user's progression data for this game
    const gameIdString = gameId.toString();
    if (!user.taskProgression) {
      user.taskProgression = new Map();
    }
    const progression = user.taskProgression.get(gameIdString) || {
      completedTasks: 0,
      thresholdReached: false,
      rewardTransferred: false,
      coinBoxBalance: 0,
    };

    // Check if this game is in user's first 3 downloaded games for bonus tasks
    const userGames = user.games || [];
    const sortedGames = [...userGames].sort((a, b) => {
      const dateA = new Date(a.installedAt || a.date || a.firstPlayed || 0);
      const dateB = new Date(b.installedAt || b.date || b.firstPlayed || 0);
      return dateA - dateB; // Oldest first
    });

    // Get maxGamesWithBonusTasks from configuration
    const bonusRule = await WelcomeBonusTimer.findOne({
      isActive: true,
    }).lean();
    const maxGames = bonusRule?.maxGamesWithBonusTasks || 3;
    const eligibleGameIds = sortedGames
      .slice(0, maxGames)
      .map((g) => String(g.gameId));
    const currentGameIdString = String(gameId);
    const isInFirstThree = eligibleGameIds.some((id) => {
      if (id === currentGameIdString) return true;
      if (
        mongoose.Types.ObjectId.isValid(id) &&
        mongoose.Types.ObjectId.isValid(currentGameIdString)
      ) {
        return id === currentGameIdString;
      }
      return false;
    });

    // Get global bonus tasks configuration (only if game is in first 3)
    const rule = isInFirstThree
      ? await WelcomeBonusTimer.findOne({
          isActive: true,
          "gameBonusTasks.bonusTasks.0": { $exists: true },
          "gameBonusTasks.isEnabled": true,
        })
          .populate("gameBonusTasks.bonusTasks.taskId")
          .lean()
      : null;

    let isBonusTask = false;
    let bonusTaskOrder = null;
    let nextBonusTaskUnlocked = false;
    let nextBonusTaskId = null;

    if (rule && isInFirstThree) {
      // Get the first enabled gameBonusTasks config as global template
      const gameBonusConfig = rule.gameBonusTasks.find(
        (config) =>
          config.isEnabled && config.bonusTasks && config.bonusTasks.length > 0,
      );

      if (gameBonusConfig) {
        const bonusTask = gameBonusConfig.bonusTasks.find(
          (bt) => (bt.taskId._id || bt.taskId).toString() === taskId.toString(),
        );

        if (bonusTask) {
          isBonusTask = true;
          bonusTaskOrder = bonusTask.order;

          // Check if next bonus task should unlock
          const maxTasks = bonusRule?.maxBonusTasksPerGame || 3;
          if (bonusTaskOrder < maxTasks) {
            const nextBonusTask = gameBonusConfig.bonusTasks.find(
              (bt) => bt.order === bonusTaskOrder + 1,
            );

            if (nextBonusTask) {
              // Get user's game data for event threshold check
              const userGame = user.games?.find((g) => {
                if (mongoose.Types.ObjectId.isValid(gameId)) {
                  return (
                    g.gameId === gameId || String(g.gameId) === String(gameId)
                  );
                }
                return String(g.gameId) === String(gameId);
              });

              const userInternalEvents = userGame?.playCount || 0;
              const minimumEventThreshold =
                gameBonusConfig.minimumEventThreshold;
              const eventThresholdMet =
                userInternalEvents >= minimumEventThreshold;

              // Next task unlocks if event threshold is met
              if (eventThresholdMet) {
                nextBonusTaskUnlocked = true;
                nextBonusTaskId = (
                  nextBonusTask.taskId._id || nextBonusTask.taskId
                ).toString();

                // Actually unlock the next bonus task by saving unlock timestamp
                const nextTaskIdString = nextBonusTaskId;
                const existingNextTask = user.tasks?.find(
                  (t) => t.taskId === nextTaskIdString,
                );
                const unlockTime = new Date();

                if (existingNextTask) {
                  if (!existingNextTask.unlockedAt) {
                    existingNextTask.unlockedAt = unlockTime;
                    existingNextTask.isBonusTask = true;
                    existingNextTask.gameId = gameId;
                  }
                } else {
                  if (!user.tasks) {
                    user.tasks = [];
                  }
                  user.tasks.push({
                    taskId: nextTaskIdString,
                    type: "bonus",
                    completed: false,
                    isBonusTask: true,
                    gameId: gameId,
                    unlockedAt: unlockTime,
                  });
                }
              }
            }
          }
        }
      }
    }

    // Mark task as completed in user's tasks array
    if (existingTask) {
      existingTask.completed = true;
      existingTask.completedAt = new Date();
      existingTask.date = new Date();
      if (isBonusTask) {
        existingTask.isBonusTask = true;
        existingTask.gameId = gameId;
      }
    } else {
      if (!user.tasks) {
        user.tasks = [];
      }
      user.tasks.push({
        taskId: taskId.toString(),
        type: isBonusTask ? "bonus" : "normal",
        completed: true,
        completedAt: new Date(),
        xpReward:
          task.rewardType === "xp" ? calculatedXP : task.rewardValue || 0,
        date: new Date(),
        isBonusTask: isBonusTask,
        gameId: gameId,
      });
    }

    // Handle Task Progression Rules and Coin Box
    // Note: progressionRule already declared at line 1011
    let coinBoxAccumulated = false;
    let thresholdReached = false;

    if (progressionRule && !isBonusTask) {
      // Initialize task progression if needed
      if (!user.taskProgression) {
        user.taskProgression = new Map();
      }

      const gameIdString = gameId.toString();
      let progression = user.taskProgression.get(gameIdString);

      // If progression doesn't exist, initialize it
      if (!progression) {
        // Count all existing completed tasks for this game to initialize properly
        // This handles cases where a rule is added after tasks are already completed
        const allGameTasks = await GameTask.find({
          gameId: gameId,
          isActive: true,
        })
          .select("_id")
          .lean();
        const allGameTaskIds = allGameTasks.map((t) => t._id.toString());
        const completedGameTasks =
          user.tasks?.filter(
            (t) => t.completed && allGameTaskIds.includes(t.taskId),
          ) || [];

        progression = {
          completedTasks: completedGameTasks.length,
          thresholdReached: false,
          rewardTransferred: false,
          coinBoxBalance: 0,
          coinBoxTransferredAt: null,
        };
      }

      // Increment completed tasks count
      progression.completedTasks = (progression.completedTasks || 0) + 1;

      // Check if first batch (threshold) is reached
      if (progression.completedTasks >= progressionRule.firstBatchSize) {
        progression.thresholdReached = true;
        thresholdReached = true;
      }

      // If threshold not reached or reward not transferred, accumulate in coin box
      if (!progression.thresholdReached || !progression.rewardTransferred) {
        if (task.rewardType === "coins") {
          progression.coinBoxBalance =
            (progression.coinBoxBalance || 0) + (task.rewardValue || 0);
          coinBoxAccumulated = true;
        }
      }

      // Save progression
      user.taskProgression.set(gameIdString, progression);
    }

    // Award rewards (to wallet if not in coin box, XP always to wallet)
    // Use calculated XP if stepwise multiplier is configured, otherwise use task.rewardValue
    if (task.rewardType === "xp") {
      user.xp.current = (user.xp.current || 0) + calculatedXP;
      user.xp.total = (user.xp.total || 0) + calculatedXP;

      // Update task record with calculated XP
      if (existingTask) {
        existingTask.xpReward = calculatedXP;
      } else {
        const newTask = user.tasks[user.tasks.length - 1];
        if (newTask) {
          newTask.xpReward = calculatedXP;
        }
      }
    } else if (task.rewardType === "coins") {
      // Only add to wallet if not accumulating in coin box
      if (!coinBoxAccumulated) {
        user.wallet.balance =
          (user.wallet.balance || 0) + (task.rewardValue || 0);
        user.wallet.lastUpdated = new Date();

        // Create transaction record for revenue tracking
        let gameDoc = null;
        if (gameId) {
          gameDoc = await Game.findById(gameId).select("_id gameId title").lean();
        }

        const transaction = new Transaction({
          user: user._id,
          type: "credit",
          amount: task.rewardValue || 0,
          balanceType: "coins",
          description: `Game task completed - ${gameDoc?.title || gameId || "Game"}${task.name ? ` - ${task.name}` : ""}`,
          status: "completed",
          referenceId: `GAME-TASK-${
            gameId || "unknown"
          }-${taskId}-${Date.now()}`,
          gameId: gameDoc?.gameId || gameId || null,
          game: gameDoc?._id || gameId || null,
          metadata: {
            gameId: gameDoc?.gameId || gameId || null,
            taskId: taskId,
            taskType: isBonusTask ? "bonus" : "normal",
            rewardType: task.rewardType,
            source: "game_task_completion",
          },
        });

        await transaction.save();
      }
    }

    await user.save();

    // 🎯 ADJUST TRACKING: Game Task Completion
    try {
      const { trackTaskCompletion } = require("../utils/adjustTracker");
      await trackTaskCompletion(user._id.toString(), {
        gameId: gameId,
        taskId: taskId,
        isBonusTask: isBonusTask,
        rewardAmount:
          task.rewardType === "xp" ? calculatedXP : task.rewardValue,
        taskName: task.name,
        deviceId: user.deviceId,
      });
    } catch (adjustError) {
      console.error("Adjust task tracking failed:", adjustError);
      // Don't fail task completion due to tracking error
    }

    // Prepare response
    const response = {
      success: true,
      message: "Task completed successfully",
      data: {
        taskId: taskId,
        taskName: task.name,
        isBonusTask: isBonusTask,
        reward: {
          type: task.rewardType,
          value: task.rewardType === "xp" ? calculatedXP : task.rewardValue,
          baseValue: task.rewardValue, // Original task value
          calculatedValue:
            task.rewardType === "xp" ? calculatedXP : task.rewardValue,
          taskNumber: taskNumber,
          stepwiseApplied:
            task.rewardType === "xp" &&
            game.xpRewardConfig &&
            game.xpRewardConfig.baseXP > 0,
        },
        nextBonusTaskUnlocked: nextBonusTaskUnlocked,
        coinBoxAccumulated: coinBoxAccumulated,
        thresholdReached: thresholdReached,
      },
    };

    // Add coin box info if applicable
    if (progressionRule && !isBonusTask) {
      const gameIdString = gameId.toString();
      const progression = user.taskProgression?.get(gameIdString);
      if (progression) {
        response.data.coinBox = {
          balance: progression.coinBoxBalance || 0,
          thresholdReached: progression.thresholdReached || false,
          rewardTransferred: progression.rewardTransferred || false,
          canTransfer:
            progression.thresholdReached &&
            !progression.rewardTransferred &&
            progression.coinBoxBalance > 0,
        };
      }
    }

    if (nextBonusTaskUnlocked && nextBonusTaskId) {
      response.data.nextBonusTask = {
        taskId: nextBonusTaskId,
        message: "Next bonus task unlocked! You have 24 hours to complete it.",
      };
    } else if (
      isBonusTask &&
      bonusTaskOrder < (bonusRule?.maxBonusTasksPerGame || 3)
    ) {
      // Get user's game data for event threshold info
      const userGame = user.games?.find((g) => {
        if (mongoose.Types.ObjectId.isValid(gameId)) {
          return g.gameId === gameId || String(g.gameId) === String(gameId);
        }
        return String(g.gameId) === String(gameId);
      });

      const userInternalEvents = userGame?.playCount || 0;
      const gameBonusConfig = rule.gameBonusTasks.find(
        (config) =>
          config.gameId.toString() === gameId.toString() && config.isEnabled,
      );
      const minimumEventThreshold = gameBonusConfig?.minimumEventThreshold || 0;

      response.data.nextBonusTask = {
        message: `Reach ${minimumEventThreshold} internal events to unlock next bonus task (current: ${userInternalEvents})`,
      };
    }

    res.json(response);
  } catch (error) {
    console.error("Error completing task:", error);
    res.status(500).json({
      success: false,
      message: "Failed to complete task",
      error: error.message,
    });
  }
});

// Get My Coin Box status for a game
router.get("/:gameId/coin-box", protect, async (req, res) => {
  try {
    const { gameId } = req.params;
    const userId = req.user.userId;

    // Verify game exists
    const game = await Game.findById(gameId);
    if (!game) {
      return res.status(404).json({
        success: false,
        message: "Game not found",
      });
    }

    // Get user data
    const user = await User.findById(userId).select(
      "taskProgression wallet games xp vip",
    );
    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    // Build user profile for progression rule matching
    const gamesDownloaded =
      user.games?.filter((g) => {
        return (
          g.installedAt || g.status === "installed" || (g.date && !g.completed)
        );
      }).length || 0;

    let membershipTier = "free";
    if (user.vip?.tier) {
      membershipTier = user.vip.tier;
    } else if (user.vip?.level && user.vip.level !== "free") {
      membershipTier = user.vip.level;
    }

    const userProfile = {
      xp: user.xp?.current || 0,
      gamesPlayed: gamesDownloaded,
      membershipTier: membershipTier,
    };

    // Get user-based progression rule (applies to user, not specific game)
    const rule = await TaskProgressionRule.findBestMatchForUser(userProfile);

    if (!rule) {
      return res.json({
        success: true,
        data: {
          hasProgressionRule: false,
          coinBoxBalance: 0,
          thresholdReached: false,
          rewardTransferred: false,
          canTransfer: false,
          minimumEventThreshold: null,
          completedTasks: 0,
        },
      });
    }

    // Get user's progression data for this game
    const gameIdString = gameId.toString();
    const progression = user.taskProgression?.get(gameIdString) || {
      completedTasks: 0,
      thresholdReached: false,
      rewardTransferred: false,
      coinBoxBalance: 0,
      coinBoxTransferredAt: null,
    };

    const completedTasks = progression.completedTasks || 0;
    const thresholdReached = progression.thresholdReached || false;
    const rewardTransferred = progression.rewardTransferred || false;
    const coinBoxBalance = progression.coinBoxBalance || 0;

    // Check if user can transfer
    const canTransfer =
      thresholdReached && !rewardTransferred && coinBoxBalance > 0;

    res.json({
      success: true,
      data: {
        hasProgressionRule: true,
        gameId: gameId,
        minimumEventThreshold: rule.minimumEventThreshold,
        completedTasks: completedTasks,
        thresholdReached: thresholdReached,
        rewardTransferred: rewardTransferred,
        coinBoxBalance: coinBoxBalance,
        canTransfer: canTransfer,
        progress: {
          completed: completedTasks,
          required: rule.minimumEventThreshold,
          percentage: Math.min(
            100,
            Math.round((completedTasks / rule.minimumEventThreshold) * 100),
          ),
        },
      },
    });
  } catch (error) {
    console.error("Error getting coin box status:", error);
    res.status(500).json({
      success: false,
      message: "Failed to get coin box status",
      error: error.message,
    });
  }
});

// Transfer rewards from My Coin Box to wallet
router.post("/:gameId/coin-box/transfer", protect, async (req, res) => {
  try {
    const { gameId } = req.params;
    const userId = req.user.userId;

    // Verify game exists
    const game = await Game.findById(gameId);
    if (!game) {
      return res.status(404).json({
        success: false,
        message: "Game not found",
      });
    }

    // Get user data
    const user = await User.findById(userId).select(
      "taskProgression wallet games xp vip",
    );
    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    // Build user profile for progression rule matching
    const gamesDownloaded =
      user.games?.filter((g) => {
        return (
          g.installedAt || g.status === "installed" || (g.date && !g.completed)
        );
      }).length || 0;

    let membershipTier = "free";
    if (user.vip?.tier) {
      membershipTier = user.vip.tier;
    } else if (user.vip?.level && user.vip.level !== "free") {
      membershipTier = user.vip.level;
    }

    const userProfile = {
      xp: user.xp?.current || 0,
      gamesPlayed: gamesDownloaded,
      membershipTier: membershipTier,
    };

    // Get user-based progression rule (applies to user, not specific game)
    const rule = await TaskProgressionRule.findBestMatchForUser(userProfile);

    if (!rule) {
      return res.status(404).json({
        success: false,
        message: "No progression rule configured for this user profile",
      });
    }

    // Get user's progression data for this game
    const gameIdString = gameId.toString();
    if (!user.taskProgression) {
      user.taskProgression = new Map();
    }

    const progression = user.taskProgression.get(gameIdString) || {
      completedTasks: 0,
      thresholdReached: false,
      rewardTransferred: false,
      coinBoxBalance: 0,
      coinBoxTransferredAt: null,
    };

    // Check if threshold (first batch) is reached
    if (!progression.thresholdReached) {
      return res.status(400).json({
        success: false,
        message: `Threshold not reached. Complete ${
          rule.firstBatchSize
        } tasks first (current: ${progression.completedTasks || 0})`,
        progress: {
          completed: progression.completedTasks || 0,
          required: rule.firstBatchSize,
          remaining: rule.firstBatchSize - (progression.completedTasks || 0),
        },
      });
    }

    // Check if already transferred
    if (progression.rewardTransferred) {
      return res.status(400).json({
        success: false,
        message: "Rewards have already been transferred",
        transferredAt: progression.coinBoxTransferredAt,
      });
    }

    // Check if there's balance to transfer
    const coinBoxBalance = progression.coinBoxBalance || 0;
    if (coinBoxBalance <= 0) {
      return res.status(400).json({
        success: false,
        message: "No rewards to transfer",
      });
    }

    // Transfer to wallet (atomic operation)
    const previousWalletBalance = user.wallet.balance || 0;
    user.wallet.balance = previousWalletBalance + coinBoxBalance;
    user.wallet.lastUpdated = new Date();

    // Update progression
    progression.rewardTransferred = true;
    progression.coinBoxTransferredAt = new Date();
    // Clear coin box balance after transfer
    progression.coinBoxBalance = 0;
    user.taskProgression.set(gameIdString, progression);

    // Create transaction record for revenue tracking
    let gameDoc = null;
    if (gameId) {
      gameDoc = await Game.findById(gameId).select("_id gameId title").lean();
    }

    const transaction = new Transaction({
      user: user._id,
      type: "credit",
      amount: coinBoxBalance,
      balanceType: "coins",
      description: `Coin box transfer - ${gameDoc?.title || gameId || "unknown"}`,
      status: "completed",
      referenceId: `COIN-BOX-${gameId || "unknown"}-${Date.now()}`,
      gameId: gameDoc?.gameId || gameId || null,
      game: gameDoc?._id || gameId || null,
      metadata: {
        gameId: gameDoc?.gameId || gameId || null,
        source: "coin_box_transfer",
        coinBoxBalance: coinBoxBalance,
        thresholdReached: progression.thresholdReached,
      },
    });

    await Promise.all([user.save(), transaction.save()]);

    // Transferring unlocks the next batch, so client-game milestones that
    // arrived while those tasks were locked can now be credited
    if (game.sdkProvider === "adjust") {
      const {
        releaseHeldEventsInBackground,
      } = require("../utils/directGameProcessor");
      releaseHeldEventsInBackground(user._id, game._id);
    }

    // Successful transfer (previously logged for debugging)

    res.json({
      success: true,
      message: "Rewards transferred successfully",
      data: {
        transferredAmount: coinBoxBalance,
        previousWalletBalance: previousWalletBalance,
        newWalletBalance: user.wallet.balance,
        transferredAt: progression.coinBoxTransferredAt,
        transactionId: transaction._id,
      },
    });
  } catch (error) {
    console.error("[Coin Box Transfer Error]", {
      userId: req.user?.userId,
      gameId: req.params?.gameId,
      error: error.message,
      stack: error.stack,
    });

    res.status(500).json({
      success: false,
      message: "Failed to transfer rewards",
      error:
        process.env.NODE_ENV === "production"
          ? "Internal server error"
          : error.message,
    });
  }
});

module.exports = router;
