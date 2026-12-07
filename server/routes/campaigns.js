const express = require('express');
const router = express.Router();
const {
  getCampaigns,
  getCampaignById,
  createCampaign,
  updateCampaign,
  deleteCampaign,
  previewCampaign,
  sendTestEmail,
  sendCampaignBlast,
  uploadCampaignBanner
} = require('../controllers/campaignController');
const { auth } = require('../middleware/auth');
const admin = require('../middleware/admin');
const upload = require('../middleware/upload');
const { validateUploadedImages } = require('../middleware/upload');
const { adminLimiter, uploadLimiter, createConcurrencyLimiter } = require('../middleware/rateLimiter');

// All campaign routes are protected by auth, admin, and admin rate limits
router.use(auth, admin, adminLimiter);

router.get('/admin', getCampaigns);
router.post('/admin', createCampaign);
router.post('/admin/upload-banner', uploadLimiter, upload.single('banner'), validateUploadedImages, uploadCampaignBanner);
router.post('/admin/preview', previewCampaign);
router.post('/admin/test', createConcurrencyLimiter({ name: 'camp-test', maxConcurrent: 2 }), sendTestEmail);
router.post('/admin/send/:id', createConcurrencyLimiter({ name: 'camp-blast', maxConcurrent: 1 }), sendCampaignBlast);
router.get('/admin/:id', getCampaignById);
router.put('/admin/:id', updateCampaign);
router.delete('/admin/:id', deleteCampaign);

module.exports = router;
