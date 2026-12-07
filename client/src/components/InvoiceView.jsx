import { useRef, useState, useEffect } from 'react';
import {
  HiOutlinePrinter,
  HiOutlineDownload,
  HiOutlineX,
  HiOutlinePhone
} from 'react-icons/hi';
import API from '../utils/api';
import { useConfirm } from '../context/ConfirmContext';
import { formatPrice, getImageUrl } from '../utils/formatters';

export const DEFAULT_INVOICE_SETTINGS = {
  companyName: 'Friends Collections',
  tagline: 'Traditional Silk Sarees • Designer Kurtis • Lehengas • Kids Wear',
  invoiceTitle: 'TAX INVOICE & BILL OF SUPPLY',
  address: '7/4 Perambur High Road, 1st Cross St, Jamalia, Chennai – 600012',
  phone: '+91 95007 57024',
  email: 'friends.collection.support@gmail.com',
  gstin: '',
  gstPercentage: 5,
  authorizedSignatory: 'Authorized Signatory',
  signatorySubtitle: '',
  signatureImage: '',
  footerNote: 'Thank You for Shopping with Us!',
  terms: '7-Day Easy Exchange Policy on Unworn Items with Tags Intact.',
  notes: 'This is an authentic computer-generated Tax Invoice and requires no physical signature.',
  primaryColor: '#4A0E17',
  accentColor: '#C88A65'
};

