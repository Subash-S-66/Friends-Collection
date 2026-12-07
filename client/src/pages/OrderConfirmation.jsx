import { useEffect, useState } from 'react';
import { useParams, useLocation, Link } from 'react-router-dom';
import {
  HiCheckCircle,
  HiOutlineShoppingBag,
  HiOutlineLocationMarker,
  HiOutlinePhone,
  HiArrowRight,
  HiOutlineDownload,
  HiOutlineTruck,
  HiOutlineClipboardCopy,
  HiOutlineClock,
  HiOutlineSparkles,
  HiOutlinePrinter,
  HiOutlineShieldCheck
} from 'react-icons/hi';
import { FaWhatsapp } from 'react-icons/fa';
import toast from 'react-hot-toast';
import API from '../utils/api';
import { useConfirm } from '../context/ConfirmContext';
import { formatPrice, getImageUrl, handleImageError } from '../utils/formatters';
import InvoiceView from '../components/InvoiceView';

const OrderConfirmation = () => {
  const { orderId } = useParams();
  const location = useLocation();
  const { confirmDownload } = useConfirm();
  const [order, setOrder] = useState(location.state?.order || null);
  const [loading, setLoading] = useState(!order);
  const [fetchError, setFetchError] = useState('');
  const [showInvoice, setShowInvoice] = useState(false);
  const [downloadingPdf, setDownloadingPdf] = useState(false);

  useEffect(() => {
    if (!order && orderId) {
      setFetchError('');
      API.get(`/orders/track/${orderId}`)
        .then((res) => setOrder(res.data))
        .catch((err) => {
          console.error('Track order error:', err);
          setFetchError(err.response?.data?.message || 'Unable to load order details. Please check your Order Reference.');
        })
        .finally(() => setLoading(false));
    }
  }, [orderId, order]);

  // Calculate Expected Delivery Range (3 to 6 business days from order placement)
  const getExpectedDeliveryRange = (orderDate) => {
    const d = new Date(orderDate || Date.now());
    const start = new Date(d);
    start.setDate(d.getDate() + 3);
    const end = new Date(d);
    end.setDate(d.getDate() + 6);

    const startStr = start.toLocaleDateString('en-IN', {
      day: 'numeric',
      month: 'short'
    });
    const endStr = end.toLocaleDateString('en-IN', {
      day: 'numeric',
      month: 'short',
      year: 'numeric'
    });

    return `${startStr} – ${endStr}`;
  };

  const handleCopyOrderId = () => {
    const idToCopy = order?.orderId || orderId;
    if (idToCopy) {
      navigator.clipboard.writeText(idToCopy);
      toast.success('Order Reference copied to clipboard!', { icon: '📋' });
    }
  };

  const handleDownloadPdf = async () => {
    if (!order?.orderId || downloadingPdf) return;
    const phoneParam = order.customer?.phone ? `?phone=${encodeURIComponent(order.customer.phone)}` : '';
    setDownloadingPdf(true);
    try {
      await confirmDownload({
        title: 'Download Tax Invoice',
        message: `Would you like to generate and download the authentic Tax Invoice PDF for Order #${order.orderId}?`,
        orderId: order.orderId,
        downloadUrl: `/api/orders/${order.orderId}/invoice.pdf${phoneParam}`,
        fileName: `Invoice-${order.orderId}.pdf`,
        details: `Friends Collections • Order #${order.orderId}`
      });
    } finally {
      setDownloadingPdf(false);
    }
  };

  if (loading) {
    return (
      <div className="min-h-screen bg-cream flex flex-col items-center justify-center p-4">
        <div className="w-12 h-12 border-4 border-accent-300 border-t-primary rounded-full animate-spin mb-4" />
        <span className="text-xs uppercase font-bold tracking-widest text-neutral-500">
          Loading your order confirmation...
        </span>
      </div>
    );
  }

  const effectiveOrderId = order?.orderId || orderId;
  const deliveryRange = order?.expectedDeliveryDate || order?.tracking?.estimatedDelivery || getExpectedDeliveryRange(order?.createdAt);
  const isPaid = order?.paymentStatus === 'paid';
  const grandTotal = (Number(order?.totalAmount) || 0) + (Number(order?.shippingCharge) || 0);
  const effectiveGstRate = typeof order?.gstRate === 'number' ? order.gstRate : 5;
  const subtotal = Number(order?.totalAmount || 0);
  const estimatedGst = order?.gstAmount !== undefined && order?.gstAmount !== null && Number(order?.gstAmount) > 0
    ? Number(order.gstAmount)
    : (effectiveGstRate > 0 ? Math.round((subtotal - (subtotal / (1 + effectiveGstRate / 100))) * 100) / 100 : 0);
  const taxableSubtotal = Math.max(0, Math.round((subtotal - estimatedGst) * 100) / 100);

  const whatsappMessage = encodeURIComponent(
    `Hello Friends Collections! I placed an order with Order ID #${effectiveOrderId}. Please confirm my order details.`
  );

  // Stepper milestones: Only show confirmed when admin actually sets status to confirmed, shipped, or delivered
  const isConfirmedByAdmin = order?.status === 'confirmed' || order?.status === 'shipped' || order?.status === 'delivered';
  const isShippedByAdmin = order?.status === 'shipped' || order?.status === 'delivered';
  const isDelivered = order?.status === 'delivered';

  const steps = [
    { 
      key: 'placed', 
      label: 'Order Placed', 
      desc: 'Received at Boutique', 
      done: true 
    },
    { 
      key: 'confirmed', 
      label: 'Confirmed & Packaged', 
      desc: isConfirmedByAdmin ? 'Inspected & Packaged' : 'Awaiting Boutique Confirmation', 
      done: isConfirmedByAdmin 
    },
    { 
      key: 'shipped', 
      label: 'Dispatched / In Transit', 
      desc: order?.tracking?.courier ? `Courier: ${order.tracking.courier}` : 'Express Courier Dispatch', 
      done: isShippedByAdmin 
    },
    { 
      key: 'delivered', 
      label: 'Delivered', 
      desc: 'At Your Doorstep', 
      done: isDelivered 
    }
  ];

  if (fetchError && !order) {
    return (
      <div className="min-h-screen bg-cream py-16 flex items-center justify-center px-4">
        <div className="max-w-md w-full bg-white rounded-3xl p-8 border border-red-200 shadow-card text-center space-y-4">
          <h1 className="font-serif text-2xl font-bold text-neutral-900">Order Lookup Unavailable</h1>
          <p className="text-xs sm:text-sm text-neutral-600">{fetchError}</p>
          <div className="flex justify-center gap-3 pt-2">
            <Link to="/account" className="px-5 py-2.5 rounded-xl bg-primary text-white text-xs font-bold">
              Go to My Orders
            </Link>
            <Link to="/shop" className="px-5 py-2.5 rounded-xl border border-neutral-300 text-neutral-700 text-xs font-bold">
              Continue Shopping
            </Link>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-cream py-10 sm:py-16">
      <div className="max-w-4xl mx-auto px-4 sm:px-6 space-y-6">
        
        {/* Main Success Hero Card */}
        <div className="bg-white rounded-3xl p-6 sm:p-10 border border-accent-100 shadow-card text-center space-y-6 relative overflow-hidden">
          {/* Subtle Royal Background Accent */}
          <div className="absolute top-0 left-0 right-0 h-2.5 bg-gradient-to-r from-primary via-accent to-primary" />
          
          {/* Animated Celebration Badge */}
          <div className="relative inline-block mx-auto">
            <div className="w-20 h-20 sm:w-24 sm:h-24 rounded-full bg-emerald-50 text-emerald-600 flex items-center justify-center shadow-inner border border-emerald-200">
              <HiCheckCircle className="w-12 h-12 sm:w-14 sm:h-14 animate-scale-up" />
            </div>
            <span className="absolute -bottom-1 -right-1 p-1.5 rounded-full bg-accent text-white shadow-md">
              <HiOutlineSparkles className="w-4 h-4" />
            </span>
          </div>

          {/* Heading & Thank You Message */}
          <div className="space-y-2 max-w-xl mx-auto">
            <span className="text-[11px] font-bold uppercase tracking-widest text-emerald-800 bg-emerald-50 px-3.5 py-1 rounded-full border border-emerald-200 inline-block">
              ✦ Order Placed & Received Successfully ✦
            </span>
            <h1 className="font-serif text-2xl sm:text-4xl font-bold text-neutral-900 leading-tight">
              Thank You for Shopping with Us!
            </h1>
            <p className="text-xs sm:text-sm text-neutral-600 leading-relaxed">
              Dear <strong className="text-neutral-900">{order?.customer?.name || 'Customer'}</strong>, your order has been placed and received. Our boutique artisans will confirm your order and pack your garments with supreme care.
            </p>
          </div>

          {/* Order ID Reference Pill with 1-Click Copy */}
          <div className="inline-flex flex-wrap items-center justify-center gap-2 px-5 py-2.5 rounded-2xl bg-cream-dark/60 border border-accent-200 text-xs sm:text-sm">
            <span className="text-neutral-500 font-medium">Order Reference:</span>
            <span className="font-mono font-bold text-primary text-base sm:text-lg">{effectiveOrderId}</span>
            <button
              onClick={handleCopyOrderId}
              type="button"
              className="ml-1 p-1 rounded-lg text-accent-700 hover:text-primary hover:bg-white/80 transition-colors"
              title="Copy Order Reference"
            >
              <HiOutlineClipboardCopy className="w-4 h-4" />
            </button>
          </div>

          {/* Expected Delivery Date Range Banner */}
          <div className="bg-gradient-to-r from-cream via-cream-light to-cream rounded-2xl border border-accent-200/80 p-4 sm:p-5 text-left flex flex-col sm:flex-row sm:items-center justify-between gap-4 shadow-xs">
            <div className="flex items-center gap-3.5">
              <div className="w-12 h-12 rounded-2xl bg-primary text-accent-300 flex items-center justify-center shrink-0 shadow-sm">
                <HiOutlineTruck className="w-6 h-6" />
              </div>
              <div>
                <span className="text-[10px] font-bold uppercase tracking-wider text-accent-800 block">
                  Estimated Arrival Window
                </span>
                <span className="font-numeric text-lg sm:text-xl font-extrabold text-neutral-900 block tracking-tight">
                  {deliveryRange}
                </span>
                <span className="text-[11px] text-neutral-500">
                  Standard Boutique Express • Hand-packaged with care
                </span>
              </div>
            </div>

            <div className="sm:text-right">
              <span className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold ${
                isPaid
                  ? 'bg-emerald-100 text-emerald-800 border border-emerald-200'
                  : 'bg-amber-100 text-amber-800 border border-amber-200'
              }`}>
                {isPaid ? <HiOutlineShieldCheck className="w-4 h-4" /> : <HiOutlineClock className="w-4 h-4" />}
                <span>{isPaid ? 'Paid Online via Razorpay' : 'Pay at Delivery (COD)'}</span>
              </span>
              {order?.paymentDetails?.razorpayPaymentId && (
                <span className="block text-[10px] font-mono text-neutral-400 mt-1">
                  Txn: {order.paymentDetails.razorpayPaymentId}
                </span>
              )}
            </div>
          </div>

          {/* Cancellation / Refund Notice */}
          {(order?.status === 'cancelled' || order?.paymentStatus === 'refund_processing' || order?.paymentStatus === 'refunded') && (
            <div className={`p-4 rounded-2xl text-left border text-xs space-y-1 ${
              order?.paymentStatus === 'refunded'
                ? 'bg-neutral-100 border-neutral-300 text-neutral-800'
                : order?.paymentStatus === 'refund_processing'
                ? 'bg-amber-50 border-amber-300 text-amber-950'
                : 'bg-red-50 border-red-200 text-red-900'
            }`}>
              <div className="flex items-center gap-2 font-bold text-sm">
                <span>{order?.paymentStatus === 'refunded' ? 'Refunded' : (order?.paymentStatus === 'refund_processing' ? `Item is cancelled and refund is processing with ID: ${order?.paymentDetails?.refundId || order?.orderId}` : 'Item is cancelled')}</span>
              </div>
              <p className="text-[11px] opacity-85">
                {order?.paymentStatus === 'refunded'
                  ? 'Payment has been successfully refunded to your original payment account.'
                  : order?.paymentStatus === 'refund_processing'
                  ? 'Your refund is under process with the banking network (5 to 7 working days).'
                  : 'This order was cancelled.'}
              </p>
            </div>
          )}

          {/* Interactive Fulfillment Timeline Stepper */}
          <div className="pt-2 text-left">
            <div className="flex items-center justify-between mb-3">
              <span className="text-xs font-bold uppercase tracking-wider text-neutral-700">
                Live Fulfillment Progress
              </span>
              <Link
                to={`/account?tab=track&orderId=${effectiveOrderId}`}
                className="text-xs font-semibold text-primary hover:text-primary-light flex items-center gap-1 transition-colors"
              >
                <span>Full Tracking Page</span>
                <HiArrowRight className="w-3.5 h-3.5" />
              </Link>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
              {steps.map((st, i) => (
                <div
                  key={st.key}
                  className={`p-3 rounded-2xl border text-xs transition-all ${
                    st.done
                      ? 'bg-emerald-50/60 border-emerald-200 text-emerald-900 shadow-xs'
                      : 'bg-neutral-50 border-neutral-200 text-neutral-400'
                  }`}
                >
                  <div className="flex items-center gap-2 mb-1">
                    <span className={`w-5 h-5 rounded-full flex items-center justify-center text-[10px] font-bold ${
                      st.done ? 'bg-emerald-600 text-white' : 'bg-neutral-200 text-neutral-600'
                    }`}>
                      {st.done ? '✓' : i + 1}
                    </span>
                    <span className="font-bold text-[11px] truncate">{st.label}</span>
                  </div>
                  <p className="text-[10px] text-neutral-500 line-clamp-1">{st.desc}</p>
                </div>
              ))}
            </div>
          </div>

          {/* Order Details Grid */}
          {order && (
            <div className="text-left bg-cream-light p-5 sm:p-6 rounded-2xl border border-accent-100 space-y-5">
              {/* Customer & Delivery Address */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pb-4 border-b border-accent-200/50 text-xs text-neutral-700">
                <div>
                  <span className="font-bold text-neutral-900 block mb-1 flex items-center gap-1.5">
                    <HiOutlineLocationMarker className="w-4 h-4 text-primary" />
                    <span>Delivering to:</span>
                  </span>
                  <p className="font-semibold text-sm text-neutral-900">{order.customer?.name}</p>
                  <p className="text-neutral-600 mt-0.5">{order.customer?.address?.street}</p>
                  <p className="text-neutral-600">
                    {order.customer?.address?.city}, {order.customer?.address?.state} - {order.customer?.address?.pincode}
                  </p>
                </div>

                <div>
                  <span className="font-bold text-neutral-900 block mb-1 flex items-center gap-1.5">
                    <HiOutlinePhone className="w-4 h-4 text-primary" />
                    <span>Contact Details:</span>
                  </span>
                  <p className="font-medium text-neutral-800">
                    Primary: +91 {order.customer?.phone}
                  </p>
                  {order.customer?.secondaryPhone && (
                    <p className="text-neutral-600 text-[11px] mt-0.5">
                      Alternate: +91 {order.customer.secondaryPhone}
                    </p>
                  )}
                  {order.customer?.email && (
                    <p className="text-neutral-500 mt-1">
                      Email: {order.customer.email}
                    </p>
                  )}
                  {(order.customer?.gstNumber || order.gstNumber) && (
                    <div className="mt-2 pt-2 border-t border-accent-200/50">
                      <span className="text-[10px] uppercase font-bold text-neutral-500 block">Customer GSTIN:</span>
                      <span className="font-mono font-bold text-xs text-primary bg-primary/5 px-2 py-0.5 rounded border border-primary/20 inline-block mt-0.5">
                        {order.customer?.gstNumber || order.gstNumber}
                      </span>
                    </div>
                  )}
                  <p className="text-[11px] mt-2 font-medium">
                    {isConfirmedByAdmin ? (
                      <span className="text-emerald-800">✉️ Order confirmed & Tax Invoice PDF dispatched to email.</span>
                    ) : (
                      <span className="text-neutral-500">✉️ Tax Invoice & confirmation email will be dispatched once our boutique team confirms your order.</span>
                    )}
                  </p>
                </div>
              </div>

              {/* Items List */}
              <div className="space-y-3">
                <span className="font-bold text-xs uppercase tracking-wider text-neutral-600 block">
                  Items in this order ({order.items?.length || 0}):
                </span>
                <div className="divide-y divide-neutral-200/60 max-h-60 overflow-y-auto pr-1">
                  {order.items?.map((item, idx) => (
                    <div key={idx} className="py-2.5 first:pt-0 flex items-center justify-between text-xs gap-3">
                      <div className="flex items-center gap-3 min-w-0">
                        <img
                          src={getImageUrl(item.image)}
                          alt={item.title}
                          onError={handleImageError}
                          className="w-12 h-14 object-cover object-top rounded-xl border border-neutral-200 shrink-0"
                        />
                        <div className="min-w-0">
                          <p className="font-semibold text-neutral-900 truncate">{item.title}</p>
                          <p className="text-neutral-500 text-[11px]">
                            Qty: {item.quantity} {item.size && item.size.toLowerCase() !== 'no size' && `• Size: ${item.size}`} {item.color && `• Color: ${item.color}`}
                          </p>
                          <p className="text-neutral-400 text-[10px]">
                            Unit: <strong className="font-numeric">{formatPrice(item.price)}</strong>
                            {item.gstRate !== undefined && item.gstRate !== null && (
                              <span className="ml-2 font-bold text-amber-900 bg-amber-50 px-1.5 py-0.2 rounded border border-amber-200">
                                GST: {item.gstRate}%
                              </span>
                            )}
                          </p>
                        </div>
                      </div>
                      <span className="font-bold text-neutral-900 shrink-0 font-numeric">
                        {formatPrice(item.price * item.quantity)}
                      </span>
                    </div>
                  ))}
                </div>
              </div>

              {/* Financial Calculation Summary */}
              <div className="border-t border-accent-200/60 pt-4 space-y-1.5 text-xs text-neutral-700">
                <div className="flex items-center justify-between">
                  <span className="text-neutral-500">Items Subtotal:</span>
                  <span className="font-bold text-neutral-900 font-numeric">{formatPrice(order.totalAmount || 0)}</span>
                </div>
                {effectiveGstRate > 0 && (
                  <>
                    <div className="flex items-center justify-between text-[11px] text-neutral-500 pl-2 border-l-2 border-accent-300">
                      <span>Taxable Value (Excl. Tax):</span>
                      <span className="font-medium text-neutral-700 font-numeric">{formatPrice(taxableSubtotal)}</span>
                    </div>
                    <div className="flex items-center justify-between text-[11px] text-neutral-500 pl-2 border-l-2 border-accent-300">
                      <span>Estimated GST ({effectiveGstRate}%):</span>
                      <span className="font-medium text-neutral-700 font-numeric">{formatPrice(estimatedGst)}</span>
                    </div>
                  </>
                )}
                <div className="flex items-center justify-between">
                  <span className="text-neutral-500">Boutique Express Delivery:</span>
                  <span className="font-bold text-emerald-700 font-numeric">
                    {Number(order.shippingCharge || 0) === 0 ? 'FREE' : formatPrice(order.shippingCharge)}
                  </span>
                </div>
                <div className="border-t border-neutral-200 pt-2 flex items-center justify-between text-sm sm:text-base">
                  <div>
                    <span className="font-bold text-neutral-900 block">
                      {isPaid ? 'Total Amount Paid:' : 'Total Payable upon Delivery:'}
                    </span>
                    {effectiveGstRate > 0 && (
                      <span className="text-[11px] text-neutral-500 block font-normal">
                        (Inclusive of {effectiveGstRate}% GST & all taxes)
                      </span>
                    )}
                  </div>
                  <span className="font-numeric text-2xl sm:text-3xl font-extrabold text-primary tracking-tight">
                    {formatPrice(grandTotal)}
                  </span>
                </div>
              </div>
            </div>
          )}

          {/* Action CTAs */}
          <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
            {/* Direct 1-Click PDF Download */}
            {order && (
              <button
                type="button"
                onClick={handleDownloadPdf}
                disabled={downloadingPdf}
                className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-6 py-3.5 rounded-2xl bg-primary hover:bg-primary-light text-white font-bold text-xs sm:text-sm shadow-md transition-all active:scale-95 cursor-pointer disabled:opacity-50"
              >
                <HiOutlineDownload className="w-4 h-4 text-accent-300" />
                <span>{downloadingPdf ? 'Downloading PDF...' : 'Download Invoice PDF'}</span>
              </button>
            )}

            {/* View / Print Invoice in Modal */}
            {order && (
              <button
                type="button"
                onClick={() => setShowInvoice(true)}
                className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-5 py-3.5 rounded-2xl bg-white hover:bg-neutral-100 text-neutral-800 border border-neutral-200 font-semibold text-xs sm:text-sm shadow-xs transition-all cursor-pointer"
              >
                <HiOutlinePrinter className="w-4 h-4 text-neutral-600" />
                <span>Print Invoice</span>
              </button>
            )}

            {/* Direct WhatsApp Contact */}
            <a
              href={`https://wa.me/919500757024?text=${whatsappMessage}`}
              target="_blank"
              rel="noopener noreferrer"
              className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-5 py-3.5 rounded-2xl bg-emerald-600 hover:bg-emerald-700 text-white font-semibold text-xs sm:text-sm shadow-md transition-all"
            >
              <FaWhatsapp className="w-4 h-4" />
              <span>WhatsApp Support</span>
            </a>

            {/* Continue Shopping */}
            <Link
              to="/shop"
              className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-6 py-3.5 rounded-2xl bg-cream-dark/60 hover:bg-cream-dark text-neutral-900 border border-accent-200 font-semibold text-xs sm:text-sm shadow-xs transition-all"
            >
              <span>Continue Shopping</span>
              <HiArrowRight className="w-4 h-4" />
            </Link>
          </div>
        </div>

        {/* Printable Invoice Modal */}
        {order && (
          <InvoiceView
            order={order}
            isOpen={showInvoice}
            onClose={() => setShowInvoice(false)}
          />
        )}
      </div>
    </div>
  );
};

export default OrderConfirmation;
