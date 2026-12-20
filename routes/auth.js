const express = require("express");
const router = express.Router();
const User = require("../models/User");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");
const { body, validationResult } = require("express-validator");
const twilio = require("twilio");
const otpConfig = require("../config/otp-config");
const { getFirebaseAdmin } = require("../utils/firebaseAdmin");
const {
  standardizePhone,
  findUserByPhone,
  findOTPByPhone,
  findVerifiedOTPByPhone,
} = require("../utils/phoneUtils");
const { applyXPDecay } = require("../utils/xpDecayV2");
const config = require("../config/config");

// 🚨 DEVELOPMENT MODE: Using hardcoded OTP (1234) for all users
// This bypasses Twilio SMS and uses a fixed OTP code for testing
// REMOVE THIS IN PRODUCTION AND ENABLE REAL SMS OTP
const rateLimit = require("express-rate-limit");
const crypto = require("crypto");
const passport = require("passport");
const { sendPasswordResetEmail } = require("../utils/email");
const admin = getFirebaseAdmin();
const {
  isOtpTestMode,
  getOtpTestCode,
  signOtpToken,
  verifyOtpToken,
} = require("../utils/otpTestMode");

// Twilio client initialization
// const client = twilio(
//   process.env.TWILIO_ACCOUNT_SID,
//   process.env.TWILIO_AUTH_TOKEN
// );

// Helper function to check biometric requirement
async function checkBiometricRequirement(user) {
  try {
    // Check if biometric is setup
    if (!user.biometric.setup) {
      return false;
    }

    // Get last login time
    const lastLogin = user.biometric.lastLogin;
    const now = new Date();

    // If last login was more than 1 hour ago, require biometric
    const oneHourAgo = new Date(now.getTime() - 60 * 60 * 1000);

    // Check if biometric token is still valid
    if (user.biometric.token && user.biometric.tokenExpiresAt > now) {
      return false; // Already have valid token
    }

    return lastLogin < oneHourAgo;
  } catch (error) {
    console.error("Error checking biometric requirement:", error);
    return false;
  }
}

// Helper function to generate biometric token
async function generateBiometricToken(user) {
  try {
    // Generate a secure token
    const token = crypto.randomBytes(32).toString("hex");

    // Store token with user and set expiration
    await User.findByIdAndUpdate(
      user._id,
      {
        $set: {
          "biometric.token": token,
          "biometric.tokenExpiresAt": new Date(Date.now() + 10 * 60 * 1000), // 10 minutes
        },
      },
      {
        new: true,
      },
    );

    return token;
  } catch (error) {
    console.error("Error generating biometric token:", error);
    throw error;
  }
}

// Helper function to calculate age from dateOfBirth
function calculateAge(dateOfBirth) {
  if (!dateOfBirth) return null;
  const today = new Date();
  const birthDate = new Date(dateOfBirth);
  let age = today.getFullYear() - birthDate.getFullYear();
  const monthDiff = today.getMonth() - birthDate.getMonth();
  if (
    monthDiff < 0 ||
    (monthDiff === 0 && today.getDate() < birthDate.getDate())
  ) {
    age--;
  }
  return age;
}

// Helper function to format user response with additional fields
function formatUserResponse(user) {
  // Calculate age with priority: dateOfBirth > profile.age > ageRange
  let age = null;

  // Priority 1: Use dateOfBirth (most accurate)
  if (user.dateOfBirth) {
    age = calculateAge(user.dateOfBirth);
    console.log(`Age calculated from dateOfBirth: ${age}`);
  }
  // Priority 2: Use profile.age if available (direct age field)
  else if (user.profile?.age && typeof user.profile.age === "number") {
    age = user.profile.age;
    console.log(`Age from profile.age: ${age}`);
  }
  // Priority 3: Use ageRange format directly (return in same format: "25-34" or "65+")
  else if (user.onboarding?.ageRange) {
    const ageRange = user.onboarding.ageRange;
    // Return ageRange in the same format (e.g., "25-34" or "65+")
    age = ageRange;
    console.log(`Age from ageRange: ${ageRange} (returning in same format)`);
  }

  // If still no age, log warning
  if (age === null) {
    console.warn(`No age could be determined for user ${user._id}`);
  }

  // Get gender from onboarding
  const gender = user.onboarding?.gender || user.gender || null;

  // Format location from location.current
  const location = user.location?.current
    ? {
        country: user.location.current.country || null,
        city: user.location.current.city || null,
        latitude: user.location.current.latitude || null,
        longitude: user.location.current.longitude || null,
      }
    : null;

  // Permission status (using disclosureAccepted as permission status)
  const permissionStatus = user.disclosureAccepted || false;

  // Face verification status
  const faceVerificationStatus = user.biometric?.faceVerification?.verified || false;

  return {
    age,
    gender,
    location,
    permissionStatus,
    faceVerificationStatus,
  };
}

// Tells the app whether the UAT fixed-code OTP mode is on
router.get("/otp-config", (req, res) => {
  if (isOtpTestMode()) {
    return res.json({ testMode: true, code: getOtpTestCode() });
  }
  res.json({ testMode: false });
});

// Test-mode OTP (UAT only). Real phone checks use Firebase phone auth.
router.post("/send-otp", async (req, res) => {
  try {
    if (!isOtpTestMode()) {
      return res.status(404).json({
        error: "OTP_NOT_AVAILABLE",
        message: "Use Firebase phone verification",
      });
    }
    const { mobile } = req.body;

    if (!mobile) {
      return res.status(400).json({
        error: "Mobile number required",
        message: "Please provide a mobile number",
      });
    }

    // Standardize mobile number format
    const standardizedMobile = standardizePhone(mobile);

    // Validate mobile number length
    if (standardizedMobile.length < 10 || standardizedMobile.length > 15) {
      return res.status(400).json({
        error: "Invalid mobile number",
        message:
          "Please enter a valid mobile number (10-15 digits, with or without country code)",
      });
    }

    // Check if user with this mobile already exists (using phone utilities)
    const existingUser = await findUserByPhone(User, standardizedMobile);

    if (existingUser) {
      return res.status(400).json({
        error: "Mobile number already registered",
        message:
          "An account with this mobile number already exists. Please login instead.",
      });
    }

    // Check if there's already a pending OTP verification
    const OTPVerification = require("../models/OTPVerification");
    const pendingVerification = await OTPVerification.findOne({
      mobile: standardizedMobile,
      isVerified: false,
      expiresAt: { $gt: new Date() },
    });

    if (pendingVerification) {
      const timeRemaining = Math.ceil(
        (pendingVerification.expiresAt - new Date()) / 1000,
      );
      return res.status(400).json({
        error: "OTP already sent",
        message: `Please wait ${timeRemaining} seconds before requesting another OTP`,
        timeRemaining,
      });
    }

    const otp = getOtpTestCode();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

    // Create OTP verification record
    const otpVerification = new OTPVerification({
      mobile: standardizedMobile,
      otp: otp,
      expiresAt: expiresAt,
    });

    await otpVerification.save();

    // No SMS is sent in test mode
    res.json({
      message: "OTP sent successfully",
      mobile: standardizedMobile,
      expiresIn: "10 minutes",
      testMode: true,
      code: otp,
    });
  } catch (error) {
    console.error("OTP generation error:", error);
    res.status(500).json({
      error: "Failed to send OTP",
      message: "An error occurred while sending OTP. Please try again.",
    });
  }
});

