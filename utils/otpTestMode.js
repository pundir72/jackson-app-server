/**
 * UAT-only "test OTP" mode.
 *
 * When OTP_TEST_MODE=true the server accepts a fixed code (OTP_TEST_CODE,
 * default "123456") instead of a real SMS / Firebase check, and issues a
 * short-lived signed otpToken that /api/auth/signup accepts as proof of phone.
 *
 * Safety: the mode is refused (and a warning is logged) whenever the process
 * looks like LIVE. NODE_ENV is "production" on UAT too, so it cannot be used;
 * instead we refuse when APP_ENV / ENVIRONMENT / DEPLOY_ENV is live|prod|production,
 * or when FIREBASE_PROJECT_ID is the live Firebase project.
 */
const jwt = require("jsonwebtoken");
const config = require("../config/config");

const LIVE_ENV_VALUES = ["live", "prod", "production"];
const LIVE_FIREBASE_PROJECTS = ["jackson-3c4bc"];
const OTP_TOKEN_TTL = "15m";
const OTP_TOKEN_PURPOSE = "signup-otp";

let warned = false;

function liveReason(env = process.env) {
  for (const key of ["APP_ENV", "ENVIRONMENT", "DEPLOY_ENV"]) {
    const v = String(env[key] || "").trim().toLowerCase();
    if (LIVE_ENV_VALUES.includes(v)) return `${key}=${v}`;
  }
  const fb = String(env.FIREBASE_PROJECT_ID || "").trim().replace(/^"|"$/g, "");
  if (LIVE_FIREBASE_PROJECTS.includes(fb)) return `FIREBASE_PROJECT_ID=${fb}`;
  return null;
}

function isOtpTestMode(env = process.env) {
  if (String(env.OTP_TEST_MODE || "").trim().toLowerCase() !== "true") return false;
  const reason = liveReason(env);
  if (reason) {
    if (!warned) {
      console.warn(
        `⚠️ OTP_TEST_MODE is set but REFUSED because this looks like LIVE (${reason}). Test OTP stays OFF.`,
      );
      warned = true;
    }
    return false;
  }
  return true;
}

function getOtpTestCode(env = process.env) {
  return String(env.OTP_TEST_CODE || "").trim() || "123456";
}

function signOtpToken(standardizedMobile) {
  return jwt.sign(
    { purpose: OTP_TOKEN_PURPOSE, mobile: standardizedMobile },
    config.JWT_SECRET,
    { expiresIn: OTP_TOKEN_TTL },
  );
}

/** Returns true only for a valid, unexpired otpToken issued for this mobile. */
function verifyOtpToken(token, standardizedMobile) {
  if (!token || typeof token !== "string") return false;
  try {
    const p = jwt.verify(token, config.JWT_SECRET);
    return p.purpose === OTP_TOKEN_PURPOSE && p.mobile === standardizedMobile;
  } catch (e) {
    return false;
  }
}

module.exports = { isOtpTestMode, getOtpTestCode, signOtpToken, verifyOtpToken, liveReason };
