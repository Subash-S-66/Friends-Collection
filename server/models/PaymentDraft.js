const mongoose = require('mongoose');

const paymentDraftItemSchema = new mongoose.Schema({
  product: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true },
  title: { type: String, required: true },
  price: { type: Number, required: true },
  size: { type: String, default: '' },
  color: { type: String, default: '' },
  quantity: { type: Number, required: true, min: 1 },
  image: { type: String, default: '' },
  gstRate: { type: Number, default: null },
  gstAmount: { type: Number, default: 0 },
  isSpecificGst: { type: Boolean, default: false }
}, { _id: false });

const paymentDraftSchema = new mongoose.Schema({
  razorpayOrderId: {
    type: String,
    required: true,
    unique: true,
    index: true
  },
  items: [paymentDraftItemSchema],
  customer: {
    name: { type: String, required: [true, 'Customer name is required'], trim: true },
    phone: {
      type: String,
      required: [true, 'Customer mobile number is mandatory to place an order'],
      trim: true,
      match: [/^[6-9]\d{9}$/, 'Please enter a valid 10-digit Indian mobile number']
    },
    secondaryPhone: { type: String, default: '' },
    email: {
      type: String,
      required: [true, 'Customer email address is mandatory to place an order'],
      trim: true,
      lowercase: true,
      match: [/^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/, 'Please enter a valid email address']
    },
    gstNumber: { type: String, trim: true, uppercase: true, default: '' },
    address: {
      street: { type: String, required: true },
      city: { type: String, required: true },
      state: { type: String, required: true },
      pincode: { type: String, required: true }
    }
  },
  user: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  },
  totalAmount: {
    type: Number,
    required: true
  },
  shippingCharge: {
    type: Number,
    default: 0
  },
  gstRate: {
    type: Number,
    default: 0
  },
  gstAmount: {
    type: Number,
    default: 0
  },
  grandTotalPaise: {
    type: Number,
    required: true
  },
  sessionId: {
    type: String,
    default: ''
  },
  saveAddress: {
    type: Boolean,
    default: false
  },
  status: {
    type: String,
    enum: ['pending', 'processing', 'completed', 'failed'],
    default: 'pending'
  },
  processingStartedAt: {
    type: Date,
    default: null
  },
  idempotencyKey: {
    type: String,
    trim: true,
    default: ''
  },
  addressFingerprint: {
    type: String,
    default: ''
  },
  failureReason: {
    type: String,
    default: ''
  },
  razorpayPaymentId: {
    type: String,
    default: ''
  },
  createdAt: {
    type: Date,
    default: Date.now,
    expires: 1800 // Automatically expire from MongoDB after 30 minutes
  }
});

module.exports = mongoose.model('PaymentDraft', paymentDraftSchema);