// Verify OTP
router.post("/verify-otp", async (req, res) => {
  try {
    if (!isOtpTestMode()) {
      return res.status(404).json({
        error: "OTP_NOT_AVAILABLE",
        message: "Use Firebase phone verification",
      });
    }
    const { mobile } = req.body;
    const otp = req.body.otp === undefined ? undefined : String(req.body.otp);

    if (!mobile || !otp) {
      return res.status(400).json({
        error: "Missing required fields",
        message: "Mobile number and OTP are required",
      });
    }

    // Standardize mobile number format
    const standardizedMobile = standardizePhone(mobile);

    // Validate mobile number length
    if (standardizedMobile.length < 10 || standardizedMobile.length > 15) {
      return res.status(400).json({
        error: "Invalid mobile number",
        message:
          "Please enter a valid mobile number (10-15 digits, with or without country code)",
      });
    }

    // Find OTP verification record using phone utilities
    const OTPVerification = require("../models/OTPVerification");
    const otpVerification = await findOTPByPhone(
      OTPVerification,
      standardizedMobile,
    );

    if (!otpVerification) {
      return res.status(400).json({
        error: "OTP not found",
        message: "No OTP found for this mobile number. Please send OTP first.",
      });
    }

    // Check if OTP is expired
    if (otpVerification.isExpired()) {
      return res.status(400).json({
        error: "OTP expired",
        message: "OTP has expired. Please request a new OTP.",
      });
    }

    // Check if max attempts exceeded
    if (otpVerification.maxAttemptsExceeded()) {
      return res.status(400).json({
        error: "Max attempts exceeded",
        message: "Too many failed attempts. Please request a new OTP.",
      });
    }

    // Verify OTP code
    if (otpVerification.otp !== otp) {
      // Increment attempts
      await otpVerification.incrementAttempts();
      return res.status(400).json({
        error: "Invalid OTP",
        message: "Invalid OTP code. Please try again.",
      });
    }

    // Check if user exists and account status allows verification (only active users can verify OTP)
    const user = await findUserByPhone(User, standardizedMobile);
    if (user && user.profile && user.profile.status !== "active") {
      const status = user.profile.status;
      const statusReason = user.profile.statusReason;

      let message =
        "Your account is not active. Please contact support for more information.";
      if (status === "suspended") {
        message =
          statusReason ||
          "Your account has been suspended. Please contact support for more information.";
      } else if (status === "paused") {
        message =
          statusReason ||
          "Your account has been paused. Please contact support for more information.";
      } else if (status === "inactive") {
        message =
          "Your account is inactive. Please contact support to reactivate your account.";
      }

      return res.status(403).json({
        error: "Account not active",
        message: message,
        accountStatus: status,
        statusReason: statusReason,
      });
    }

    // Mark OTP as verified
    await otpVerification.markVerified();

    res.status(200).json({
      message: "OTP verified successfully",
      mobile: standardizedMobile,
      verified: true,
      otpToken: signOtpToken(standardizedMobile),
      note: "You can now proceed with signup",
    });
  } catch (error) {
    console.error("Verify OTP error:", error);
    res.status(500).json({
      error: "Verification failed",
      message: "Failed to verify OTP. Please try again later.",
    });
  }
});

// 1. PRE-CHECK: Check if mobile/email is available before sending SMS
router.post("/check-availability", async (req, res) => {
  try {
    const { mobile } = req.body;

    const existingUser = await User.findOne({ mobile });
    if (existingUser) {
      return res
        .status(400)
        .json({ message: "Mobile number already registered." });
    }
    res.status(200).json({ message: "Available" });
  } catch (error) {
    res.status(500).json({ message: "Server error" });
  }
});

