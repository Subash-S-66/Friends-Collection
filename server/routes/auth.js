const express = require('express');
const router = express.Router();
const { body } = require('express-validator');
const {
  register,
  login,
  googleAuth,
  getMe,
  updateProfile,
  addAddress,
  updateAddress,
  deleteAddress,
  requestVerificationToken,
  verifyTokenAndLogin,
  verifyEmailToken,
  resendVerification,
  forgotPasswordRequest,
  forgotPasswordVerify,
  requestEmailChange,
  verifyEmailChange,
  cancelEmailChange,
  logout,
  logoutAll
} = require('../controllers/authController');
const { auth } = require('../middleware/auth');
const {
  registerLimiter,
  loginLimiter,
  loginIpLimiter,
  otpSendLimiter,
  otpSendIpHourlyLimiter,
  otpSendIpDailyLimiter,
  otpVerifyLimiter,
  otpVerifyIpLimiter,
  forgotPasswordLimiter,
  passwordResetLimiter,
  profileUpdateLimiter
} = require('../middleware/rateLimiter');
const securityConfig = require('../config/securityConfig');

router.post(
  '/register',
  registerLimiter,
  otpSendIpHourlyLimiter,
  [
    body('name').isString().trim().isLength({ min: 1, max: 100 }).withMessage('Name is required (max 100 characters)'),
    body('email').isString().trim().isEmail().toLowerCase().withMessage('Valid email is required'),
    body('password')
      .isString()
      .isLength({ min: securityConfig.auth.minPasswordLength, max: securityConfig.auth.maxPasswordLength })
      .withMessage(`Password must be ${securityConfig.auth.minPasswordLength}-${securityConfig.auth.maxPasswordLength} characters`)
  ],
  register
);

router.post(
  '/login',
  loginIpLimiter,
  loginLimiter,
  [
    body('email').isString().trim().notEmpty().withMessage('Valid email or username is required'),
    body('password')
      .isString()
      .notEmpty()
      .isLength({ max: securityConfig.auth.maxPasswordLength })
      .withMessage('Password is required')
  ],
  login
);

// Google OAuth Sign-In / Sign-Up
router.post('/google', loginIpLimiter, loginLimiter, googleAuth);

// Passwordless 6-digit login code (OTP)
router.post('/request-token', otpSendIpHourlyLimiter, otpSendIpDailyLimiter, otpSendLimiter, requestVerificationToken);
router.post('/verify-token', otpVerifyIpLimiter, otpVerifyLimiter, verifyTokenAndLogin);

// Account verification routes
router.post('/verify-email-token', otpVerifyIpLimiter, otpVerifyLimiter, verifyEmailToken);
router.post('/resend-verification', otpSendIpHourlyLimiter, otpSendIpDailyLimiter, otpSendLimiter, resendVerification);

// Forgot password routes
router.post('/forgot-password-request', forgotPasswordLimiter, otpSendIpHourlyLimiter, otpSendIpDailyLimiter, otpSendLimiter, forgotPasswordRequest);
router.post('/forgot-password-verify', otpVerifyIpLimiter, passwordResetLimiter, forgotPasswordVerify);

router.get('/me', auth, getMe);
router.post('/logout', logout);
router.post('/logout-all', auth, logoutAll);
router.put('/profile', auth, profileUpdateLimiter, updateProfile);
router.post('/request-email-change', auth, otpSendIpHourlyLimiter, otpSendLimiter, requestEmailChange);
router.post('/verify-email-change', auth, otpVerifyLimiter, verifyEmailChange);
router.post('/cancel-email-change', auth, cancelEmailChange);
router.post('/address', auth, profileUpdateLimiter, addAddress);
router.put('/address/:id', auth, profileUpdateLimiter, updateAddress);
router.delete('/address/:id', auth, profileUpdateLimiter, deleteAddress);

module.exports = router;
