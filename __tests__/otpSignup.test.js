// OTP check at signup + UAT test-OTP mode. No DB, no Firebase: models and firebaseAdmin are mocked.

const mockVerifyIdToken = jest.fn();
jest.mock("../utils/firebaseAdmin", () => ({
  getFirebaseAdmin: () => ({ auth: () => ({ verifyIdToken: mockVerifyIdToken }) }),
}));

jest.mock("../utils/phoneUtils", () => {
  const actual = jest.requireActual("../utils/phoneUtils");
  return {
    ...actual,
    findUserByPhone: jest.fn().mockResolvedValue(null),
    findOTPByPhone: jest.fn(),
  };
});
const phoneUtils = require("../utils/phoneUtils");

const mockOtpDocs = [];
jest.mock("../models/OTPVerification", () => {
  function OTPVerification(data) {
    Object.assign(this, data);
    this.attempts = 0;
    this.maxAttempts = 5;
    this.isVerified = false;
    this.save = async () => {
      mockOtpDocs.push(this);
      return this;
    };
    this.isExpired = () => new Date() > this.expiresAt;
    this.maxAttemptsExceeded = () => this.attempts >= this.maxAttempts;
    this.incrementAttempts = async () => {
      this.attempts += 1;
    };
    this.markVerified = async () => {
      this.isVerified = true;
    };
  }
  OTPVerification.findOne = jest.fn(async (q) => {
    return mockOtpDocs.find((d) => d.mobile === q.mobile && d.isVerified === q.isVerified && d.expiresAt > new Date()) || null;
  });
  return OTPVerification;
});

const mockSaved = [];
jest.mock("../models/User", () => {
  function User(data) {
    Object.assign(this, data);
    this._id = "u1";
    this.save = async () => {
      mockSaved.push(this);
      return this;
    };
  }
  User.findOne = jest.fn().mockResolvedValue(null);
  return User;
});
jest.mock("../utils/adjustTracker", () => ({ trackRegistration: jest.fn() }));

const express = require("express");
const http = require("http");

const ENV_KEYS = ["OTP_TEST_MODE", "OTP_TEST_CODE", "APP_ENV", "ENVIRONMENT", "DEPLOY_ENV", "FIREBASE_PROJECT_ID"];
let server;
let base;

beforeAll((done) => {
  process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
  const router = require("../routes/auth");
  const app = express();
  app.use(express.json());
  app.use("/api/auth", router);
  server = http.createServer(app).listen(0, () => {
    base = `http://127.0.0.1:${server.address().port}/api/auth`;
    done();
  });
});
afterAll((done) => { server.closeAllConnections?.(); server.close(() => done()); });
beforeEach(() => {
  ENV_KEYS.forEach((k) => delete process.env[k]);
  mockOtpDocs.length = 0;
  mockSaved.length = 0;
  mockVerifyIdToken.mockReset();
  phoneUtils.findUserByPhone.mockResolvedValue(null);
  phoneUtils.findOTPByPhone.mockImplementation(async (M, mobile) =>
    mockOtpDocs.filter((d) => d.mobile === mobile).pop() || null,
  );
});

