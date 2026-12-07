const mongoose = require('mongoose');

const orderItemSchema = new mongoose.Schema({
  product: { type: mongoose.Schema.Types.ObjectId, ref: 'Product' },
  title: { type: String, required: true },
  price: { type: Number, required: true },
  size: { type: String, default: '' },
  color: { type: String, default: '' },
  quantity: { type: Number, required: true, min: 1 },
  image: { type: String, default: '' },
  gstRate: { type: Number, default: null },
  gstAmount: { type: Number, default: 0 },
  isSpecificGst: { type: Boolean, default: false }
});

const orderSchema = new mongoose.Schema({
  orderId: { type: String, unique: true },
  items: [orderItemSchema],
  customer: {
    name: { type: String, required: [true, 'Customer name is required'], trim: true },
    phone: {
      type: String,
      required: [true, 'Customer mobile number is mandatory to place an order'],
      trim: true,
      match: [/^[6-9]\d{9}$/, 'Please enter a valid 10-digit Indian mobile number']
    },
    secondaryPhone: { type: String, trim: true, default: '' },
    email: {
      type: String,
      required: [true, 'Customer email address is mandatory to place an order'],
      trim: true,
      lowercase: true,
      match: [/^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/, 'Please enter a valid email address']
    },
    gstNumber: { type: String, trim: true, uppercase: true, default: '' },
    address: {
      street: { type: String, required: [true, 'Street address is required'], trim: true },
      city: { type: String, required: [true, 'City is required'], trim: true },
      state: { type: String, required: [true, 'State is required'], trim: true },
      pincode: {
        type: String,
        required: [true, 'Postal pincode is required'],
        trim: true,
        match: [/^\d{6}$/, 'Please enter a valid 6-digit pincode']
      }
    }
  },
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  totalAmount: { type: Number, required: true },
  shippingCharge: { type: Number, default: 0 },
  gstRate: { type: Number, default: 0 },
  gstAmount: { type: Number, default: 0 },
  status: {
    type: String,
    enum: ['pending', 'yet_to_move', 'order_received', 'confirmed', 'shipped', 'delivered', 'cancelled'],
    default: 'order_received'
  },
  soldOutAutoRefund: { type: Boolean, default: false },
  cancellationReason: { type: String, default: '' },
  expectedDeliveryDate: { type: String, default: '' },
  paymentStatus: {
    type: String,
    enum: ['pending', 'payment_pending', 'paid', 'failed', 'refund_processing', 'refunded'],
    default: 'payment_pending'
  },
  paidAt: { type: Date },
  paymentNotes: { type: String, default: '' },
  notes: { type: String, default: '' },
  paymentMethod: { type: String, default: 'cod' },
  paymentDetails: {
    razorpayOrderId: { type: String, default: '' },
    razorpayPaymentId: { type: String, default: '' },
    razorpaySignature: { type: String, default: '' },
    refundId: { type: String, default: '' },
    refundAmount: { type: Number, default: 0 },
    refundStatus: { type: String, default: '' },
    refundArn: { type: String, default: '' },
    refundedAt: { type: Date }
  },
  tracking: {
    courier: { type: String, default: '' },
    trackingNumber: { type: String, default: '' },
    trackingUrl: { type: String, default: '' },
    estimatedDelivery: { type: String, default: '' },
    notes: { type: String, default: '' },
    statusHistory: [{
      status: { type: String },
      message: { type: String, default: '' },
      location: { type: String, default: '' },
      timestamp: { type: Date, default: Date.now }
    }]
  },
  securityAudit: {
    ipAddress: { type: String, default: '', select: false },
    userAgent: { type: String, default: '', select: false },
    riskScore: { type: Number, default: 0, select: false },
    riskReasons: { type: [String], default: [], select: false },
    addressFingerprint: { type: String, default: '', index: true },
    orderFingerprint: { type: String, default: '', index: true }
  },
  idempotencyKey: {
    type: String,
    trim: true,
    sparse: true,
    unique: true
  },
  codVerification: {
    otpVerified: { type: Boolean, default: false },
    manualReviewRequired: { type: Boolean, default: false },
    codConfirmed: { type: Boolean, default: false },
    codConfirmedAt: { type: Date },
    codConfirmedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    deliveryOutcome: {
      type: String,
      enum: ['none', 'delivered', 'rto', 'refused', 'cancelled'],
      default: 'none'
    },
    adminNotes: { type: String, default: '' }
  },
  stockRestored: {
    type: Boolean,
    default: false
  }
}, { timestamps: true });

const crypto = require('crypto');

/**
 * Generate a realistic, cryptographically random order ID (e.g. FC-8492-7163-9582)
 * Partitioned into clean 4-digit groups matching enterprise e-commerce standards.
 */
function generateSecureOrderId() {
  const p1 = crypto.randomInt(1000, 9999);
  const p2 = crypto.randomInt(1000, 9999);
  const p3 = crypto.randomInt(1000, 9999);
  return `FC-${p1}-${p2}-${p3}`;
}

orderSchema.pre('save', async function() {
  if (!this.orderId) {
    // If it's a Razorpay order, authoritatively use Razorpay's Order ID (e.g. order_PlQ8sXyz12345)
    if (this.paymentMethod === 'razorpay' && this.paymentDetails?.razorpayOrderId) {
      this.orderId = this.paymentDetails.razorpayOrderId;
      return;
    }

    // For Cash on Delivery (COD) or store orders, generate our unique Friends Collections order ID (e.g. FC-8492-7163-9582)
    let isUnique = false;
    let candidate = '';
    let attempts = 0;
    while (!isUnique && attempts < 10) {
      attempts++;
      candidate = generateSecureOrderId();
      const exists = await mongoose.model('Order').exists({ orderId: candidate });
      if (!exists) {
        isUnique = true;
      }
    }
    this.orderId = candidate || `FC-${Date.now().toString().slice(-8)}-${crypto.randomInt(1000, 9999)}`;
  }
});

orderSchema.index({ user: 1, createdAt: -1 });
orderSchema.index({ 'customer.phone': 1 });
orderSchema.index({ 'customer.email': 1 });
orderSchema.index({ status: 1, createdAt: -1 });
orderSchema.index({ paymentStatus: 1, createdAt: -1 });
orderSchema.index({ 'paymentDetails.razorpayPaymentId': 1 }, { sparse: true });
orderSchema.index({ 'paymentDetails.razorpayOrderId': 1 }, { sparse: true });

module.exports = mongoose.model('Order', orderSchema);