// Sign up
router.post(
  "/signup",
  body("firstName").trim().notEmpty(),
  body("lastName").trim().notEmpty(),
  body("email").isEmail(),
  body("mobile").trim().notEmpty(),
  body("password").isLength({ min: 8 }),
  async (req, res) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ errors: errors.array() });
      }

      const {
        firstName,
        lastName,
        email,
        mobile,
        password,
        gender,
        ageRange,
        gamePreferences,
        gameStyle,
        improvementArea,
        dailyEarningGoal,
        socialTag,
        referralCode, // Referral code from inviter
        appVersion,
        redemptionPreference,
        deviceType,
        deviceModel,
        deviceOS,
        firebaseToken,
      } = req.body;

      // Standardize mobile number format
      const standardizedMobile = standardizePhone(mobile);

      // Validate mobile number length
      if (standardizedMobile.length < 10 || standardizedMobile.length > 15) {
        return res.status(400).json({
          error: "Invalid mobile number",
          message:
            "Please enter a valid mobile number (10-15 digits, with or without country code)",
        });
      }

      // Phone proof is REQUIRED: a Firebase ID token for the same phone number,
      // or (UAT test mode only) an otpToken issued by /verify-otp.
      let phoneProven = false;
      if (firebaseToken) {
        const fbAdmin = getFirebaseAdmin();
        if (!fbAdmin) {
          return res.status(503).json({
            error: "PHONE_VERIFICATION_UNAVAILABLE",
            message: "Phone verification is temporarily unavailable. Please try again later.",
          });
        }
        try {
          const decoded = await fbAdmin.auth().verifyIdToken(firebaseToken);
          phoneProven =
            !!decoded.phone_number &&
            standardizePhone(decoded.phone_number) === standardizedMobile;
        } catch (e) {
          phoneProven = false;
        }
      }
      if (!phoneProven && isOtpTestMode() && req.body.otpToken) {
        phoneProven = verifyOtpToken(req.body.otpToken, standardizedMobile);
      }
      if (!phoneProven) {
        return res.status(400).json({
          error: "PHONE_NOT_VERIFIED",
          message: "Please verify your mobile number",
        });
      }

      // Check if user already exists with this email or mobile
      const existingUser = await findUserByPhone(User, standardizedMobile);
      if (!existingUser) {
        // Also check by email
        const existingEmailUser = await User.findOne({
          email: email.toLowerCase(),
        });
        if (existingEmailUser) {
          return res.status(400).json({
            error: "Email already registered",
            message:
              "This email is already in use. Please sign in with your existing account or use a different email.",
            field: "email",
          });
        }
      } else {
        return res.status(400).json({
          error: "Mobile number already registered",
          message:
            "This mobile number is already registered. Please sign in instead.",
          field: "mobile",
        });
      }

      // // Check if OTP is verified for this mobile number
      // const OTPVerification = require("../models/OTPVerification");
      // const verifiedOTP = await findVerifiedOTPByPhone(
      //   OTPVerification,
      //   standardizedMobile
      // );

      // if (!verifiedOTP) {
      //   return res.status(400).json({
      //     error: "OTP not verified",
      //     message:
      //       "Please verify your mobile number with OTP before completing registration. You must complete OTP verification first.",
      //     requiresOTPVerification: true,
      //     mobile: standardizedMobile,
      //     note: "Send OTP and verify it before attempting signup",
      //   });
      // }

      // VERIFY THE TOKEN with Google (High Security)
      // Verify the Token
      // const decodedToken = await admin.auth().verifyIdToken(firebaseToken);
      // const verifiedMobile = decodedToken.phone_number;
      // const firebaseUid = decodedToken.uid;
      // // Final security check
      // if (verifiedMobile !== mobile) {
      //   return res.status(400).json({ message: "Mobile number mismatch" });
      // }

      // Create new user with verified mobile
      const user = new User({
        firstName,
        lastName,
        email: email.toLowerCase(),
        mobile,
        password, // Will be hashed by pre-save middleware
        socialTag,
        isVerified: true, // Mobile is already verified
        appVersion: appVersion || req.headers["x-app-version"] || "1.0.0",
        // Initialize activity/session counters
        lastActive: new Date(),
        lastLoginAt: new Date(),
        loginCount: 1,
        signup: {
          ip:
            req.ip ||
            req.headers["x-forwarded-for"] ||
            req.connection.remoteAddress,
          country:
            req.body.country ||
            req.headers["x-country"] ||
            req.headers["cf-ipcountry"] ||
            "",
          city: req.body.city || req.headers["x-city"] || "",
          at: new Date(),
        },
        // Capture device info
        device: {
          type: deviceType || req.headers["x-device-type"] || "Unknown",
          model: deviceModel || req.headers["x-device-model"] || "Unknown",
          os: deviceOS || req.headers["x-device-os"] || "Unknown",
          lastUpdated: new Date(),
        },
        // Initialize location with IP and GPS if provided
        location: {
          current: {
            latitude: req.body.latitude
              ? parseFloat(req.body.latitude)
              : undefined,
            longitude: req.body.longitude
              ? parseFloat(req.body.longitude)
              : undefined,
            accuracy: req.body.accuracy ? parseFloat(req.body.accuracy) : 0,
            ip:
              req.ip ||
              req.headers["x-forwarded-for"] ||
              req.connection.remoteAddress,
            country:
              req.body.country ||
              req.headers["x-country"] ||
              req.headers["cf-ipcountry"] ||
              "",
            city: req.body.city || req.headers["x-city"] || "",
            timestamp: new Date(),
          },
        },
        redemption: {
          preference: redemptionPreference || "none",
        },
        // Map onboarding fields correctly
        onboarding: {
          completed: false,
          step: 1,
          gender: gender || undefined,
          ageRange: ageRange || undefined,
          gamePreferences: Array.isArray(gamePreferences)
            ? gamePreferences
            : [],
          gameStyle: gameStyle || undefined,
          improvementArea: improvementArea || undefined,
          dailyGoals: {
            gamesPlayed: 5,
            coinsEarned:
              typeof dailyEarningGoal === "number" ? dailyEarningGoal : 900,
            challengesCompleted: 3,
            // firebaseUid: firebaseUid,
          },
        },
      });

      await user.save();

      // 🎯 ADJUST TRACKING: User Registration
      try {
        const { trackRegistration } = require("../utils/adjustTracker");
        await trackRegistration(user._id.toString(), {
          method: "mobile",
          source: req.body.referralSource || "direct",
          platform: req.body.platform || "mobile",
          deviceId: req.body.deviceId || user.deviceId,
        });
      } catch (adjustError) {
        console.error("Adjust registration tracking failed:", adjustError);
        // Don't fail registration due to tracking error
      }

      // Process referral if code was provided
      let referralResult = null;
      if (referralCode) {
        try {
          const Referral = require("../models/Referral");
          referralResult = await Referral.processReferralSignup(
            referralCode,
            user._id,
            {
              source: req.body.referralSource || "direct",
              deviceInfo: {
                platform: req.headers["user-agent"],
                ip: req.ip,
                userAgent: req.headers["user-agent"],
              },
            },
          );
          // console.log("Referral processed successfully:", referralResult);
        } catch (referralError) {
          // Don't fail signup if referral processing fails, just log it
          console.error("Referral processing error:", referralError.message);
        }
      }

      // Generate JWT token since user is complete
      const token = jwt.sign({ userId: user._id }, process.env.JWT_SECRET, {
        expiresIn: "60d",
      });

      // Get additional fields for response
      const additionalFields = formatUserResponse(user);

      res.status(201).json({
        message: "Registration completed successfully! Welcome to the app!",
        token,
        user: {
          id: user._id,
          firstName: user.firstName,
          lastName: user.lastName,
          email: user.email,
          mobile: user.mobile,
          ageRange: user.ageRange,
          gamePreferences: user.gamePreferences,
          gameStyle: user.gameStyle,
          improvementArea: user.improvementArea,
          dailyEarningGoal: user.dailyEarningGoal,
          socialTag: user.socialTag,
          appVersion: user.appVersion,
          signup: user.signup,
          redemption: user.redemption,
          xp: user.xp,
          wallet: user.wallet,
          // Additional fields
          age: additionalFields.age,
          gender: additionalFields.gender,
          location: additionalFields.location,
          permissionStatus: additionalFields.permissionStatus,
          faceVerificationStatus: additionalFields.faceVerificationStatus,
        },
        referral: referralResult
          ? {
              success: true,
              xpAwarded: 50,
              badgeAwarded: true,
              referrerName: referralResult.referrer.name,
            }
          : null,
      });
    } catch (error) {
      console.error("User registration error:", error);

      // Handle specific MongoDB duplicate key errors
      if (error.code === 11000) {
        const field = Object.keys(error.keyPattern)[0];
        if (field === "email") {
          return res.status(400).json({
            error: "Email already registered",
            message:
              "This email is already in use. Please sign in with your existing account or use a different email.",
            field: "email",
          });
        } else if (field === "mobile") {
          return res.status(400).json({
            error: "Mobile number already registered",
            message:
              "This mobile number is already registered. Please sign in instead.",
            field: "mobile",
          });
        }
      }

      // Handle validation errors
      if (error.name === "ValidationError") {
        const validationErrors = Object.values(error.errors).map(
          (err) => err.message,
        );
        return res.status(400).json({
          error: "Validation failed",
          message: validationErrors.join(", "),
          details: validationErrors,
        });
      }

      res.status(500).json({
        error: "Registration failed",
        message: "Failed to register user. Please try again later.",
      });
    }
  },
);