const call = async (method, path, body) => {
  const r = await fetch(base + path, {
    method,
    headers: { "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, body: await r.json() };
};
const signupBody = (extra = {}) => ({
  firstName: "A", lastName: "B", email: "a@b.com", mobile: "+91 9000000001", password: "Passw0rd!x", ...extra,
});

describe("otp-config", () => {
  test("off by default", async () => {
    expect((await call("GET", "/otp-config")).body).toEqual({ testMode: false });
  });
  test("on with default code", async () => {
    process.env.OTP_TEST_MODE = "true";
    expect((await call("GET", "/otp-config")).body).toEqual({ testMode: true, code: "123456" });
  });
  test("custom code", async () => {
    process.env.OTP_TEST_MODE = "true";
    process.env.OTP_TEST_CODE = "654321";
    expect((await call("GET", "/otp-config")).body.code).toBe("654321");
  });
});

describe("test mode refused under live markers", () => {
  test.each([["APP_ENV", "live"], ["ENVIRONMENT", "production"], ["FIREBASE_PROJECT_ID", "jackson-3c4bc"]])(
    "%s=%s",
    async (k, v) => {
      process.env.OTP_TEST_MODE = "true";
      process.env[k] = v;
      expect((await call("GET", "/otp-config")).body).toEqual({ testMode: false });
      expect((await call("POST", "/send-otp", { mobile: "+919000000001" })).status).toBe(404);
    },
  );
});

describe("send/verify otp", () => {
  test("off -> 404 Use Firebase on both", async () => {
    const s = await call("POST", "/send-otp", { mobile: "+919000000001" });
    expect(s.status).toBe(404);
    expect(s.body.message).toMatch(/Firebase/);
    expect((await call("POST", "/verify-otp", { mobile: "+919000000001", otp: "123456" })).status).toBe(404);
  });
  test("test mode: send stores code, verify returns otpToken; wrong code rejected", async () => {
    process.env.OTP_TEST_MODE = "true";
    const s = await call("POST", "/send-otp", { mobile: "+91 9000000001" });
    expect(s.body).toMatchObject({ testMode: true, code: "123456" });
    expect(mockOtpDocs[0].otp).toBe("123456");
    expect((await call("POST", "/verify-otp", { mobile: "+919000000001", otp: "000000" })).status).toBe(400);
    const v = await call("POST", "/verify-otp", { mobile: "+919000000001", otp: "123456" });
    expect(v.status).toBe(200);
    expect(v.body.verified).toBe(true);
    expect(typeof v.body.otpToken).toBe("string");
  });
  test("already registered mobile cannot request OTP", async () => {
    process.env.OTP_TEST_MODE = "true";
    phoneUtils.findUserByPhone.mockResolvedValue({ _id: "x" });
    expect((await call("POST", "/send-otp", { mobile: "+919000000001" })).status).toBe(400);
  });
});

describe("signup proof", () => {
  test("rejected without proof", async () => {
    const r = await call("POST", "/signup", signupBody());
    expect(r.status).toBe(400);
    expect(r.body).toEqual({ error: "PHONE_NOT_VERIFIED", message: "Please verify your mobile number" });
    expect(mockSaved).toHaveLength(0);
  });
  test("rejected without proof even in test mode", async () => {
    process.env.OTP_TEST_MODE = "true";
    expect((await call("POST", "/signup", signupBody())).body.error).toBe("PHONE_NOT_VERIFIED");
  });
  test("otpToken ignored when test mode is off", async () => {
    process.env.OTP_TEST_MODE = "true";
    await call("POST", "/send-otp", { mobile: "+919000000001" });
    const { body } = await call("POST", "/verify-otp", { mobile: "+919000000001", otp: "123456" });
    delete process.env.OTP_TEST_MODE;
    const r = await call("POST", "/signup", signupBody({ otpToken: body.otpToken }));
    expect(r.body.error).toBe("PHONE_NOT_VERIFIED");
  });
  test("rejected with otpToken for a different mobile", async () => {
    process.env.OTP_TEST_MODE = "true";
    await call("POST", "/send-otp", { mobile: "+919000000002" });
    const { body } = await call("POST", "/verify-otp", { mobile: "+919000000002", otp: "123456" });
    const r = await call("POST", "/signup", signupBody({ otpToken: body.otpToken }));
    expect(r.status).toBe(400);
    expect(r.body.error).toBe("PHONE_NOT_VERIFIED");
  });
  test("accepted with otpToken in test mode", async () => {
    process.env.OTP_TEST_MODE = "true";
    await call("POST", "/send-otp", { mobile: "+919000000001" });
    const { body } = await call("POST", "/verify-otp", { mobile: "+919000000001", otp: "123456" });
    const r = await call("POST", "/signup", signupBody({ otpToken: body.otpToken }));
    expect(r.status).toBe(201);
    expect(mockSaved).toHaveLength(1);
  });
  test("firebaseToken: matching phone accepted, mismatched rejected, invalid rejected", async () => {
    mockVerifyIdToken.mockResolvedValueOnce({ phone_number: "+919000000002" });
    expect((await call("POST", "/signup", signupBody({ firebaseToken: "t" }))).body.error).toBe("PHONE_NOT_VERIFIED");
    mockVerifyIdToken.mockRejectedValueOnce(new Error("bad"));
    expect((await call("POST", "/signup", signupBody({ firebaseToken: "t" }))).body.error).toBe("PHONE_NOT_VERIFIED");
    mockVerifyIdToken.mockResolvedValueOnce({ phone_number: "+919000000001" });
    expect((await call("POST", "/signup", signupBody({ firebaseToken: "t" }))).status).toBe(201);
  });
});