const InvoiceView = ({
  order,
  isOpen = true,
  onClose,
  invoiceSettings: customSettings,
  asCard = false
}) => {
  const invoiceRef = useRef(null);
  const [fetchedSettings, setFetchedSettings] = useState(null);

  useEffect(() => {
    if (customSettings) return;
    let isMounted = true;
    API.get('/settings')
      .then((res) => {
        if (isMounted && res.data?.invoiceSettings) {
          setFetchedSettings(res.data.invoiceSettings);
        }
      })
      .catch((err) => console.warn('Could not load invoice settings:', err));
    return () => {
      isMounted = false;
    };
  }, [customSettings]);

  if (!isOpen || !order) return null;

  const inv = {
    ...DEFAULT_INVOICE_SETTINGS,
    ...(customSettings || fetchedSettings || {})
  };

  const handlePrint = () => {
    window.print();
  };

  const totalWithShipping = (order.totalAmount || 0) + (order.shippingCharge || 0);
  const invoiceDate = new Date(order.createdAt || Date.now()).toLocaleDateString('en-IN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric'
  });

  const isYetToMove = order.status === 'yet_to_move' || order.status === 'order_received' || order.status === 'pending';
  const isOrderReceived = isYetToMove;
  const isPaid = order.paymentStatus === 'paid';
  const isCancelled = order.status === 'cancelled';
  const isRefunded = order.paymentStatus === 'refunded' || order.paymentDetails?.refundStatus === 'processed';
  const isRefundProcessing = !isRefunded && (
    order.paymentStatus === 'refund_processing' ||
    order.paymentDetails?.refundStatus === 'pending' ||
    (isCancelled && (order.paymentStatus === 'refund_processing' || Boolean(order.paymentDetails?.refundId)))
  );
  const refundId = order.paymentDetails?.refundId || order.paymentDetails?.razorpayPaymentId || order.orderId;

  const getFulfillmentLabel = (st) => {
    switch (st) {
      case 'order_received':
      case 'yet_to_move':
      case 'pending':
        return 'ORDER RECEIVED';
      case 'confirmed':
        return 'CONFIRMED / PACKED';
      case 'shipped':
        return 'SHIPPED / IN TRANSIT';
      case 'delivered':
        return 'DELIVERED';
      case 'cancelled':
        return 'CANCELLED';
      default:
        return (st || 'ORDER RECEIVED').toUpperCase();
    }
  };

  const primaryColor = inv.primaryColor || '#4A0E17';
  const accentColor = inv.accentColor || '#C88A65';

  const rawGuestPhone = String(order.customer?.phone || '').replace(/\D/g, '').slice(-10);
  const guestPhoneQuery = rawGuestPhone.length === 10 ? `?phone=${encodeURIComponent(rawGuestPhone)}` : '';
  const downloadPdfUrl = order.orderId === 'FC-SAMPLE-8899'
    ? '/api/orders/invoice/sample/pdf'
    : `/api/orders/${order.orderId}/invoice.pdf${guestPhoneQuery}`;

  const { confirmDownload } = useConfirm();

  const handleDownloadPdf = async (e) => {
    if (e) e.preventDefault();
    await confirmDownload({
      title: 'Download Tax Invoice',
      message: `Would you like to generate and download the authentic Tax Invoice PDF for Order #${order.orderId}?`,
      orderId: order.orderId,
      downloadUrl: downloadPdfUrl,
      fileName: `Invoice-${order.orderId}.pdf`,
      details: `Friends Collections • Order #${order.orderId}`
    });
  };

  const invoiceSheet = (
    <div
      ref={invoiceRef}
      className="p-6 sm:p-10 text-neutral-800 bg-white space-y-6 print:p-8 select-text"
      style={{ fontFamily: 'Inter, system-ui, sans-serif' }}
    >
      {/* 1. Header with Universal Boutique Branding & Logo */}
      <div
        className="flex flex-col md:flex-row items-start md:items-center justify-between gap-6 pb-6 border-b-2"
        style={{ borderColor: `${primaryColor}30` }}
      >
        <div className="flex items-center gap-4 sm:gap-5 min-w-0">
          <img
            src="/logo.png"
            alt={inv.companyName || 'Friends Collections'}
            className="w-16 h-16 sm:w-20 sm:h-20 object-contain rounded-2xl p-1 bg-white border border-neutral-200/90 shadow-xs shrink-0"
            onError={(e) => { e.currentTarget.style.display = 'none'; }}
          />
          <div className="min-w-0">
            <h1
              className="font-serif text-2xl sm:text-3xl font-black tracking-tight"
              style={{ color: primaryColor }}
            >
              {inv.companyName}
            </h1>
            <p className="text-[11px] sm:text-xs text-neutral-500 font-semibold tracking-wide uppercase mt-1 leading-snug">
              {inv.tagline}
            </p>
            <p className="text-xs text-neutral-600 mt-2 leading-relaxed">
              <span>{inv.address}</span>
              <span className="block sm:inline sm:before:content-['•'] sm:before:mx-2 mt-0.5 sm:mt-0">
                Phone: <strong className="text-neutral-900">{inv.phone}</strong>
              </span>
              {inv.email && (
                <span className="block sm:inline sm:before:content-['•'] sm:before:mx-2 text-neutral-700">
                  Email: {inv.email}
                </span>
              )}
            </p>
          </div>
        </div>

        <div className="text-left md:text-right shrink-0 space-y-1.5 self-start md:self-auto">
          <span
            className="inline-flex items-center justify-center whitespace-nowrap px-3.5 py-1.5 rounded-full text-[11px] sm:text-xs font-bold uppercase tracking-wider border shadow-2xs"
            style={{
              backgroundColor: `${primaryColor}12`,
              color: primaryColor,
              borderColor: `${primaryColor}35`
            }}
          >
            {inv.invoiceTitle}
          </span>
          <p className="font-mono text-xs text-neutral-500 pt-1">
            Invoice No: <strong className="text-neutral-900 font-bold">INV-{order.orderId}</strong>
          </p>
          <p className="text-xs text-neutral-500">
            Date: <strong className="text-neutral-900">{invoiceDate}</strong>
          </p>
          {inv.gstin && (
            <p className="text-xs text-neutral-500">
              GSTIN: <span className="font-mono text-neutral-900 font-bold">{inv.gstin}</span>
            </p>
          )}
        </div>
      </div>

      {/* 2. Customer & Order Metadata Grid */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6 p-5 sm:p-6 rounded-2xl bg-neutral-50/70 border border-neutral-200 text-xs">
        {/* Bill / Ship To */}
        <div className="space-y-1.5">
          <span
            className="font-bold uppercase tracking-wider text-[11px] block"
            style={{ color: primaryColor }}
          >
            BILLED & SHIPPED TO:
          </span>
          <h3 className="font-bold text-neutral-900 text-sm">{order.customer?.name || order.customerName || 'Customer'}</h3>
          <div className="text-neutral-700 leading-relaxed space-y-0.5">
            <p>{order.customer?.address?.street}</p>
            <p>
              {order.customer?.address?.city}, {order.customer?.address?.state} –{' '}
              <strong className="font-mono font-bold text-neutral-900">{order.customer?.address?.pincode}</strong>
            </p>
          </div>
          <div className="pt-2 space-y-1 text-neutral-600 border-t border-neutral-200/60 mt-2">
            <p className="flex items-center gap-1.5">
              <HiOutlinePhone className="w-3.5 h-3.5" style={{ color: accentColor }} />
              Primary: <strong className="font-mono text-neutral-900">+91 {order.customer?.phone}</strong>
            </p>
            {order.customer?.secondaryPhone && (
              <p className="flex items-center gap-1.5">
                <HiOutlinePhone className="w-3.5 h-3.5" style={{ color: accentColor }} />
                Alternate: <strong className="font-mono text-neutral-900">+91 {order.customer.secondaryPhone}</strong>
              </p>
            )}
            {order.customer?.email && (
              <p className="text-neutral-500 font-mono text-[11px]">{order.customer.email}</p>
            )}
            {(() => {
              const rawCustGst = (order.customer?.gstNumber || order.gstNumber || '').toString().trim().toUpperCase();
              const hasCustGst = rawCustGst && !['NONE', 'NULL', 'UNDEFINED', 'N/A', '-'].includes(rawCustGst);
              if (!hasCustGst) return null;
              return (
                <p className="flex items-center gap-1.5 pt-1 text-neutral-800">
                  <span className="text-[10px] font-bold uppercase tracking-wider text-neutral-500">Customer GSTIN:</span>
                  <strong className="font-mono font-bold text-neutral-900 bg-neutral-200/70 px-1.5 py-0.5 rounded border border-neutral-300 text-[11px]">
                    {rawCustGst}
                  </strong>
                </p>
              );
            })()}
          </div>
        </div>

        {/* Statuses & Payment Info */}
        <div className="space-y-2.5 md:border-l md:border-neutral-200 md:pl-6">
          <span
            className="font-bold uppercase tracking-wider text-[11px] block"
            style={{ color: primaryColor }}
          >
            ORDER & PAYMENT STATUS:
          </span>

          <div className="flex items-center justify-between">
            <span className="text-neutral-500">Order ID:</span>
            <span className="font-mono font-bold text-neutral-900">{order.orderId}</span>
          </div>

          <div className="flex items-center justify-between">
            <span className="text-neutral-500">Payment Status:</span>
            <span
              className={`px-2.5 py-0.5 rounded-full font-bold text-[10px] uppercase tracking-wider ${
                isRefunded
                  ? 'bg-neutral-800 text-white border border-neutral-700'
                  : isRefundProcessing
                  ? 'bg-amber-100 text-amber-900 border border-amber-300'
                  : isPaid
                  ? 'bg-emerald-100 text-emerald-800 border border-emerald-300'
                  : 'bg-amber-100 text-amber-900 border border-amber-300'
              }`}
            >
              {isRefunded
                ? 'REFUNDED'
                : isRefundProcessing
                ? 'REFUND IN PROGRESS'
                : isPaid
                ? 'PAID'
                : 'PAYMENT PENDING'}
            </span>
          </div>

          <div className="flex items-center justify-between">
            <span className="text-neutral-500">Payment Method:</span>
            <span className="font-semibold text-neutral-800 uppercase">
              {order.paymentMethod === 'razorpay'
                ? 'Online (Razorpay)'
                : order.paymentMethod === 'cod'
                ? 'Cash on Delivery (COD)'
                : (order.paymentMethod || 'COD')}
            </span>
          </div>
          {order.paymentDetails?.razorpayPaymentId && (
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-neutral-500">Razorpay Txn ID:</span>
              <span className="font-mono font-bold text-neutral-900">{order.paymentDetails.razorpayPaymentId}</span>
            </div>
          )}
          {order.paymentDetails?.refundId && (
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-neutral-500">Refund ID:</span>
              <span className="font-mono font-bold text-amber-900 bg-amber-50 px-1.5 py-0.5 rounded border border-amber-200">
                {order.paymentDetails.refundId}
              </span>
            </div>
          )}
          {order.paymentDetails?.refundArn && (
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-neutral-500">Bank ARN / UTR:</span>
              <span className="font-mono font-bold text-neutral-900 bg-neutral-100 px-1.5 py-0.5 rounded border border-neutral-200">
                {order.paymentDetails.refundArn}
              </span>
            </div>
          )}

          <div className="flex items-center justify-between">
            <span className="text-neutral-500">
              {isCancelled || isRefundProcessing || isRefunded ? 'Order Status:' : 'Expected Delivery:'}
            </span>
            <span className={`font-semibold px-2 py-0.5 rounded text-[11px] ${
              isRefunded
                ? 'text-neutral-800 bg-neutral-100 border border-neutral-300'
                : isRefundProcessing
                ? 'text-amber-800 bg-amber-50 border border-amber-200'
                : isCancelled
                ? 'text-red-800 bg-red-50 border border-red-200'
                : 'text-emerald-800 bg-emerald-50 px-2 py-0.5 rounded border border-emerald-200'
            }`}>
              {isRefunded
                ? 'Refunded'
                : isRefundProcessing
                ? 'Cancelled (Refund Processing)'
                : isCancelled
                ? 'Item Cancelled'
                : (order.expectedDeliveryDate || order.tracking?.estimatedDelivery || '3 to 6 Business Days')}
            </span>
          </div>

          <div className="flex items-center justify-between">
            <span className="text-neutral-500">Fulfillment Status:</span>
            <span
              className={`px-2.5 py-0.5 rounded-full font-bold text-[10px] uppercase tracking-wider ${
                isCancelled
                  ? 'bg-red-100 text-red-800 border border-red-200'
                  : isYetToMove
                  ? 'bg-amber-50 text-amber-800 border border-amber-200'
                  : order.status === 'shipped'
                  ? 'bg-purple-100 text-purple-800 border border-purple-200'
                  : order.status === 'delivered'
                  ? 'bg-emerald-100 text-emerald-800 border border-emerald-200'
                  : 'bg-neutral-100 text-neutral-800'
              }`}
            >
              {getFulfillmentLabel(order.status)}
            </span>
          </div>

          {order.tracking?.trackingNumber && (
            <div className="pt-2 border-t border-neutral-200 text-[11px]">
              <span className="text-neutral-500 block">Courier Waybill (AWB):</span>
              <span className="font-mono font-bold" style={{ color: primaryColor }}>
                {order.tracking.courier || 'Express'} • {order.tracking.trackingNumber}
              </span>
            </div>
          )}
        </div>
      </div>

      {/* Cancellation & Refund Status Notification in Invoice */}
      {(isCancelled || isRefundProcessing || isRefunded) && (
        <div
          className={`p-4 sm:p-5 rounded-2xl border text-xs flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 animate-fade-in ${
            isRefunded
              ? 'bg-neutral-100/90 border-neutral-300 text-neutral-800'
              : isRefundProcessing
              ? 'bg-amber-50 border-amber-300 text-amber-950'
              : 'bg-red-50 border-red-200 text-red-900'
          }`}
        >
          <div className="space-y-1">
            <div className="flex items-center gap-2 flex-wrap">
              <span
                className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider ${
                  isRefunded
                    ? 'bg-neutral-800 text-white'
                    : isRefundProcessing
                    ? 'bg-amber-600 text-white'
                    : 'bg-red-600 text-white'
                }`}
              >
                {isRefunded ? 'Refunded' : isRefundProcessing ? 'Refund in Progress' : 'Cancelled'}
              </span>
              <p className="font-bold text-sm sm:text-base">
                {isRefunded
                  ? 'Refunded'
                  : isRefundProcessing
                  ? `Item is cancelled and refund is processing with ID: ${refundId}`
                  : 'Item is cancelled'}
              </p>
            </div>
            <p className="text-[11px] opacity-85">
              {isRefunded
                ? 'The payment has been fully refunded back to your original source account.'
                : isRefundProcessing
                ? 'Your refund has been initiated and is currently being processed by the banking network (typically 5 to 7 working days).'
                : 'This order was cancelled. Items have been restocked.'}
            </p>
          </div>

          <div className="text-left sm:text-right shrink-0 space-y-0.5 font-mono text-[11px]">
            {order.paymentDetails?.refundId && (
              <p>Refund ID: <strong className="text-neutral-900">{order.paymentDetails.refundId}</strong></p>
            )}
            {order.paymentDetails?.refundArn && (
              <p>Bank ARN / UTR: <strong className="text-neutral-900">{order.paymentDetails.refundArn}</strong></p>
            )}
          </div>
        </div>
      )}

      {/* 3. Itemized Table */}
      {(() => {
        const invoiceGlobalGst = Number(
          inv.gstPercentage !== undefined && inv.gstPercentage !== null ? inv.gstPercentage : 5
        );

        const processedItems = (order.items || []).map((item) => {
          const price = Number(item.price) || 0;
          const quantity = Number(item.quantity) || 1;
          const lineGross = price * quantity;

          let itemGstRate;
          let isSpecific = false;

          if (item.isSpecificGst === true && item.gstRate !== null && item.gstRate !== undefined) {
            itemGstRate = Number(item.gstRate);
            isSpecific = true;
          } else if (item.isSpecificGst === false) {
            itemGstRate = invoiceGlobalGst;
            isSpecific = false;
          } else if (item.gstRate !== null && item.gstRate !== undefined) {
            if (order.gstRate !== undefined && order.gstRate !== null && Number(item.gstRate) !== Number(order.gstRate)) {
              itemGstRate = Number(item.gstRate);
              isSpecific = true;
            } else {
              itemGstRate = invoiceGlobalGst;
              isSpecific = false;
            }
          } else {
            itemGstRate = invoiceGlobalGst;
            isSpecific = false;
          }

          const taxableAmount = itemGstRate > 0
            ? Math.round((lineGross / (1 + itemGstRate / 100)) * 100) / 100
            : lineGross;
          const gstAmount = itemGstRate > 0
            ? Math.round((lineGross - taxableAmount) * 100) / 100
            : 0;
          const lineTotal = lineGross;

          return {
            ...item,
            price,
            quantity,
            itemGstRate,
            isSpecific,
            taxableAmount,
            gstAmount,
            lineTotal
          };
        });

        const totalTaxable = Math.round(processedItems.reduce((sum, it) => sum + it.taxableAmount, 0) * 100) / 100;
        const totalGst = Math.round(processedItems.reduce((sum, it) => sum + it.gstAmount, 0) * 100) / 100;
        const totalProducts = Math.round(processedItems.reduce((sum, it) => sum + it.lineTotal, 0) * 100) / 100;
        const shippingCharge = Number(order.shippingCharge || 0);
        const computedTotalWithShipping = totalProducts + shippingCharge;
        const distinctRates = Array.from(new Set(processedItems.map(it => it.itemGstRate)));
        const hasGst = totalGst > 0;

        const customerState = (order.customer?.address?.state || '').trim().toLowerCase();
        const isInterState = Boolean(
          customerState &&
          !customerState.includes('tamil nadu') &&
          !customerState.includes('tamilnadu') &&
          !customerState.includes('tn') &&
          !customerState.includes('chennai')
        );

        return (
          <>
            <div className="overflow-x-auto rounded-xl border border-neutral-200">
              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr
                    className="text-white font-bold uppercase tracking-wider text-[10px]"
                    style={{ backgroundColor: primaryColor }}
                  >
                    <th className="py-3 px-3 align-top">#</th>
                    <th className="py-3 px-3 align-top">Item Description</th>
                    <th className="py-3 px-2 text-center align-top">Qty</th>
                    <th className="py-3 px-3 text-right whitespace-nowrap align-top">
                      <span>Product Price</span>
                      <span className="block text-[8px] font-normal normal-case opacity-85">(Taxable)</span>
                    </th>
                    <th className="py-3 px-3 text-right whitespace-nowrap align-top">
                      <span>GST</span>
                      <span className="block text-[8px] font-normal normal-case opacity-85">(Rate & Tax)</span>
                    </th>
                    <th className="py-3 px-3 text-right whitespace-nowrap align-top">
                      <span>Total</span>
                      <span className="block text-[8px] font-normal normal-case opacity-85">(Product + GST)</span>
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-200">
                  {processedItems.map((item, idx) => (
                    <tr key={idx} className="hover:bg-neutral-50/60 transition-colors">
                      <td className="py-3 px-3 text-neutral-400 font-mono align-top text-xs pt-3">
                        {idx + 1}
                      </td>
                      <td className="py-3 px-3 align-top pt-3">
                        <div className="font-bold text-neutral-900 text-xs sm:text-sm leading-snug">
                          {item.title || item.name || item.product?.title || item.product?.name || 'Item'}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 mt-1 text-[11px] text-neutral-500">
                          {((item.size && item.size.toLowerCase() !== 'no size') || item.color) && (
                            <span className="font-medium text-neutral-700">
                              {[item.size && item.size.toLowerCase() !== 'no size' && `Size: ${item.size}`, item.color && `Color: ${item.color}`].filter(Boolean).join(' • ')}
                            </span>
                          )}
                          <span className="text-[10px] text-neutral-400 font-mono">
                            • SKU: {String(item.product || '').slice(-6).toUpperCase() || 'STD'}
                          </span>
                        </div>
                      </td>
                      <td className="py-3 px-2 text-center align-top pt-3 font-numeric">
                        <span className="inline-block px-2 py-0.5 rounded-md bg-neutral-100 text-neutral-800 font-bold text-xs">
                          {item.quantity}
                        </span>
                      </td>
                      <td className="py-3 px-3 text-right align-top whitespace-nowrap pt-3">
                        <span className="font-bold text-neutral-900 font-numeric text-xs sm:text-sm block">
                          {formatPrice(item.taxableAmount)}
                        </span>
                        <span className="text-[10px] text-neutral-400 block font-normal pt-0.5">
                          {item.quantity > 1
                            ? `(${formatPrice(item.taxableAmount / item.quantity)} / unit)`
                            : 'Taxable Base'}
                        </span>
                      </td>
                      <td className="py-3 px-3 text-right align-top whitespace-nowrap pt-3">
                        <span className="font-bold text-neutral-900 font-numeric text-xs sm:text-sm block">
                          {formatPrice(item.gstAmount)}
                        </span>
                        {item.itemGstRate > 0 ? (
                          <span className="inline-block px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-800 border border-emerald-200/60 font-semibold text-[10px] tracking-tight mt-0.5">
                            {item.itemGstRate}%
                          </span>
                        ) : (
                          <span className="text-[10px] text-neutral-400 italic block pt-0.5">0%</span>
                        )}
                      </td>
                      <td className="py-3 px-3 text-right align-top whitespace-nowrap pt-3">
                        <span className="font-bold text-neutral-900 font-numeric text-xs sm:text-sm block">
                          {formatPrice(item.lineTotal)}
                        </span>
                        <span className="text-[10px] text-neutral-400 block font-normal pt-0.5">
                          Incl. All Taxes
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* 4. Totals & Policy Section */}
            <div className="flex flex-col sm:flex-row justify-between items-start gap-6 pt-4 border-t-2 border-neutral-200">
              <div className="max-w-xs text-[11px] text-neutral-500 space-y-1.5">
                <strong className="text-neutral-800 uppercase tracking-wider block text-[10px]">
                  Declaration & Exchange Terms:
                </strong>
                <p className="leading-relaxed">
                  {inv.terms}
                </p>
                <p className="text-[10px] text-neutral-400 italic">
                  * {inv.notes}
                </p>
              </div>

              <div className="w-full sm:w-72 space-y-2 text-xs">
                <div className="flex justify-between text-neutral-600">
                  <span>Product Subtotal (Taxable):</span>
                  <span className="font-bold text-neutral-900 font-numeric">{formatPrice(totalTaxable)}</span>
                </div>
                {hasGst ? (
                  <>
                    <div className="flex justify-between text-neutral-600 font-medium">
                      <span>Total GST:</span>
                      <span className="font-bold text-neutral-900 font-numeric">+{formatPrice(totalGst)}</span>
                    </div>
                    {isInterState ? (
                      <div className="flex justify-between text-[11px] text-neutral-500 pl-2 border-l-2 border-primary/40">
                        <span>IGST (Integrated GST):</span>
                        <span className="font-medium font-numeric">{formatPrice(totalGst)}</span>
                      </div>
                    ) : (
                      <>
                        <div className="flex justify-between text-[11px] text-neutral-500 pl-2 border-l-2 border-primary/40">
                          <span>CGST (Central GST):</span>
                          <span className="font-medium font-numeric">{formatPrice(totalGst / 2)}</span>
                        </div>
                        <div className="flex justify-between text-[11px] text-neutral-500 pl-2 border-l-2 border-primary/40">
                          <span>SGST (State GST):</span>
                          <span className="font-medium font-numeric">{formatPrice(totalGst / 2)}</span>
                        </div>
                      </>
                    )}
                  </>
                ) : (
                  <div className="flex justify-between text-neutral-500 italic text-[11px]">
                    <span>GST (CGST / SGST / IGST):</span>
                    <span>0% (Tax Exempt)</span>
                  </div>
                )}
                <div className="flex justify-between text-neutral-600">
                  <span>Delivery Charge:</span>
                  <span className="font-bold text-emerald-700 font-numeric">
                    {shippingCharge > 0 ? formatPrice(shippingCharge) : 'FREE'}
                  </span>
                </div>
                <div
                  className="flex justify-between items-center pt-2.5 border-t-2 border-neutral-300"
                  style={{ color: primaryColor }}
                >
                  <span className="font-bold uppercase tracking-wider text-xs">Grand Total:</span>
                  <span className="font-numeric text-xl sm:text-2xl font-black">{formatPrice(computedTotalWithShipping)}</span>
                </div>
                <div className="text-[10px] text-neutral-500 text-right">
                  {hasGst
                    ? isInterState
                      ? '(Product Price + IGST & all applicable taxes)'
                      : '(Product Price + CGST & SGST & all applicable taxes)'
                    : '(Inclusive of all applicable taxes)'}
                </div>
              </div>
            </div>
          </>
        );
      })()}

      {/* 5. Footer Signature & Authenticity Seal */}
      <div className="pt-8 border-t border-neutral-200 flex flex-col sm:flex-row items-center justify-between gap-6 text-xs text-neutral-500">
        <div className="text-center sm:text-left space-y-1 max-w-sm">
          <p className="font-bold text-neutral-800 text-sm">{inv.footerNote}</p>
          <p className="text-[11px] text-neutral-400">
            {inv.signatorySubtitle || inv.companyName || ''}
          </p>
        </div>

        <div className="text-center sm:text-right border-t sm:border-t-0 pt-3 sm:pt-0 min-w-[200px]">
          {inv.signatureImage ? (
            <div className="h-14 flex items-end justify-center sm:justify-end mb-1">
              <img
                src={getImageUrl(inv.signatureImage)}
                alt="Authorized Signatory"
                onError={(e) => { e.currentTarget.style.display = 'none'; }}
                className="max-h-12 max-w-[170px] object-contain"
              />
            </div>
          ) : (
            <div className="w-48 h-12 border-b border-dashed border-neutral-400 mx-auto sm:ml-auto mb-1 flex items-end justify-center pb-1">
              <span
                className="font-serif italic text-xs font-semibold"
                style={{ color: primaryColor }}
              >
                {inv.companyName}
              </span>
            </div>
          )}
          <div className="w-48 border-b border-neutral-300 mx-auto sm:ml-auto mb-1.5" />
          <span className="text-[10px] uppercase font-bold tracking-wider text-neutral-700 block">
            {inv.authorizedSignatory}
          </span>
          {inv.signatorySubtitle && (
            <span className="text-[10px] text-neutral-400 block mt-0.5">
              {inv.signatorySubtitle}
            </span>
          )}
        </div>
      </div>
    </div>
  );

  // If used as an embedded card (e.g. for Admin Live Preview)
  if (asCard) {
    return (
      <div className="bg-white rounded-2xl border border-neutral-200 shadow-sm overflow-hidden">
        {invoiceSheet}
      </div>
    );
  }

  // Otherwise, full modal overlay
  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center p-3 sm:p-6 bg-black/70 backdrop-blur-xs print:p-0 print:bg-white print:fixed-none animate-fade-in">
      <div className="relative bg-white w-full max-w-3xl rounded-3xl shadow-2xl overflow-hidden my-auto border border-neutral-200 print:border-none print:shadow-none print:rounded-none print:max-w-none flex flex-col max-h-[92vh]">
        
        {/* Modal Action Bar (Fixed at top, hidden when printing) */}
        <div
          className="sticky top-0 z-30 print:hidden text-white px-6 py-4 flex items-center justify-between border-b border-white/10 shrink-0 shadow-sm"
          style={{ backgroundColor: primaryColor }}
        >
          <div className="flex items-center gap-3">
            <span className="text-xs uppercase tracking-widest font-bold text-accent-200">
              {inv.invoiceTitle}
            </span>
            <span className="font-mono text-xs bg-white/15 px-2 py-0.5 rounded text-white font-bold">
              {order.orderId}
            </span>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleDownloadPdf}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-white/10 hover:bg-white/20 text-white text-xs font-bold transition-all shadow-xs cursor-pointer border border-white/20"
              title="Download PDF Invoice"
            >
              <HiOutlineDownload className="w-4 h-4 text-accent-300" />
              <span>Download PDF</span>
            </button>
            <button
              type="button"
              onClick={handlePrint}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-white text-neutral-900 hover:bg-neutral-100 text-xs font-bold transition-all shadow-md active:scale-95 cursor-pointer"
              title="Print Invoice"
            >
              <HiOutlinePrinter className="w-4 h-4 text-primary" />
              <span>Print</span>
            </button>
            {onClose && (
              <button
                onClick={onClose}
                className="p-2 text-white/80 hover:text-white hover:bg-white/20 rounded-xl transition-all cursor-pointer border border-white/20 shadow-2xs"
                aria-label="Close"
                title="Close (Esc)"
              >
                <HiOutlineX className="w-5 h-5" />
              </button>
            )}
          </div>
        </div>

        {/* Scrollable invoice content sheet */}
        <div className="overflow-y-auto flex-1 print:overflow-visible">
          {invoiceSheet}
        </div>
      </div>
    </div>
  );
};

export default InvoiceView;