// Rate limiting for login attempts
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 5, // limit each IP to 5 requests per windowMs
  message: "Too many login attempts from this IP. Please try again later.",
});

// Login
router.post(
  "/login",
  // loginLimiter,
  body("emailOrMobile").trim().notEmpty(),
  body("password").trim().notEmpty(),
  async (req, res) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ errors: errors.array() });
      }

      const { emailOrMobile, password } = req.body;
      // Normalize email to lowercase for consistent matching (emails are stored lowercase)
      const normalizedEmailOrMobile = emailOrMobile.toLowerCase();
      // Try to find user by email first
      let user = await User.findOne({
        email: normalizedEmailOrMobile,
        role: "USER",
      });

      // If not found by email, try by phone number
      if (!user) {
        user = await findUserByPhone(User, emailOrMobile);
      }
      // console.log(user);
      if (!user) {
        return res.status(401).json({ error: "Invalid credentials" });
      }

      // Verify password
      const isValidPassword = await user.comparePassword(password);
      // console.log("Password verification result:", isValidPassword);
      if (!isValidPassword) {
        return res.status(401).json({ error: "Invalid credentials" });
      }

      // Check if user is verified
      if (!user.isVerified) {
        return res.status(401).json({
          error: "Account not verified",
          message:
            "Please verify your mobile number with OTP before logging in",
          requiresVerification: true,
          mobile: user.mobile,
        });
      }

      // Check if user account status allows login (only active users can login)
      if (user.profile && user.profile.status !== "active") {
        const status = user.profile.status;
        const statusReason = user.profile.statusReason;

        let message =
          "Your account is not active. Please contact support for more information.";
        if (status === "suspended") {
          message =
            statusReason ||
            "Your account has been suspended. Please contact support for more information.";
        } else if (status === "paused") {
          message =
            statusReason ||
            "Your account has been paused. Please contact support for more information.";
        } else if (status === "inactive") {
          message =
            "Your account is inactive. Please contact support to reactivate your account.";
        }

        return res.status(403).json({
          error: "Account not active",
          message: message,
          accountStatus: status,
          statusReason: statusReason,
        });
      }

      // Check biometric requirement (temporarily disabled)
      // const shouldRequireBiometric = await checkBiometricRequirement(user);
      // if (shouldRequireBiometric) {
      //   const biometricToken = await generateBiometricToken(user);
      //   return res.status(200).json({
      //     biometricRequired: true,
      //     biometricToken,
      //     message: "Please complete biometric verification",
      //   });
      // }

      // Generate JWT token
      const token = jwt.sign({ userId: user._id }, process.env.JWT_SECRET, {
        expiresIn: "60d",
      });

      // TODO: Firebase token generation - uncomment when Firebase credentials are available
      // Generate Firebase custom token for V2 S2S endpoints (if Firebase is configured)
      // let firebaseCustomToken = null;
      // try {
      //   const { generateFirebaseToken } = require("../utils/firebaseTokenGenerator");
      //   firebaseCustomToken = await generateFirebaseToken(user._id.toString());
      // } catch (error) {
      //   // Firebase not configured or error - continue without it
      //   // This is non-critical - V2 endpoints will work once Firebase is configured
      //   console.warn("Firebase token generation failed (non-critical):", error.message);
      // }
      const firebaseCustomToken = null; // Temporarily disabled - waiting for Firebase credentials

      // Apply XP decay BEFORE resetting lastActive so inactivity is measured correctly
      try {
        await applyXPDecay(user);
      } catch (e) {
        console.error("XP decay check failed on login:", e.message);
      }

      // Update login analytics and device info
      try {
        const updateData = {
          $inc: { loginCount: 1 },
          $set: {
            lastLoginAt: new Date(),
            lastActive: new Date(),
            appVersion:
              req.body.appVersion ||
              req.headers["x-app-version"] ||
              user.appVersion ||
              "1.0.0",
            "device.type":
              req.body.deviceType ||
              req.headers["x-device-type"] ||
              user.device?.type ||
              "Unknown",
            "device.model":
              req.body.deviceModel ||
              req.headers["x-device-model"] ||
              user.device?.model ||
              "Unknown",
            "device.os":
              req.body.deviceOS ||
              req.headers["x-device-os"] ||
              user.device?.os ||
              "Unknown",
            "device.lastUpdated": new Date(),
            "location.current.ip":
              req.ip ||
              req.headers["x-forwarded-for"] ||
              req.connection.remoteAddress,
            "location.current.country":
              req.headers["x-country"] ||
              req.headers["cf-ipcountry"] ||
              user.location?.current?.country ||
              "",
            "location.current.city":
              req.headers["x-city"] || user.location?.current?.city || "",
            "location.current.timestamp": new Date(),
          },
        };
        await User.findByIdAndUpdate(user._id, updateData);

        // Refresh user data after update to get latest location
        const updatedUser = await User.findById(user._id);
        if (updatedUser) {
          user = updatedUser;
        }
      } catch (e) {
        console.error("Failed to update login analytics:", e.message);
      }

      // Get additional fields for response
      const additionalFields = formatUserResponse(user);

      res.status(200).json({
        token,
        firebaseCustomToken, // For V2 S2S endpoints - client should exchange this for ID token
        biometricRequired: false,
        user: {
          _id: user._id,
          firstName: user.firstName,
          lastName: user.lastName,
          email: user.email,
          mobile: user.mobile,
          role: user.role,
          // Additional fields
          age: additionalFields.age,
          gender: additionalFields.gender,
          location: additionalFields.location,
          permissionStatus: additionalFields.permissionStatus,
          faceVerificationStatus: additionalFields.faceVerificationStatus,
        },
      });
    } catch (error) {
      console.error("Login error:", error);
      res.status(500).json({ error: "Failed to login" });
    }
  },
);

