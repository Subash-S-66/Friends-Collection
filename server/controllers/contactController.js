const Inquiry = require('../models/Inquiry');
const { normalizeEmail, normalizePhone, parsePagination } = require('../utils/securityHelpers');
const {
  sendContactInquiryToBusinessEmail,
  sendContactInquiryConfirmationToUserEmail
} = require('../utils/emailService');

// @desc    Submit contact / styling / product inquiry request
// @route   POST /api/contact
// @access  Public
exports.submitInquiry = async (req, res, next) => {
  try {
    const { name, email, phone, subject, message } = req.body;

    if (!name || !String(name).trim()) {
      return res.status(400).json({ success: false, message: 'Please provide your name.' });
    }

    const emailNorm = normalizeEmail(email);
    if (!emailNorm.valid) {
      return res.status(400).json({ success: false, message: 'Please provide a valid email address so we can confirm your request.' });
    }

    let cleanPhone = '';
    if (phone && String(phone).trim()) {
      const pNorm = normalizePhone(phone);
      if (!pNorm.valid) {
        return res.status(400).json({ success: false, message: pNorm.error });
      }
      cleanPhone = pNorm.phone10;
    }

    if (!message || !String(message).trim()) {
      return res.status(400).json({ success: false, message: 'Please provide your message or inquiry details.' });
    }
    const cleanName = String(name).trim().slice(0, 100);
    const cleanSubject = String(subject || 'General Inquiry').trim().slice(0, 150);
    const cleanMessage = String(message).trim().slice(0, 2000);

    // Save inquiry to database if connected
    let savedInquiry = null;
    const mongoose = require('mongoose');
    if (mongoose.connection.readyState === 1) {
      try {
        savedInquiry = await Inquiry.create({
          name: cleanName,
          email: emailNorm.email,
          phone: cleanPhone,
          subject: cleanSubject,
          message: cleanMessage,
          metadata: {
            ip: String(req.ip || '').slice(0, 64),
            userAgent: String(req.headers['user-agent'] || '').slice(0, 200)
          }
        });
      } catch (dbErr) {
        console.warn('⚠️ [Contact Controller] Could not persist inquiry to MongoDB:', dbErr.message);
      }
    }

    const inquiryData = {
      inquiryId: savedInquiry?.inquiryId || `INQ-${new Date().toISOString().slice(2, 10).replace(/-/g, '')}-${Math.floor(1000 + Math.random() * 9000)}`,
      name: cleanName,
      email: emailNorm.email,
      phone: cleanPhone,
      subject: cleanSubject,
      message: cleanMessage,
      createdAt: savedInquiry?.createdAt || new Date()
    };

    // 1. Send notification email to boutique business email
    const businessResult = await sendContactInquiryToBusinessEmail({ inquiry: inquiryData });

    // 2. Send receipt acknowledgment email to sender
    const userResult = await sendContactInquiryConfirmationToUserEmail({ inquiry: inquiryData });

    const isAdminRequester = req.user && req.user.role === 'admin';

    return res.status(200).json({
      success: true,
      message: 'Thank you! Your request has been safely received. A confirmation email has been dispatched to your inbox and our store team.',
      inquiry: inquiryData,
      previews: {
        userEmail: {
          to: userResult?.to || inquiryData.email,
          subject: userResult?.subject || `✨ We've Received Your Request #${inquiryData.inquiryId} - Friends Collections`,
          html: userResult?.html || '',
          previewUrl: userResult?.previewUrl || null,
          messageId: userResult?.messageId
        },
        ...(isAdminRequester ? {
          businessEmail: {
            to: businessResult?.to || process.env.SUPPORT_EMAIL || 'friends.collection.support@gmail.com',
            subject: businessResult?.subject || `📩 [New Request #${inquiryData.inquiryId}] ${inquiryData.subject} from ${inquiryData.name}`,
            html: businessResult?.html || '',
            previewUrl: businessResult?.previewUrl || null,
            messageId: businessResult?.messageId
          }
        } : {})
      }
    });
  } catch (error) {
    console.error('❌ [Contact Controller Error]:', error);
    next(error);
  }
};

// @desc    Get all inquiries (Admin only)
// @route   GET /api/contact
// @access  Private/Admin
exports.getInquiries = async (req, res, next) => {
  try {
    const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 20, maxLimit: 100 });

    const query = {};
    if (req.query.status && ['new', 'read', 'replied', 'resolved'].includes(String(req.query.status))) {
      query.status = String(req.query.status);
    }

    const [inquiries, total] = await Promise.all([
      Inquiry.find(query).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      Inquiry.countDocuments(query)
    ]);

    res.status(200).json({
      success: true,
      data: inquiries,
      pagination: {
        page,
        limit,
        total,
        pages: Math.ceil(total / limit)
      }
    });
  } catch (error) {
    next(error);
  }
};