// Admin Login
router.post(
  "/admin-login",
  loginLimiter,
  body("password").trim().notEmpty().withMessage("Password is required"),
  async (req, res) => {
    try {
      // Manual validation - check password first
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ errors: errors.array() });
      }

      const { emailOrMobile, email, password } = req.body;

      // Validate that at least one identifier is provided
      const identifier =
        (emailOrMobile && emailOrMobile.trim()) || (email && email.trim());

      if (!identifier) {
        return res.status(400).json({
          errors: [
            {
              type: "field",
              value: "",
              msg: "emailOrMobile or email is required",
              path: "emailOrMobile",
              location: "body",
            },
          ],
        });
      }

      // Normalize email to lowercase for consistent matching (emails are stored lowercase)
      const normalizedIdentifier = identifier.toLowerCase();
      // Try to find admin user by email first
      let user = await User.findOne({
        email: normalizedIdentifier,
        role: "ADMIN",
      });

      // If not found by email, try by phone number (use original identifier, not normalized)
      if (!user) {
        user = await findUserByPhone(User, identifier);
        // Make sure it's an admin user
        if (user && user.role !== "ADMIN") {
          user = null;
        }
      }

      if (!user) {
        return res.status(401).json({ error: "Invalid credentials" });
      }

      // Verify password
      const isValidPassword = await user.comparePassword(password);
      if (!isValidPassword) {
        return res.status(401).json({ error: "Invalid credentials" });
      }

      // Check if user is verified
      if (!user.isVerified) {
        return res.status(401).json({
          error: "Account not verified",
          message:
            "Please verify your mobile number with OTP before logging in",
          requiresVerification: true,
          mobile: user.mobile,
        });
      }

      // Check if user account status allows login (only active users can login)
      if (user.profile && user.profile.status !== "active") {
        const status = user.profile.status;
        const statusReason = user.profile.statusReason;

        let message =
          "Your account is not active. Please contact support for more information.";
        if (status === "suspended") {
          message =
            statusReason ||
            "Your account has been suspended. Please contact support for more information.";
        } else if (status === "paused") {
          message =
            statusReason ||
            "Your account has been paused. Please contact support for more information.";
        } else if (status === "inactive") {
          message =
            "Your account is inactive. Please contact support to reactivate your account.";
        }

        return res.status(403).json({
          error: "Account not active",
          message: message,
          accountStatus: status,
          statusReason: statusReason,
        });
      }

      // Check biometric requirement
      const shouldRequireBiometric = await checkBiometricRequirement(user);
      if (shouldRequireBiometric) {
        const biometricToken = await generateBiometricToken(user);
        return res.status(200).json({
          biometricRequired: true,
          biometricToken,
          message: "Please complete biometric verification",
        });
      }

      // Ensure user has ADMIN role (fix if missing)
      if (user.role !== "ADMIN") {
        // console.log(`⚠️  Admin login: User ${user.email} does not have ADMIN role. Updating...`);
        user.role = "ADMIN";
        await user.save();
        // console.log(`✅ Updated user ${user.email} to ADMIN role`);
      }

      // Generate JWT token
      const token = jwt.sign({ userId: user._id }, process.env.JWT_SECRET, {
        expiresIn: "60d",
      });

      // Update login analytics for admin as well
      try {
        const updateData = {
          $inc: { loginCount: 1 },
          $set: {
            lastLoginAt: new Date(),
            lastActive: new Date(),
            appVersion:
              req.body.appVersion ||
              req.headers["x-app-version"] ||
              user.appVersion ||
              "1.0.0",
            "device.type":
              req.body.deviceType ||
              req.headers["x-device-type"] ||
              user.device?.type ||
              "Unknown",
            "device.model":
              req.body.deviceModel ||
              req.headers["x-device-model"] ||
              user.device?.model ||
              "Unknown",
            "device.os":
              req.body.deviceOS ||
              req.headers["x-device-os"] ||
              user.device?.os ||
              "Unknown",
            "device.lastUpdated": new Date(),
            "location.current.ip":
              req.ip ||
              req.headers["x-forwarded-for"] ||
              req.connection.remoteAddress,
            "location.current.country":
              req.headers["x-country"] ||
              req.headers["cf-ipcountry"] ||
              user.location?.current?.country ||
              "",
            "location.current.city":
              req.headers["x-city"] || user.location?.current?.city || "",
            "location.current.timestamp": new Date(),
          },
        };
        await User.findByIdAndUpdate(user._id, updateData);
      } catch (e) {
        console.error("Failed to update admin login analytics:", e.message);
      }

      // TODO: Firebase token generation - uncomment when Firebase credentials are available
      // Generate Firebase custom token for V2 S2S endpoints (if Firebase is configured)
      // let firebaseCustomToken = null;
      // try {
      //   const { generateFirebaseToken } = require("../utils/firebaseTokenGenerator");
      //   firebaseCustomToken = await generateFirebaseToken(user._id.toString());
      // } catch (error) {
      //   // Firebase not configured or error - continue without it
      //   console.warn("Firebase token generation failed (non-critical):", error.message);
      // }
      const firebaseCustomToken = null; // Temporarily disabled - waiting for Firebase credentials

      res.status(200).json({
        token,
        firebaseCustomToken, // For V2 S2S endpoints - client should exchange this for ID token (currently null)
        biometricRequired: false,
        user: {
          _id: user._id,
          firstName: user.firstName,
          lastName: user.lastName,
          email: user.email,
          mobile: user.mobile,
          role: user.role,
        },
      });
    } catch (error) {
      console.error("Login error:", error);
      res.status(500).json({ error: "Failed to login" });
    }
  },
);

// ========================================
// SOCIAL LOGIN ROUTES
// ========================================

// Must match CFBundleURLSchemes in the iOS app's Info.plist. The previous
// com.jackson.app scheme was never registered by iOS, so Safari could not hand
// the OAuth callback back to the application.
const mobileAuthScheme = (config.IOS_AUTH_URL_SCHEME || 'jacksonrewards')
  .replace(/[^a-zA-Z0-9+.-]/g, '');
const mobileAuthUrl = (path, params = {}) => {
  const query = new URLSearchParams(params).toString();
  return `${mobileAuthScheme}://auth/${path}${query ? `?${query}` : ''}`;
};

// SFSafariViewController (used by the Capacitor Browser plugin on iOS) refuses
// plain HTTP 302 redirects to custom URL schemes and shows "Safari cannot open
// the page because the address is invalid" - even when the scheme is
// registered. Navigation to a custom scheme from a user gesture is always
// allowed, so instead of redirecting we serve a tiny page that retries via
// JavaScript and always offers a tappable "Return to app" button.
const sendMobileAuthRedirect = (res, url) => {
  const safeUrl = String(url)
    .replace(/"/g, '%22')
    .replace(/</g, '%3C')
    .replace(/>/g, '%3E');
  res.set('Cache-Control', 'no-store');
  res.send(`<!DOCTYPE html>
<html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Returning to Jackson</title>
<style>
body{font-family:-apple-system,'Segoe UI',Helvetica,Arial,sans-serif;background:#000;color:#fff;display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px;text-align:center}
a.btn{display:inline-block;margin-top:24px;padding:14px 32px;background:linear-gradient(180deg,#9eadf7 0%,#716ae7 100%);color:#fff;border-radius:12px;text-decoration:none;font-weight:600;font-size:17px}
p{color:#a4a4a4;font-size:15px}
</style></head>
<body>
<h2>Signing you in&hellip;</h2>
<p>If the app does not open automatically,<br>tap the button below.</p>
<a class="btn" href="${safeUrl}">Return to Jackson</a>
<script>setTimeout(function(){window.location.href="${safeUrl}";},80);</script>
</body></html>`);
};

// Google OAuth Routes
router.get(
  "/google",
  passport.authenticate("google", { scope: ["profile", "email"] }),
);

router.get(
  "/google/callback",
  passport.authenticate("google", {
    session: false,
    failureRedirect: mobileAuthUrl('error', {
      message: 'Google authentication failed'
    }),
  }),
  async (req, res) => {
    try {
      // console.log("Google OAuth callback route hit");

      const user = req.user;

      // Check if user account status allows login (only active users can login)
      if (user.profile && user.profile.status !== "active") {
        const status = user.profile.status;
        const statusReason = user.profile.statusReason;

        let message =
          "Your account is not active. Please contact support for more information.";
        if (status === "suspended") {
          message =
            statusReason ||
            "Your account has been suspended. Please contact support for more information.";
        } else if (status === "paused") {
          message =
            statusReason ||
            "Your account has been paused. Please contact support for more information.";
        } else if (status === "inactive") {
          message =
            "Your account is inactive. Please contact support to reactivate your account.";
        }

        return sendMobileAuthRedirect(res, mobileAuthUrl('error', {
          message,
          accountStatus: status
        }));
      }

      // Update login analytics and device info (same as normal login)
      // This tracks total number of Google logins for this specific user (by Google email)
      // Each time this user logs in with Google, loginCount increments by 1
      try {
        const updateData = {
          $inc: { loginCount: 1 }, // Increment total login count for this user
          $set: {
            lastLoginAt: new Date(),
            lastActive: new Date(),
            appVersion:
              req.headers["x-app-version"] || user.appVersion || "1.0.0",
            "device.type":
              req.headers["x-device-type"] || user.device?.type || "Unknown",
            "device.model":
              req.headers["x-device-model"] || user.device?.model || "Unknown",
            "device.os":
              req.headers["x-device-os"] || user.device?.os || "Unknown",
            "device.lastUpdated": new Date(),
            "location.current.ip":
              req.ip ||
              req.headers["x-forwarded-for"] ||
              req.connection.remoteAddress,
            "location.current.country":
              req.headers["x-country"] ||
              req.headers["cf-ipcountry"] ||
              user.location?.current?.country ||
              "",
            "location.current.city":
              req.headers["x-city"] || user.location?.current?.city || "",
            "location.current.timestamp": new Date(),
          },
        };

        const updatedUser = await User.findByIdAndUpdate(user._id, updateData, {
          new: true,
        });
        // console.log(`✅ Google login tracked for user ${user.email}: loginCount = ${updatedUser?.loginCount || user.loginCount + 1}`);
      } catch (updateError) {
        console.error(
          "Error updating login analytics for Google login:",
          updateError,
        );
        // Continue even if update fails
      }

      // Generate JWT token
      const token = jwt.sign({ userId: user._id }, process.env.JWT_SECRET, {
        expiresIn: "60d",
      });

      // Redirect to frontend with token
      const redirectUrl = mobileAuthUrl('callback', {
        token,
        provider: 'google',
        userId: user._id.toString()
      });
      sendMobileAuthRedirect(res, redirectUrl);
    } catch (error) {
      console.error("Google OAuth callback error:", error);
      sendMobileAuthRedirect(res, mobileAuthUrl('error', {
        message: 'Google authentication failed'
      }));
    }
  },
);

// ========================================
// MOBILE FACEBOOK OAUTH ROUTE
// ========================================

// Facebook OAuth Route for Mobile App Only
// This route is for mobile app authentication - redirects to mobile deep link
router.get("/facebook", (req, res, next) => {
  console.log("[Facebook OAuth Mobile Init]", {
    query: req.query,
    headers: {
      referer: req.headers.referer,
      origin: req.headers.origin,
      host: req.headers.host,
      "user-agent": req.headers["user-agent"],
    },
    appId: process.env.FACEBOOK_APP_ID ? "SET" : "MISSING",
    callbackUrl:
      process.env.FACEBOOK_CALLBACK_URL || config.FACEBOOK_CALLBACK_URL,
  });

  // Mobile OAuth - always redirects to mobile deep link
  passport.authenticate("facebook", {
    scope: ["email"],
  })(req, res, next);
});

// Facebook OAuth Callback for Mobile App
router.get(
  "/facebook/callback",
  (req, res, next) => {
    // Custom error handling for Facebook OAuth
    passport.authenticate("facebook", {
      session: false,
      failureRedirect: false, // Don't auto-redirect, handle manually
    })(req, res, (err) => {
      if (err) {
        console.error(
          "[Facebook Mobile Callback] Passport authentication error:",
          err,
        );
        // Redirect to mobile app error deep link
        return sendMobileAuthRedirect(res, mobileAuthUrl('error', {
          message: err.message || 'Facebook authentication failed'
        }));
      }
      if (!req.user) {
        console.error(
          "[Facebook Mobile Callback] No user after authentication",
        );
        return sendMobileAuthRedirect(res, mobileAuthUrl('error', {
          message: 'Facebook authentication failed - no user data'
        }));
      }
      next(); // Continue to the callback handler
    });
  },
  async (req, res) => {
    try {
      const user = req.user;

      if (!user) {
        console.error("[Facebook Mobile Callback] User is null");
        return sendMobileAuthRedirect(res, mobileAuthUrl('error', {
          message: 'User not found after Facebook authentication'
        }));
      }

      // Check if user account status allows login (only active users can login)
      if (user.profile && user.profile.status !== "active") {
        const status = user.profile.status;
        const statusReason = user.profile.statusReason;

        let message =
          "Your account is not active. Please contact support for more information.";
        if (status === "suspended") {
          message =
            statusReason ||
            "Your account has been suspended. Please contact support for more information.";
        } else if (status === "paused") {
          message =
            statusReason ||
            "Your account has been paused. Please contact support for more information.";
        } else if (status === "inactive") {
          message =
            "Your account is inactive. Please contact support to reactivate your account.";
        }

        return sendMobileAuthRedirect(res, mobileAuthUrl('error', {
          message,
          accountStatus: status
        }));
      }

      // Apply XP decay BEFORE resetting lastActive so inactivity is measured correctly
      try {
        await applyXPDecay(user);
      } catch (e) {
        console.error("XP decay check failed on login:", e.message);
      }

      // Update login analytics and device info for mobile
      try {
        const updateData = {
          $inc: { loginCount: 1 },
          $set: {
            lastLoginAt: new Date(),
            lastActive: new Date(),
            appVersion:
              req.headers["x-app-version"] || user.appVersion || "1.0.0",
            "device.type":
              req.headers["x-device-type"] || user.device?.type || "Mobile",
            "device.model":
              req.headers["x-device-model"] || user.device?.model || "Unknown",
            "device.os":
              req.headers["x-device-os"] || user.device?.os || "Unknown",
            "device.lastUpdated": new Date(),
            "location.current.ip":
              req.ip ||
              req.headers["x-forwarded-for"] ||
              req.connection.remoteAddress,
            "location.current.country":
              req.headers["x-country"] ||
              req.headers["cf-ipcountry"] ||
              user.location?.current?.country ||
              "",
            "location.current.city":
              req.headers["x-city"] || user.location?.current?.city || "",
            "location.current.timestamp": new Date(),
          },
        };

        await User.findByIdAndUpdate(user._id, updateData);
      } catch (updateError) {
        console.error(
          "Error updating login analytics for Facebook mobile login:",
          updateError,
        );
        // Continue even if update fails
      }

      // Generate JWT token
      const token = jwt.sign({ userId: user._id }, process.env.JWT_SECRET, {
        expiresIn: "60d",
      });

      // Redirect to mobile app with token
      const redirectUrl = mobileAuthUrl('callback', {
        token,
        provider: 'facebook',
        userId: user._id.toString()
      });

      console.log(
        "[Facebook Mobile Callback] Success - Redirecting to mobile app:",
        {
          userId: user._id.toString(),
          email: user.email,
          hasToken: !!token,
          tokenLength: token.length,
        },
      );

      return sendMobileAuthRedirect(res, redirectUrl);
    } catch (error) {
      console.error(
        "[Facebook Mobile Callback] Error in callback handler:",
        error,
      );
      console.error("[Facebook Mobile Callback] Error stack:", error.stack);
      console.error("[Facebook Mobile Callback] Error details:", {
        message: error.message,
        name: error.name,
        query: req.query,
        hasUser: !!req.user,
      });

      return sendMobileAuthRedirect(res, mobileAuthUrl('error', {
        message: error.message || 'Facebook authentication failed'
      }));
    }
  },
);

// Social login status check
router.get("/social/status", async (req, res) => {
  try {
    const { email, provider } = req.query;

    if (!email || !provider) {
      return res.status(400).json({ error: "Email and provider are required" });
    }

    const user = await User.findOne({
      email,
      [`social.${provider}Id`]: { $exists: true },
    });

    if (user) {
      res.json({
        connected: true,
        provider,
        userId: user._id,
      });
    } else {
      res.json({
        connected: false,
        provider,
      });
    }
  } catch (error) {
    console.error("Social status check error:", error);
    res.status(500).json({ error: "Failed to check social login status" });
  }
});

// Disconnect social account
router.post("/social/disconnect", async (req, res) => {
  try {
    const { userId, provider } = req.body;

    if (!userId || !provider) {
      return res
        .status(400)
        .json({ error: "User ID and provider are required" });
    }

    const updateField = {};
    updateField[`social.${provider}Id`] = undefined;
    updateField[`social.${provider}AccessToken`] = undefined;

    const user = await User.findByIdAndUpdate(
      userId,
      { $unset: updateField },
      { new: true },
    );

    if (!user) {
      return res.status(404).json({ error: "User not found" });
    }

    res.json({
      message: `${provider} account disconnected successfully`,
      user: {
        _id: user._id,
        email: user.email,
        social: user.social,
      },
    });
  } catch (error) {
    console.error("Social disconnect error:", error);
    res.status(500).json({ error: "Failed to disconnect social account" });
  }
});

// ==================== PASSWORD RESET ROUTES ====================

// Rate limiting for password reset requests
const passwordResetLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 3, // limit each IP to 3 requests per windowMs
  message: {
    error: "Too many password reset requests",
    message: "Please wait 15 minutes before trying again",
  },
  standardHeaders: true,
  legacyHeaders: false,
});

// Forgot Password - Request password reset
router.post(
  "/forgot-password",
  passwordResetLimiter,
  [
    body("identifier")
      .notEmpty()
      .withMessage("Email or mobile number is required")
      .isLength({ min: 3 })
      .withMessage("Identifier must be at least 3 characters long"),
  ],
  async (req, res) => {
    try {
      // console.log("============called ");
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({
          error: "Validation failed",
          details: errors.array(),
        });
      }

      const { identifier } = req.body;

      // Determine if identifier is email or mobile
      const isEmail = identifier.includes("@");
      let user;

      if (isEmail) {
        user = await User.findOne({ email: identifier.toLowerCase() });
      } else {
        // Use phone utilities for mobile number lookup
        user = await findUserByPhone(User, identifier);
      }

      if (!user) {
        // Don't reveal if user exists or not for security
        return res.status(404).json({
          message: "Please enter a registered email.",
        });
      }

      // Check if user has made too many reset attempts recently
      if (user.passwordReset.attempts >= 5) {
        const timeSinceLastRequest =
          Date.now() - user.passwordReset.lastRequest.getTime();
        if (timeSinceLastRequest < 60 * 60 * 1000) {
          // 1 hour
          return res.status(429).json({
            error: "Too many reset attempts",
            message:
              "Please wait 1 hour before requesting another password reset",
          });
        }
        // Reset attempts if more than 1 hour has passed
        user.passwordReset.attempts = 0;
      }

      // Generate reset token
      const resetToken = user.generatePasswordResetToken();
      user.passwordReset.attempts += 1;

      await user.save();

      // Send reset instructions based on identifier type
      if (isEmail) {
        // Send email with reset link
        try {
          // The reset page must belong to the same environment as this API.
          // A hard-coded production URL caused UAT/local tokens to be submitted
          // to a different backend and rejected immediately.
          const resetUrl = new URL(
            "/reset-password",
            config.PASSWORD_RESET_CLIENT_URL,
          );
          resetUrl.searchParams.set("token", resetToken);

          // Send password reset email
          await sendPasswordResetEmail(
            user.email,
            resetUrl.toString(),
            user.firstName || "User",
          );

          res.json({
            message:
              "Password reset instructions have been sent to your email address",
            resetUrl:
              process.env.NODE_ENV === "development"
                ? resetUrl.toString()
                : undefined,
          });
        } catch (emailError) {
          console.error("Email sending error:", emailError);
          // Clear the token if email fails
          user.clearPasswordResetToken();
          await user.save();

          res.status(500).json({
            error: "Failed to send reset email",
            message: "Please try again later or contact support",
          });
        }
      } else {
        // Send SMS with reset code (simplified version)
        try {
          // In production, integrate with Twilio or similar service
          // console.log("Password reset SMS would be sent to:", user.mobile);
          // console.log("Reset token:", resetToken);

          res.json({
            message: "Password reset code has been sent to your mobile number",
            resetToken:
              process.env.NODE_ENV === "development" ? resetToken : undefined,
          });
        } catch (smsError) {
          console.error("SMS sending error:", smsError);
          // Clear the token if SMS fails
          user.clearPasswordResetToken();
          await user.save();

          res.status(500).json({
            error: "Failed to send reset SMS",
            message: "Please try again later or contact support",
          });
        }
      }
    } catch (error) {
      console.error("Forgot password error:", error);
      res.status(500).json({
        error: "Server error",
        message:
          "Failed to process password reset request. Please try again later.",
      });
    }
  },
);

// Verify Reset Token
router.get("/verify-reset-token/:token", async (req, res) => {
  try {
    const { token } = req.params;

    if (!token) {
      return res.status(400).json({
        error: "Reset token is required",
      });
    }

    // Find user with this reset token
    const crypto = require("crypto");
    const hashedToken = crypto.createHash("sha256").update(token).digest("hex");

    const user = await User.findOne({
      "passwordReset.token": hashedToken,
      "passwordReset.expires": { $gt: new Date() },
    });

    if (!user) {
      return res.status(400).json({
        error: "Invalid or expired reset token",
        message:
          "The password reset link has expired or is invalid. Please request a new one.",
      });
    }

    res.json({
      message: "Reset token is valid",
      valid: true,
    });
  } catch (error) {
    console.error("Token verification error:", error);
    res.status(500).json({
      error: "Server error",
      message: "Failed to verify reset token",
    });
  }
});

// Reset Password
router.post(
  "/reset-password",
  [
    body("token").notEmpty().withMessage("Reset token is required"),
    body("newPassword")
      .isLength({ min: 8 })
      .withMessage("Password must be at least 8 characters long")
      .matches(
        /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])[A-Za-z\d@$!%*?&]/,
      )
      .withMessage(
        "Password must contain at least one uppercase letter, one lowercase letter, one number, and one special character",
      ),
  ],
  async (req, res) => {
    try {
      const errors = validationResult(req);
      // console.log(errors);
      if (!errors.isEmpty()) {
        return res.status(400).json({
          error: "Validation failed",
          details: errors.array(),
        });
      }

      const { token, newPassword } = req.body;

      // Find user with this reset token
      const crypto = require("crypto");
      const hashedToken = crypto
        .createHash("sha256")
        .update(token)
        .digest("hex");

      const user = await User.findOne({
        "passwordReset.token": hashedToken,
        "passwordReset.expires": { $gt: new Date() },
      });

      if (!user) {
        return res.status(400).json({
          error: "Invalid or expired reset token",
          message:
            "The password reset link has expired or is invalid. Please request a new one.",
        });
      }

      // Check new password is not the same as old password
      const isSamePassword = await user.comparePassword(newPassword);
      if (isSamePassword) {
        return res.status(400).json({
          error: "Password not changed",
          message: "New password cannot be the same as your current password. Please choose a different password.",
        });
      }

      // Update password
      user.password = newPassword;
      user.clearPasswordResetToken();

      await user.save();

      // Log the password change for security
      // console.log(
      //   `Password reset completed for user: ${user.email || user.mobile}`
      // );

      res.json({
        message:
          "Password has been reset successfully. You can now login with your new password.",
        success: true,
      });
    } catch (error) {
      console.error("Password reset error:", error);
      res.status(500).json({
        error: "Server error",
        message: "Failed to reset password. Please try again later.",
      });
    }
  },
);

module.exports = router;
